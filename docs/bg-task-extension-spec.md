# 后台任务扩展 · 实现规格（grill-me 结论）

> 由 Q1–Q7 决议汇总。载体是**一个 Pi 扩展文件**，不碰 `agent-host`、不碰 SDK、不碰前端。

## 0. 决议清单

| # | 决议 |
|---|---|
| Q1/Q2 | 用 Pi 扩展做，零 core 改动；回流分级：`done` → `followUp`，`failed/需决策` → `steer` |
| Q3 | 分层派活：默认外部进程（0 token），需推理才升级 LLM 子 agent（90s 预算、最多 1 次） |
| Q4 | 回流 = 一行 + 指针：成功 ≈18 token；失败附尾部 20 行（≈300 token） |
| Q5 | 只读任务同 checkout 并行 ≤4；写任务走 worktree，串行合并 |
| Q6 | `ro` 重试 1 次；`rw` 0 重试；超时 120s/300s/90s；超时杀进程树；只保留输出尾部 |
| Q7 | 落盘 `.pi-tasks/`、入口 `bg_task` 工具 + `/task` 命令、可见性只用 plan 卡片 + followUp |

## 1. 载体与依赖

- 安装位置：`<agentDir>/extensions/bg-task/`（PiForge 从 `agentDir/extensions` 加载，见 `lib/extensions-config.ts:26`）
- 文件：`index.ts`（单文件，约 300–400 行 TS）
- 只用公开 API（已核实存在于 `@earendil-works/pi-coding-agent@1.7.0`）：
  - `pi.registerTool()` — 派活入口
  - `pi.registerCommand("task")` — 手动补一条
  - `pi.sendUserMessage(text, { deliverAs: "followUp" | "steer" })` — 回流
  - `pi.on("session_start" | "session_end")` — 清理僵尸任务
  - `pi.events` — 可选，做任务列表广播
- 禁止：import SDK 的 `dist/*` 内部路径（升级会断）

## 2. 任务声明 schema

```json
{
  "id": "3",
  "mode": "ro | rw",
  "cmd": "cargo build --release",
  "cwd": "D:/Pi/PiForge/collab-fabric",
  "timeout_s": 120,
  "tail_lines": 20,
  "retries": 0,
  "label": "build-collab-fabric"
}
```

- `mode` 必填：`ro` 才允许并行，缺省按 `rw` 处理（安全侧默认）
- `timeout_s` 缺省：命令类 120 / 扫描批量 300 / LLM 子 agent 90
- `retries` 缺省：`ro`=1，`rw`=0

## 3. 执行

1. spawn 子进程（`detached`，独立进程组，便于整树 kill）
2. stdout/stderr 合并重定向到 `.pi-tasks/<id>.log`，内存里只保留尾部 `tail_lines`
3. 结束（exit / timeout / cancel）→ 计算 `{exit, ms}` → 写 `.pi-tasks/<id>.meta.json`
4. 注入回流消息（见 §4）
5. 超时/取消：Windows `taskkill /T /F /PID`，Linux `kill(-pgid)`

## 4. 回流文案（token 预算硬约束）

成功（≈18 token）：
```
[bg #3] done exit=0 4.2s -> .pi-tasks/3.log
```
失败（≈300 token，仅失败时）：
```
[bg #3] FAILED exit=101 after 12.3s -> .pi-tasks/3.log
<最后 20 行 stderr/stdout>
```
需要我拍板（rare）：`[bg #3] NEEDS-DECISION: <一行原因>` + `steer`

约束：注入消息**不得**包含完整输出、不得复述任务命令全文（`label` ≤24 字符）；
我拿到 `done` 后不主动复述内容。

## 5. 并发与隔离

| 类型 | 并发 | 落点 | 合并 |
|---|---|---|---|
| `ro`（build/test/scan/grep/bench/跨机 fabric 调用） | ≤4 同 checkout | 主工作树 | 无需 |
| `rw`（改文件） | 1 个在跑 | `git worktree add` 独立树 | 串行 merge 回主树，冲突则放弃并注入 `NEEDS-DECISION` |

排到上限时进队列（FIFO），不丢任务；队列状态进 plan 卡片。

## 6. 落盘与清理

- 目录：`<cwd>/.pi-tasks/`（加入 `.gitignore`）
- 保留：最多 200 个文件 / 7 天，`session_start` 时清理
- `--tail` 之外不保留全量输出，日志文件上限 2MB（超出截断并记 `[truncated]`）

## 7. 验收用例

1. **成功路径**：`cargo --version` → 注入一行；`.pi-tasks/1.log` 存在；token 计数 ≈18
2. **失败路径**：`cargo build --release` 故意错一个字符 → 注入尾部 20 行，exit=101
3. **超时杀树**：`cmd = "powershell -c \"Start-Sleep 60\""`，`timeout_s=2` → 2s 返回，且 `Get-Process` 无残留子进程
4. **并行**：4 个 `ro` 各 2s → 总墙钟 ≈2–3s 而非 8s
5. **写隔离**：`rw` 改文件 → 主树未变；合并后主树有该改动；同时跑第二个 `rw` 会排队

## 8. 风险与待实测

1. **PiForge 是否真的加载 `agentDir/extensions`**：需先放一个 hello 扩展验证被识别（10 分钟）
2. `sendUserMessage` 在 streaming 时会 **throw**（示例里明写），必须一律带 `deliverAs`
3. 扩展 API 是公开契约但会演进：`package.json` 钉 `1.7.0`，升级时只看 `pi.*` 命名空间是否有 breaking change
4. worktree 合并冲突自动放弃（不自动解决），避免把主树搞脏
5. LLM 子 agent 分支依赖 `agent-host/subagents.ts` 的既有 4–5s 延迟；不在本期优化范围（审计里 usage 不可观测的问题也留待后续）

## 9. 交付物（若批准实施）

- `<agentDir>/extensions/bg-task/index.ts`（唯一新增代码）
- `.gitignore` 增加 `.pi-tasks/`
- `docs/bg-task-extension.md`（用法 + 本文档验收用例）
