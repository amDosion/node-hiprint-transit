# 发现清单、代码审查与建议

> 来源:作者人工通读 + `typescript-reviewer`(质量)+ `security-reviewer`(安全)两个独立子代理审查 + 各项修复的 `/code-review`。全部基于实际代码(2026-06-17,含 git 历史取证)。
> **第一轮(A 区)**:行为保持的简化。**第二轮(A2 区)**:在分支 `fix/remediation-2026-06-17` 上逐个落地、可由测试/冒烟证明「合法行为不变」的安全与健壮性修复。其余项(SEC-1 私钥轮换、需改对外契约或在无测试的 `index.js` 上做高风险改动者)仍在 B–D/F 区登记,待按风险单独评审。

---

## A. 本次已实施(行为保持简化)

| 编号 | 改动                                                                           | 文件            | 效果            |
| ---- | ------------------------------------------------------------------------------ | --------------- | --------------- |
| S1   | 提取 `collectPrinterList()`,消除两处 16 行重复的打印机聚合块                   | `index.js`      | 去重,单一出处   |
| S2   | 提取 `relayToTargetClient()`,合并 `ippPrint`/`ippRequest` 的「校验→转发→日志」 | `index.js`      | 去重,逐字段等价 |
| S3   | 删除 `src/config.js` 无引用的 `export default {…}`                             | `src/config.js` | 去死代码        |

**验证**:`node --check` 通过;`node --test` 24/24 通过(改动前后一致);`prettier --check` 通过。源码净 **−27 行**。

### `/code-review` 结论(本次 diff)

- **CRITICAL / HIGH:无**。改动为纯机械重构。
- 两处提取的辅助函数为函数声明(提升),仅在 socket 事件触发时引用 `CLIENT`/`filterPrinters`,运行期已初始化,无 TDZ 风险。
- `ippPrint`/`ippRequest` 的「无 client / client 不存在 / 正常」三分支与原内联实现的 emit/log/return 行为逐条对齐。
- **决策:APPROVE**(仅含去重,验证全绿)。

---

## A2. 第二轮已实施(逐个修复,合法行为不变)

> 分支 `fix/remediation-2026-06-17`,每项独立 commit,均经 `node --test` 与(涉及启动者)运行冒烟验证。测试由 24 项增至 **35 项**(含审查后续补强)。

| 编号       | 级别     | 修复                                                                                                                   | 文件                           | 行为保持证据                                                                                                      |
| ---------- | -------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| **SEC-3**  | CRITICAL | `tokenMatches` 从拼接 `\S+` 正则改为线性可达性扫描 `wildcardTokenMatch`,消除多通配符 ReDoS;顺带删死代码 `escapeRegExp` | `src/protocol.js`              | **差分测试 315 组**对照原正则逐一等价 + ReDoS 回归(原会回溯阻塞,新 8ms 返回);复杂度受 `MAX_TOKEN_LENGTH=256` 上界 |
| **SEC-2**  | CRITICAL | 8 个回执点统一用纯函数 `replyTargetMatchesToken(io.sockets.sockets, sToken, replyId)` 守卫,阻断跨 token 伪造回执       | `index.js` + `src/protocol.js` | 合法回执的 `replyId` 必与响应方同 token(请求侧已按同一 raw token 隔离);纯函数全分支单测                           |
| **SEC-11** | MEDIUM   | `fileExportPayloadBytes` 改为对 `payload`/`data` 全部字段**求和**(总转发字节),堵住大 `data` 旁路与拆分绕过             | `src/protocol.js`              | 单字段(payload 或 data)流程逐字节不变(既有 + data-only 测试);双字段大 data 被 `FILE_TOO_LARGE`/`SIZE_MISMATCH` 拦 |
| **Q-1**    | CRITICAL | SSL 证书无 `subjectAltName` 时回退主机 IP,避免 `.altNames` 解引用崩溃                                                  | `index.js`                     | 有 SAN 时分支行为不变;仅无 SAN(原必崩)改为回退                                                                    |
| **Q-2**    | HIGH     | `readConfig().then` 增加 `.catch`:致命启动错误打印并 `exit(1)`,替代裸 unhandled rejection                              | `index.js`                     | 仅错误路径;正常启动冒烟通过                                                                                       |
| **Q-3**    | HIGH     | SIGINT 的 `log().then` 增加 `.catch`,日志失败也能退出                                                                  | `index.js`                     | 仅关闭失败路径                                                                                                    |
| **Q-7**    | HIGH     | `getIPAddress` 无外部 IPv4 时回退 `127.0.0.1`,横幅不再 `undefined`                                                     | `src/config.js`                | 有 IP 时不变;新增「永不返回 undefined」契约测试                                                                   |
| **Q-9**    | 风格     | ES 模块中 `var` → `let`                                                                                                | `index.js`                     | 等价                                                                                                              |

