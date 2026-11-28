# PiForge - Development Notes

PiForge 是 Pi Coding Agent 的 Windows 桌面端，对标
[DLYZZT/pi-desktop](https://github.com/DLYZZT/pi-desktop) 与
[Chasen-Liao/pi-agent-desktop](https://github.com/Chasen-Liao/pi-agent-desktop)（MIT）。
**学设计、重实现，不搬运代码**（上游为 Apache-2.0/MIT，与本项目许可证不同）。

## 🚨 最高优先级：架构与 UI 铁律

每次修改代码前，必须熟读并严格遵守以下规则：

### 1. 架构铁律
- **拒绝过度封装**：直接复用官方 `@earendil-works/pi-coding-agent`，不要在 Electron 中间加额外的网络层或代理。
- **性能优化**：流式渲染、增量加载历史会话（首屏 20 轮）、工具输出大段文本需懒加载（Lazy Render）。
- **批处理**：引导模型合并工具调用，减少往返。
- **Agent Host 隔离（v0.4.0）**：Pi SDK / AgentSession / 工具执行 / 受管进程 / LTM 只允许运行在 `agent-host/`。Next 侧禁止直接导入会话 API、禁止 spawn 受管进程、禁止直接读写 LTM 数据库。
- **文件授权铁律**：Next 的 `/api/files`、file-index、git、statusline、processes 必须先调用 Host `files.authorize`；Next 不维护 allowed-roots。
- **零内部端口**：Host 与 Next 只走命名管道 / Unix Socket，不新增 localhost TCP 服务。
- **Extension UI Bridge**：Extension 的 `confirm` / `select` / `input` / `editor` / `notify` 由 Host 端分配 UUID + Deferred Promise 管理，Renderer 通过 preload bridge 回传结果。**禁止在 Next 侧维护 pending 队列**，禁止为此新增 HTTP 路由。

### 2. UI 铁律（改前端前必看）
- **左栏（SessionSidebar）**：宽度固定 `260px`，背景 `#F5F5F7`。禁止内嵌文件树或重复按钮。
- **会话列表**：单行截断（`truncate`），字号 `13px`，颜色 `#374151`。选中项为浅蓝底（`#E8EFFB`）+ 蓝字（`#2563EB`）。
- **项目标题**：加粗，`12px`，`#6B7280`，与子项有明显缩进。
- **全局主题**：浅色霜蓝主题（默认），主区背景 `#FCFCFA`，卡片/输入框纯白带柔和阴影。
- **夜晚模式**：常规设置里的「夜晚模式」（跟随系统 / 浅色 / 深色），`lib/theme.ts` 写
  `<html data-theme>`，令牌在 `app/globals.css` 的 `:root[data-theme="dark"]`。
  历史组件的浅色字面量由同文件末尾的映射表兜底；**新组件一律用令牌，禁止再写深色样式或新字面量**。

### 3. AI 行为准则（防暴走）
- **拒绝过度思考**：不要长篇大论写规划报告，直接看代码、写代码。
- **禁止乱删文件**：清理死代码前必须确认无引用，禁止破坏核心业务逻辑。
- **验证闭环（分档，别每次全量）**：
  - **改到类型 / 公共接口 / 新增文件** → 全量 `NODE_OPTIONS=--max-old-space-size=6144 npx tsc --noEmit`（默认堆会 OOM）；
  - **日常改动** → 只 lint 改过的文件：`npx eslint <paths>`；纯文案 / 纯样式可跳；
  - **单测** → 只跑与改动相关的文件（如 `node --test agent-host/intervention.test.ts`）；
  - **提交前** → 全量 `npm run lint` + `npx tsc --noEmit`；全量 `npm test` 留给发版 / 大改。
  - **bash 分档超时（每次调用都显式传 `timeout`）**：读 / 查 / `rg` / `ls` 20–30s，单测 60–120s，
    `tsc` / 全量 lint / `build` / `dist` 300–600s。**不传 `timeout` 就没有任何兜底**，
    命令不返回就一直挂着；宁可快速失败再重跑，也不要静默等满 3 分钟。
  - **会起服务或等输入的命令不许串进 bash 链**：`npm run dev`、`smoke:*`、`measure:*`、任何
    `--watch` 一律单拆一条命令或走受管进程（shell 工具）；也不要和 `| head`、`echo exit=$?`
    拼在同一条命令里 —— 链尾不退出会把前面所有输出一起扣住，表现就是「卡在 bash 上」而不是报错。
  - 全量命令很慢（各 30s+），别为一个三行改动跑全仓。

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

## 构建与运行

- **开发（浏览器）**：`npm run dev`（先编译并启动 Agent Host，再启动 Next.js，端口 30141）
- **开发（桌面端）**：`npm run dev:electron`（已绕过 path.txt 加密报错）
- **打包**：`npm run dist`（生成 NSIS 安装包）；无签名/受限环境用 `npm run pack` 只产出 win-unpacked
- **Host 冒烟**：`npm run smoke:agent-host` / `npm run smoke:agent-isolation` / `npm run smoke:host-reconnect`
- **类型检查**：`npx tsc --noEmit`
- **Lint**：`npm run lint`

## Key Traps (踩坑记录)

1. **Fork 预注册顺序**：`send("fork")` 创建新文件，`startRpcSession` 预注册，再 `destroy` 旧 wrapper。
2. **ToolCall 字段归一化**：SDK 存 `{id, name, arguments}`，前端用 `{toolCallId, toolName, input}`。使用 `normalizeToolCalls()` 进行转换。
3. **模型列表**：`createPiRuntime` 必须走 `createAgentSessionServices`，否则扩展模型会消失。
4. **打包配置**：`node_modules` 必须放在 extraResources；前端依赖放 devDependencies。
5. **Host ESM 打包**：`agent-host/dist` 复制到 `resources/standalone/agent-host/`，入口是稳定 wrapper + `{"type":"module"}`；Pi/pi-mcp/typebox 从共享的 `standalone/node_modules` 解析。**bundle 必须 `define: { PI_BUNDLED_NODE: "true" }`**：Pi SDK 靠它判断自己被打包过，否则按 bundle 路径算 alias 加载用户扩展会静默失败（Host 就绪、RPC 全通，但扩展全部不生效；0.9.2–0.10.0 的打包版中招）。护栏：`npm run smoke:extension-ui-bundled`（CI 已接）。
6. **流式断线续传**：agent 事件带单调 seq；Next 断开时 Host 保持会话，重连默认从 `lastDeliveredSeq+1` 重放（**经命名管道 / Unix Socket，非 HTTP SSE**）；不要在 Next 维护事件队列。
7. **文件白名单**：Host 返回 realpath 后 Next 才做 IO；新会话 cwd 由 Host 在 `agent.create/ensure` 时注册，Next 不再有 allowed-roots 缓存。
8. **文件授权走独立连接**：`lib/host-files.ts` 用 `createAgentHostClient()` 自建一条 RPC 连接（`globalThis.__piforgeFilesHostClient`）。主连接上跑 agent 事件流，单 socket 写队列 FIFO，工具输出一多就会把 `files.authorize` 的响应挤到 15s 超时之后 —— 别把它改回主单例。

## globalThis 状态

### Next 侧（HMR 安全，必须挂全局）
- `__piforgeAgentHostClient`：Next↔Host 单例客户端
- `__piforgeSessionPathCacheState`：session id → 文件路径缓存
- `__piforgeConfigWatcher` / `__piforgeFileIndexCache` / `__piforgeGitWorktreeLocks`
- `__piforgeUpstreamUsageCache` / `__piforgeLoginCallbacks` / `__piforgeFxRateCache`

### Agent Host 侧（单进程，无需 HMR）
- `__piforgeLtmService`：LTM sqlite 单例
- `__piforgeWriteLocks`：会话文件写入锁

> Next 侧禁止再出现 `__piSessions`、`__piStartLocks`、`__piAllowedRootsCache`、`__piLtmService` 等旧全局。

---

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
## 并行会话与子 agent（2026 新增）

- 唯一验证入口：`npm run verify -- --changed`（默认，秒级）/ `--fast` / `--full` / `--precommit`。
- 派活契约与路径所有权见 `docs/parallel-agents.md`；越界会被 `node scripts/check-diff-scope.mjs` 指名拦下。
- 并行构建要带 tag：`PIFORGE_BUILD_TAG=<名字> npm run build:static` → `out-<名字>/`，互不覆盖。
- **不要**再往 ci.yml 里写第二条 lint/tsc/test 命令 —— 改 `scripts/lib/verify-steps.mjs`。
- **堆上限**：宿主（pi）给子进程设 `NODE_OPTIONS=--max-old-space-size=192`，裸跑重活会 `FATAL ERROR: Reached heap limit`（exit 134），CI 不设 → "本地红、线上绿"。所以：重活一律走 `npm run *`（`.npmrc` 的 `node-options` 已给 6144MB），别在会话里裸跑 `npx tsc`；新脚本 spawn node 子进程必须用 `scripts/lib/node-env.mjs` 的 `nodeChildEnv()`，防线由 `npm run check:node-env` 守着。
