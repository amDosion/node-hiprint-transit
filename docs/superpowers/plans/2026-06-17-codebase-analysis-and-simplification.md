# node-hiprint-transit 全量代码分析与简化实施计划

> **For agentic workers:** 本计划由 `superpowers:writing-plans` 方法论生成。步骤使用复选框(`- [ ]`)跟踪。所有结论**基于实际代码**(2026-06-17 工作树),不以仓库内既有文档为依据。

**Goal:** 在不改变对外可观察行为的前提下,消除核心中转代码中的重复/死代码,并产出一份与实现一致的详细架构与协议文档。

**Architecture:** 单进程 Node.js(ESM,`type: module`)服务。`index.js` 用 `socket.io` 在 HTTP/HTTPS 之上建立实时中转;按 token 分组管理 `electron-hiprint` 客户端与 web 客户端,通过房间与点对点 `socket.to(id)` 转发打印/IPP/文件导出消息。纯逻辑(鉴权通配符、打印机过滤、文件导出校验)集中在 `src/protocol.js`,配置与日志各自独立模块,构建用 rollup 产出 dist(ESM)/out(CJS)双产物。

**Tech Stack:** Node ≥24、socket.io 4、node-forge(SSL 证书解析)、i18n、inquirer(向导)、dayjs、chalk、rollup。

## Global Constraints

- **行为不变**:对外 Socket.IO 事件名、payload 形状、错误 `msg`/`code`/`message`、日志文本(i18n key)、配置文件 schema 一律保持不变。
- **不动协议**:`src/protocol.js` 的算法语义不改(已有单测覆盖)。
- 仅用 `Edit`/`Write` 改源文件,禁止改 `dist/`、`out/`(构建产物)。
- 验证命令:`node --check <file>` + `npm test`(node:test)+ `npm run check:prettier`。
- 高风险面:`index.js` 含 token 鉴权与跨 token 路由,且**无单元测试**;对其改动只做机械、可逐行论证等价的提取,改完跑全量测试。

---

## 第 1 部分:系统理解(实际代码)

### 1.1 模块职责矩阵

| 文件                              | 职责                                                                                 | 性质                              |
| --------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------- |
| `index.js`                        | 服务启动、SSL 装配、Socket.IO 鉴权中间件、连接生命周期、所有事件中转、定时刷新打印机 | 有副作用,无测试                   |
| `src/config.js`                   | 读/写/归一化 `config.json`、本机 IPv4 探测                                           | 部分纯(normalizeConfig 有测试)    |
| `src/init-config.js`              | init 向导的端口/token 校验与解析(纯)                                                 | 纯,有测试                         |
| `src/protocol.js`                 | `filterPrinters` / `tokenMatches` / `validateFileExportTask` + base64 工具(纯)       | 纯,有测试                         |
| `src/log.js`                      | 按天追加写 `logs/YYYY-MM-DD.log`                                                     | 有副作用                          |
| `init.js`                         | 交互式配置向导(inquirer)                                                             | 有副作用,init-script 集成测试覆盖 |
| `start.js`                        | 交互式启动菜单(选择 index/init 并 spawn)                                             | 有副作用,无测试                   |
| `rollup.config.js`                | 双格式打包 + 资产复制(locales/ssl/config/package)                                    | 构建                              |
| `scripts/fetchNode.js`            | 下载 win-x64 `node.exe`                                                              | 构建(打包用)                      |
| `scripts/createExe.js`            | 用 7z SFX 打自解压 exe                                                               | 构建(打包用)                      |
| `scripts/docker-smoke.js` + `.sh` | Docker 构建 smoke(Win 下走 WSL)                                                      | CI/本地门禁                       |
| `scripts/codex/*`                 | Codex 工作流文件校验/非交互执行                                                      | 流程门禁                          |

### 1.2 中转(transit)机制——基于代码的事实

**鉴权**(`index.js:115-122` + `protocol.js:52-67`):Socket.IO `io.use` 中间件比对 `handshake.auth.token` 与配置 `token`;配置 token 可含 `*`,按 `*` 切分后对每段 `escapeRegExp`,再用 `\S+` 连接构造 `^...$` 正则,要求候选 token 完全匹配。空 token 或长度 > 256 直接拒绝。

**分组与角色**:`CLIENT` 是 `Map<token, { [socketId]: clientRecord }>`。角色由握手参数区分:`handshake.query.client === 'electron-hiprint'` 为打印客户端,否则为 web 客户端。两类分别加入房间 `${token}_electron-hiprint`、`${token}_web-client`。`handshake.query.test === 'true'` 为探活连接,收到 `serverInfo` 后 5 秒自动断开。

**转发模型**(请求→目标→回执):

