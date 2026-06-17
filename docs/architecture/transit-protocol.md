# 中转协议与消息格式

> 逐事件以 `index.js` / `src/protocol.js` 实际实现为准。所有「转发」均为 Socket.IO 事件,无 HTTP REST 接口。

## 0. 总体规则

- **请求-回执模型**:发起方 emit 请求(带 `options.client` = 目标 electron 客户端 socketId)→ 服务端注入 `replyId = 发起方 socket.id` 后 `socket.to(client).emit(...)` → 目标处理后 emit 回执(带 `replyId`)→ 服务端 `socket.to(replyId).emit(...)` 投回发起方。
- **同 token 校验**:请求转发前校验 `CLIENT.get(token)[options.client]` 存在(即目标属于同一 token)。**回执转发不校验 `replyId` 归属**(见 [findings SEC-2](./findings-and-review.md))。
- `socket.to(id)` 利用「每个 socket 自动加入以自身 id 命名的房间」实现点对点投递。

## 1. 连接时服务端主动下发

| 事件          | 接收方        | Payload                         |
| ------------- | ------------- | ------------------------------- |
| `serverInfo`  | 所有连接      | 见下                            |
| `clients`     | 仅 web 客户端 | `CLIENT.get(token)` 整个对象    |
| `printerList` | 仅 web 客户端 | `collectPrinterList()` 聚合数组 |

### `serverInfo`

```jsonc
{
  "version": "1.0.1", // packageJson.version
  "currentClients": 1, // 当前 token 下 electron 客户端数(已登记)
  "allClients": 1, // 全服 electron 客户端数(query.client=electron-hiprint)
  "webClients": 1, // 当前 token 下 web 连接数
  "allWebClients": 1, // 全服 web 连接数
  "totalmem": 2147483648, // os.totalmem()
  "freemem": 1073741824, // os.freemem()
}
```

### `clients`(对象,key=electron 客户端 socketId)

```jsonc
{
  "<socketId>": {
    "clientId": "<socketId>",
    // 以下由 electron 客户端 clientInfo 上报,服务端不校验形状
    "arch": "x64",
    "platform": "win32",
    "ip": "...",
    "mac": "...",
    "machineId": "...",
    "version": "1.0.x",
    "capabilities": { "fileExport": { "enabled": true } }, // 可选,自报
    "printerList": [
      /* 见下 */
    ],
  },
}
```

### `printerList`(数组,聚合所有同 token 客户端的打印机)

每个元素 = 打印机字段 + `server`(该客户端记录的浅拷贝,`clientId` 注入、`printerList` 置空)。受 `defaultPrinterOnly` 影响:为 `true` 时仅暴露 `isDefault===true` 的打印机;若某客户端无默认打印机则**回退该客户端全量列表**(`protocol.filterPrinters`)。

```jsonc
[
  {
    "name": "Microsoft Print to PDF", "displayName": "...", "isDefault": true,
    "status": 0, "options": { /* printer-* */ },
    "server": { "clientId": "<socketId>", "arch": "x64", "printerList": undefined, ... }
  }
]
```

## 2. 打印族(request → reply)

请求事件:`news`、`printByFragments`、`render-jpeg`、`render-pdf`、`render-print`。

| 方向           | 事件              | 行为                                                                                                               |
| -------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------ |
| 发起→服务      | `<event>`         | 校验 `options.client`;转发 `to(client).emit('<event>', {...options, replyId})` 并记日志                            |
| 错误回发起     | `error`           | 无 client:`{msg:'Client must be specified.', templateId}`;client 不存在:`{msg:'Client is not exist.', templateId}` |
| 目标→服务→发起 | `<event>-success` | 需 `options.replyId`;`to(replyId).emit('<event>-success', options)`                                                |
| 目标→服务→发起 | `<event>-error`   | 同上,事件名 `-error`                                                                                               |

## 3. IPP 族

| 方向           | 事件                  | 行为                                                                                           |
| -------------- | --------------------- | ---------------------------------------------------------------------------------------------- |
| 发起→服务      | `ippPrint`            | 校验 client → `to(client).emit('ippPrint', {...options, replyId})`;错误 `{msg}`(无 templateId) |
| 发起→服务      | `ippRequest`          | 同上,事件名 `ippRequest`                                                                       |
| 目标→服务→发起 | `ippPrinterConnected` | 需 `replyId` 且 `printer`;`to(replyId).emit('ippPrinterConnected', options.printer)`           |
| 目标→服务→发起 | `ippPrinterCallback`  | 需 `replyId`;`to(replyId).emit('ippPrinterCallback', options, res)`                            |
| 目标→服务→发起 | `ippRequestCallback`  | 需 `replyId`;`to(replyId).emit('ippRequestCallback', options, res)`                            |

