# Changelog

[English](./CHANGELOG.md) · **简体中文**

迁移条目按「改了什么 / 默认行为变没变 / 开关怎么用」组织。详细数据见 `docs/measurements/`
（三个口径：记录型 provider、真实 deepseek 会话、重复场景 A/B，三者不要混读）。

## v0.15.1 —— 运行档位「复杂」、宿主侧 Loop 闸门、更快的排队与前缀

主题：**按需把 loop 预算给到普通对话，判据归宿主，流与前缀缓存都别丢。**

### 改了什么

- **运行档位**：输入框右上角两字按钮在默认与「复杂」之间切换会话档位；宿主对该会话强制放宽（tokenCap 5,000,000、`quality_first`、单轮 120 次工具调用）。
- **Loop**：planner 拆出带依赖的任务、判据归宿主（metric 硬闸、baseline 进 git、测试质量门）、预算/耗时/失败熔断、自适应路由、ThoughtTrail 落盘。
- **排队 / 中断**：「立即发送」先 abort 再派发；abort 有上限且先杀 bash；排队气泡留在对话里。
- **前缀**：codemode / MCP 段首次锁存后整会话冻结，工具族按需发现；空项目前缀 10.7k → 8.2k tokens。
- **宿主**：老生代堆 192 MB → 512 MB；Pi 核心升到 1.12.0；DeepSeek 人民币计价改官方高峰价。
- **界面**：内置浏览器多标签、`/` 浮层按命令/插入/技能分组、转录跳过无正文的中间消息、协作场 token 预算实时更新。

### 默认值变了吗

没有。档位默认关；单轮工具调用上限在工具守卫设置里可配（loop 轮次默认 120）。

## v0.15.0 — Pi 核心 1.10.0、冷启动更快、撤回更安全

主题：**升级内置 Pi 核心，冷路径保持快，撤回只动自己的写入。**

### 改了什么

- **Pi 核心 1.8.0 → 1.10.0**：`@earendil-works/pi-ai`、`pi-coding-agent`、`pi-mcp` 一起升级。上游唯一的破坏性变更（codemode `reachesTools` 不再返回工具）不影响 PiForge。
- **会话列表首屏走磁盘缓存**：跨重启命中，冷读 1021ms → 7ms；解析前先预筛无关会话行。
- **用量面板先画本地缓存**：打开即出内容，后台静默预热，不再等扫盘。
- **checkpoint 撤回按写盘归属**：只反打本会话这一轮的 hunk，保留其他工具/会话的未提交改动。
- **会话分页窗口起点拉回本轮用户消息**：light 首屏不再把当前问句切掉。
- **轮次开始/结束时重拉会话技能**：中途加载的技能能出 chip 且不重复弹 toast。
- **装在 `~/.pi/agent/npm` 下的 npm 包技能**先判 package/node_modules，不再误判为项目级。
- **仓库卡与 GitHub 链接**：「在 GitHub 打开」与 PR 行改在内置浏览器右栏；无 token 直连失败退到公共镜像（带 token 必须显式指定镜像）；分支 PR 的 `head` 参数不再错误编码 `:` / `/`。
- **会话样式**：文件引用 chip 与行内代码改按 t3 风格（底色 + 强调色）。
- **第三方许可证**按 1.10.0 依赖树重新生成。

### 默认行为变没变

没变。默认内置 Pi 核心版本随包升到 1.10.0；其余开关默认值保持原样。

## v0.14.0 — 协作：席位、黑板与闸门

主题：**一个会话可以是一支队伍，而队伍之间靠一块板对齐，不靠对话。** 默认行为全部是「不开启就不动」：协作模式要手动切、loop 默认 `dryRun`、派活闸门默认关。

### 改了什么

- **协作席位**：Director / Coder / UI / QA / Ops 五席，每席位一张工卡（`seat-config.json`：名字 / System Prompt / 工具白名单）、自己的会话与状态徽章。席位可以是常驻舰队 Agent，也可以是临时子 Agent；`serial-change` 进每席位**串行队列**消化，超预算只标 `stalled` 并上报，队列不替人开下一单（同一 checkout 两个 writer 比僵死更危险）。
- **一块黑板是唯一事实来源**：append-only 的 `note / claim / question / answer / artifact / task / grant`。`seq` 只有宿主一个权威（同进程写本地板、进程外走 `board-transport`，避免两个进程各数一套编号撞号）；子 Agent 的写入经 `board-scope` 折到派它的会话、保留自身作者身份；`claim` 是租约（`-` 释放、过期可接手）；`cap:<agentId>:<skill|mcp>:<id>` 授权在派活时变成子 Agent 的能力表 —— 面板与运行时读同一份记录，"已授予"与"真能用"不会分叉。
- **派活确定且幂等**：板上写 `assign` 就真起 Agent，判定在宿主侧（面板关掉也照跑），识别顺序 结构化 `assign` → `assign:<seat>` ref → `@seat` 前缀；幂等键 `(黑板 seq, 席位)`，重连 / 重放 / 重挂载都不拉起两次。另有无人值守值守员扫黑板拉起席位，账本落盘不重放。
- **五类闸门，用事实判定**：准入（每个子 Agent 有校验证据、板上有交付物、无未决提问、无仍在跑的 Agent）、产物（`verify` 绿了不代表文件写出来了）、命令（验证命令真过了）、派活（这一轮跨两个顶层目录却没派活 → 拦；绕过也留 solo 留痕；`solo:<理由>` 放行）、人审（**落盘的持久状态**，重启 / 换会话 / 十分钟后才回来都还在）。
- **自动 loop**：`loop_run` 规划 / 派活 / 验收 / 合流都在 `integration/<projectId>`，不碰当前分支；默认 `dryRun`；只为五个理由停下（`complete` / `awaiting-approval` / `stalled` / `budget-exhausted` / `integration-verify-failed`）；`replan --apply` 不动就是预览。
- **协作界面只给结论**：中间栏每轮只展开首段，仍在流式输出或含工具失败的轮次**永不折叠**；左栏同一 Agent 的连续调用与思考按 180 秒窗收成回合段（首条工具 / 条数 / 失败数 / 耗时），失败默认展开；计划进度接到输入框上沿；准入检查只留卡住的行；协作面所有颜色收进 token。
- **发送通路合并成一条**：前端不再拿 SSE 推出来的 `agentRunning` 当判据，忙不忙由宿主决定是否排队，同一句话不会再一次变气泡、一次变队列条。
- **「未送达」取代永远「投递中」**：消息没进会话时宿主明说并给重试，冷启动回执从 `queued` 改叫 `dispatched`、队列快照带上 `clientMessageId`，重启后第一条消息不会再从界面上整条消失。
- **界面收口**：设置面板统一成一套外壳与控件（技能 / 插件 / Provider / MCP），侧栏、标签栏、设置里残留的裸色值收进 token，看门狗面板顶部一句话说清「在干嘛 + 多久了」，文件预览工具栏补「到文件夹 / 复制路径」。
- **`npm run dev` 撞端口不再裸崩**：报出占用者并顺延；CI 侧把若干「本机绿、CI 红」的守卫与硬编码路径修掉。

### 默认行为变没变

没有一处替你决定：协作模式默认关、`loop_run` 默认 `dryRun`、派活闸门默认关、串行队列超时只标记不换单。会话 / 分支 / checkpoint 格式无变化，升级不需要迁移。

## v0.13.0 — 装得更轻、文件树更快，坏包发不出去

### 改了什么

- **降轮次：改规则不改默认值**（实测见 `docs/measurements/rounds-ab.md`）。`codemodeMode` 保持 `only`：4 个固定任务、每臂 3 跑，`only` 13 轮 vs `on` 15 轮、墙钟同量级 —— 再翻一次默认值不会降轮次。真正降的是这四条：①`read` 档 4 000 → **7 600 字符**（头 6 000 / 尾 1 600、240 行），读一个 300 行模块不再要 3–5 轮；②新增不变量 —— read 的截断输出必须低于工具结果外置阈值 8 000，否则「刚读完就被换成占位符，改代码再读一遍」凭空多一轮；③规则写明「同一批改动里互不依赖的多个 `edit` 可以同批」与「搜代码一次带上下文（`rg -n -C 3`），禁止 grep 拿行号再 sed」；④协作守则只在**要写文件之前**取共享状态，且一条命令同时取 status 与 log，只读调查不再白跑一轮。同批任务 16 · 15 轮 → **13 · 13 · 13 轮**。
- **codemode 单调用脚本会被提醒一次**（每用户轮最多一次，只追加在结果尾部，不改正文）：脚本里只出现 1 个 `tools.*(` 时，codemode 属于亏损区（多付沙箱 + 代码块还不省往返），提醒把独立调用并进同一脚本。`countScriptToolCalls` / `CODEMODE_SINGLE_CALL_HINT` 可从扩展外直接引用；统计里新增 `singleCallScripts` / `singleCallHints`。

- **彻底移除 rpi（Rust 核心）底座。** 它原本是设置里一个可选的第二底座：两份模型目录永远对不齐（每次选模型都只得到 `unknown model`），rpi 会话在侧栏里显示 `Session not found`，每场会话多一条子进程也不划算。删掉的东西：`agent-host/rpi-*`、`agent-host/runtimes/rpi-*` 与整个 `runtimes/` 抽象、`/api/rpi/**`、`/api/runtimes`、换基座转交（`session.handoff`、`lib/session-handoff`）、`lib/rpi-session-index`、`lib/session-reader` 里的 rpi 索引合并、`desktop-settings` 的 `agentRuntime`、打包里的 rpi/runtime-bridge `extraResources`、`scripts/build-rpi.mjs`、`scripts/build-rust-bridge.mjs` 与 `rust-bridge` crate。`pi`（进程内 SDK）重新成为唯一底座，与引入开关之前完全一致；用户可见的默认行为没有变化。

