# node-hiprint-transit 架构文档

> 本文档**以实际代码为唯一依据**(工作树 2026-06-17),不沿用仓库内既有 README/PLANS 的措辞。若与既有文档冲突,以本文为准并在 [findings](./findings-and-review.md) 中标注偏差。

## 1. 它是什么

`node-hiprint-transit` 是一个**单进程 Node.js(ESM)实时中转服务**,在两类客户端之间转发打印相关消息:

- **`vue-plugin-hiprint`**(Web 客户端,浏览器内):发起打印/IPP/文件导出请求、查询客户端与打印机列表。
- **`electron-hiprint`**(桌面打印客户端):上报自身信息与打印机列表、执行实际打印、回送结果。

服务本身**不解析打印内容、不落地业务数据**——它只做鉴权、按 token 隔离的分组、以及 Socket.IO 事件的点对点/房间转发。

![架构图](./architecture.svg)

## 2. 进程启动与传输层

入口 `index.js`:

1. `readConfig()` 读取并归一化 `config.json`(`src/config.js`)。
2. 按 `useSSL` 选择 `http` 或 `https`:
   - SSL 模式读取 `src/ssl.key` / `src/ssl.pem`,用 `node-forge` 解析证书,**校验过期**并从证书 `subjectAltName` 提取域名拼出访问地址。
3. 在 server 之上创建 `socket.io` 的 `Server`,`cors.origin: '*'`。
4. `server.listen(port)`,打印版本/地址/token。
5. 注册 `SIGINT` 优雅关闭。

> 配置可被环境变量覆盖:`HIPRINT_CONFIG_PATH`(配置文件路径)、`HIPRINT_LOG_DIR`(日志目录)。

## 3. 鉴权与隔离模型

| 机制       | 代码                                                | 说明                                                                                           |
| ---------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 连接鉴权   | `index.js` `io.use` + `protocol.tokenMatches`       | 比对 `handshake.auth.token` 与配置 token;配置 token 可含 `*` 通配符                            |
| 通配符语义 | `protocol.js:52-67`                                 | 按 `*` 切分 → 每段 `escapeRegExp` → 用 `\S+` 连接 → `^...$` 完整匹配;空 token 或 >256 字符拒绝 |
| 角色区分   | `handshake.query.client`                            | `=== 'electron-hiprint'` 为打印客户端,否则为 web 客户端                                        |
| 房间隔离   | `${token}_electron-hiprint` / `${token}_web-client` | 同 token 下两类客户端各自成组                                                                  |
| 客户端登记 | `CLIENT: Map<token, {socketId: record}>`            | 仅 electron 客户端经 `clientInfo`/`printerList` 登记;断开时删除其 socketId                     |
| 探活连接   | `handshake.query.test === 'true'`                   | 收到 `serverInfo` 后 5 秒自动断开,不登记                                                       |

## 4. 模块职责

| 文件                 | 职责                                                                | 测试                                        |
| -------------------- | ------------------------------------------------------------------- | ------------------------------------------- |
| `index.js`           | 服务装配、鉴权、连接生命周期、全部事件中转、定时刷新                | 无(集成层)                                  |
| `src/protocol.js`    | 纯逻辑:`tokenMatches` / `filterPrinters` / `validateFileExportTask` | `test/protocol.test.js`                     |
| `src/config.js`      | 配置读/写/归一化、`getIPAddress`                                    | `test/config.test.js`(覆盖 normalizeConfig) |
| `src/init-config.js` | init 向导校验/解析(纯)                                              | `test/init-config.test.js`                  |
| `src/log.js`         | 按天追加文件日志                                                    | 无                                          |
| `init.js`            | 交互式配置向导,`--defaults`/非 TTY 写默认配置                       | `test/init-script.test.js`                  |
| `start.js`           | 交互式启动菜单(打包 exe 用)                                         | 无                                          |
| `rollup.config.js`   | 双格式打包(dist ESM / out CJS)+ 资产复制                            | —                                           |
| `scripts/*`          | node.exe 下载、7z SFX 打包、Docker smoke、Codex 门禁                | 部分(docker-smoke 路径转换)                 |

## 5. 连接生命周期(数据流)

```
electron-hiprint 连接
  → 加入 ${token}_electron-hiprint 房间
  → emit('clientInfo', {...}) ──► CLIENT.get(token)[socketId] = record;广播 clients 给 web 房间
  → emit('printerList', [...]) ──► 存入 record.printerList(不主动广播)
  → 断开 ──► delete CLIENT.get(token)[socketId];重广播 clients

web 客户端连接
  → 加入 ${token}_web-client 房间
  → 收到 serverInfo / clients / printerList(经 collectPrinterList 聚合)
  → 发起 print/ipp/file.export 请求(见协议文档)

定时器:每 10min 向所有 token 的 electron 房间广播 refreshPrinterList
```

## 6. 中转时序

![中转时序图](./transit-sequence.svg)

完整事件清单、payload 形状与错误码见 [transit-protocol.md](./transit-protocol.md)。

## 7. 构建与部署

- **构建**:`rollup -c` 产出 `dist/`(ESM)与 `out/`(CJS),并复制 `src/locales`、`src/ssl.*`、`config.json`、精简版 `package.json`(以及 `out/` 的 `start.bat`)。`scripts/fetchNode.js` 下载 `win-x64` 的 `node.exe` 到 `out/`,`scripts/createExe.js` 用 `bin/7za.exe` + `bin/7z.sfx` 打成自解压 exe。
- **容器**:多阶段 `Dockerfile`(node:24 构建 → node:24 运行 `dist/index.js`),`docker-compose.yml` 挂载 `config.json` 与 `logs`,`EXPOSE 17521`。
- **CI**:`.github/workflows/ci.yml` 跑 `npm run verify` + `npm run check:docker`;`docker-publish.yml` 推送镜像到 GHCR。

## 8. 验证命令

```bash
npm test              # node:test 单元/集成测试
npm run check:syntax  # 关键文件 node --check
npm run check:prettier
npm run verify        # audit + test + workflow + prettier + build + syntax + bundle
npm run check:docker  # 本地 Docker 构建 smoke(Win 无 Docker 时走 WSL)
```
