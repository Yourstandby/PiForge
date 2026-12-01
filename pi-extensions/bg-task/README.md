# pi-extension-bg-task

Pi 扩展：让 agent 在**后台**派活（构建 / 测试 / 扫描 / 批处理），完成后把结果以**一行 + 指针**注入对话。

- 不阻塞对话：派活立即返回，你可以继续聊，结果到了再插一句
- 省 token：成功 ≈18 token（一行）；只有失败才附尾部 20 行（≈300 token）
- 安全并发：只读任务 4 路并行；写文件任务进独立 git worktree，成功后串行合并
- 不碰 Pi 核心：只用 `pi.registerTool` / `pi.registerCommand` / `pi.on` / `pi.sendUserMessage`，升级 Pi 不受影响

## 安装

Pi 会自动扫描两个目录（\`dist/core/extensions/loader.js:704-707\`）：
全局 \`<agentDir>/extensions/\`（即 \`~/.pi/agent/extensions/\`）与项目内 \`<cwd>/.pi/extensions/\`。

\`\`\`bash
# 方式一：本地目录（开发用，改完立即生效）
git clone <this repo> ~/.pi/agent/extensions/bg-task
# Windows 也可做目录联接：
#   mklink /J "%USERPROFILE%\.pi\agent\extensions\bg-task" "D:\path\to\bg-task"

# 方式二：发布到 npm 后一行安装（走 pi 官方包管理器）
npm publish                                  # 包名 pi-extension-bg-task
pi install npm:pi-extension-bg-task           # 写入 settings 的 packages
pi list                                      # 确认已挂载
\`\`\`

已在本机验证：\`~/.pi/agent/extensions/bg-task\` 已挂载，\`npm pack\` 产物 8.8 kB（4 个文件）。

启动后 \`session_start\` 会提示 \`bg-task ready: .pi-tasks/\`，并自动把 \`.pi-tasks/\` 写进项目 \`.gitignore\`。

## 用法

Agent 侧（工具）：

```
bg_task{ cmd: "cargo build --release", mode: "ro", timeout_s: 120 }
bg_status{ id: "3" }          # 看尾部输出；不带 id 则列出全部
```

人工侧（命令）：

```
/task run cargo test          # 默认 rw：走 worktree
/task list
/task cancel 3
```

## 回流格式（token 预算）

```
[bg #3] done exit=0 4.20s -> .pi-tasks/3.log
```

```
[bg #3] FAILED exit=101 after 12.30s -> .pi-tasks/3.log (合并冲突: src/a.rs)
<最后 20 行>
```

- `done` → `followUp`（排队，不打断）
- `failed` → `followUp` + 尾部
- 需要拍板（worktree 合并冲突等）→ `steer`（立刻打断）

## 行为参数

| 项 | 默认 |
|---|---|
| 并发 | `ro` 4 路同 checkout；`rw` 1 路（worktree） |
| 重试 | `ro` 1 次；`rw` 0 次 |
| 超时 | 命令 120s / 扫描 300s / LLM 90s（可覆盖） |
| 日志 | `.pi-tasks/<id>.log`，超 2MB 只留尾部 1MB |
| 清理 | `session_start` 清 >7 天或 >200 个任务文件；`session_end` 取消在跑的 |

## 自测

```bash
npm run typecheck
npm run selftest     # 7 个用例：成功/失败+重试/超时杀树/并行/并发上限/落盘/cancel
```

## 已知限制

- `rw` 任务需要目标目录在 git 仓库内（worktree 依赖）
- 合并冲突不自动解决，会 `steer` 问人
- 扩展 API 是公开契约但会演进；本包按 `@earendil-works/pi-coding-agent@1.7.0` 编写
- 只读任务若偷偷写文件（如 `cargo build` 的 `target/`），会与其它任务共享写出，注意区分