- **安装体积 600 MB → 457 MB（−143 MB，−24%）**，`release/win-unpacked` 实测：Electron locales 55 → 2（`en-US` / `zh-CN`，省 47 MB）、只被 README 引用的 16 MB `pi.gif` 不进静态产物、`standalone/node_modules` 去掉 `.d.ts` / sourcemap / changelog / `@types`（190 MB → 108 MB）、`compression: maximum`。`lib/electron-builder-config.test.mjs` 对这四条下了断言。
- **ANSI 渲染快 1.9 倍**：`lib/ansi.ts` 改成单次线性扫描 —— `normalizeTerminalText` 不再用正则加 `split/map/join`，`parseAnsi` 不再每遇一个 ESC 就 `exec` 一次 CSI 正则。4 MB 合成日志 250–272 ms → 118–136 ms，与旧实现 9 万次对拍零语义差异。
- **文件树第一次展开 2365 ms → 11 ms**（几千项目录 632 ms → 17 ms）：`/api/files` 首请求不再经 `allowed-roots.ts` 实例化整个 Pi SDK（新增 `agent-dir.ts` / `session-cwds.ts` 改读 session header，冷启动 1285 ms → 14 ms），roots 缓存 TTL 5 秒 → 30 秒且 `realpath` 并行，`list` 用一次 `readdir(withFileTypes)` 取代逐条目 `stat`。配套 host 预热、5 秒目录缓存、idle 预取一级子目录与展开骨架。
- **Agent 一轮结束后文件树自己刷新**，刚写出的文件不必再手动重新加载。
- **Agent 流不会再永久静默**：写帧失败时之前只摘订阅、静默返回，而水位已推进过那条消息；客户端又因 `hostSubscriptionId` 非空永不重建订阅。现在投递失败会抛错，`session-events` 只在 `deliver` 成功后才推进水位，`agent.keepAlive` 回传 `streamSeq` / `lastDeliveredSeq` / `running`，客户端每 10 秒体检一次并在 host 流跑在前面时带显式 `fromSeq` 重建（15 秒冷却去抖）。`lib/agent-subscription-health.ts` 以 5 个用例覆盖该判定。
- **冷启动窗口不再把消息吞掉**：`{queued:true}` 的本意是「已投递给正在启动的会话」，前端却当成「排进 follow-up 队列」——气泡撤掉、队列条又不来，界面上一条消息都不剩。现在这层回执统一改叫 `dispatched`（HTTP 202 与 host 的 `queueDuringStart` 都改），前端**只在真的拿到队列快照时**才撤气泡；队列快照的 item 补上 `clientMessageId`，快照一回来就按 id 认领并撤掉那条乐观气泡。
- **队列里的「立即发送」恢复响应**：`draggable` 的行让行内小图标按钮上 1–2 px 抖动就触发 `dragstart`，浏览器随即取消 `click`；现在按 pointerdown 落点武装（按钮/输入框不武装）。`handleExpediteFollowUp` 改为抛错而不是静默返回，`expedite_follow_up` 在宿主回滚时把消息提到队首而不是丢下不管。
- **分支面板能收起了**：捕获阶段 `pointerdown` 点外面、`Esc`、选中或蒸馏分支都会收起；两个标题按钮补 `aria-expanded`；`components/branch-navigator.surface.test.ts` 钉死四条退出路径。
- **仓库侧新增（不进安装包）**：`pi-extensions/bg-task`（纯 Pi 扩展形态的后台任务 —— 只读 4 路并行，写文件任务进独立 worktree 串行合并，完成只回流一行约 18 token）与 `collab-fabric`（共享内存 36 字节指针的 A→B→A 闭环 + UDP 名称发现，纯 std Rust）。


- **`dist:mac` / `pack:mac` 补上 `npm run prune:standalone`**（`dist` / `pack` 本来就有）。漏了它，macOS 包里会留下 `standalone/node_modules/next`，`smoke-packaged-layout` 直接报「打包产物不完整」—— 「next 必须已裁掉」这条检查晚于四个打包入口出现，只有 mac 那条一直是错的。
- **打包工作流在 `npm run dist` 前先跑 `cargo fetch --locked --manifest-path rust-core/Cargo.toml`。** `build:rust-core` 用 `--offline` 构建，而 runner 的 cargo 注册表缓存是冷的，新加的 `rust-core` 因此在 Windows / Linux 都报 `error: no matching package named ignore found`，先把缓存填上才能离线构建。
- **`smoke-packaged-layout` 现在连 `resources/app.asar` 本体一起验**，不再只查目录布局：读 asar 头、逐文件比对打包时记录的 SHA256，并确认 `package.json` 能解析且它的 `main` 在归档里真的存在。
- 新增 `scripts/lib/packaged-asar-integrity.mjs`（带 11 个 `node --test` 用例），PASS 行会打印校验了多少个文件。
- **Windows / macOS 的 asar 不再放 `build/icon.png`**（只有 Linux 通过 `linux.files` 加回来，`electron/app-icon.ts` 在 linux 才读 png）；win 读 `icon.ico`、mac 读 `icon.icns`。
- **asar 校验加了两条**：路径只允许 `package.json` / `build/` / `electron/`（平台 `files` 只写否定项时 electron-builder 会 prepend `**/*`，整个仓库被塞进 asar，实测 2.4 GB）；`build/icon.*` 必须带真的 PNG/ICO/ICNS 魔数。
- **所有打包入口都经 `scripts/build-installer.mjs`**（`pack` / `pack:mac` / `dist` / `dist:mac`）：它对 `release/` 上互斥锁，并先清掉上次的 unpacked 目录 —— 两个构建不能再同时写同一个 `app.asar`。

- **codemode 呈现方式默认改回 `only`**（v0.11.0–v0.13.0 默认 `on`）：普通工具不再逐条声明给模型，读/查/改只能在一个脚本里批量发出。显式选过「照常声明工具」（`codemodeMode: "on"`）的配置不受影响。

### 为什么

2026-12-01 打出来一个坏包：68 个文件里 66 个 SHA256 与归档头对不上，长度却全对（数据区整体错位 22204 字节）。Electron 于是读到垃圾 `package.json`，**在 `main.js` 跑第一行之前就退出** —— 双击没反应、不弹窗、`logs/main.log` 一个字不写、Windows 事件日志也干净。布局冒烟当时全绿，所以 CI 看不出坏。

真凶是构建机上的端点保护驱动：它会在写盘 **10–20 秒后异步**把大 `.png` 原地加密（`%TSD-Header-###%` 头、按 4096 对齐）。而 `app.asar` 是「先 crawl/stat、后读内容」——`build/icon.png` 恰好在这两步之间长胖 4480 字节，后面的条目整体错位（与 22204 字节那次同一类）。操作系统加密的文件没法在构建侧“修好”，所以 png 干脆不进 Windows/macOS 的归档；同时校验再加一条：图标必须是真图像，而不是长度稳定的密文。

## v0.12.5 — Pi 核心升到 1.7.0，接住它拆开的通知开关

主题：**上游三包 1.6.0 → 1.7.0（越过我们没发过的 1.6.1），带来一处破坏性变更：单一
`showCacheMissNotices` 设置拆成四条独立通知。PiForge 四条都渲染，老客户端发单个字段时按上游规则展开成四条。**

### 改了什么

- **`pi-ai` / `pi-coding-agent` / `pi-mcp` 精确锁定 1.7.0**，仍只经 `sdk-adapter.ts` 使用上游，
  代码上唯一改动是下面的设置迁移。
- **`app/api/settings`**：快照改为返回 `notices`（`cacheMisses` / `cacheWarming` / `compactionCosts` /
  `reasoningDrops`，默认值由 `SettingsManager.getNotices()` 补齐），PUT 逐键走 `setNotice()`；
  仍在发已删除的 `showCacheMissNotices` 布尔值的请求会被展开成四条，与上游迁移旧设置文件的规则一致。
- **`GeneralSettingsModal`**：单个缓存未命中开关换成四条通知开关，词典新增 6 个键（中英）。
- **README**：Pi 核心徽章与「Pi 核心可换」一行改为 1.7.0。

### 随版本带上来的上游行为

- Windows：关掉控制台窗口或终端标签时按 `SIGHUP` 收尾并等 `taskkill` 结束，bash 子进程不再活过应用；
  `Ctrl+Break` 也能正常退出。
- Windows：bash 工具改问 `PATH` 上的 `git.exe` 要 shell，Git for Windows 装在 Program Files 之外时
  不再误用 `System32\bash.exe`（WSL 启动器）。
- RPC 模式、会话加载与 llama.cpp 模型事件不再每 chunk 重扫未完成行（平方级 → 线性），
  回报字符串 request id 的 MCP 服务器不再超时。
- 更多临时失败自动重试（Cloudflare 525、网关暂不可用、Anthropic 流式 `api_error`、OpenRouter 空响应、
  速率增长过快）；错误码只是**包含** `request_too_large` 的错误不再误触发压缩重试。
- `models.json` 写错改以 diagnostics 警告上报，不再只剩「Model not found」；上次压缩后积到约 12 万条
  以上条目的会话恢复可加载。
- bash 工具新增 `fullOutputError` / `full_output_error` 说明截断输出为何存不下来，
  末尾是超长行的输出不再塌成 `(no output)`。
- provider 目录：下线模型移除，Mistral 默认 `mistral-medium-latest`，Cloudflare Workers AI 默认 `glm-5.3`，
  `ant-ling` 默认 `Ling-3.1-flash`，`qwen4-max-preview` 变 `qwen4-max`。
- GitHub Copilot 切换思考等级不再打破受支持 Claude 5.x / GPT-6 模型的提示缓存；
  codemode 新增图片生成与决策模型。

### 默认行为变没变

- 变了：设置 → 显示从单个通知开关变成四个；已有 `showCacheMissNotices` 值会迁移到四条，
  四条默认仍然关闭。
- 变了：pi 不再上报安装遥测（设置项、`PI_TELEMETRY` 与端点在 upstream 已删除）。PiForge 从未调用。
- 没变：1.6.0 带来的默认模型、find 路径规则与思考等级上限。

## v0.12.4 — 界面真正双语、worker 默认没有 shell、卡死的流自己解开

主题：**边缘处还在骗人。** 切英文后仍会冒出中文；编排 worker 拿到了没人授予的 shell；静默断掉的流把
`isStreaming` 永久停在 true，之后每条消息都被拒收，只能重启应用。三处一起堵上，并且干完一轮可以留下
检查点或单文件 bundle。

### 改了什么

- **界面词典全覆盖**（`lib/i18n/dictionaries.ts` + 各表面）：聊天转录、输入框、标签栏、状态栏、引擎菜单、
  计划卡片、全部设置面板、开发环境 / 技能开关、Git 面板、文件树、终端、舰队、文件查看层、编排、
  扩展弹窗、帮助面板、侧栏 tab、徽章与提示。表面测试改为断言词典键，不再断言中文文案。
