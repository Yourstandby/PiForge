# AG-UI 对齐的回合流（对外协议）

给第三方客户端（脚本、别的编辑器、另一个 PiForge）接 PiForge 用的最小对外契约。
形状的唯一来源是 `contract/agent-events.schema.json`，TS 类型由
`npm run gen:agent-events` 生成到 `contract/agent-events.generated.ts`。

## 端点

```
GET /api/agent/<sessionId>/events[?fromSeq=<n>]
Accept: text/event-stream
```

只在 **web 模式**下可达（`npm run dev` / `npm start`，默认端口 30141）。
桌面端（Electron）不监听 HTTP：渲染进程走 host 的命名管道 / Unix socket，
所以外部进程在桌面端连不进来 —— 这是有意的，见 `contract/protocol.ts`。

鉴权现状：只有 middleware 的 Origin 检查（挡浏览器跨源 / DNS rebinding），
**没有 token**。也就是说本机任意进程都能读会话事件流。别把这个端口暴露到非回环地址。

## 桌面端：CLI（不开端口）

桌面端（Electron）**没有 HTTP 端点**，也永远不新开监听端口。外部客户端的入口是
`scripts/agui-tail.mjs`，走的是同一条命名管道 / Unix socket：

```bash
npm run agui:tail -- --session <sessionId> [--fromSeq <n>]
```

stdout 是 NDJSON，一行一个协议事件（`run.started`、`text.delta`、`interrupt`…）。
非 JS 的客户端开子进程读它的 stdout 即可。

它怎么找到 host：宿主启动时把 endpoint 与 launch token 写到
`~/.piforge/host-<pid>.json`（目录 0700 / 文件 0600，与管道同用户边界；多实例各写各的，
CLI 挑 pid 还活着且 `startedAt` 最新的那个，pid 已死的残留文件顺手清掉）。
`PIFORGE_DISCOVERY_DIR` 可以把这份目录指到别处。

## 帧

```
data: {"type":"connected","sessionId":"..."}

id: 12
data: {...}                 ← pi 的原始事件（老客户端读的就是这条）

event: agui
data: [{...},{...}]         ← 本协议的事件，一次可能多条
```

默认 `message` 帧是 pi 的原始事件，形状随 pi 版本变，不承诺兼容。
带 `event: agui` 的帧才是下面这份契约。心跳是 30s 一次的 SSE 注释行（`:`）。

`?fromSeq=<n>` 从指定位点续传；不给就从 host 的投递水位之后开始。

## 事件

| type | 关键字段 | 什么时候来 |
| --- | --- | --- |
| `run.started` | runId, sessionId | `agent_start` |
| `run.finished` | runId, reason(`completed`/`cancelled`) | `agent_end` |
| `run.error` | message, code? | `agent_error` |
| `text.delta` | messageId, delta | 助手文本增长（pi 给累计内容，差量在 host 算） |
| `thinking.delta` | messageId, delta | 思考文本增长 |
| `tool.start` | toolCallId, toolName, args | `tool_execution_start` |
| `tool.result` | toolCallId, ok, output?/error? | `tool_execution_end` |
| `interrupt` | id, kind(`approval`/`question`/`artifact`), payload | 扩展对话框弹出（含审批确认） |
| `resume` | id, decision(`approve`/`reject`), note? | 对话框被答复 / 取消 |

`interrupt` 与 `resume` 用同一个 `id`（对话框 id）。超时、中止、会话销毁只发
`interrupt` 不发 `resume`：没答复就是没答复。host 重启后未答复的 `id` 一并失效。

`state.snapshot` / `state.delta` 在契约里留了位，但还没有生产方 —— 现在的状态同步
（黑板、fleet）本来就是「变了推全量快照」，在回环上够用，patch 化没有收益。

## 客户端示例

```js
const source = new EventSource("/api/agent/<sessionId>/events");
source.addEventListener("agui", (message) => {
  for (const event of JSON.parse(message.data)) console.log(event.type, event);
});
```

```bash
curl -N http://127.0.0.1:30141/api/agent/<sessionId>/events
```

界面侧的可视化参照：`/agui?session=<sessionId>`（`app/agui/page.tsx`）。
