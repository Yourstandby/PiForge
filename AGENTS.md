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

## 构建与运行

- **开发**：`npm run dev`（浏览器 30141 + HMR，改 `agent-host/*.ts` 自动重建并重启 Host）；
  `dev:electron:hot`（桌面窗口 + HMR）；`dev:electron`（桌面窗口读 `out/`）。细节见 README。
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
9. **打包出来的应用双击没反应 = `app.asar` 内容被改写**：Electron 在 `main.js` 跑第一行之前就退出，不弹窗、不写 `logs/main.log`。`smoke-packaged-layout` 逐文件校验 asar 的 SHA256 + `main`，红了只能 `npm run pack` 重打。真凶（端点加密 / 图标魔数 / `pack-lock` 互斥）见 `docs/agents-notes.md`。


## 详细笔记（不在系统提示里）

- 阶段八约束（发布基础设施 / Windows 原生体验）、当前 UI 状态与目录结构、外部参考与指令、
  Next.js 注意事项：见 `docs/agents-notes.md`（需要时再读，别让它常驻上下文）。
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

## 并行会话与子 agent

- 验证入口 `npm run verify`（`--changed` 默认，`--full` 为闸门）。派活契约、路径所有权、
  `PIFORGE_BUILD_TAG` 并行构建、堆上限、子 agent 默认无 shell（§9）全部在 `docs/parallel-agents.md` 与 `CONTRIBUTING.md`。
- 本文件会进系统提示（吃 token 预算）：**细节不要写在这里**，只留指针。
- ci.yml 的 lint/tsc/test 只有一处，改动去 `scripts/lib/verify-steps.mjs`。