- **Host 侧双语文案**（`agent-host/watchdog-text.ts`）：看门狗结论条、疑似阻塞点、通知、介入回执按请求
  `locale` 出句，缺省 `zh-CN`，老客户端与既有断言不受影响。
- **编排 worker 默认不给 shell**：只给 `read` / `write` / `edit` / `grep` / `find` / `ls`，
  `bash` 必须由 spawn 方显式传 `allowBash`。新增 `orchestrator_merge_back` 工具与 host `orchestrator.merge`
  通道把隔离成果合回主干（`--no-ff`、冲突自动 `merge --abort`、只允许已结束的 worker、
  记录 `mergedAt` / `mergedCommit`，失败原因映射成 `WORKTREE_DIRTY` / `MERGE_CONFLICT` /
  `NOT_GIT_REPOSITORY` / `INVALID_BRANCH` / `E_BACKPRESSURE`）。
- **僵尸流自愈**（`agent-host/rpc-manager.ts`）：无待收尾 `agent_end` 且静默 90s 即 abort，
  等最多 5s 让 `isStreaming` 复位后照发；abort 无效则抛 `SESSION_STUCK`。
- **「结束并重发」**（`hooks/agent-session/session-busy.ts`）：忙 / 卡死提示翻成说清下一步的中文，
  重试按钮先强制停流（轮询最多 6s）再重发。
- **3s 迟到事件窗口**：abort 或自愈后丢弃被放弃那一轮的增量事件（`message_update` / `tool_execution_*`），
  不再把半句话拼进新气泡、让工具卡片重新变「执行中」；生命周期事件照旧投递。
- **检查点 / bundle / 账本**：`npm run checkpoint`（临时 `GIT_INDEX_FILE` + `commit-tree`，
  只挂 `refs/piforge/checkpoints/*`，不碰用户 index）、`npm run session:bundle`（单文件 JSON 容器，
  manifest 带工作区 / 环境 / 复现命令 / 账本，逐项 sha256，出口强制脱敏）、`npm run grants`（授权账本）。
  git 钩子注入的 `GIT_DIR` / `GIT_INDEX_FILE` 不再把 git 操作导向错误仓库。
- **唯一验证入口** `npm run verify`（`--fast` / `--full` / `--changed` / `--precommit` / `--ci` /
  `--ci-full`）：步骤定义只在 `scripts/lib/verify-steps.mjs` 一处，CI 引用同一文件；`--changed` 三档降级；
  每次运行追加 `docs/measurements/verify-trend.csv`。
- **堆上限三层防线**：仓库 `.npmrc` 的 `node-options=6144`、单一实现的 `scripts/lib/node-env.mjs`、
  `npm run check:node-env` —— pi 宿主的 `NODE_OPTIONS=--max-old-space-size=192` 不会再制造「本地红、线上绿」。
- **并行会话闸门**：`PIFORGE_BUILD_TAG` 产物隔离、`npm run verify:scope` 越界 / 超预算检查、
  自愿开启的 `npm run setup:hooks` pre-commit 钩子，以及把 `AGENTS.md` 压在 8506 tok（原 9407）的
  体积守卫与 `agents-budget` 步骤。
- **文档默认英文**（`README` / `CONTRIBUTING` / `CHANGELOG` / 全部发布说明），中文另存 `*.zh-CN.md`，
  `docs/releases/README.md` 双语索引。顺带修掉渲染时裸 URL 吞掉强调定界符的问题。

### 默认行为变没变

- 变了：编排 worker 不带 `allowBash` 就没有 `bash`；卡死的流自愈，不再需要重启应用；切英文就是全英文。
- 对开发者变了：`npm run verify` 是与 CI 同一份定义的入口，pre-commit 闸门要 `npm run setup:hooks` 才装上。
- 没变：事件流协议、host 续发语义、模型默认值与既有设置。

## v0.12.3 — 事件流卡在「等待首个 token」（刷新才看得见）

主题：**host 的投递水位会把「投给一个已经没人消费的订阅」也算成已送达；下一轮续发
就从那条之后开始，浏览器从没收到的那段永久丢失。界面于是停在「等待首个 token」，
刷新一下（从磁盘重载 transcript）全都在。**

### 改了什么

- **不再产生孤儿 host 订阅**（`lib/agent-host-client.ts`）：`subscribeAgent` 里
  `agent.subscribe` 的 await 期间浏览器可能已经取消 SSE（`close()` 把 hub 摘掉），
  之后这次订阅仍然落地 —— 事件照发、没人收、水位照涨。现在建订阅前后都校验 hub
  身份，发现已被摘掉就立刻 `agent.unsubscribe`。`close()` 也改成只在映射还是自己
  那一个时才删除，避免并发时误删别人刚建好的 hub。
- **续发水位按「真的交到监听者手里」算**：`agentListenerSeq` 记录每个会话最后一
  个真正投递给 SSE 监听者的事件号，且跨 hub 存活。没有显式 `fromSeq` 时用它续发，
  不再盲信 host 的 `lastDeliveredSeq`。
- **route 在建订阅前就挂 abort**（`app/api/agent/[id]/events/route.ts`）：浏览器在
  await 期间取消也能把 `closed` 置位，并退掉刚建好的订阅。
- **卡死自愈**（`hooks/agent-session/stream-health.ts` + `components/ChatSurface.tsx`）：
  新增 `STREAM_FIRST_EVENT_MS = 12s` 与「真实增量时间戳」（`getLastRealEventAt`，
  `connect()/retryNow()` 的重连簿记不再污染判定）。本轮一条真实事件都没收到时
  12s 就判定卡住，自动「重连（带浏览器真实水位，host 从 buffer 续发）+ 从磁盘重载
  本轮已产出内容」；两次之间至少隔 15s、每轮最多 4 次。已经在流式/工具轮次里的
  场景仍用原来的 120s 长阈值。

### 默认行为变没变

- 变了：卡住时不再需要手动刷新或点停止，界面 12s 内自己恢复。
- 不变：事件流协议、host 侧续发语义（Next 重启后从未投递处续发）、界面文案与开关。

## v0.12.3 — Pi 核心升到 1.6.0

主题：**上游三包 1.5.0 → 1.6.0，扩展渲染契约跟进，顺手修掉一条早就红了的冒烟断言。**

### 改了什么

- **`@earendil-works/pi-ai` / `pi-coding-agent` / `pi-mcp` 精确锁定 1.6.0**（三包必须同版本，
  上游 1.6.0 的依赖里 `pi-ai` / `pi-mcp` / `pi-tui` 也都钉在 1.6.0）。
- **跟进扩展组件破坏性变更**：1.6.0 起组件 `render()` 返回 `readonly string[]`，`Container` 在子节点
  不变时返回同一个缓存数组 —— 任何「原地改 `super.render()` 结果」的写法都会踩到。核对结果：
  PiForge 没有 `Container` 子类、也没有 `super.render()` 原地修改，`agent-host/` 只经
  `sdk-adapter.ts` 这一个接缝 import 上游，所以代码零改动。
- **修掉 `smoke:agent-host` 里过期的看门狗断言**：脚本仍断言默认 `stallMs === 20_000`，而
  `agent-host/watchdog.ts` 从 v0.12.0 起默认 90_000、且 90s 是最低档。这条冒烟自 v0.12.0
  起一直是红的（与本次升级无关），现在改成 90_000 并写明原因。
- **补回 v0.12.2 在合并时丢掉的 CHANGELOG 小节**：`## v0.12.2` 标题与「排队消息 / 计划模式 /
  面板与缓存」三组条目在解冲突时被整段删掉了（`未发布` 收成 v0.12.2 的那 58 行），只留下
  「图片尺寸」那几条孤儿条目。现在按发布提交原文恢复。
- README 徽章与「Pi 核心可换」一行的版本号同步到 1.6.0。

### 默认行为变没变

- 不变：PiForge 自己的看门狗默认值（90s）、界面、工具集、开关、会话目录
  （`~/.pi/agent/sessions`）都不变；升级只替换运行时。
- 变了（来自上游 1.6.0）：`openai` / `azure` / `openai-codex` 的默认模型换成 GPT-6.2 Sol（同价）；
  `find` 工具的 path pattern 改为相对搜索目录（`src/*.ts` 不再匹配 `pkg/src/a.ts`，跨层要写
  `**/src/*.ts`）；GPT-6.2 两档模型不接受 reasoning effort `none` / `minimal`，
  即「思考等级 off」在这两个模型上不可用。

## v0.12.3 — 发送链路：不再「发出去没动静」

### 改了什么

- **撞上「还在跑」不再静默丢弃**：`handleSend` 遇到 `agentRunning` 为真直接 `return`。
  上一轮的 `agent_end` 丢了、或前端状态比宿主滞后时，用户按发送一个字都不发、界面也不
  报错。现在改走排队（可见 / 可编辑 / 可立即发送），宿主真空闲时会立刻开新一轮。
- **发送闸门会自己过期**（`PROMPT_DISPATCH_STALE_MS = 8s`）：原来只在出错或
  `agentRunning` 翻 false 时释放，一次丢事件就能把它永久卡住，之后每条消息都被静默吞掉。
- **失败会留下来**：宿主拒收的消息标 `deliveryState: "failed"`，气泡下方显示「未送达」，
  输入框上方常驻「这条消息没有发出去：<原因>」+ 重试 / 忽略。重试先撤掉那条从没进过会话
  的乐观气泡再重发，不会冒出两条一样的消息。
- **宿主不再拒收重载中的消息**：`reloadResources()` 从「并发就抛 Session is reloading」
  改成复用同一个在途 promise；`prompt` 的 `isStreaming || reloadingResources` 硬拒收窄成
  只挡 `isStreaming`。config-watcher 一次会话能刷十几次重载，正好撞上就丢一条消息。

### 默认行为变没变

- 不变：工具集、模型、会话目录、看门狗阈值、主题与布局。
- 变了：运行中按发送进排队（以前是静默丢弃）；被宿主拒收的气泡会带「未送达」标记。

## v0.12.2 — 对话不丢、排队能改、计划有收尾