### 各项 `/code-review` 结论

- **SEC-3**:差分等价证明合法 token 匹配完全一致,无鉴权绕过/误拒;无指数放大。**APPROVE**。
- **SEC-2**:回执隔离边界(`handshake.auth.token === sToken`)与房间/`CLIENT`/`webClients` 过滤一致;8 路径全覆盖;不误伤合法同 token。**APPROVE**。
- **SEC-11**:仅多字段(非法/攻击)载荷被拒,合法单字段不变。**APPROVE**。
- **Q-1/2/3/7/9**:均限于错误/边缘/等价改动,正常路径可观察行为不变。**APPROVE**。

### 推送前分支级双审查(`main...HEAD` 全量 diff)

- **security-reviewer**:**无 CRITICAL / 无 HIGH**。逐项确认无回归(SEC-3 差分 315 组等价、ReDoS 消除;SEC-2 八路径全覆盖、隔离用字面量严格相等;SEC-11 单字段不变、双字段拦截;Q-1/2/3/7/9 仅错误/边缘路径)。唯一 LOW(多 `*` 算子配置最坏 ~47ms)为算子可控、受 256 上界约束,无需处理。
- **typescript-reviewer**:核心逻辑全部「确认无问题」。据其建议已落地的改进:① 补 `tokenMatches` 不依赖参照的规范断言(防未来回归);② 删 `validateFileExportTask` 中恒真的 `!== undefined` 死守卫;③ 文件导出字段由「取最大值」改为「**求和**」(总转发字节更保守,合法单字段仍逐字节不变);④ whitespace 正则提为模块常量。一条 LOW(helper 源序在 `CLIENT` 声明之前)经评估仅为外观、在无测试的 `index.js` 上重排徒增风险,**不采纳**。测试由 33 增至 **35**。

---

## B. 安全发现(security-reviewer,含 git 取证与实测)

| ID     | 级别     | 位置                                                                                                            | 问题与攻击面                                                                                                                                                                                                                 |
| ------ | -------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SEC-1  | CRITICAL | `src/ssl.key` / `src/ssl.pem` + `rollup.config.js` + `Dockerfile`                                               | **真实 Let's Encrypt 私钥(`*.printjs.cn`)被提交进 git**;历史中至少存在两把不同私钥(commit `7b2f015` 一把、`099cd65` 换成当前一把)。rollup 无条件复制进 dist/out,Dockerfile 烤进每个 GHCR 镜像层。可用于冒充该域名做 TLS MITM |
| SEC-2  | CRITICAL | `index.js` 回执路径(success/error/`<event>`-success/-error/ipp\*Callback/ippPrinterConnected/file.export.v1.\*) | **跨 token 套接字劫持**:回执直接用客户端回传的 `options.replyId` 做 `socket.to(replyId).emit`,无同 token 校验。某 token 下的已认证客户端可向**其它 token** 的 web socket 注入伪造的成功/失败/打印机/文件导出事件             |
| SEC-3  | CRITICAL | `src/protocol.js`(`tokenMatches`)+ `index.js:116`(鉴权中间件)                                                   | **ReDoS 实测可利用**:当配置 token 含 ≥2 个 `*` 时,`\S+` 拼接产生灾难性回溯;实测 252 字符候选 token 使事件循环阻塞 >10s。鉴权中间件在每次连接时运行、无限流,未认证攻击者可洪泛连接致全服 DoS。(默认/单通配符 token 不受影响)  |
| SEC-4  | HIGH     | `src/config.js:22` / `src/init-config.js:3`                                                                     | 默认 token `vue-plugin-hiprint` 为公开值,`normalizeToken` 仅拦截 <6 字符,不拦默认值;接受默认即任意人可连                                                                                                                     |
| SEC-5  | HIGH     | `index.js:93-98`                                                                                                | `cors.origin: '*'`,任意网页可发起跨源 WebSocket;LAN/内网部署下恶意页面可在受害者浏览器内连服务、枚举打印机、静默打印                                                                                                         |
| SEC-6  | HIGH     | `src/ssl.pem` + `index.js`(过期检查)                                                                            | 证书 `notAfter: 2025-03-02`,已过期 15 个月且为第三方域名;代码仅 `console.warn` 不阻断启动                                                                                                                                    |
| SEC-7  | HIGH     | `index.js:114-122`                                                                                              | 鉴权无限流/退避/封禁,可无限暴力猜 token,并放大 SEC-3 的 ReDoS                                                                                                                                                                |
| SEC-8  | MEDIUM   | `index.js:216-225`(`clientInfo`)/`:228-234`(`printerList`)                                                      | 客户端数据未校验形状即 `Object.assign` 进 CLIENT 并广播给同 token web 端,存在超大字段、覆盖 `clientId`/`capabilities`、以及下游未净化渲染的 XSS 面                                                                           |
| SEC-9  | MEDIUM   | `index.js`(`CLIENT` 维护)                                                                                       | token 键永不删除;配合通配符 token,反复用不同候选值连接致 `CLIENT` Map 无界增长(同 [Q-6])                                                                                                                                     |
| SEC-10 | MEDIUM   | `index.js:131-163`(`serverInfo`)                                                                                | `allClients`/`allWebClients` 跨所有 token 统计后下发给每个连接,泄露其它租户连接拓扑;`totalmem`/`freemem` 亦外泄                                                                                                              |
| SEC-11 | MEDIUM   | `src/protocol.js:84-92` + `index.js`(转发)                                                                      | **文件导出双字段绕过**:`fileExportPayloadBytes` 优先看 `payload`,`data` 字段不被校验却随 `{...options}` 原样转发,可携带 50MB 的 `data` 绕过大小上限                                                                          |
| SEC-12 | LOW      | `index.js:105-111`                                                                                              | 启动时明文打印完整 token 到 stdout/日志                                                                                                                                                                                      |
| SEC-13 | LOW      | `index.js:165-213`(test 模式)                                                                                   | `?test=true` 连接过认证后持有 socket 5 秒,可慢连接 DoS;且仍收到全局拓扑 `serverInfo`                                                                                                                                         |

