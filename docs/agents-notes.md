# AGENTS.md 的详细笔记（不放系统提示）

这些内容原本写在 `AGENTS.md`，但那个文件会被注入系统提示（实测每 1KB 中文约 +175 tok）。
挪到这里之后仍可检索，需要时按需读取；`AGENTS.md` 只保留铁律与指针。

---

## 阶段八约束（发布基础设施与 Windows 原生体验）

> 当前进度：v0.5.0 已打包、已打 annotated tag `v0.5.0`，未推送、未发 GitHub Release。
> 阶段八从第 1 步开始，**每步单独 commit，完成后停下汇报**（设计要点 3 行内 / 测试结果含命令与数字 / 未覆盖边界列点），不一次性写完六步。

1. **自动更新**：`electron-updater`，Main 主导；用户确认后下载；任务结束重启安装；**更新源固定**，不得在运行时切换。
2. **发布管线**：GitHub Actions 由 `v*` tag 触发；产出 NSIS + ZIP + `latest.yml` + SHA-256；支持 `workflow_dispatch` 预演。
3. **PowerShell 一等公民**：`pwsh` 7 优先，回退 Windows PowerShell 5.1；强制 UTF-8、正确处理多行与引号，统一 `-NoProfile -NonInteractive`；与受管进程生命周期衔接。
4. **Sub-Agent 验证护栏**：完成时检查测试证据；无证据标记 `verified: false`，UI 显示"未验证"徽章；默认不强制阻断。
5. **会话标题与搜索**：首条消息后台生成标题、手动优先、搜索、按日期分组。附带两项会话交互韧性：运行中消息队列（`Enter` 立即 steer / `Alt+Enter` 排队 + 重排）、会话加载 deadline + 单次重试。
6. **文档与测试**：README + ARCHITECTURE + 全量测试 + packaged smoke（含 Extension UI Bridge `confirm` 弹窗用例，验证 Host 不挂起、Renderer 能正常回传）。

---

## 当前 UI 状态与目录结构

界面已稳定在三栏架构（`components/Workbench.tsx`）：

- **左栏**：`components/SessionSidebar.tsx`（包含搜索、项目分组、历史列表、设置齿轮）。
- **中栏**：`components/ChatSurface.tsx`（包含 `Transcript` 消息渲染、`Composer` 输入框、`StatusBar` 底部状态）。
- **右栏**：`components/FilePanel.tsx`（包含 `FileExplorer` 文件树、`FileViewer` 多标签页）。
- **顶栏**：`components/TitleBar.tsx`（支持 Electron 窗口拖拽）。

> 注：旧的 `MessageView` 等组件已被替代，新代码请统一使用 `Transcript.tsx` 和 `Composer.tsx`。

## 外部参考与指令

- **MCP 工具**：如果 `.codegraph/` 存在，优先用 `codegraph_explore` 查代码，少用 `grep`。
- **Next.js 提示**：不要凭记忆写 Next.js 代码，版本有 breaking changes，必要时查 `node_modules/next/dist/docs/`。
- **对标项目**：DLYZZT/pi-desktop（功能密度高）与 Chasen-Liao/pi-agent-desktop（桌面交互细节扎实）。只读其设计意图，不复制代码；尤其不要照搬其 `app/api/` 的 REST 路由形态。

<!-- 本文件由人类维护，AI 修改代码前必须重新阅读本文件。 -->

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Trap: 从 git 钩子里跑的子进程会继承 `GIT_DIR`

`pre-commit` 钩子运行时，git 会给钩子进程设 `GIT_DIR` / `GIT_INDEX_FILE` / `GIT_WORK_TREE`，
指向**当前仓库**。任何「对一个别的仓库执行 git」的代码（临时测试库、用户工作区、
`scripts/session-checkpoint.mjs`）如果不剥掉这些变量，就会在错误的仓库里操作，报出误导性的错误：

```
fatal: Unable to create '<worktree>/.git/index.lock': No such file or directory
```

修法：spawn git 前统一剥掉这些变量 —— `lib/git-worktree.ts` 的 `gitEnv()`、
`scripts/session-checkpoint.mjs` 的 `scrubGitEnv()`。两处都已被同一条用例覆盖。
验证方式不是读代码，而是带着钩子环境跑一遍：

```bash
GIT_DIR=$PWD/.git GIT_INDEX_FILE=$PWD/.git/index \
  node --test --test-force-exit --test-concurrency=1 scripts/session-checkpoint.test.mjs
```


## 打包：app.asar 被改写的真凶

症状：打包出来的应用双击没反应，Electron 在 `main.js` 第一行之前就退出，不弹窗、不写
`logs/main.log`，只能从 `smoke-packaged-layout` 的 asar SHA256 校验看出「内容被改写」。

真凶是**端点加密**：本机端点保护会在写盘 10–20 秒后把大 `.png` 原地加密（加
`%TSD-Header-###%` 头、按 4096 字节对齐），而 asar 是「先 crawl/stat、后读内容」——
`build/icon.png` 在两者之间被加密，归档就整体错位（实测 2026-12-01 偏移 22204 字节、
2026-12-03 偏移 4480 字节）。

对策：
- `win.files` / `mac.files` 显式排除 `build/icon.png`（win 读 icon.ico、mac 读 icon.icns、
  只有 linux 要 png）；