主题：**运行中不再看着像卡死，排队消息想改就改，计划不烂尾，MCP 连上也不再打破前缀缓存。**

上一个公开版本是 v0.12.1。本版没有新开关，全部是行为修复 + 两个补入口的小功能。

### 改了什么

**对话转录**

- **运行中不再把对话历史抹成空白**：`useSessionLoader` 有两条路径会静默 `setMessages([])` ——
  `fetchSession` 返回 null（宿主忙 / 写盘竞态）时，以及同一会话重取到空 `context.messages` 时。
  运行中的回合会反复重取，一撞上就永久空白（本轮结束前只有 `agent_end` 会触发重载，而那正是
  还没发生的事）。现在这两种情况都保留已上屏对话；运行中且 0 条历史时给出说明 + 「重新加载」，
  并按 1.5s→6s 退避自动补取 6 次。
- **tokens/s 不再冻结**：思考 / 流式结束后速率归零，不再挂着上一秒的数字；工具卡上的 tokens/s
  只在运行中显示，跑完立刻消失。
- **不再闪「事件流重连中」**：发送后 `agentRunning` 先翻 true、`connectEvents` 在 await 之后才跑，
  这段间隙读到的是上一轮的 `disconnected` 与残留的 `reconnectAttempts`。现在本轮结束即清零
  计数，且 `evaluateStreamHealth` 给 3s 起步宽限，`attempts=0` 的 connecting / disconnected
  一律视为正常开局。
- **可点击性判定与视觉统一**：正文与 inline code 共用 `parseLinkableFileReference`，裸文件名
  （`seed.ts`）一律纯文本，只有带分隔符或 `@` 前缀才成链接；可点 = accent + 下划线 + `cursor-pointer`，
  不可点 = `cursor-text`。外链只放行 http / https / mailto / tel，其余 scheme 降级为纯文本。
- **图片尺寸收成两个常量**：消息图（用户气泡 / 助手正文 / markdown 内联）统一走
  `CHAT_IMAGE_SIZE = "max-h-64 max-w-full"`，工具产出图走 `TOOL_IMAGE_SIZE = "max-h-72 max-w-full"`。
  此前四处分别写死 `max-h-64 / 72 / 80`，同一张参考图在不同气泡里就是三个大小；而且都只限高
  不限宽 —— 按高度换算出的宽度超过气泡时，flex 项（`min-width:auto`）不肯收缩，宽图会被滚动
  容器横向裁掉半张。图片外壳同时补 `max-w-full` / `min-w-0`。
- **同一段话 800ms 内只提交一次**（`DUPLICATE_SUBMIT_MS`）：双击发送、Enter 连按、以及
  「以为没发出去又按一次」都不会再产生两条同一秒的重复气泡。
- **首 token 之前不再显示「本轮产出 0」**：改成「等待首个 token…」，并说明消息已送达宿主。
- **投递态可见**：steer / 排队提交后气泡下方显示「投递中…」，被宿主接住（`deliveryState` 被清掉）
  即消失；投递态同时进轮次缓存的引用键，标记不会卡在界面上。
- **宿主侧**：没有「这一轮结束」证据的迟到 / 重复 `agent_settled` 不再派发下一条排队消息，
  只收尾并交给兜底重试，避免两条排队消息在同一瞬间落库。

**排队消息**

- **可编辑**：点击文案或铅笔进入行内编辑（Enter 保存 / Esc 取消），就地改文案并保留 id、位置与
  附件（以前只能删了重打，附件和顺序一起丢）。编辑态隐藏删除按钮，避免误删。
- **⚡ 立即发送**：流式中走 steer，空闲则直接开新一轮；steer 失败退成新 prompt，prompt 也被拒
  则原样回队。
- **⏫ 插到队首**：宿主队列新增 `update` / `take` / `restoreAt`，`take` 带回原下标，
  投递失败按原位置放回；新增 `update_follow_up` / `expedite_follow_up` 命令。

**计划模式**

- **计划不再静默搁置**：旧实现「本轮结束且不在等批准」直接返回 null，计划停在 3/6 就地消失，
  用户不知道还剩什么、模型也不会再提。现在未结算且已停机 → 「未完成」标签 + 「继续执行 /
  放弃剩余」两个出口；`dropped` 成为终态（不算完成），`abandonPlan` 按 planKey 本地结算，
  不额外跑一轮。
- **完成态不再划删除线**：`done` 只降到 `text-ink-muted`（4.8:1），完成由实心勾选框表达；
  `line-through` 只留给 `dropped`。展开列表时已完成步收成「已完成 N 步」一行。
- **卡片不再残留 1-2s**：`livePlan` 只服务「正在跑的这一轮」，改在 prompt 入队时清零，不再等
  `agent_start` 抵达 —— 那之间 `planProgress` 会拿上一轮已完成的卡冒充本轮进度。

**面板与缓存**

- **舰队 / 编排面板补手动派生入口**：`AgentSpawnTrigger`（名称可留空自动取名 + 任务简报），
  面板把当前项目 cwd 传给 Host；新增 RPC `herdr.spawn`（cwd 先过文件策略），
  `/api/herdr` 与 `/api/orchestrator` 的 POST 各加 `action=spawn`。
- **`mcp_servers` 段字节锁存**：MCP 扩展每轮按 live 状态重渲染该段，间接服务器（codemode /
  deferred）首轮不等连接，连上后 `connection.instructions` 补进描述 —— 这段字节一变就是整段
  历史未命中重发。现在按「服务器名 + 暴露方式」签名锁存首次字节，签名不变就沿用旧字节，
  真改配置（增删 / 开关服务器）才换一次。加载与发现路径没有动。

### 默认行为变没变

- 变了：助手正文 / markdown 内联图片的最大高度从 320 降到 256，与用户气泡同一口径；
  所有对话图片的宽度都不再溢出气泡（以前会横向被裁）。工具产出图仍是 288。
- 变了：计划卡片在「未完成 + 已停机」时会一直留着，直到点「继续执行」或「放弃剩余」。
- 变了：`tokens/s` 只在运行中显示，跑完归零而不是冻结；计划完成态不再有删除线。
- 不变：点击看大图、灯箱缩放平移下载、附件预览；plan 仍只能读不能写，批准流程不变；
  MCP 的加载、发现与配置读写路径不变。

## v0.12.1 — 计划模式不再重发上下文

主题：**切 plan 不再烧掉整段缓存，进度卡片第一次真的会出现。**

### 改了什么

- **切到 / 切出 plan 不再作废请求前缀**：过去 plan 模式会同时改 system prompt（追加计划段落）
  和工具数组（plan 单独全量装载 + 声明集合收窄），两处都在前缀里，于是下一次请求整段历史重发
  （界面表现为「前缀已失效，本次请求将重发 ≈N tok」）。现在声明集合只由工具预设决定、与模式无关，
  计划段落改为尾部 display:false 消息注入 —— plan 与执行模式的前缀字节完全一致。
- **只读约束改为执行期拦截**：plan 模式不再靠「不给工具」实现只读，而是 tool_call 里按
  PLAN_TOOLS / isPlanAllowedDomainCall 拒绝写操作，拒绝理由写清
  `Plan mode: planning only`（不再复用误导性的 `Blocked by user`）。
- **计划进度卡片修复**：会话里的工具调用块是 {id, name, arguments}，折叠函数此前只认
  {toolCallId, toolName, input}，真实会话里一次都匹配不上 → 卡片永不渲染。两种形状都认。
  同一形状 bug 也让「工具调用统计」全部落进 unknown，一并修好。
- **plan 工具常驻声明**：它原本可能被工具存根（只留名字），模型拿不到 schema 就不会调用；
  现在与 tool_search / desktop_use_tool 一样恒常驻。

### 默认行为变没变

- 变了：**plan 模式下模型能看到 write / edit / MCP / 插件工具的 schema**，调用会被执行期拦下。
  这是换取整段前缀缓存的必要代价 —— 只要声明随模式变化，切换就必然重发上下文。
- 不变：plan 仍然只能读、不能写；批准流程、计划卡片位置与交互都不变。

## v0.12.0 — 项目归用户管 · 数字与开关说真话

主题：**左栏项目自己做主，用量与看门狗先说真话，注入开关先说默认**。

本版把 v0.11.3 / v0.11.4 两次未公开发布的版本一并带上线（GitHub 上一个公开版本是 v0.11.2），
逐条记录仍保留在下方同名小节；本节只写本次新增的东西与跨版本汇总。

### 改了什么

**文档与发布**

- **README 全量重写**：Pi 核心版本对齐到 `1.5.0`，新增 v0.12.0 亮点、开关默认值一览、
  `dev:electron` 静态产物护栏提示与未签名安装包披露，删掉过期数字与旧说法。
- **新增 `docs/releases/v0.12.0.md`**：CI 的 `desktop-packages.yml` 在没有现成 Release 时
  用它做 Release Notes，三端安装提示（SmartScreen / Gatekeeper / deb 未签名需 root）写全。

**开发体验**

- **`dev:electron` 前置护栏**（`scripts/check-dev-static-freshness.mjs`、单测
  `dev-static-freshness.test.mjs`）：`out/` 比 `app/` `components/` `lib/` `hooks/`
  `public/` 或根配置旧时直接报错，提示先跑 `npm run build:static`。渲染进程加载的是
  `piforge://app/` 下的静态导出，只重编主进程就会一直跑旧 UI。容差 5s；
  `--warn` 或 `PIFORGE_SKIP_STATIC_FRESHNESS=1` 只警告不拦。

### 0.11.3 / 0.11.4 一并上线（摘要）

- **用量说真话**：费用只报真实 `usage` 累计，按会话隔离；流式事件按帧合并，工具卡秒表
  tick 局部化；打字 / 切会话 / 切面板的重渲染剪枝。
- **注入开关三态**：AGENTS.md / CLAUDE.md 注入可关（默认开），HANDOFF.md 接续注入可选
  （默认关），均为「全局 + 项目级」三态；压缩摘要固定中文、默认只接管正文。
- **默认值**：新会话思考等级 low → medium（均衡）；看门狗停滞阈值默认 20s → 90s，
  且 90s 成为最低档（预设 90 / 120 / 300 / 600 秒）。
- **项目归用户管**：左栏项目可重命名、可从侧栏移除（只写 `pi-sidebar-projects-v1`
  本地偏好，不删会话、不碰目录）。