## C. 质量 / 正确性发现(typescript-reviewer + 作者)

| ID   | 级别       | 位置                              | 问题                                                                                                      |
| ---- | ---------- | --------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Q-1  | CRITICAL   | `index.js`(SSL 域名提取)          | 证书无 `subjectAltName` 时 `.find(...).altNames` 抛错,SSL 模式启动即崩溃                                  |
| Q-2  | HIGH       | `index.js`(`readConfig().then`)   | 顶层 Promise 无 `.catch`,`config.json` 缺失/损坏则静默不启动                                              |
| Q-3  | HIGH       | `index.js`(SIGINT)                | `log().then(exit)` 无 `.catch`,日志失败则进程不退出                                                       |
| Q-4  | HIGH       | `init.js`(setLang/setPort/...)    | `new Promise(r => inquirer.then(r))` 无 reject,prompt 失败则永挂(Promise 构造反模式)                      |
| Q-5  | HIGH       | `start.js`                        | 顶层 `inquirer.prompt().then` 无 `.catch`,取消则未处理且 `rl` 不关闭                                      |
| Q-6  | HIGH       | `index.js`(`CLIENT`)              | token 键永不删除致内存增长;10min 定时器对空 token 也广播(同 SEC-9)                                        |
| Q-7  | HIGH       | `src/config.js`(`getIPAddress`)   | 无外部 IPv4 时返回 `undefined` → 横幅 `http://undefined:port`                                             |
| Q-8  | HIGH(语义) | `src/protocol.js`(`tokenMatches`) | `*` 实现为 `\S+`(≥1 字符),与常见 glob「0+」不同,易致鉴权预期外失败                                        |
| Q-9  | HIGH(风格) | `index.js:63,65,87`               | ES 模块中用 `var`                                                                                         |
| Q-10 | MEDIUM     | `index.js` 多处 `log()`           | fire-and-forget,磁盘错误被吞                                                                              |
| Q-11 | MEDIUM     | `index.js`(`refreshPrinterList`)  | 硬编码 2s `setTimeout` 等刷新,慢客户端返回陈旧列表(注释已自认);重复调用产生重叠定时器                     |
| Q-12 | MEDIUM     | `scripts/createExe.js`            | `exec` 字符串拼接 shell 命令,路径含 `"`/元字符即破。建议 `spawn`+参数数组                                 |
| Q-13 | MEDIUM     | `scripts/fetchNode.js`            | 下载 `node.exe` 无校验和/签名验证                                                                         |
| Q-14 | MEDIUM     | `start.js`                        | 全硬编码中文 UI,与项目其余 i18n 不一致                                                                    |
| Q-15 | MEDIUM     | `index.js` + locales              | i18n key `%s client: %s result, taskId: %s` 未在 en/zh 定义;i18n 默认 `updateFiles` 可能运行时回写 locale |
| Q-16 | MEDIUM     | `src/config.js` / `src/log.js`    | `new Promise` 内包裹回调式 `fs.*`;Node≥24 可直接用 `fs/promises`+`await`                                  |
| Q-17 | LOW        | `index.js:18`                     | 依赖已弃用的 userland `punycode`,可用 WHATWG `URL` 主机名解析替代                                         |
| Q-18 | LOW        | `init-config.js` / `config.js`    | `DEFAULT_INIT_CONFIG` 与 `DEFAULT_CONFIG` 重复,手工同步                                                   |
| Q-19 | LOW        | `scripts/createExe.js`            | `temp7zFile` 声明后从不赋值,`finally` 分支死代码                                                          |
| Q-20 | LOW        | `src/config.js`                   | `readConfig()` 解析出共享可变单例引用而非快照                                                             |
| Q-21 | LOW        | `index.js`(`isFileExportEnabled`) | `capabilities` 由客户端自报,服务端不校验形状(同 SEC-8)                                                    |
| Q-22 | LOW        | `src/init-config.js`              | `buildInitConfig` 仅被测试引用,生产未用,与 `normalizeConfig` 逻辑重叠                                     |
| Q-23 | LOW        | `init.js` / `start.js`            | 创建 `readline` 接口仅用于 `rl.close()`,inquirer v14 自管终端,属冗余                                      |

