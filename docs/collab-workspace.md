# 协作工作台（Collab Workspace）

一个会话的整块协作画布：**左栏协作流水 + 右栏任务流（单泳道）**。设计稿在
`PiForge_UI/`（已冻结，只当设计参照，不再在那里开发）。

## 入口与形态（与协作开关联动）

- **点标签栏右端的「协作」= 中间这一栏直接切成「聊天 | 任务流」**：
  `Workbench` 在标签行里加一列 `CollabSurface`（42%，300–640px），文件面板宽度归 0
  让位；切回「单 Agent」文件面板原宽复原。
- **为什么中间列保留聊天、不整块换成工作台**：整块换掉就没有输入框了 —— 协作时
  恰恰要边看流水边下指令。原型左栏本来就是"agent 说话 + 底部输入"，中间这栏是真
  聊天，语义一致。想要"什么都不要、只看板"的话用「展开」的全屏工作台。
- **左栏为什么不复刻原型那套聊天气泡**：产品的聊天（代码块 / 终端 / 工具卡片）已经
  在 `ChatSurface/Transcript` 里，再画一套就是两套聊天。原型左栏的语义就是"agent
  说话"，这里直接用真的那一份。
- **「展开」→ 全屏工作台**：覆盖层（`z-60`，portal 到 `body`，`Esc` 关闭），
  左流水（黑板 + 工具调用合成时间线）+ 右任务流 55/45，<1024px 降级单列。
- **底部提示条**：「让主 Agent 拆任务」只往左侧输入框预填一条拆分指令，不偷偷派生。
- **文件在协作界面里打开会自动切回单 Agent**：文件浮层长在文件面板里，不切回就被
  协作界面盖住，点了等于没反应。协作界面是监视器，不是编辑器。
- 抽屉在两种形态里是同一个组件，选中态各自持有。

## 默认团队（4 个席位 + 主 Agent）

设计稿里在场的那 5 个人：主 Agent（会话本身）+ **Coder / UI / QA / Ops** 四个席位，立绘分别
是 DeepSeek / Gemini / GLM / Grok（`lib/collab/team.ts`）。

- 席位卡 `placeholder: true`：状态一律 idle、进度不显示、不参与计数 / 流水 / gate —— 它们
  是"还没派活的位子"，不是假装在干活的 Agent。
- 真实子 Agent 同名即接管（派了个叫 `QA` 的，QA 席位卡就被真实节点替换）；席位数固定 4，
  真实子 Agent 够了就不再补位。
- 单测里 `buildView({ team: false })` 不画席位，面板调用时传 `team: true`。

## 界面构成（协作模式）

```
┌ 顶栏：协作工作台 · 会话 · 运行/归档计数 · 能力 · 展开 · 切回单 Agent ┐
│ 任务分配 · 汇报（55%）                │ 任务流（45%）                  │
│ - 黑板行（note/claim/question/...）    │ - 招募条：策略 / 名额 / 派发表单 │
│ - 工具调用行                          │ - 主 Agent → 子 Agent 泳道     │
│ - recruit 派生卡                      │ - 放行 gate / 归档行          │
│ 底部 composer：写黑板（kind 三选一）   │                               │
└───────────────────────────────────────┴───────────────────────────────┘
```

- **任务分配 · 汇报面板**（`TaskThread`）和主聊天不是一回事：主聊天是「人 ↔ 主 Agent」
  的对话，这块是黑板流水（人在上面派活、子 Agent 认领/提问/交产物）。协作模式下主聊天
  收起（不卸载），切回单 Agent 立刻回来。
- **composer 写的是黑板**：`POST /api/board` → Host `board.post`，作者角色由 Host 写成
  `user`（模型/人互不冒充）。主 Agent 下一轮 `board` 工具就能读到。
- **招募**：策略 `ask/auto/off`（本机偏好），名额每人 2 / 全局 9；`ask` 先落虚线待批准卡，
  批准才真的派生。派生走 `POST /api/subagents {action:"spawn"}` → Host `subagents.spawn`
  → 既有 `spawnSubagent`（不 await，进度靠 `subagents` SSE）。
- **能力面**：列出项目 MCP 服务并用 `/api/mcp/toggle` 启停；按 Agent 授权没有 Host 支持，
  面板里写明是「项目级」。

## 数据来源（全部真实，无示例数据）

| 视图字段 | 来源 | 派生方式 |
|---|---|---|
| 子 Agent 节点 | `/api/subagents/events`（SSE 快照） | 只收 `parentSessionId === sessionId` |
| 舰队 Agent 节点 | `/api/fleet/events`（SSE 快照） | 同上 |
| 主 Agent 节点 | 合成，id = `session:<id>` | 状态取子级聚合（blocked > working > thinking > idle）；进度 = 已归档且已校验的子级占比 |
| 状态色 | `subagent.status` + `herdr.status/activity` | running+有运行中工具 → working；running 无工具 → thinking；完成未校验 / 失败 → blocked；完成已校验 → idle |
| 进度 | 工具调用完成比 | 终态直接 100；活动态 = 已完成工具/总工具 × 92（上限不显示假 100%） |
| 流水 | `/api/board?since=<head>` 3 秒增量 + 每个 Agent 的 `toolCalls` | 合成一条时间线，按 `at` 排序；同作者 2 分钟内并组 |
| 交接总线 | 主 → 子各一条 | 连线段颜色取该子 Agent 的实时状态（同一份数据画卡片和画线） |
| 放行 gate | 派生（泳道终点） | 4 个条件：全部子 Agent 通过校验 / 黑板有 artifact / 无未决提问（question 与 answer 配对抵消）/ 无运行中子 Agent |
| 归档行 | `state === "archived"` | 终态（completed/failed/cancelled、stopped/crashed/exited）收成一行，展开可见 |
| 抽屉 | 节点字段 + 该作者的黑板行 + 工具调用 | 只展示真实字段；`停止` 走 Host 已有 `/api/subagents` / `/api/fleet` 的 `stop`（两次点击确认） |