- **调用预算按批次**：提示词与运行时护栏改「简单 1 批 / 普通 2–3 批 / 调研 3–4 批」，
  单批并行上限 12；到顶先交付结论。
- **关闭窗口先问**：「最小化到托盘 / 退出程序」原生询问框，可记住选择；托盘可随时改回。
- **用量数字缩写**：< 1000 精确，≥ 1000 一位小数（`2.9K` / `69.8K`），≥ 999,950 进位 `1.0M`。
- **Pi 核心 1.5.0**：三个 `@earendil-works/pi-*` 精确锁定，适配 `clientRegistration` 类型；
  工具参数校验改由上游 `pi-schema` 执行（我们的工具都是普通 JSON Schema，行为不变）。

### 默认行为变没变

- **变了**（从 0.11.2 直接升级时最明显的五处）：看门狗红灯从约 25s 推到约 100s 且不能再低于
  90s；新会话思考等级默认均衡；点关闭窗口开始询问；项目可以改名 / 隐藏；用量条只显示真实
  usage（流式阶段没有数字就是没有数字）。
- **没变**：三进程边界、零内部端口、文件授权链路、codemode 默认 `only`、主题与布局。

### 验证

- `npm run lint` → 0 error / 8 warning（均为既有的未使用变量与 hook 依赖告警）。
- `NODE_OPTIONS=--max-old-space-size=6144 npx tsc --noEmit` → 通过。
- `npm test` → 1599 项，1595 通过 / 0 失败 / 4 跳过。

## v0.11.4 — 项目可改名可移除 · 看门狗看长活

主题：**左栏项目归用户自己管，看门狗别误杀长活**。四件事：项目重命名 / 从侧栏移除、
看门狗停滞阈值默认 90s 且以 90s 为最低档、用量数字千以上缩写、Pi 核心升到 1.5.0。

### 改了什么

**左栏项目**

- **项目重命名**（`components/session-sidebar/ProjectGroup.tsx`、`components/SessionSidebar.tsx`）：
  悬停行尾 `⋯` 或右键项目行 →「重命名项目」，行内输入框回车提交、Esc 取消。只改左栏显示名，
  磁盘目录与会话归属都不动；改成空或改回文件夹原名 = 恢复默认。
- **从侧栏移除**（同上）：「从侧栏移除」把项目从常规区和「其他项目」收纳盒里一起摘掉。
  只写一条本地偏好（`pi-sidebar-projects-v1` 的 `hiddenProjects`），不删会话、不碰目录；
  以后用「新建项目」重新选回同一目录即自动恢复显示。
- 自定义名称同处持久化（`projectNames`），解析时逐项校验、非法值丢弃
  （`components/session-sidebar/projects.ts`）。

**看门狗**

- **停滞阈值默认 90s，90s 同时是最低档**（`agent-host/watchdog.ts`）：默认值 20s → 90s，
  运行期下限 5s → 90s（`watchdog.configure` 传更小的值会被钳到 90s，上限仍 10min）。
  扫描周期仍 5s、连续 2 次超阈值升级，因此默认约 100s 无有效进展才亮红灯。
- **下拉框预设改为 90 / 120 / 300 / 600 秒**（`hooks/useWatchdogStatus.ts`）；本地存过的旧值
  （15/30/60s）读取时钳进新区间，避免面板显示一个 Host 会改写的数字。

**用量**

- 用量两行与「本轮产出」：< 1000 精确整数，≥ 1000 用一位小数缩写（`2.9K` / `69.8K`），
  ≥ 999,950 进位到 `1.0M`。规则集中到 `lib/token-format.ts`。

**Pi 核心**

- `@earendil-works/pi-*` 1.4.0 → 1.5.0（精确锁定，传递依赖新增 `pi-schema`）。上游破坏性变更
  （工具参数改由 pi-schema 校验、pi-ai 不再透出 TypeBox）不影响 PiForge：我们没有用
  `Type.Refine` / `BigInt` / `Undefined` / codec 定义工具参数。唯一适配是 `agent-host/mcp-service.ts`
  的 `clientRegistration` 类型跟随上游放宽到 `"auto" | "dcr" | "cimd"`（该字段不参与 PiForge 自己的
  loopback 登录流程）。

**开发体验**

- **`dev:electron` 前端产物护栏**（`scripts/check-dev-static-freshness.mjs`、
  `scripts/lib/dev-static-freshness.mjs`，单测 `dev-static-freshness.test.mjs`）：
  `out/` 比 `app/` `components/` `lib/` `hooks/` `public/` 或根配置旧时直接报错退出，
  提示 `npm run build:static`。渲染进程加载的是 `piforge://app/` 下的静态导出，
  `dev:electron` 只重编主进程与 agent-host，不重建导出 —— 不重建就一直在跑旧 UI
  （本次项目重命名 / 移除就是这样被误判成"功能没做"）。容差 5s，忽略单测、文档、
  构建产物与依赖；`--warn` 或 `PIFORGE_SKIP_STATIC_FRESHNESS=1` 只警告不拦。

### 默认行为变没变

- **项目名与可见性**：不变。旧数据没有这两个字段 → 原样显示，除非你自己改名 / 移除。
- **看门狗**：变了。默认红灯从约 25s 推到约 100s，且不能再调到 90s 以下。想更迟钝可选
  120 / 300 / 600 秒。
- **用量数字**：只换显示，计费口径不变。
- **Pi 核心**：接口与行为不变；工具参数校验改由 pi-schema 执行（我们全部是普通 JSON Schema 工具）。

## v0.11.3 — 用量说真话 · 注入与预算收口

主题：**数字先说真话，开关先说默认**。主区修「用量条虚高 / 流式卡顿」，
设置侧把 prompt 注入收成「全局 + 项目级三态」，并调整了几处默认值。

### 改了什么

**用量与渲染**

- **费用只报真实 usage 累计**（`lib/live-usage.ts`、`components/UsageStrip.tsx`）：
  去掉流式阶段的估算叠加，没收到 usage 就不显示数字。
- **实时用量按会话隔离**（`components/ChatSurface.tsx`）：别的会话在跑，不再累加到
  当前会话的用量条。
- **流式事件按帧合并**（`hooks/useAgentSession.ts`、`components/Transcript.tsx`）：
  同一帧内的增量只提交一次；工具卡秒表 tick 局部化，不再整树重渲染。
- **重渲染剪枝**（`components/Workbench.tsx`、`SessionSidebar.tsx`、
  `components/session-sidebar/SessionTree.tsx`）：打字 / 切会话 / 切面板卡顿收口。

**默认值与 prompt 注入**

- **思考等级默认 medium**（`agent-host/settings-defaults.ts`、`lib/thinking-level.ts`）：
  新会话默认从 low 改为「均衡」。
- **压缩摘要固定中文且更简洁**（`agent-host/compaction-plan.ts`）：默认只接管摘要正文。
- **上下文文件注入开关**（`lib/project-settings.ts`、`agent-host/rpc-manager.ts`）：
  AGENTS.md / CLAUDE.md 可关，全局 + 项目级三态（跟随全局 / 开 / 关），**默认开**。
- **HANDOFF.md 接续注入**（`lib/handoff.ts`）：项目根或 `docs/` 下的 HANDOFF.md 可注入
  系统提示词，**默认关**。

**界面**

- **开发环境开关改为状态胶囊**（`components/DevEnvironmentConfig.tsx`）：去掉滑块几何，
  彻底消除小尺寸下的溢出。

### 关闭窗口先问「最小化到托盘 / 退出程序」

#### 改了什么

- **主窗口关闭**（`electron/main.ts`）：点 X 不再静默隐藏，改为原生询问框 ——
  「最小化到托盘 / 退出程序」，勾选「记住我的选择」后不再询问；Esc / 关掉询问框
  一律按最小化处理，不会误触杀进程。
- **偏好文件**（`electron/close-preference.ts`）：`<userData>/close-preference.json`，
  取值为 `ask | minimize | quit`，损坏或非法值回落 `ask`。与
  `agentDir/desktop-settings.json` 分开存 —— 打包后 Main 只有 `electron/dist`，不能
  import `lib/`。
- **托盘菜单**（`electron/tray.ts`）：「关闭窗口时」单选项（每次询问 / 最小化到托盘 /
  退出程序），可随时改回来，不必手删 json。

#### 默认行为变没变

- 首次运行（无偏好文件）→ 每次点关闭都询问，与 0.9.x 的「静默隐藏」不同。
- 选「退出程序」走正常退出流程（`before-quit` → Host 排空 → 回收子进程树），
  不是 `app.exit(0)`，所以不会有孤儿 dev server。
- 托盘图标的「退出」仍然直接退出，不询问。

#### 验证

- `npx tsc -p electron/tsconfig.json --noEmit` 通过；
- `node --test electron/close-preference.test.ts` 6/6 通过；
- `npx eslint electron/{main,tray,close-preference}.ts` 无告警。

#### 调用预算从「次数」改成「批次」

主题：**合并调用才是加速手段**。pi 同一条助手消息里的多个 tool call 本就并行执行，
墙钟时间由往返次数决定；按调用次数卡预算只会逼模型在批次中途停下、重开一轮重发全量上下文。

##### 改了什么

- **提示词**（`agent-host/prompts/output-style.ts`，`BATCHING_RULES` 7 → 8 条）：新增
  「合并调用（第一优先）」与「写操作不混批」；「调用预算（写死）」改为批次口径（简单 1 批 /
  普通 2–3 批 / 调研 3–4 批，单批并行 ≤12）；「第 4 次自检」改为「每批自检」。
- **运行时护栏**（`agent-host/desktop-tool-guard-extension.ts`）：`TURN_BUDGET` 4/8 → 12/24
  （≈1 个满载批次后自检、≈2 个满载批次后收口），`DEFAULT_TOOL_GUARD.maxParallel` 8 → 12，
  两条提醒文案同步改批次口径。

##### 默认行为变没变

- 软约束不变：仍是「到顶先交付可验证结论、剩余待办留给下一轮」，只是阈值按批次量级放大。
- 无新开关；`PIFORGE_TOOL_MAX_PARALLEL` 仍可覆盖单批并行上限。

