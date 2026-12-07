# 轮次 A/B：codemode 呈现模式不是「轮次多」的元凶

> 起因：协作 + codemode 那一批优化之后，真实使用里报「轮次多、解决问题慢、token 多」。
> 第一反应是把 `codemodeMode` 默认从 `only` 改回 `on`（`0fe7a57` 反过来改过一次）。
> 本文先量、再改 —— 结论是**模式不决定轮次**，第三次翻默认值没有收益。
>
> 工具：`scripts/measure-long-session.mjs`（本轮新增 `--codemode on|only|off`、
> `--scenario rounds` 与轮次统计）。真实模型 `deepseek-flash`，临时 agentDir，不写 `~/.pi`。

## 1. 方法

```bash
npm run build:agent-host

# 4 个固定任务：探索 + 结论，全部只读，逐步依赖不同
node scripts/measure-long-session.mjs --scenario rounds --turns 4 --codemode only
node scripts/measure-long-session.mjs --scenario rounds --turns 4 --codemode on
```

任务（同一会话内 4 轮，两臂完全一致）：

1. 找 `agent-host/tool-output-budget.ts` 的默认输出预算常量 + 覆盖它的环境变量；
2. 数 `agent-host` 下提到 codemode 的非测试文件，列 3 个；
3. `docs/measurements` 下找三份提到「cacheRead 中位」的文档，各给一句结论；
4. 说明 `scripts/verify.mjs` 的 `--changed` 怎么挑测试文件。

口径：

- **轮次 = 一条 assistant 消息**（一次模型往返），来自会话 JSONL，与界面上的「N 次请求」同一口径；
- `calls/round` 只数顶层工具调用；`脚本内平均` 数 `tools.<name>(` 出现次数 ——
  后者才是 codemode 是否划算的判据（单调用是亏损区，≥2–3 才省往返）；
- 每臂 3 跑，`only` 另有改动前的 2 跑做对照。

## 2. 结果

| 臂 | 轮次（3 跑） | 轮次/轮 | 墙钟/轮 | 单调用脚本 |
|---|---|---|---|---|
| `only` 改动前 | 16 · 15 | 3.75–4.00 | 6.7 · 8.1 s | 12/12 · 4/11 |
| `on` 改动前 | 17 | 4.25 | 6.7 s | — |
| `only` + read 档放宽 | 14 · 17 · 14 | 3.50–4.25 | 7.1 · 8.6 · 7.0 s | 7/10 · 12/13 · 7/10 |
| **`only` + 规则（最终）** | **13 · 13 · 13** | **3.25** | 6.6 · 7.1 · 6.7 s | 4/9 · 3/9 · 7/9 |
| `on` + 规则 | 15 · 15 · 13 | 3.25–3.75 | 7.3 · 5.9 · 6.2 s | — |

读法：

- **模式几乎不影响轮次**：改动前 `only` 15.5 中位 vs `on` 17；改动后 `only` 13 vs `on` 15。
  `only` 不差，把默认值翻回 `on` 不会降轮次，只会再换来一次 schema 搬家和一次来回。
- **降轮次的是规则，不是默认值**：15.5 → 13（−16%），三跑一致；单调用脚本 12/12 → 3–7/9。
- 墙钟没有变快（工具耗时被 `rg -C 3` 一次取上下文抵了回来：命令本身变慢、少了一轮）。

## 3. 真实会话的轮次构成（为什么停在 15 上下）

取本机 2026-12-07 的一个真实会话（cwd = 本仓库，80 轮）按轮分类：

| 轮类型 | 轮数 | 占比 |
|---|---|---|
| search（grep / sed / 定向查） | 37 | 46% |
| edit（改文件） | 20 | 25% |
| probe（ls / find / git / wc） | 6 | 8% |
| read（读文件） | 5 | 6% |
| verify（tsc / lint / test） | 2 | 3% |
| 其余（回答、board、discover） | 10 | 12% |

两条结构性事实：

1. **46% 的轮次是「一次搜索一条命令」**。典型序列是 `grep -n` 拿行号 → `sed -n` 看内容 →
   再 grep。这不是 codemode 造成的（两臂都一样），是**搜索没带上下文**造成的：一次
   `rg -n -C 3` 能顶掉两轮。
2. **25% 是「一个 edit 一轮」**。同一批改动里互不依赖的 edit 完全可以同批 ——
   但旧规则只写了「edit / write / git commit 不与读取混批」，没写「edit 之间可以同批」，
   模型于是把这句话读成「edit 也不许批」。

## 4. 本轮落地

| 改动 | 位置 | 依据 |
|---|---|---|
| `read` 档 4 000 → **7 600 字符**（头 6 000 / 尾 1 600、240 行） | `agent-host/tool-output-budget.ts` | 读一个 300 行模块按 4 000 切要 3–5 轮 |
| **不变量**：read 截断输出必须 < 工具结果外置阈值（8 000） | `tool-output-budget.test.ts` + `context-externalize.ts` | 一过阈值，刚读完的正文就被换成占位符，改代码要再读一遍 = 凭空多一轮 |
| **单调用脚本提醒**（每用户轮最多一次，追加在结果尾部） | `agent-host/desktop-tool-guard-extension.ts` | 12/12 脚本是单调用；提醒只加一行，不改正文 |
| 规则：**同一批改动里的多个 edit 可以同批** | `agent-host/prompts/output-style.ts` | edit 轮占 25% |
| 规则：**搜代码一次带上下文**（`rg -n -C 3`），禁止 grep 拿行号再 sed | 同上 | search 轮占 46% |
| 协作守则：只读调查不必先跑 `git status` + `git log`；要跑就一条命令 | `agent-host/prompts/collab.ts` | 每个任务固定多 1 轮 |

## 5. 顺手发现（未修）

- **`npm run smoke:prefix-budget` 在本 checkout 上已经是红的**：前缀 9 641 tok（改动前的
  工作树）→ 9 764 tok（本文改动后，+123 tok），而 `bench/prefix-baseline.json` 的 CI 基线是
  7 889 tok（硬上限 ×1.10 = 8 678）。本地 Windows 的 sys 段按文档高约 430 tok，
  扣掉仍超 ~1.1k。来源是多次新增的提示词段落（plan / loop / collab / skills），不是本轮。
  要么有意改提示词后跑 `--update-baseline`，要么先把 `rules` 段瘦身。
- **`codemode` 工具描述自己就占 3 143 tok**（`only` 模式下隐藏工具的声明被塞进这里）。
  它和「把工具逐条声明」在 token 上几乎等价，所以两臂前缀差异很小 —— 这也是模式对
  轮次/成本不敏感的原因之一。

## 6. 不确定性

- n=3、单一模型（`deepseek-flash`）、单一场景族（只读探索）。改动的方向性（模式无关、
  规则有效）可信；具体百分比不要当绝对值引用。
- 长会话口径仍以 `docs/measurements/long-session.md`（30 轮真实会话、命中率与中位 input）为准，
  本文只量「轮次」这一维。