1. web 端 `emit(event, options)`,其中 `options.client` = 目标 electron 客户端 socketId。
2. 服务端校验 `options.client` 存在且属于同一 token,再 `socket.to(options.client).emit(event, { ...options, replyId: socket.id })`——**注入 replyId = 发起方 socketId**。
3. electron 客户端处理后 `emit(`${event}-success`|`${event}-error`|'success'|'error'|...回调, { ...options })`(回传 `replyId`)。
4. 服务端 `socket.to(options.replyId).emit(...)` 把回执投回发起方。

**事件族**(`index.js`):

- 打印族 `printEvents = [news, printByFragments, render-jpeg, render-pdf, render-print]`,每个含 `-success`/`-error` 回执(`:338-389`)。
- IPP 族 `ippPrint`/`ippRequest`(转发)+ `ippPrinterConnected`/`ippPrinterCallback`/`ippRequestCallback`(回执)(`:277-335`)。
- 文件导出 `file.export.v1`(`:391-449`):需目标客户端在 `clientInfo.capabilities.fileExport.enabled === true`,并通过 `validateFileExportTask`(base64 合法性 + 声明大小=实际解码大小 + ≤50MB),回执族 `file.export.v1.{progress,success,error}`。
- 通用 `success`/`error` 回执(`:452-479`)。
- 管理类:`clientInfo`(更新客户端记录并广播 `clients`)、`printerList`(存储,不广播)、`getClients`、`refreshPrinterList`(向 electron 房间广播刷新,2 秒后回送聚合列表)、`address`(返回不支持提示)。
- 定时器:每 10 分钟向所有 token 的 electron 房间广播 `refreshPrinterList`(`:496-504`)。

**断开**:仅 `electron-hiprint` 客户端断开时从 `CLIENT.get(token)` 删除其 socketId 并向 web 房间重广播 `clients`。

### 1.3 与既有文档的偏差(供后续修订文档参考,非本次改码目标)

- `README.md:149` 写默认 token 为 "hiiprint",实际 `DEFAULT_CONFIG.token = 'vue-plugin-hiprint'`,且仓库内 `config.json` token 为 `"hiprint"`。
- `README.md:128` `node run ./dist/init`、`:167` `node ./dist/index` 命令措辞与 `package.json` scripts(`node ./index.js`)不一致。
- README 未提及 `defaultPrinterOnly` 在握手/连接时的回退语义细节(代码 `filterPrinters` 在无默认打印机时回退全量)。这些将在最终文档统一以代码为准修正。

---

## 第 2 部分:发现清单(冗余 + 问题)

### 冗余(本次将消除)

| 编号 | 位置                                                  | 描述                                                  | 处置                         |
| ---- | ----------------------------------------------------- | ----------------------------------------------------- | ---------------------------- |
| R1   | `index.js:189-205` 与 `:248-264`                      | 聚合 `allPrinterList` 的 16 行逻辑完全重复            | 提取 `collectPrinterList()`  |
| R2   | `index.js:277-294`(ippPrint)与 `:311-328`(ippRequest) | 「校验 client→转发→日志」结构完全相同,仅日志 key 不同 | 提取 `relayToTargetClient()` |
| R3   | `src/config.js:114-119`                               | `export default { ... }` 重复罗列命名导出,无任何引用  | 删除 default 导出            |

### 问题(本次仅记录,交由 code-review,不在「保持行为不变」范围内改)

| 编号 | 位置                                                                  | 级别         | 描述                                                                                                                                |
| ---- | --------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| P1   | `src/ssl.key` / `src/ssl.pem`                                         | HIGH(安全)   | 真实 RSA 私钥被提交进仓库,且 rollup 复制进 dist/out 与 Docker 镜像                                                                  |
| P2   | 回执路径(success/error/-success/-error/ipp*Callback/file.export.v1.*) | MEDIUM(安全) | 直接信任客户端回传的 `options.replyId` 做 `socket.to(replyId)`,无同 token 校验,存在跨 token 投递伪造回执的可能                      |
| P3   | `index.js:127-128, 487`                                               | MEDIUM       | `CLIENT` 的 token 键永不删除,不同(可通配)token 累积致内存无界增长                                                                   |
| P4   | `index.js:84-87`                                                      | MEDIUM       | SSL 证书无 SAN 扩展时 `.find(...).altNames` 抛错使启动崩溃                                                                          |
| P5   | `index.js:508-512`                                                    | LOW          | `SIGINT` 中 `log().then()` 无 `.catch`,日志失败则不退出                                                                             |
| P6   | `index.js` 多处 + i18n                                                | LOW          | `file.export.v1` 及 test 连接日志使用的 i18n key 未在 `en.json`/`zh.json` 定义;i18n 默认 `updateFiles` 可能在运行时回写 locale 文件 |
| P7   | `index.js:63,65,87`                                                   | LOW          | 使用 `var`,与其余 `const`/`let` 风格不一致                                                                                          |
| P8   | `init.js:26-29`、`start.js:18-21`                                     | LOW          | 创建了 `readline` 接口但仅用于 `rl.close()`,inquirer v14 自管终端,属冗余                                                            |
| P9   | `src/init-config.js:27`                                               | LOW          | `buildInitConfig` 仅被测试引用,生产未用,且与 `config.normalizeConfig` 逻辑重叠                                                      |