- **前缀预算**（`scripts/smoke-prefix-budget.mjs`）：`--max-prefix` 7600 → 7660。第 1 版措辞
  把前缀顶到 CI 实测 7774（token guards 红），压缩后回到 7585；7660 = 实测 + ~1% 余量。
  注意本地 Windows 的 sys 段比 CI 高约 430 tok，这个 smoke 本地跑会红，以 CI 数字为准。

##### 验证

- `node --test --test-force-exit agent-host/desktop-tool-guard-extension.test.ts agent-host/desktop-output-style-extension.test.ts` → 21/21
- `npx eslint`（四个改动文件）→ 无输出

## v0.11.2 — 会话按时间分桶（计数与内容同源）

主题：**点开就能看见，数字先说真话**。侧栏会话不再靠「显示全部 / 加载更多」逐段揭示，
改成按时间分桶收纳，折叠头显示的就是点开后的真实条数。

### 改了什么

- **首屏一次取满**（`lib/sessions-cache.ts`）：`SESSION_PAGE_SIZE` 20 → 200（服务端单次上限）。
  分页退回只兜「会话总数超过一页」的极端情况，不再驱动滚动加载。
- **时间分桶**（`components/session-sidebar/date-groups.ts` 重写）：今天 / 昨天 / 过去 7 天按天，
  12 个月内按自然月（`2026年10月`），更早按自然年（`2025年`）；无法解析时间的归「时间未知」
  并排在最后。`older` 垃圾桶取消 —— 月 / 年维度不再在数据层就被抹掉。
- **计数只数根会话**：`SessionDateGroup.count` 与 `nodes` 同源，分支子会话不重复计数。
- **默认只展开今天 / 昨天**，其余桶收起；点开是纯 `setState`，不发请求、不会空。
- **删掉三处互相打架的旧机制**：`autoLoadPaused`（只要还有项目停在预览态就静默停掉滚动加载，
  于是滚到底什么都不会发生）、滚动哨兵、「显示全部 N 条」按钮。

### 默认行为变没变

默认可见会话数从「每项目 5 条」变成一页上限内的全部，且折叠即可见 —— 这是**有意改变的默认**。
会话总数超过一页时底部才出现「加载更早的会话」；它不显示数字，因为服务端的 `total` 含
`%TEMP%` 下的 piforge-probe / ab-control 临时会话，显示出来会是假数字。

### 验证

- `npx tsc --noEmit` 通过；`npm run lint` 通过；
- `node --test components/session-sidebar/*.test.ts lib/session-reader.paging.test.ts lib/sessions-cache.test.ts` → 27/27；
- 实测 `/api/sessions?limit=200`：冷启动约 400ms，info 缓存命中后 23ms。

## v0.11.1 — 贴图卡顿 / 秒表 / 流健康 / 项目隔离（默认关）

主题：**修 0.11.0 漏掉的三处「看着像卡死」**，并补一个默认关闭的项目级文件隔离。
不涉及调用预算与工具默认值；`v0.11.0` 的内容通过合并 `v0.11.0` tag 一并保留。

### 改了什么

- **贴图不再卡主线程**（`lib/image-attachment.ts`）：缩放改走 `createImageBitmap` 的 resize
  选项（解码 + 重采样在工作线程），主线程只搬小图；24×24 抽样探测透明，只有真透明才 PNG
  （其余 JPEG 0.92），GIF/SVG 原样发送；额外生成 160px 缩略图 `previewUrl` 与降采样整图
  `fullUrl`，`ImageBitmap` 显式 `close()`。
- **贴图交互**（`components/Composer.tsx`）：粘贴后先同步插入「处理中」占位，多图串行 + 每张让
  一帧；处理中禁止发送；移除/发送/卸载时两个 object URL 一并 revoke。
- **工具卡秒表**（`lib/tool-clock.ts` / `components/Transcript.tsx`）：耗时以 `tool_execution_end`
  为准完成即冻结，不再跟着最新调用一直数。
- **流健康**（`hooks/agent-session/stream-health.ts` + `components/StreamHealthBanner.tsx`）：区分
  `reconnecting` / `failed` / `stalled`（30 s 无真实增量），事件流断了明确告知，不再停在
  「PiForge 正在思考…」。
- **项目隔离**（新开关，默认关）：`desktop-settings.json` 的 `projectIsolation`；Host 的
  `authorizePath(target, op, scope?)` 在开启时要求路径落在当前项目内，无当前项目即 fail-closed；
  新增 RPC `files.setScope` + Next 路由 `/api/files/scope`（Workbench 上报活动 cwd），
  `file-index` / `git` / `statusline` / `processes` 各自把 cwd 当 scope。

### 默认行为变没变

只有一处新开关，且**默认关**：不打开「项目隔离」时文件授权行为与 0.11.0 完全一致。

## v0.11.0 — 调用预算与卡顿收口（工具开销 / codemode / 界面计时 / 冒烟脚本）

主题：**把「卡住」变成看得见的数字**。每用户轮工具调用预算写死（<8 次，第 4 次自检），
工具固定开销整体压缩，codemode 恢复逐条声明并回传脚本内进度；界面修掉「点了没反应」
「一上翻被拽回」「工具卡一直跳秒」；度量与冒烟脚本不再静默挂死。

### 改了什么

- **调用预算**：`BATCHING_RULES` 拆出「调用预算（写死）」与「中途自检」（简单 ≤4 / 普通 ≤8 /
  调研 ≤10、第 4 次自检、禁 `du -sh` 与全量 `grep -r`、`timeout 30`）；tool-guard 新增
  `TURN_BUDGET` + `createTurnBudgetTracker()`，第 4/8 次在结果尾部追加提醒，`before_agent_start`
  复位，codemode 嵌套调用不重复计数。
- **工具开销**：输出预算默认 4000→24000 字符（头尾各 9000、400 行，`read` 档位不缩放，
  二次裁剪幂等）；超时默认 120/900→45/300 s；调度器重型 4/2→6/4。
- **codemode**：池上限可配（设置页 > `PI_CODEMODE_MAX_WORKERS` > 2）；默认模式 `only`→`on`；
  脚本内调用进度折成一行经 liveOutput 回传；超时/取消时观察扩展推断 `slot held (pool=N)` 日志；
  附 `scripts/hotfix/hotfix-codemode.{ps1,sh}` 打包版热修复脚本。
- **界面**：工具卡耗时完成即冻结（`lib/tool-clock.ts`，`toolCallId` 模块级 Map，优先 pi 的
  `durationMs`）；标签切换/侧栏会话点击改为同步提交（去掉被流式更新打断的 `startTransition`）；
  滚动监听 deps 补 `showTranscript`、取消平滑滚动改 `behavior:'instant'`；介入文本加 `[系统提示]`
  前缀，渲染为灰色系统卡、不进回合导航。
- **会话侧栏**：首屏给每个项目补一条最新会话并返回 `nextOffset` 游标，历史项目分组不再整块消失。
- **脚本不再静默挂死**：等帧 60 s 硬期限、host 退出/断连立即 reject 并把退出码并入错误
  （`HOST_EXIT_GRACE_MS=700`）；新增 `scripts/lib/host-spawn.mjs`（`spawnNodeHost` / `hostChildEnv`），
  12 个脚本改走工厂，stdin 护栏只写一处；`smoke:prefix-budget` 每步输出进度 + 硬超时
  （`PIFORGE_SMOKE_STEP_TIMEOUT_MS`，Windows 用 `taskkill /F /T`）。

### 默认行为变没变

变了，五处：codemode 默认 `on`（工具逐条声明）；无 `timeout` 的 shell 调用 45 s（重型 300 s）
被打断；输出预算 24000 字符；每用户轮软上限 4 / 硬上限 8（仅结果尾部追加提醒，不拦截）；
调度器重型配额 6 / 4。

### 开关怎么用

- 输出预算 `PIFORGE_TOOL_OUTPUT_CHARS`；超时 `PIFORGE_TOOL_GUARD=0` 或 `PIFORGE_TOOL_TIMEOUT_*`；
  调度器 `PIFORGE_TOOL_SCHEDULER=0` 或 `PIFORGE_SCHED_*`。
- codemode 模式与 worker 池上限在设置页「扩展与 MCP → Codemode」（后者也可用
  `PI_CODEMODE_MAX_WORKERS`）。
- 调试日志 `PIFORGE_DEBUG_TOOL_GUARD=1` / `PIFORGE_DEBUG_TOOL_SCHEDULER=1`。
- 完整说明见 [`docs/releases/v0.11.0.md`](docs/releases/v0.11.0.md)。

## v0.10.0 — 边界收口（分支 / 排队 / 看门狗 / 工具调度与超时）

主题：**点了要有反应**。前端把「点了没反应」「点了要等」逐个拆掉；Host 侧新增工具执行
调度器与 shell 超时硬护栏。默认行为有变的三处见「默认行为变没变」。

### 改了什么

- **分支**：下拉改用 `getBranches` 的完整分支图（旧实现依赖只含当前路径的 `tree`，
  `hasBranch()` 恒 false）；多根 `.jsonl` 先合成虚拟根再判分支；切分支可勾「蒸馏要离开的分支」
  （`navigateTree(target, { summarize: true })`，结论以 `branch_summary` 接回目标节点，不破坏前缀缓存）；
  流式期间禁用分支/派生并给出原因，失败不再只打 console。
- **排队消息**：可删除（hover 变红），Host 按 revision 出队，前端乐观更新 + 冲突重拉。
- **看门狗**：`agent.intervene` 同步受理立即回执、投递走后台；强制跳过时工具已跑 >10 s 先
  `abortBash()` 再投递；卡顿只标到真正卡住的那一行（`stuckToolCallIds`）；`verdict` 缺失时
  不渲染结论条（兼容旧 Host）。
- **文件授权走独立 RPC 连接**（`lib/host-files.ts` + `__piforgeFilesHostClient`）：不再和 agent
  事件流共用主连接，工具跑着也能点文件。
- **工具执行调度器**（`agent-host/desktop-tool-scheduler-extension.ts`，默认开）：全局 heavy 4 /
  light 12、单会话 heavy 2 / light 6，超额在本调用的 `tool_call` 钩子里排队；60 s 等不到槽位就
  放弃排队照常执行，15 min 强制回收，`session_shutdown` 清空；codemode / tool_search / 嵌套调用豁免。
