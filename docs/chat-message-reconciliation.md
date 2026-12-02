# 用户消息回显对账（一条消息只能有一个气泡）

## 现象与判据

转录里出现两条一模一样的「你」，**时间戳相同、内容是同一句话（含同一张图）**。
先看落盘会话（`~/.pi/agent/sessions/<项目>/<会话>.jsonl`）：如果里面只有一条 user 消息，
那就不是"发了两遍"，而是界面把**回显**当成了新消息追加。二者修法完全不同，别混。

## 时序

1. 前端先画乐观气泡（带 `clientMessageId`），同时登记到待对账队列；
2. Host 收到 `prompt`/`steer`，记下 `clientMessageId`（`lib/pending-user-echo.ts`）；
3. pi 落盘后推 `message_end(role=user)` —— 这是**回显**，不是新消息；
4. Host 用队列里的 id 给回显打标；前端按 id 原地替换那条气泡。

## 三层凭据（缺一不可）

| 层 | 凭据 | 失效场景 |
| --- | --- | --- |
| 1 | 回显事件上的 `clientMessageId`（Host 打） | 老 Host、条目被 TTL 清掉 |
| 2 | 待对账队列的文本匹配（去掉 pi 的图片坐标说明） | 队列被清空 |
| 3 | 同文本 + 时间相邻 + 中间无 assistant/toolResult | 超过对账窗口（默认 5 分钟） |

三层都落空才追加。`planCanonicalUserMessage()` 是唯一入口。

## 踩过的坑（回归点）

- **会话重载 / 会话 reset 里清空待对账队列**：新会话首发消息必然会触发一次重载和一次
  session id 重置换，凭据在回显到达前就没了 —— 这就是 0.12.x 里"两条「你」"的根因。
  现在只按 TTL 剪枝，不清空。
- **只靠文本匹配**：pi 落盘会给带图消息追加坐标说明，且重载会把 id 洗掉。
- **兜底只看最后一条消息**：重载后消息顺序一变就失效，所以第 3 层允许跨过 custom 块。

## 护栏

- `lib/pending-user-echo.test.ts`：队列 TTL、id 优先、坐标说明、FIFO 认领。
- `hooks/agent-session/user-message-reconciliation.test.ts`：重载洗掉 id 后回显仍是一条、
  重连重放幂等、跨轮重复文本必须新增。
- `agent-host/rpc-manager.test.ts`：Host 给回显打 id，且只认领一次。
- `hooks/useAgentSession.test.ts`：源码扫描断言（重载只剪枝不清空、回显走 planner）。