- `packaged-asar-integrity` 额外校验图标魔数，哈希自洽的密文也要红；
- `scripts/lib/pack-lock.mjs` 给 `release/` 加互斥锁并清 unpacked 目录，所有打包入口
  统一经 `scripts/build-installer.mjs`；
- 别在 electron-builder 跑完前中断，也别并发往 `release/` 写。

## rpi ↔ pi 会话互通（v3 兼容层）

pi（TS SDK）写**v3** 会话 jsonl：头是 `{"type":"session","version":3,...}`，条目是
`{"type":"message"|"model_change"|...,"id","parentId","timestamp":"ISO","message":{...}}`。
rpi 写 **v4**：头 `{"kind":"header","version":4,"createdAt":ms}`，条目 `{"kind":"entry","lane":"main","seq":n,...}`，
每条 mutation（entry / fact / lane）都必须带 `seq`。

两边不能直接互读，所以在 **RPiForge（pi-rust 的本地 fork）** 里加了只读兼容层
`crates/rpi-cli/src/legacy_session.rs`，挂在 `session.rs::session_metadata_at`：

- 发现 v3 文件 → 转成兄弟文件 `<stem>.pi-compat.jsonl`（先写 .tmp 再改名），打开那份；
- **原文件一个字都不改**，pi 继续读自己那份；rpi 的新轮次追加到兼容文件里；
- 因此是「接着聊」而不是「同一份文件互相写」：两边的后续内容各写各的，不会自动合并。

实测必须的三条映射（少一条 v4 解码器就整份拒绝）：

1. 每条 mutation 都要 `seq`（entry / fact / lane 都算）；
2. `message.kind` 用 snake_case：`user` / `assistant` / `tool_result`（pi 写 `toolResult`）；
3. `stopReason` 要小写（pi 写 `toolUse`，v4 只认 `tooluse`）。

PiForge 侧入口：`rpi.create` 的 `resumePath`（contract → host → `/api/rpi/sessions` →
`ensureRpiSession`），发送时把当前会话的 pi 文件路径交出去（`use-session-commands.ts`）。
验证：`node tmp/probe-interop.mjs` 打开一份真实 v3 会话，`get_state` 返回
`messageCount: 274`、`get_messages` 首条 role 正确。

构建注意：本机 `CARGO_TARGET_DIR` 被全局指到 `…\cargo-target-decknote`，
`npm run build:rpi` 会显式传 `--target-dir`；手工 `cargo build` 出来的 exe 不在
`target/release` 下，别拷错。

### 反向回写：rpi 说的话 pi 也能读到

读兼容之外还有一半：rpi 追加到 `<stem>.pi-compat.jsonl` 的条目，会同步写一份 **pi v3**
到原始会话文件末尾（`crates/rpi-harness/src/session/jsonl/legacy_mirror.rs`，钩在
`append_encoded_bytes` —— 所有写入的唯一漏斗，批量写也在里面）。

只在 `kind:"entry"` 的行上工作；`record` / `lane` / `fact` 在 v3 里没有对应物，跳过。

两条必须遵守的规则（都踩过）：

1. **parentId 要重连**。v4 的链条里有 rpi 自己的条目 id，那些在 v3 文件里根本不存在，
   照抄就成了孤儿节点，pi 从叶子回溯会断。镜像时改成「上一条写出去的条目」，首个条目
   接文件里最后一条真实 id。
2. **枚举要还原 camelCase**：`tool_result` → `toolResult`，`stopreason` 小写 → pi 的写法。
   同时去掉 `kind`/`lane`/`seq` 这层 v4 外壳，`message.kind` 还原成 `role`。

实测（真跑一轮对话）：pi 的 v3 文件 359 → 361 行，新增 user「只回四个字：镜像测试完了」
与紧随其后的 assistant；用 pi 自己的加载器验证：

```
SessionManager.open(file) → entries 360 / context messages 355
上下文最后一条 user = "只回四个字：镜像测试完了"   // 包含 rpi 写入的句子
```

失败一律静默：镜像不是主链路，写不进去只丢镜像，绝不让会话写入失败。

## 分支生命周期：squash 合并之后别再往同一条分支堆提交

PR 被 squash 合并后，main 上多出来的是**一个新的压缩提交**，和分支上的原提交没有
祖先关系。分支再推，同一批文件就变成「双方都改过」—— 每次合并冲突同样几处，越拖越
难解（本仓库真实踩过：PR #85 合并后又堆了 94 个提交，再开 PR 直接 10 个文件冲突）。

规则：

- 一条分支的生命周期到它的 PR 被合并为止。之后从最新 main 开新分支
  （`git switch -c fix/xxx origin/main`），不要复用旧分支继续推。
- 已经复用的：先 `git fetch origin && git merge origin/main` 解一次，再推。
  解冲突前先确认方向 —— `git diff --numstat origin/main HEAD -- <文件>`：
  全是「新增、零删除」说明本分支是超集，冲突处取本分支即可；反过来要逐个看。
- 推之前跑 `npm run check:mergeable`（pre-push 钩子已自动跑）。它用
  `git merge-tree --write-tree` 算一棵合并树，不碰工作区、不留合并状态。
- 跳过：`git push --no-verify` 或 `SKIP_MERGEABLE_CHECK=1`。CI 的
  `.github/workflows/mergeable.yml` 在 PR 上跑同一脚本，冲突会变成一条红色检查项。
