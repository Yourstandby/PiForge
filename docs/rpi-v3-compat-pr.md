# rpi 的 pi v3 兼容层：PR 材料

目标仓库：`Yourstandby/RPiForge`（pi-rust fork）。**分两个 PR 提**，不要把读和写混在一起。

## PR 1（低风险，建议先提）：读兼容

**一句话**：`--session <pi 的 v3 会话文件>` 不再报 `No session found`，而是在原文件旁边
转出一份 `<stem>.pi-compat.jsonl`（v4）后打开，原文件不动。

改动面：

- 新增 `crates/rpi-cli/src/legacy_session.rs`（~330 行，含 3 个单测）：
  v3 头识别、逐条转换、ISO↔ms、`ensure_v4_companion`（写 .tmp 再 rename）。
- `crates/rpi-cli/src/lib.rs`：`pub mod legacy_session;`。
- `crates/rpi-cli/src/session.rs::session_metadata_at`：header 解析失败时识别 v3 → 转换 → 递归读兼容文件。

必守的三条映射（少一条 v4 解码器整份拒）：

| v3 | v4 | 备注 |
| --- | --- | --- |
| `{"type":"session","version":3,...}` | `{"kind":"header","version":4,...,"createdAt":ms}` | `timestamp` ISO → ms |
| 条目无 `seq` | 每条 mutation 都要 `seq` | entry / fact / lane 都算 |
| `message.role: "toolResult"` | `message.kind: "tool_result"` | snake_case |
| `stopReason: "toolUse"` | `stopReason: "tooluse"` | 小写 |

验证：真会话（816KB / 232 条消息）打开后 `get_state` 返回 `messageCount: 274`，
`get_messages` 首条 role 正确；不设 `PI_RPI_BINARY` 的端到端冒烟仍绿。

审阅者可能问的问题，先准备答案：

- *为什么不在打开时原地迁移？* → 因为同一份文件 pi 还在用；原地改成 v4 等于让 pi 读不了。
- *为什么文件系统副作用放在 `session_metadata_at`？* → 它同时服务 peek 与 restore，两处必须看到
  同一个会话；如果维护者不喜欢，改成显式 `--import-pi-session` 也可以，转换函数不用动。

## PR 2（需要讨论，可能被要求改设计）：反向回写

**一句话**：rpi 追加到兼容文件的条目，同步以 v3 写回 pi 的原始会话，pi 能接着读 rpi 说的话。

改动面：

- 新增 `crates/rpi-harness/src/session/jsonl/legacy_mirror.rs`（~200 行 + 4 个单测）。
- `jsonl/mod.rs`：导出模块。
- `jsonl/storage.rs::append_encoded_bytes`：写入漏斗里加一次 best-effort 镜像。

两条踩过的坑（PR 描述里要写清楚，否则 reviewer 会当成脏数据）：

1. `parentId` 必须重连到「上一条写出去的条目」——v4 链条里的 rpi 内部 id 在 v3 里不存在，
   照抄会产生孤儿节点；
2. 枚举还原 camelCase（`toolResult`/`toolUse`），并去掉 `kind`/`lane`/`seq` 外壳。

验证：真跑一轮对话后 pi 的加载器读到 360 条 entries / 355 条上下文消息，最后一条 user 就是
rpi 写进去的那句。

预期争议点，准备好两个退路：

- **隐式双写**：reviewer 大概率希望改成「迁移一次」或「显式命令 + 开关」；
- **并发**：现在假设同一会话只有一侧在写。若要支持两侧同时开，需要 per-session 文件锁 +
  幂等（reopen 后重放会重复写）。

## 提交拆分

```
feat(rpi): 读 pi 的 v3 会话（<stem>.pi-compat.jsonl 兼容层）
test(rpi): legacy_session 的转换用例
feat(rpi): 把 rpi 的条目回写成 pi 的 v3（best-effort 镜像）
test(rpi): legacy_mirror 的重连与跳过用例
docs(rpi): .pi-compat.jsonl 约定与三条硬映射
```