## 协作开关到底管什么（现状要说清）

- **界面层**：开关 → 右栏协作标签（已接）：切到「协作」就打开右栏并落到这块板上。
- **Agent 层**：开关**不影响**模型行为。原因：`board` 工具在 `desktop-board-extension`
  里 `defaultActive: true`，子 Agent / 舰队的黑板作用域 `board-scope` 也已经常开；
  `desktop-collab-guidance-extension` 注入的是"同一项目并行多会话"的协作协议，
  和这个开关不是一个概念（它管的是不踩别人的文件，不是拆分任务）。
- 要让「单 Agent = 不许派生」真正成立，需要动 Host：把 `collab` 做成会话模式维度
  （工具集 gating + 一段"拆分子任务"的 prompt 附加项 + 模式持久化）。那是契约改动，
  不在这版 UI 的范围里，代码里也没有假装它已经生效。

## 刻意没做的（设计稿里有、契约里没有）

- **技能/MCP 授权面、招募策略与名额、交付清单勾选**：当前 `board / subagents / fleet`
  三份契约没有对应字段，也没有写入接口。为了不出现「点得动但没反应」的假按钮，这一版
  不做；等后端补上（例如 board 增加 `grant` 类记录、subagents 增加 spawn 代理）再落地。
- 头像的"模型身份"：真实数据里没有模型名，所以立绘按 `id` 做 FNV-1a 稳定派生，
  只当身份图形用，**不冒充"这是某个模型"**。

## 文件

```
lib/collab/model.ts                 视图模型与全部派生（纯函数，无 React）
lib/collab/model.test.ts            7 条派生规则测试
hooks/useCollabWorkspace.ts         数据层：两条 SSE + board 游标轮询 + 条件秒表
components/collab/AgentAvatar.tsx   立绘头像（圆角矩形竖幅 + 主色光晕 + 状态点）
components/collab/CollabStream.tsx  左栏流水
components/collab/CollabBoard.tsx   右栏任务流 + gate + 归档行
components/collab/CollabDrawer.tsx  覆盖式抽屉（唯一写操作：停止）
components/collab/CollabWorkspace.tsx  外壳：portal、键盘、响应式
public/collab/*.webp                15 张 256px 立绘，共 117KB（原 2.9MB）
```

## 验证

- `node --test lib/collab/model.test.ts` → 7/7
- `npx tsc --noEmit` → 干净
- `npx eslint components/collab hooks/useCollabWorkspace.ts lib/collab ...` → 0 error
  （AgentRailPanel 里 4 条 warning 是改动前就有的 `exhaustive-deps`）
- 未做：真机窗口里跑一轮真实协作会话（需要 Agent Host 真的有子 Agent 在跑）。

## 交互细节（对齐设计稿的那几处）

- **泳道悬停联动**：悬停一张卡时其它轨的交接线降到 30% 不透明度，卡本身加一层轻阴影。
- **抽屉让位**：抽屉打开时任务流列在 `lg` 档加 `pr-360px`，卡片不会被盖住；窄屏抽屉直接覆盖。
- **双击头像放大**：`ZoomDialog` 220px 大图 + 名字/职责，点背景或关闭退出。
- **本机立绘覆盖**：抽屉里 15 张缩略图，按 agent id 存 localStorage（`piforge.collab.avatar.<id>`），
  换本机不影响别人，也不进会话记录。
- **门禁动作**：「让 Agent 修」写一条 `question` 黑板记录；「放行」在门禁通过后写一条 `answer`
  审计记录。gate 本身仍由事实派生，按钮不改状态。
- **快捷键**：`A` 批准 / `R` 拒绝（作用于待批准卡）/ `N` 招募；输入框里不接管。
- **窄屏**：`<1024px` 单列（流水上、任务流下）。

## 已知限制

- 工作台打开期间会再开两条 SSE（subagents / fleet）—— 只在覆盖层挂载时存在，关闭即销毁；
  如果以后觉得重复，可以把 Agent rail 的订阅抽成共享 store。
- 深色主题沿用 `app/globals.css` 里对字面色值的既有重映射，没有单独一套暗色材质。
- 抽屉是非模态（`aria-label` + Esc），不做焦点陷阱：它不遮住左侧流水，边看边点更顺手。
\n## 一比一复刻：分三步\n\nTailwind 近似收敛不到设计稿（间距、阴影、--av-k、mono meta 字距都是手调的）。要完全一致只有一条路：搬设计稿的 CSS + 搬它的 DOM 结构，不重画。\n\n1. CSS（已完成）：components/collab/collab.css 由 PiForge_UI/App.jsx 的 CSS 原文导出，每条选择器加 .pf-collab 前缀避免撞名（463 处）。设计稿改这里，不维护第二份。\n2. 外壳（待做）：CollabSurface 换成 div.app > header.top + div.split，注入该 CSS，root 加 data-motion。\n3. 内部（待做）：左栏 .chat（.msg/.msg-body/.code/.tool）、右栏 .board（.slot/.node/.gate/.archived/.recruit）、.drawer，逐个把 Tailwind 类名换成设计稿类名；数据仍走 buildView。\n