> `ippPrint`/`ippRequest` 自 v1.0.1 起复用内部 `relayToTargetClient()`(本次简化),行为与原内联实现逐字段等价。

## 4. 文件导出 `file.export.v1`

请求 `options` 必填:`client`(目标 socketId)、`taskId`(回执关联)、`fileName`、`mode`(当前 `binary`)、`payload`(base64,或字段 `data`)、`size`(解码后字节数)。

**服务端校验顺序**(任一失败即 emit `file.export.v1.error` 给发起方,不转发):

| 条件                      | code                          | message                                                |
| ------------------------- | ----------------------------- | ------------------------------------------------------ |
| 无 `client`               | `CLIENT_REQUIRED`             | Client must be specified.                              |
| 目标不存在                | `CLIENT_NOT_FOUND`            | Client is not exist.                                   |
| 目标未启用导出能力        | `CLIENT_FILE_EXPORT_DISABLED` | Client file export capability is disabled.             |
| payload 非合法 base64     | `INVALID_PAYLOAD`             | File export payload must be valid base64.              |
| 缺 payload 或 size        | `INVALID_PAYLOAD`             | File export payload and size are required.             |
| 声明或实际 > 50MB         | `FILE_TOO_LARGE`              | File export task is too large.                         |
| 声明 size ≠ 实际解码 size | `FILE_SIZE_MISMATCH`          | Declared file export size does not match payload size. |

能力门槛:目标客户端记录须满足 `capabilities.fileExport.enabled === true`(由 electron 客户端经 `clientInfo` 自报)。

校验通过 → `to(client).emit('file.export.v1', {...options, replyId})`。

**回执族**(目标→服务→发起,均 `to(replyId).emit(event, options)`):`file.export.v1.progress`(可多次)、`file.export.v1.success`、`file.export.v1.error`。

`size`/`payload` 校验细节(`protocol.validateFileExportTask`):base64 长度按 `floor(len*3/4) - padding` 估算解码字节;`size` 必须是 `Number.isFinite` 且 `>=0`;上限常量 `MAX_FILE_EXPORT_BYTES = 50*1024*1024`。

## 5. 通用回执

| 事件      | 行为                                                |
| --------- | --------------------------------------------------- |
| `success` | 需 `replyId`;`to(replyId).emit('success', options)` |
| `error`   | 需 `replyId`;`to(replyId).emit('error', options)`   |

> 历史兼容:`vue-plugin-hiprint` ≤0.0.57 监听拼写错误的 `successs`,0.0.58 修复(详见仓库 README)。

## 6. 管理与查询事件

| 事件                         | 行为                                                                                                                    |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `clientInfo`(electron→服务)  | 合并进 `CLIENT.get(token)[socketId]`(注入 `clientId`),向 `${token}_web-client` 广播 `clients`                           |
| `printerList`(electron→服务) | 存入该客户端记录的 `printerList`,**不主动广播**                                                                         |
| `getClients`(→服务)          | 回发 `clients`(当前 token 的 CLIENT 对象)给调用方                                                                       |
| `refreshPrinterList`(→服务)  | 向 `${token}_electron-hiprint` 广播 `refreshPrinterList`;**2 秒后** 用 `collectPrinterList` 回发 `printerList` 给调用方 |
| `address`(→服务)             | 回发字符串提示:不支持,应使用 `getClients`                                                                               |

定时:服务端每 **10 分钟** 向所有 token 的 `${token}_electron-hiprint` 广播 `refreshPrinterList`。

## 7. 鉴权 token 通配符语义(`tokenMatches`)

- 配置 token `hiprint` → 仅精确匹配 `hiprint`。
- 配置 token `hiprint*` → 匹配 `hiprint` 后跟**一个或多个非空白字符**(`\S+`),如 `hiprint-office`;**不**匹配 `hiprint`(零字符)或含空格者。
- 正则元字符在配置 token 中按字面处理(先 `escapeRegExp`)。
- 拒绝:空 token、长度 > 256、含空白的候选 token。

> ⚠️ `*` 的实现是「至少一个字符」,与常见 glob「零或多个」不同(见 [findings Q-8](./findings-and-review.md))。
> ⚠️ 配置 token 含 **≥2 个 `*`** 时,匹配用的 `\S+` 正则存在灾难性回溯(ReDoS),实测可阻塞事件循环(见 [findings SEC-3](./findings-and-review.md))。默认/单通配符 token 不受影响。