- **shell 超时硬护栏**（`agent-host/desktop-tool-guard-extension.ts`，默认开）：`tool_call` 阶段
  补 `input.timeout`（普通 120 s、重型 900 s，上限 600 / 900），非法值修正而非抛错；单批并行 >8
  时只在该批首个超限调用结果尾部提醒一次。
- **提示词**：`BATCHING_RULES` 增补「同一批并行 ≤ 8」「重型命令显式传 `timeout`」，探索改成
  「先 `rg -l` 拿文件名再定向 `read`」。仍是静态常量，前缀 +26 字符。
- **度量**：`npm run measure:prefix -- --summary` 只打 ≤10 行决策数字。
- **打包版 Host 不加载扩展（严重）**：单文件 bundle 漏了 Pi SDK 的 `PI_BUNDLED_NODE` define，
  SDK 以为自己在跑未打包的 dist 树，按 bundle 路径算 alias 加载 `~/.pi/agent/extensions/*`，
  失败被吞掉——Host 就绪、RPC 全通，但用户扩展一条不生效（v0.9.2 起）。已修并加
  `smoke:extension-ui-bundled` 护栏；`dist` / `pack` 也补上 `smoke-packaged-standalone`
  （之前只有 macOS 跑）。

### 默认行为变没变

变了，三处：

1. 不显式传 `timeout` 的 shell 调用会在 120 s（重型 900 s）被打断；常驻进程 / 全量打包请显式传
   `timeout`。
2. 同一 Host 内并行工具调用开始按全局与单会话配额排队（只延后执行，参数与结果不变）。
3. 逐项功能未变：分支下拉的可见性变多属修 bug；蒸馏开关仍**默认关**。

### 开关怎么用

- 关掉调度器：`PIFORGE_TOOL_SCHEDULER=0`；配额与等待走 `PIFORGE_SCHED_*`（`GLOBAL_HEAVY` /
  `GLOBAL_LIGHT` / `SESSION_HEAVY` / `SESSION_LIGHT` / `MAX_WAIT_MS` / `QUEUE_HINT_MS` / `MAX_HOLD_MS`）。
- 关掉超时护栏：`PIFORGE_TOOL_GUARD=0`；阈值走 `PIFORGE_TOOL_TIMEOUT_SECONDS` /
  `PIFORGE_TOOL_TIMEOUT_HEAVY_SECONDS` / `PIFORGE_TOOL_TIMEOUT_MAX_SECONDS` / `PIFORGE_TOOL_MAX_PARALLEL`。
- 蒸馏：分支下拉里的开关，写在 `localStorage["piforge:branch-distill"]`。
- 完整说明见 [`docs/releases/v0.10.0.md`](docs/releases/v0.10.0.md)。

## v0.9.4 — 调用压缩（工具调用次数 / 思考预算）

主题：**同样的任务少问几轮**。不删工具、不降能力，只压缩「模型往返次数」和「thinking 占 output」。

### 改了什么

- **codemode 默认开启，且默认 `only`**（`lib/desktop-settings.ts`）：普通工具不再声明给模型，
  改由一次脚本批量调用（`createCodemodeExtension({ mode })` 下发，**不写** `~/.pi/agent/settings.json`）。
  `agent.updateCodemode` 契约新增可选 `mode`，设置页切换后下一条消息生效（SDK 的 `getMode` 惰性读取）。
- **提示词新增四条批量/预算约束**（`agent-host/prompts/output-style.ts` 的 `BATCHING_RULES`）：
  批量优先、先引用后补测、调用预算（≤15 次模型调用 / ≤45 次工具调用，接近上限先交付结论再问）、
  报错先读完 traceback 再改。纯静态常量，只进一次前缀。
- **截断续读引导改写**（`agent-host/tool-output-budget.ts`）：从「grep/sed 逐段读」改成
  「一次 codemode 脚本批量读，或用 `tool_history_get` 翻页」。只在被截断时出现，稳态零成本。
- **Host 首次启动补写 `defaultThinkingLevel: "low"`**（`agent-host/settings-defaults.ts`）：
  只在该键缺失时写一次，原子写，解析失败即放弃；之后在常规设置里改回来即可。
  不写 `thinkingBudgets`——pi 的 low 预算本来就是 2048。

### 默认行为变没变

变了，三处：新会话默认走 codemode（可在「扩展与 MCP → Codemode」关掉或切回「照常声明工具」）；
新会话默认思考等级 low（常规设置可改）；首次启动会写一行 `defaultThinkingLevel`。
工具集、审批策略、工具输出预算、`onDemandDomains` 均未改动。

### 开关怎么用

- 关掉批量层：「扩展与 MCP → Codemode」开关置为关闭（工具恢复直呼，脚本仍可用）。
- 只想让工具照常声明、不要 `only`：同页「工具呈现方式」选「照常声明工具」（`codemodeMode: "on"`）。
- 思考预算：常规设置 → 默认思考等级（写回 `~/.pi/agent/settings.json`）。

## v0.9.4 — 夜晚模式

### 改了什么

- 常规设置新增「夜晚模式」：跟随系统 / 浅色 / 深色，写入 `localStorage["pi-theme"]`，
  `<html data-theme>` + `color-scheme` 由内联启动脚本先落一次（无闪烁），
  `components/ThemeBoot.tsx` 挂载后校正并在「跟随系统」时监听 `prefers-color-scheme`。
- `app/globals.css`：新增 `:root[data-theme="dark"]` 令牌组（`--color-*` 与旧 `--bg/--text` 系列）；
  规则区里写死的浅色字面量统一换成令牌；历史组件里的 `bg-white` / `bg-[#hex]` 等字面量由
  文件末尾的映射表兜底（`scripts/gen-dark-remap.mjs` 生成）。
- 顺手修掉两处硬编码浅色：`components/FilePanel.tsx` 的 `explorerTokens`（行内覆盖了全局令牌，
  导致文件树在夜晚模式下仍用深色字）；`ChatSurface` 空会话画布改用 `--empty-canvas`。

### 默认行为变没变

没变：默认仍是浅色霜蓝（`system` 时按系统偏好）。不想要夜晚模式可忽略该设置项。

## v0.9.2 — agent-host 冷启动 bundle · 上下文硬顶随窗口缩放

主题：**冷启动从 32s 回到秒级**。host 打单文件 bundle，上下文预算改成跟模型窗口联动。

### 改了什么

- agent-host 打 esbuild 单文件 bundle（`agent-host/bundle/host.mjs`）：冷启动不再逐文件解析
  5,917 个 ESM 模块（图加载 3.1–3.5 s → 0.70–0.74 s）。缺 bundle 时自动回退逐文件树。
- 新增零依赖阶段打点（`agent-host/host-phases.ts`，`[agent-host] [phase] <name> ms=<n> delta=<n>`），
  `bench/startup_stats.py` 解析 `main.log` 出每次启动的 p50/p95 与阶段表。
- **压缩策略默认交回 pi**：不再注册 PiForge 自研的桌面压缩扩展，触发与摘要都走
  pi 原生 `shouldCompact` + `DEFAULT_COMPACTION_SETTINGS`（reserve 16k / keepRecent 20k）。
  自研的「窗口 / 预算 / 硬顶」触发只在 `PIFORGE_DESKTOP_COMPACTION=1` 时接管，
  代码与单测保留，随时可 A/B。
- 预算提示从百分比改为 `已用 / 窗口 token`，分母只有模型窗口，不掺任何压缩硬顶。
- 消息区懒渲染改双阈值滞回（水合 1200px / 卸载 2000px，单阈值会在边界反复抖），
  上滚即锁住贴底接管，解除点是真正距底 < 40px。

### 默认行为变没变

- 工具名、参数形状、UI 协议、session 文件格式、`Startup timing:` 字段名全部未变。
- 默认压缩**完全由 pi 决定**（窗口 − 16k reserve，保留最近 20k token）；PiForge 侧
  不再有任何绝对 token 硬顶，也不再抢占 `session_before_compact` 改写摘要。
- 打包产物多一个 `resources/standalone/agent-host/host.mjs`（约 15 MB）；
  `standalone/node_modules` 仍保留（Next standalone 与用户扩展还在用它）。

### 开关怎么用

- 回到逐文件入口：删掉 `agent-host/bundle/host.mjs` 后重跑 `npm run build:standalone`，自动回退。
- 单独重打 bundle：`npm run bundle:agent-host`；只测启动：`python bench/startup_stats.py`。
- `PIFORGE_DESKTOP_COMPACTION=1` → 回到自研压缩触发（窗口 3 轮 / 45% 预算 / 120k 硬顶 + 四段式摘要）；
  不设 = 交给 pi 原生策略。

### 数字

| 项 | 改前 | 改后 |
| --- | --- | --- |
| host ready（app ready 起算） | 2670 / 2796 ms | **1194 / 1064 / 867** → p50 1064、p95 1194 |
| ESM 模块图加载 | 3.1–3.5 s（5,917 文件） | 0.70–0.74 s |
| UI 可交互（static app url loaded） | p50 982 ms | p50 785 ms |
| 全新拷贝 + 全新 userData 首启（G2 代理） | — | 1799 ms |
| 单测 | — | 1 398 项：1 394 通过 / 0 失败 / 4 跳过 |

详细阶段表与前后对比见 `docs/releases/v0.9.2.md` 与 `docs/optimizations/host-cold-start-bundle.md`。

## v0.9.1 — 子 Agent 轮数阀门修复 · 输出契约 · Pi 核心 1.4.0

主题：**子 Agent 不再两轮被判死**。只改阀门、结算顺序与失败回包，不动并行架构与提示词契约。

### 改了什么

- 子 Agent 轮数上限 **3 → 6**（`PIFORGE_SUBAGENT_MAX_TURNS` 可覆盖），判据修成 `used <= maxTurns`，
  第 `maxTurns+1` 轮才拦；结算顺序改为「空转 → 上下文 → 轮数」，让 progress-guard 有机会生效。
- `ok:false` 回包改为结构化 `need_help`（turns / last_action / reason / next_steps），不再只剩 `Cancelled`。
- 子 Agent 输出契约固化：`patch` 必须是可 `git apply` 的 diff；JSON 只约束最终回复；
  `PIFORGE_SUBAGENT_PROMPT=legacy|contract`（默认 `contract`）可回退。