---

## 第 3 部分:简化实施任务(行为不变)

### Task 1: 提取 `collectPrinterList()` 消除 R1

**Files:** Modify `index.js`

**Interfaces:**

- Produces: `collectPrinterList(clients, defaultPrinterOnly) -> Array`,纯函数,返回与原内联逻辑逐字段一致的聚合数组。

- [ ] **Step 1:** 在 `index.js` 模块作用域(`isFileExportEnabled` 之后)新增:

```js
function collectPrinterList(clients, defaultPrinterOnly) {
  const allPrinterList = [];
  Object.keys(clients).forEach((key) => {
    const client = clients[key];
    filterPrinters(client.printerList, defaultPrinterOnly).forEach(
      (printer) => {
        allPrinterList.push({
          ...printer,
          server: Object.assign({}, client, {
            clientId: key,
            printerList: undefined,
          }),
        });
      },
    );
  });
  return allPrinterList;
}
```

- [ ] **Step 2:** 将 `:188-205`(web 连接时)整段替换为:

```js
// Send all printer list to web client
socket.emit(
  'printerList',
  collectPrinterList(CLIENT.get(sToken), defaultPrinterOnly),
);
```

- [ ] **Step 3:** 将 `:247-265`(refreshPrinterList setTimeout 内)整段替换为:

```js
setTimeout(() => {
  socket.emit(
    'printerList',
    collectPrinterList(CLIENT.get(sToken), defaultPrinterOnly),
  );
}, 1000 * 2);
```

- [ ] **Step 4:** `node --check index.js` 通过。

### Task 2: 提取 `relayToTargetClient()` 消除 R2

**Files:** Modify `index.js`

**Interfaces:**

- Produces: `relayToTargetClient(socket, sToken, event, options) -> boolean`,成功转发返回 `true`,因缺少/不存在 client 而 emit error 返回 `false`。

- [ ] **Step 1:** 新增模块函数:

```js
function relayToTargetClient(socket, sToken, event, options) {
  if (!options.client) {
    socket.emit('error', { msg: 'Client must be specified.' });
    return false;
  }
  if (!CLIENT.get(sToken)[options.client]) {
    socket.emit('error', { msg: 'Client is not exist.' });
    return false;
  }
  socket.to(options.client).emit(event, { ...options, replyId: socket.id });
  return true;
}
```

- [ ] **Step 2:** `ippPrint` handler 替换为:

```js
socket.on('ippPrint', (options) => {
  if (relayToTargetClient(socket, sToken, 'ippPrint', options)) {
    log(i18n.__('%s send ippPrint to %s', socket.id, options.client));
  }
});
```

- [ ] **Step 3:** `ippRequest` handler 替换为:

```js
socket.on('ippRequest', (options) => {
  if (relayToTargetClient(socket, sToken, 'ippRequest', options)) {
    log(i18n.__('%s send ippRequest to %s', socket.id, options.client));
  }
});
```

> 注意:`printEvents` 与 `file.export.v1` 的 error payload 含 `templateId`/`taskId` 且日志 key 不同,**不复用此 helper**,保持原样以严格保行为。

- [ ] **Step 4:** `node --check index.js` 通过。

### Task 3: 删除 `config.js` 未使用的 default 导出(R3)

**Files:** Modify `src/config.js`

- [ ] **Step 1:** 删除 `:114-119` 的 `export default { readConfig, writeConfig, normalizeConfig, getIPAddress };`(命名导出全部保留)。
- [ ] **Step 2:** `node --check src/config.js` 通过;确认无文件 `import config from './config'`(已核验:仅命名导入)。

### Task 4: 全量验证

- [ ] **Step 1:** `npm test`(node:test)全绿。
- [ ] **Step 2:** `node --check` 覆盖 index.js / src/config.js。
- [ ] **Step 3:** `npm run check:prettier` 通过(必要时 `prettier --write` 修格式)。
- [ ] **Step 4:** 人工逐行 diff 复核 + code-reviewer 子代理复核,确认行为等价。

---

## 第 4 部分:文档产出

- [ ] `docs/architecture/README.md`:系统架构、模块、数据流(含 SVG)。
- [ ] `docs/architecture/transit-protocol.md`:完整事件协议/中转格式(含时序 SVG),以代码为准。
- [ ] `docs/architecture/findings-and-review.md`:发现清单 + code-review 结论 + 后续建议(P1–P9)。

## Self-Review

- 覆盖:R1/R2/R3 各有任务;P1–P9 进入 findings 文档。✅
- 占位符:无 TBD;每步给出完整代码。✅
- 类型一致:`collectPrinterList`/`relayToTargetClient` 命名在任务间一致。✅
