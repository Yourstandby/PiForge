<div align="center">

<img src="./public/logo.svg" width="96" alt="PiForge" />

# PiForge

**给 Pi Coding Agent 配一张安静的三栏工作台**
*Local-first desktop workbench for the Pi coding agent — multi-session, multi-agent, collaborative, cache-aware.*

[English](./README.md) · **简体中文**

[![Release](https://img.shields.io/github/v/release/Yourstandby/PiForge?sort=semver)](https://github.com/Yourstandby/PiForge/releases)
[![CI](https://github.com/Yourstandby/PiForge/actions/workflows/ci.yml/badge.svg)](https://github.com/Yourstandby/PiForge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Pi Core](https://img.shields.io/badge/pi--coding--agent-1.12.0-111)](https://github.com/earendil-works/pi)

v0.15.1 · Windows / macOS / Linux · 内置 Pi Coding Agent，无需单独安装

</div>

---

## 这是什么

Agent 在终端里跑得很好，直到你同时开三个项目、想看清它到底烧了多少 token、想在中途叫停一次写操作，
或者想让它自己再拉两个子 Agent 去调研 —— 终端就开始捉襟见肘。

PiForge 把这一整套搬进一个原生窗口：

- **左栏**：按工作目录归组的项目与历史会话
- **中间**：多标签对话、实时流式、运行中队列
- **右栏**：文件树与查看器、内置浏览器、终端、Git、Agent 舰队、编排、协作黑板、插件

主 Agent 负责改代码，子 Agent 只读调研与审计，各自独立上下文。推理、文件读写、会话记录全部留在本机。

---

## 功能

### 会话与工作台

| 功能 | 说明 |
|---|---|
| **多标签对话** | 同一项目并发多条会话，标签可切换、可关闭、可恢复 |
| **项目归你管** | 项目按 CWD 自动归组，可重命名、可从侧栏移除 —— 只写本地偏好，不删会话、不碰目录 |
| **双轨分支** | 物理 Fork（独立会话文件）与会话内回退两条路径，配合分支导航器对比不同试错结果 |
| **会话导出** | 任意会话导出为 HTML 或 Markdown，便于归档与分享 |
| **检查点与 bundle** | `npm run checkpoint` 把工作区（含未跟踪文件）钉到 `refs/piforge/checkpoints/*`，不碰你的 index；`npm run session:bundle` 产出一个 JSON 文件 —— 转录、补丁、环境、复现命令，出口脱敏且逐项 sha256；`npm run grants` 打印那次会话被允许做什么 |
| **右侧工作区** | 文件树 / 查看器、内置浏览器（多标签，含域名权限）、终端、Git 面板（worktree、branch clone）、舰队、编排、插件、MCP 资源 |
| **原生外壳** | 系统托盘常驻、关闭窗口先问（最小化到托盘 / 退出，可记住选择）、自动更新检查 |
| **外观与语言** | 浅色 / 深色 / Glacier 三套主题，中文 / English 界面（可跟随系统）；每一处可见文案都走同一份词典，切语言后不留中文 |

### 上下文与成本

- **缓存友好的 plan 模式**：工具声明只由工具预设决定，计划段落以尾部 `display:false` 消息注入 ——
  在 plan 与执行模式之间来回切换，请求前缀字节不变，不会整段重发历史。
- **上下文可视化与压缩**：环形占用量提示 + 四段式摘要，压缩摘要固定中文、默认只接管正文。
- **Token 账本**：只累计真实 `usage`，按会话隔离；流式阶段没有数字就不显示数字。
  用量按 < 1000 精确、≥ 1000 一位小数缩写（`2.9K` / `69.8K`）。
- **无进展看门狗**：默认 90 秒无有效进展才亮红灯（预设 90 / 120 / 300 / 600 秒），长活不再被误杀。
- **可测的预算**：`npm run measure:prefix` / `measure:long-session` / `measure:increment`
  给出前缀命中率与单轮增量，数字归档在 `docs/measurements/`。

### 模式与安全边界

- **plan / ask / full 三模式**：plan 只能读，写操作在执行期被拒（理由 `Plan mode: planning only`）；
  ask 对敏感工具先弹确认；full 全速执行。模式随会话持久化。
- **工具预设**：`none` / `default` / `full` 三档，决定模型能看到哪些工具。
- **文件授权链路**：访问范围按授权根目录 + 路径策略校验，「文件不存在」与「越权」分开报。
- **codemode 默认 `only`**：脚本在沙箱 worker 里跑，不默认放开全部能力。
- **单轮工具调用上限可配**：默认 12/24 次（Loop 轮次 120 次），在工具守卫设置里按需放宽。
- **扩展 UI 原生桥**：扩展的 confirm / select / input / editor / notify 走原生弹窗，不退回终端。

### 多智能体

- **子 Agent**：`spawn_agent` 拉出独立上下文的只读调研者；结果带「有无测试/构建证据」标记，
  未验证的结果不会被当成已验证。
- **常驻舰队**：`herdr_*` 工具管理多个长期 Agent，各自会话、各自状态。
- **编排**：并行 worker 在独立 Git worktree 里干活，报告与改动文件回到主会话。worker **默认没有 shell**，
  要跑命令必须由 spawn 方显式传 `allowBash`（worktree 只是工作目录，不是沙箱）；
  `orchestrator_merge_back` / host 的 `orchestrator.merge` 通道把隔离成果合回主干
  （`--no-ff`、冲突自动回滚、只允许已结束的 worker）。
- **协作面板**：同一个会话里切到「协作」，右侧任务流按 Director / Coder / UI / QA / Ops 展开谁在做什么，
  Gate 用事实判定能否交付。详见下面的 [协作](#协作) 一章。
- **可观测**：运行中工具徽章、工具调用统计、流健康提示（重连与握手阶段分开表达）。
  静默断掉的流（无待收尾 `agent_end` 且 90 秒无进展）会被 abort 并重发，不再堵死后续每条消息；
  被放弃那一轮的增量事件在 3 秒内丢弃，不会拼进新气泡。

### 扩展生态

- **MCP**：全局 `~/.pi/agent/mcp.json` 与项目 `<cwd>/.pi/mcp.json` 两级配置，可视化增删与资源浏览。
- **Skills / Extensions / Plugins**：统一 UI 管理启用、诊断与安装。
- **模型与供应商**：多模型随时切换、辅助模型（小模型干杂活）、自动路由、自定义 OpenAI 兼容 provider。
- **Pi 核心可换**：三个 `@earendil-works/pi-*` 包精确锁定 1.12.0，界面内可查询与切换版本。

---

## 协作

终端给你一个 Agent、一条对话。PiForge 让一个会话可以是一支小队 —— 更重要的是，让这支小队的事实彼此对得上。

| 概念 | 是什么 |
|---|---|
| **席位** | Director / Coder / UI / QA / Ops。每个席位有一张工卡（`seat-config.json`：名字、System Prompt、工具白名单）、自己的会话与状态徽章。席位可以是常驻舰队 Agent，也可以是临时子 Agent |
| **黑板** | append-only 的板（`note / claim / question / answer / artifact / task / grant`），人、主 Agent、每个子 Agent 都往上写。协作记录在板上，不在对话里 |
| **派活** | 板上出现 `assign` 就起一个真 Agent。判定在宿主侧，所以面板关掉也照跑；按 `(seq, 席位)` 幂等 |
| **闸门** | 准入、产物、命令、派活、人审五类闸门。它们用事实回答「能不能交付」，不看措辞 |
| **Loop** | `loop_run` 在 `integration/<id>` 分支上规划、派活、验收、合流，只为五个理由停下 |

### 事实来源是一块板，不是聊天

- **一个 `seq`，一个权威**：编号由宿主统一发放。子 Agent 与舰队 Agent 写本地板，宿主进程外的 Agent 走远端通道 ——
  两个进程不会各数一套编号把游标弄坏。
- **作用域折到发起方**：子 Agent 的写入落在派它的那个会话上，同时保留自己的作者身份。
  没有这一层，四个 worker 各有一块自己的板，谁也没看见谁。
- **claim 是租约**：占住一段文件，`-` 释放，过期可被接手。授权（`cap:<agentId>:<skill|mcp>:<id>`）
  在派活时变成真正交出去的能力表 —— 面板与运行时读同一份记录，「已授予」和「能用」不会分叉。

### 小活用队列，不新开 Agent

`serial-change`（改一行也算）进每席位的串行队列，不必每次付一次 Agent 冷启动。超预算的活被标记 `stalled` 并上报，
队列**不会自己开下一单** —— 同一个 checkout 上两个 writer 把文件搅在一起，是回滚不掉的。

### 闸门用事实判定，默认是「什么都别做」

| 闸门 | 它问什么 | 默认 |
|---|---|---|
| 准入 | 每个子 Agent 有校验证据、板上有交付物、没有未决提问、没有还在跑的东西 | 协作模式内开 |
| 产物 | 契约要求的文件真的在 —— `verify` 绿了从来没证明文件写出来了 | 开 |
| 命令 | 验证命令真过了 | 开 |
| 派活 | 这一轮跨了两个顶层目录却没派活。就算绕过，板上也会留一条 solo 留痕 | **关**（`solo:<理由>` 写在 refs 里放行） |
| 人审 | 需要有人点头 | 落盘持久化 |

人审门是**可恢复的状态**，不是暂停键：重启、换个会话、人十分钟后才回来，看到的是同一个待批。

### Loop 无人值守，但要停就停得住

`loop_run` 不碰你的分支 —— 它合到 `integration/<projectId>`。默认 `dryRun`（只调度、只出 trace，什么都不写），
只为 `complete`、`awaiting-approval`、`stalled`、`budget-exhausted`、`integration-verify-failed` 停下。
`replan --apply` 不动就是预览。

普通对话也有**运行档位**按钮（在 loop 按钮旁）：切到 `复杂` 本轮直接走 Loop 预算（tokenCap 5,000,000、`quality_first`、单轮 120 次工具调用），默认档一字不变。

### 工作台只给结论

- 中间栏每轮只展开**首段**，其余折叠；仍在流式输出、或含工具失败的轮次，永不折叠。
- 左栏把同一 Agent 连续的调用收成一个**回合段**（180 秒窗：首条工具、条数、失败数、耗时），失败默认展开。
- 计划进度接到输入框上沿（「第 3 步 / 共 7 步 · 正在做什么」），准入检查只列卡住的那几行，协作面所有颜色都来自 token。

**怎么开始**：把会话切到「协作」→ 直接说目标（「把鉴权检查挪进 middleware」）→ 调度员把它派给某个席位，
或者你自己在板上写 `assign`。你不写，什么都不会起。

---

## 最新版本 v0.15.1

主题：**普通对话的运行档位、宿主侧 Loop 闸门、更快的排队与前缀缓存。**

- **运行档位「复杂」**：loop 按钮旁的两字按钮把本会话的单轮预算放宽（tokenCap 5,000,000、`quality_first`、单轮 120 次工具调用）；默认档一字不变。
- **Loop 闸门搬到宿主**：planner 拆解、metric 硬闸、baseline 进 git、测试质量门、预算/耗时/失败熔断、自适应路由、ThoughtTrail 落盘。
- **排队与中断**：「立即发送」先 abort 再派发；abort 有上限且先杀 bash；排队气泡留在对话里。
- **前缀缓存**：codemode / MCP 段首次锁存后整会话冻结，工具族按需发现（空项目 10.7k → 8.2k tokens）。
- **稳定与核心**：宿主老生代堆 192 MB → 512 MB；Pi 核心 1.12.0；DeepSeek 人民币计价改官方高峰价。
- **界面**：内置浏览器多标签、`/` 浮层分组、转录跳过无正文中间消息、协作场 token 预算实时更新。

完整变更：[CHANGELOG.md](./CHANGELOG.md) · [docs/releases/v0.15.1.md](./docs/releases/v0.15.1.md)
---

## 安装

从 [Releases](https://github.com/Yourstandby/PiForge/releases) 下载对应安装包：

| 平台 | 产物 | 首次运行 |
|---|---|---|
| Windows | `PiForge-Setup-x.y.z.exe`（安装包）/ `PiForge-x.y.z-win-x64.zip`（免安装） | SmartScreen 拦截时选「更多信息 → 仍要运行」 |
| macOS | `PiForge-x.y.z-mac-universal.dmg` / `.zip`（Universal，Intel + Apple Silicon） | 右键 →「打开」，或 `xattr -dr com.apple.quarantine /Applications/PiForge.app` |
| Linux | `PiForge-x.y.z-linux-amd64.deb` | deb 未签名，需 `sudo dpkg -i`；自动更新走 `latest-linux.yml` |

> 安装包尚未做代码签名，系统会拦截，属预期行为；请用上面的方式手动信任。

## 从源码运行

要求 **Node 24**（与 CI 同版本）与 npm，Windows / macOS / Linux 均可。

```bash
git clone git@github.com:Yourstandby/PiForge.git
cd PiForge
npm install

npm run dev                 # 浏览器模式：http://localhost:30141（前端 HMR）
npm run dev:electron:hot    # Electron 窗口 + HMR（连已在跑的 next dev，没有就代起）
npm run dev:electron        # Electron 窗口，读 out/ 静态导出
npm run setup:hooks    # 一次性：装 pre-commit 闸门（verify --precommit）
```

> `dev:electron` 加载的是 `out/` 下的静态导出。若 `out/` 落后于 `app/ components/ lib/ hooks/ public/`，
> 前置护栏会直接报错并提示先跑 `npm run build:static` —— 否则你会一直对着旧 UI 调试。
> 只想警告不拦：`PIFORGE_SKIP_STATIC_FRESHNESS=1`。
> 改前端想「保存即见」，用 `dev:electron:hot`：窗口连**同一条** `next dev`（`next dev` 有
> `.next/dev/lock` 单实例锁，各起一条必然抢锁失败），桌面壳里也有 HMR；脚本还会剥掉
> 从 PiForge 内置终端继承的 `ELECTRON_RUN_AS_NODE` / `PIFORGE_AGENT_*`（要保留设
> `PIFORGE_DEV_KEEP_HOST_ENV=1`）。
> 改 `agent-host/*.ts` 时 `npm run dev` 会自动重建并重启 Host，渲染进程自动重连。

常用脚本：

| 脚本 | 用途 |
|---|---|
| `npm run dev` / `dev:electron:hot` / `dev:electron` | 浏览器 / 桌面（HMR）/ 桌面（静态导出）开发模式 |
| `npm run build:static` | Next 静态导出到 `out/` |
| `npm run build:agent-host` / `build:electron` | 编译 Host / 主进程 |
| `npm run dist` | 完整打包（静态导出 + Host + Electron + 安装包 + 冒烟） |
| `npm run verify` | 唯一验证入口（默认 `--changed`，`--full` 为合并闸门） |
| `npm run setup:hooks` | 装 pre-commit 闸门（`verify --precommit`） |
| `npm run checkpoint` | 把工作区（含未跟踪文件）钉到 `refs/piforge/checkpoints/*`，可用 `git worktree` 从检查点派生分支 |
| `npm run session:bundle` | 单文件会话 bundle：转录 + 补丁 + 环境 + 复现命令（密文脱敏） |
| `npm run grants -- <bundle>` | 打印那次会话被允许做什么（路径、域名、凭据、桌面） |
| `npm run smoke:agent-host` | Host 启动与 RPC 冒烟 |
| `npm run measure:prefix` | 前缀缓存命中率度量 |

---

## 架构

**三进程 + 单管道，无内部端口。**

<pre><code>
┌──────────────┐   preload RPC    ┌──────────────┐   命名管道    ┌────────────────┐
│  Renderer    │ ◀──────────────▶ │ Electron     │ ◀───────────▶ │  Agent Host    │
│  (Next.js)   │                  │ Main         │               │  Pi SDK / 工具  │
└──────────────┘                  └──────────────┘               └────────────────┘
       ▲                                  │
       └──── piforge://app（静态导出）──────┘
</code></pre>

| 进程 | 职责 | 禁止 |
|---|---|---|
| **Renderer**（Next.js） | UI 渲染、交互、通过 preload 桥发 RPC | 直接 import Pi SDK、spawn 进程、读写 `~/.pi/agent/` |
| **Electron Main** | 窗口、托盘、更新、`piforge://` 协议转发 | 承载业务逻辑、绕过 Host 读写会话 |
| **Agent Host** | AgentSession、工具执行、受管进程、LTM、文件授权、子 Agent、MCP | 渲染 UI、依赖 Next 运行时 |

- 打包后渲染进程加载 `piforge://app/` 静态资源，`/api/**` 由主进程经命名管道转给 Host ——
  没有 localhost 端口可连，CSP 也不需要为任何端口开口子。
- Host 默认以 `ELECTRON_RUN_AS_NODE` 子进程启动（`PIFORGE_HOST_TRANSPORT=utility` 可切 Electron UtilityProcess），
  堆上限、env 隔离与退出语义都有单测守着。
- 边界契约与演进理由见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。

---

## 质量与验证

```bash
npm run verify          # 唯一入口；默认按改动（--changed），提交前用 --precommit
npm run verify --full   # 合并闸门：带堆上限的 lint + 类型检查 + 全量测试 + Host 冒烟 + 前缀护栏
npm run verify --ci     # 与 CI 完全一致（同一份步骤定义、同一个文件）
```

步骤定义只在 `scripts/lib/verify-steps.mjs` 一处，本地与 CI 不会再漂移；每次运行追加到
`docs/measurements/verify-trend.csv`。由于 pi 宿主给子进程设 `NODE_OPTIONS=--max-old-space-size=192`，
堆上限走三层防线（仓库 `.npmrc`、`scripts/lib/node-env.mjs`、`npm run check:node-env`），
`tsc` / `next build` / `node --test` 不再「本地红、线上绿」。`npm run lint`、`npx tsc --noEmit`、
`npm test` 仍可单独使用。

仓库里还有一组不靠人工盯的冒烟脚本：`smoke:static-fresh`、`smoke:packaged-static`、
`smoke:packaged-layout`、`smoke:agent-isolation`、`smoke:extension-ui`、`smoke:host-reconnect`；
启动耗时、进程内存、增量 token 都有对应度量脚本，历史数据在 `docs/measurements/`。

## 目录结构

| 目录 | 内容 |
|---|---|
| `app/` `components/` `hooks/` | Next.js 渲染层：三栏界面、对话、面板与设置 |
| `lib/` | 跨进程共享逻辑：模式与工具策略、路径授权、会话模型、格式化 |
| `agent-host/` | Agent Host：Pi SDK 适配、工具、MCP、子 Agent、LTM、看门狗 |
| `electron/` | 主进程：窗口、托盘、`piforge://` 协议、命名管道桥、更新 |
| `contract/` | 主进程 ↔ Host 的类型化协议 |
| `scripts/` | 构建、冒烟、度量、发布脚本 |
| `docs/` | 架构契约、发布说明、度量与研究记录 |
| `bench/` | 启动与资源基准 |

## 文档

- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) —— 三进程边界与通信契约
- [CHANGELOG.md](./CHANGELOG.md) —— 逐版本「改了什么 / 默认行为变没变」
- [docs/releases/](./docs/releases) —— 各版本发布说明与安装提示，每版英文默认 + 中文另存（[索引](./docs/releases/README.md)）
- [docs/measurements/](./docs/measurements) —— 前缀缓存、增量、启动与内存数据
- [CONTRIBUTING.md](./CONTRIBUTING.md) / [AGENTS.md](./AGENTS.md) —— 参与开发与给 Agent 的工程约定

## 致谢

- **[Pi Coding Agent](https://github.com/earendil-works/pi)** —— 整个工作台的地基：AgentSession、工具与扩展体系都来自它。
- **[T3 Code](https://github.com/pingdotgg/t3code) 的 UI** —— 界面上的许多做法直接学自它的设计：文件类型图标的配色分档、
  设置页的结构原语与折叠分组、输入框上方的上下文 chip、对话右上角的仓库卡、转录里的文件引用 chip 与行内代码样式、
  思考条目的图标。它把这些细节摊开在开源里，省了我们大量试错。图标与配色只是参照，实现全部由本仓库自己写。
- **[Next.js](https://nextjs.org/)**、**[Electron](https://www.electronjs.org/)**、**[React](https://react.dev/)**
  及 `package.json` 里的其余依赖。

## 许可证

MIT License，详见 [LICENSE](./LICENSE)。