- Pi 核心 `@earendil-works/pi-*` 1.1.0 → 1.4.0（精确锁定）；接口适配只落在 `agent-host/sdk-adapter.ts`。
- 新增每周自动升级雷达 `.github/workflows/pi-auto-upgrade.yml`（只提 PR，不发版）。

### 默认行为变没变

- 前缀 6 640 tok（干净基线 6 240，本机带 `~/.agents/skills`）、11 个工具、核心四件套 710 tok 均未变。
- 子 Agent 默认契约从「散文 + 3 轮」变为「可应用补丁 + 6 轮」，这是本版唯一有感的默认变化。

### 开关怎么用

- `PIFORGE_SUBAGENT_MAX_TURNS=3` → 回到旧上限；不设 = 6。
- `PIFORGE_SUBAGENT_PROMPT=legacy` → 回到旧提示词；不设 = contract。
- 常驻舰队（`herdr_*`）不受上限约束（`maxTurns = null`）。

详细说明与验证数据见 `docs/releases/v0.9.1.md`。

## v0.9.0 — Watchdog 零 Token 监控 · 人工介入 · 用量条

主题：**卡住看得见，介入点一下**。监控与介入全部在程序层，不产生任何 LLM 请求；
前缀、核心四件套、命中率三个硬数字保持不变。

### 新增

- **无进展看门狗（Watchdog）**：`agent-host/watchdog.ts` + `progress-tracker.ts`，定时器 + 内存
  状态机，**零模型调用、零 prompt 注入**（通知只进内存环形队列，`watchdog.status` 只读回给 UI）。
  两把尺子：`lastActivityAt`（有效进展：成功且不重复的动作 / 正文增量）与 `lastLivenessAt`
  （活的迹象：含工具启动与流式输出）；并发时每个工具按 `toolCallId` 独立建档。
  **默认行为变了：默认开启**（`PIFORGE_WATCHDOG=0` 可完全关闭）。
- **人工介入（HITL）**：`agent.intervene` 三档动作 `skip`（强制跳过）/ `ask_brief`（极简询问，
  默认）/ `ask`（深度诊断），复用既有 steer → 队首排队 → prompt 三条通路，不新增模型直连。
  **默认行为没变**：不点按钮不会发出任何指令。
- **右侧「系统监控」面板**（`components/watchdog/`）：心跳、逐工具计时、疑似阻塞点、退避通知、
  JSON 详情、停滞阈值下拉框；另有三处只读状态灯（会话列表 / 标签栏 / 工具卡）。
  **默认行为变了：面板标签新增一项**（其余面板不变）。
- **用量条 `UsageStrip`**：Token / 缓存命中 / 上下文占用 / 上游额度常驻输入框下方，点开仍是原
  「用量与额度」弹窗。**默认行为变了：统计从底栏迁到输入框下方**（统计位置变化，底栏只留模式与项目名）。
- **窄视口浮层侧栏**：视口 ≤ 1080px 时左右栏改为浮层并默认收起。
  **默认行为变了：仅窄窗口**；宽窗口仍是三栏常驻。

### 变更

- 上游额度只请求一次：`ChatSurface` 拉取后经 props 下传给用量条与弹窗（原先底栏与弹窗各拉一次）；
  `useUpstreamUsage` 另加 `options.enabled` 开关备用（当前无调用方传 false）。
  **默认行为没变**，只是少一次同源请求。
- 思考档位菜单 3 → 4 档（`auto` / `high` / `medium` / `low`），不再按模型能力过滤，不支持的
  档位由后端收敛。**默认行为变了：菜单多出「低质量（low）」**；老会话持久化的 `off/minimal/
  xhigh/max` 仍正常回显。
- 会话状态灯优先级：看门狗红（停滞）> 运行中蓝 > 等待操作琥珀 > 后台完成绿。
  **默认行为没变**，只是停滞时灯变红。
- 停滞阈值可在面板运行期切换（15 / 30 / 60 / 90 秒），只写 Host 内存配置：不重建定时器、
  不重置任务、不产生通知（Host 侧钳制在 5s–10min）。

### 修复

- 图片灯箱「复制」此前永远显示失败：Chromium/Electron 的 `clipboard.write` 只接受
  `image/png`，现在先把当前图重绘成 PNG 再写剪贴板。
- 灯箱优先显示原图（`previewUrl`）而不是发给模型的降采样版本（长边 1568），大图不再糊。
- 灯箱右键菜单 `Esc` 先关菜单再关查看器；工具栏在 Electron 窗口拖拽条下让位（Windows/macOS 分别留白）。
- **其他 / 护栏**：`smoke:agent-host` 增加 `watchdog.status`、`watchdog.task`、`agent.intervene`
  断言（默认阈值 20s、非法 action 拒绝、会话不存在拒绝）；`prefix-measure` 支持
  `anthropic-messages` 形状的探针（缓存断点验证）；新增看门狗 / 介入 / 进度追踪 / 面板 / 路由单测。

### 迁移

- **无强制动作**。默认前缀、核心四件套、声明工具数、命中率均未变（见下表）。
- 想完全回到 v0.8.2 行为：`PIFORGE_WATCHDOG=0`（不建定时器、不记状态，`watchdog.status`
  只回 `{ enabled: false }`）＋ `PIFORGE_ON_DEMAND_DOMAINS=0`（全部工具常驻，前缀回到 6 988）。
- **v0.8.3 未单独发布**，其改动（工具合并 23 → 12、按需域、结果去重、缓存保活）随本版一起
  发布；该部分的迁移说明见下方 v0.8.3 小节。
- **不在本版**：工作区里未提交的自动更新（`electron/app-update*`、`auto-update-controller`、
  `hooks/useAppUpdater`、`components/AppUpdateRow`）与流式合帧
  （`hooks/agent-session/frame-coalescer.ts`）仍是 WIP，未进入 v0.9.0，也没有默认开关。

### 数字（与 v0.8.3 一致，无回归）

| 项 | v0.8.3 | v0.9.0（默认） | 口径 |
| --- | --- | --- | --- |
| 静态前缀 | 6 244 | **6 244**（记录型复测 6 240，±4 为仓库文档体积） | 记录型 provider |
| 声明工具数 | 11（`shell` 按需）/ 12（全常驻） | **11 / 12**（不变） | `measure:prefix` |
| 核心四件套 | 710 tok | **710 tok** | `measure:prefix` |
| 稳定段命中率 | 99.5% / 97.98% | **99.5% / 97.98%** | 记录型 / 真实 deepseek 30 轮 |
| 自动压缩 | 关闭 | **仍然关闭** | `rpc-manager.test.ts` |

### 验证

- `npx tsc --noEmit` 0 错；`npm run lint` 0 error（4 warning）。
- `npm run smoke:prefix-budget` 退出码 0（默认 6 240 / 11 工具 / 核心 710；3 轮 cacheRead 命中 99.5%）。
  口径注意：`HOME` 下若有 `~/.agents/skills`，`<skills>` 段会进 system prompt（+1 598 字符 ≈ +400 tok →
  prefix 6 640），属于环境差异，不属于代码回归；上表数字取清空技能目录后的口径。
- `npm test` 1 253 项：1 248 通过、3 项按平台跳过。另有 2 项失败位于**未跟踪的 WIP 测试**
  （`electron/auto-update-controller.test.ts` 缺 `.ts` 后缀的 import、`lib/agent-host-client.test.ts`
  等待尚未实现的握手重试），不属于本版改动。

## Unreleased — v0.8.3（随 v0.9.0 一起发布，见上）

### 改了什么

- **工具合并 23 → 12**：20 个扩展工具按域收成 5 个多态工具（`browser` / `shell` / `fleet` /
  `orchestrator` / `memory`，用 `action` 分派），核心四件套 `read`/`bash`/`edit`/`write`
  的 schema 不变（710 tok）。旧工具名仍可被工具内部调用，UI / 审批 / i18n 沿用旧名。
- **缓存保活与首轮预热**：CacheWarming 首次真正接到设置上（桌面默认 `idle`），设置页显示
  实际生效的模式与状态；恢复会话时用 `maxTokens:1` 预放一次前缀（实测预热只花 16 tok）。
- **工具结果去重**：同文件同区间的重复 `read`、同命令的重复 `bash` 不再整段回放
  （相同输出一句话、输出变长只回尾部差异）；错误与非零退出永远完整返回。
- **按需工具域**：中频域 `shell` 默认不声明，首次用时 `tool_search` 激活后常驻；
  `tool_search` 只返回可调用的 wire name，并按 canonical 顺序重排 active（消除激活时的一次额外前缀写入）。
- **设置页「按需工具域」多选**：写 `desktop-settings.json` 的 `onDemandDomains`，
  显示实际生效列表与来源。

### 默认行为变没变

| 项 | v0.8.2 | v0.8.3（默认） |
| --- | --- | --- |
| 声明工具数 | 23 | **12**（其中 `shell` 首次使用时激活） |
| 静态前缀 | 8 146 tok | **6 244 tok**（核心四件套 710 不变） |
| 缓存保活 | UI 显示假 `off`，实际未接管 | 桌面默认 `idle`，设置页显示真实状态 |
| 工具结果 | 重复内容整段回放 | 重复内容去重，错误完整 |
| 自动压缩 | 关闭 | **仍然关闭**（无自动压缩） |

### 开关怎么用

`PIFORGE_ON_DEMAND_DOMAINS`（环境变量）与设置项 `onDemandDomains`：

| 取值 | 含义 |
| --- | --- |
| `0` | **全部常驻**（想回到「每轮都带完整 schema」就用这个） |
| `1` | **兼容别名**：`memory` + `orchestrator` 按需（不是「全按需」，这是第 3–5 步的历史语义） |
| `shell` / `browser,shell` | 显式列表：列出的域按需，其余常驻 |
| 未设置 | 读设置项 `onDemandDomains`；设置项也没写过 → 默认 `shell` |

- **优先级：环境变量 > 设置项 `onDemandDomains` > 默认值（`shell`）**。
  环境变量存在时设置页的勾选被禁用，并提示来源。
- 默认只有 `shell` 按需；`memory` / `orchestrator` 实测按需是负收益，**默认常驻**；
  勾选它们只给黄色提示，不禁止。
- 设置项改动**对新建会话生效**，当前会话需重新加载。
- 老用户如果之前用过 `=1`：行为不变（一直是 memory + orchestrator）。