## D. 为何未纳入本次简化(保持行为不变 + 风险控制)

- `index.js` **无单元测试**,对其改动只做可逐行论证等价的去重(S1/S2)。任何涉及错误处理/语义的修改(Q-1、Q-2、Q-8、SEC-\*)都会改变可观察行为或需新增测试,故剥离。
- 安全整改(SEC-1 密钥轮换、SEC-2 协议改造、SEC-3 重写匹配算法)必须独立评审与灰度,不混入「纯去重」。
- 死/冗余代码(Q-22/Q-23)虽可删,但受集成测试/单测约束,移除需连带改测试,留待一致性清理 PR。

---

## E. 文档与代码偏差(供 README 修订)

| README 处                                          | 实际代码                                                                      |
| -------------------------------------------------- | ----------------------------------------------------------------------------- |
| 默认 token 写作 `hiiprint`                         | `DEFAULT_CONFIG.token = 'vue-plugin-hiprint'`;仓库 `config.json` 为 `hiprint` |
| `node run ./dist/init`、`node ./dist/index`        | `package.json` scripts 为 `node ./init.js` / `node ./index.js`                |
| 未明确 `defaultPrinterOnly` 无默认打印机时回退全量 | `protocol.filterPrinters` 确有回退                                            |

## F. 建议的后续 PR 拆分(各自独立、可回滚,按优先级)

1. **【最高】安全-密钥**:吊销并轮换 `*.printjs.cn` 证书;`git filter-repo` 清除 `src/ssl.*` 历史;加入 `.gitignore`;rollup/Dockerfile 改运行时挂载(SEC-1/SEC-6)。**← 待用户:含不可逆的证书吊销与历史重写,本轮未动。**
2. **【最高】安全-鉴权算法**:~~`tokenMatches` 改 O(n·m) 非回溯扫描(SEC-3)~~ ✅ **A2 已完成**;鉴权加 IP 限流(SEC-7)仍待办。
3. **【高】安全-越权**:~~回执路径校验同 token(SEC-2)+ 回归测试~~ ✅ **A2 已完成**。
4. **【高】安全-准入**:拒绝默认 token 启动 + 自动生成随机 token(SEC-4);`cors.origin` 改白名单(SEC-5)。**← 改对外契约/默认行为,需用户确认后单独做。**
5. **【高】健壮性**:~~Q-1/Q-2/Q-3/Q-7~~ ✅ **A2 已完成**;Q-4/Q-5(`init.js`/`start.js` 的 Promise 反模式)仍待办。
6. **【中】内存/校验**:`CLIENT` token 清理(SEC-9/Q-6);`clientInfo` 字段白名单(SEC-8)仍待办;~~`file.export` 多字段校验(SEC-11)~~ ✅ **A2 已完成**。
7. **【中】信息泄露**:`serverInfo` 按 token 过滤、token 掩码、test 模式缩短超时(SEC-10/SEC-12/SEC-13)。
8. **【低】一致性清理**:Q-15 i18n 缺键、~~`var`→`let`(Q-9)~~ ✅、`readline` 冗余、默认配置去重、死代码、`fs/promises`。
9. **【低】文档**:按 E 区修订 README。

> 严重度汇总:CRITICAL ×4(SEC-1/2/3、Q-1)· HIGH ×10 · MEDIUM ×10 · LOW ×9。
> **本轮(A2)已闭合**:SEC-2、SEC-3、SEC-11、Q-1、Q-2、Q-3、Q-7、Q-9(8 项,含 3 个 CRITICAL/2 个其余 CRITICAL 级 Q-1)。
> **生产部署前仍须用户处置**:SEC-1(私钥,不可逆)、SEC-4/SEC-5(准入/CORS,改默认行为)、SEC-7(限流)。
