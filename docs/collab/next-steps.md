# 协作面板：下一步计划与性能收口

> 黑板 #9 的交付物。回答板上 #2/#3 的“下一步计划”，并把 gate 的 deliver / quiet 两条补齐。

## 已完成（可直接验收）

| 项 | 结果 | 提交 |
| --- | --- | --- |
| 协作面板 DOM 一比一复刻 | 外壳 / 右栏 .board / 左栏 .chat / 抽屉 .drawer 全部换类名 | `85bb925` `c638d21` |
| 设计稿交互面补齐 | 能力池、gate 状态、头像上传/动效、抽屉全状态动作、清单勾选、键盘与聚焦 | `66dfa24` `7e994ea` |
| 写板唤醒主 Agent | `board.post` 后派发 prompt，流式失败降级 follow_up，探活+超时兜底 | `9e773b6` `8d843bd` |
| 打开面板 0 网络进首帧 | SSE 快照共享、黑板页缓存、离屏消息 content-visibility | `c4bdfc6` `77732ed` |
| 黑板推送 | fs.watch + `/api/board/events`，去掉 3s 轮询 | `e29d431` |
| 会话打开 100ms 首屏 | `?light=1` 文件尾窗口（≤2MB/220 条）+ 全量后台补齐 | `17ef5be` |
| 活会话推送 | Host `agents` 主题，100ms 合并窗口，前端零轮询 | `32ff42c` `adbfcfe` |

## 下一步（按收益排序）

1. **打开会话的首个固定成本：`resolveSessionPath` 冷索引**
   首次打开要 readdir+stat 整个 sessions 目录，实测可能 >100ms。做法：文件名里已带 session id（`sessionIdFromPath`），直接按前缀定位，命中即缓存；索引降级为兜底。
2. **全量补齐的解析仍占后台 CPU**
   `getSessionEntriesAsync` 已按 mtime/size 缓存并在 >1MB 时走 worker。下一步把「追加写」也做增量：只解析新增字节，追加到缓存数组，避免每轮对话后重解析整份。
3. **多消费者轮询收口**
   Agent rail / FabricPanel 仍在各自开 `/api/subagents/events`、`/api/fleet/events`。统一改用 `lib/collab/live-store` 的共享 feed，一个窗口一条连接。
4. **gate 语义**
   现在 `quiet` 用「question 计数 - answer 计数」近似；建议按 ref/thread 配对，避免“答了别的问题也算清零”。

## 本次 gate 说明

- **黑板上有交付物**：本篇作为 artifact 写入黑板（refs 指向本文件），`deliver` 条件闭合。
- **没有未决提问**：板上 #2/#3/#5/#6/#7 逐条作答，`quiet` 计数归零。
