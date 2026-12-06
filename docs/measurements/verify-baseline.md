# verify 基线（P-verify 落地前后）

平台：Windows 11 x64 · Node v24.20 · PiForge 0.12.3

## 落地前（命令分散在 package.json / ci.yml / README / CONTRIBUTING，抄了三份）

| 命令 | 耗时 | 备注 |
|---|---|---|
| `npx tsc --noEmit` | 5s | **在 pi 宿主里裸跑直接 exit 134**：宿主给子进程设 `NODE_OPTIONS=--max-old-space-size=192`，tsc 撞 190MB 堆上限。CI 不设 → 「本地红、线上绿」 |
| `npx eslint .` | 50s（冷）/ 20–24s（热） | |
| `node --test`（lib + agent-host + scripts + package 子集） | 43s | |
| `node --test`（全量） | 54s | 162 个 test 文件，1759 pass |
| `npm run check:sdk-imports` | <1s | |

## 落地后实测

| 档位 | 耗时 | 明细 |
|---|---|---|
| `--changed`（改 `scripts/**`） | **7.7s** | lint-changed 2.8s · typecheck 4.1s · sdk-imports 0.4s · test-changed 0.4s |
| `--fast` | **24.5s** | lint 20.3s · typecheck 3.9s · sdk-imports 0.3s |
| `--full` | test 步 54.2s（1759 pass / 1 fail） | 见下方「已知 flake」 |
| `verify-build-isolation --build` | 50s（两次顺序静态构建） | 两个 tag 的 `out-iso-a/`、`out-iso-b/` 都完整，互不覆盖 |

对比结论：日常改动自查从「跑三条命令、两条还可能 OOM」变成一条 `--changed` 7.7 秒。

## 真并行构建的实测边界（重要）

产物目录隔离（`PIFORGE_BUILD_TAG`）解决的是「互相清目录」，**不解决 Next 自己的全局构建锁**：
同一项目目录里两个 `next build` 同时跑会直接报

```
⨯ Another next build process is already running.
```

（与 `distDir` 是否不同无关，实测两个不同 tag 也一样。）所以：

- 同一个 checkout 里：可以**顺序**跑不同 tag 的构建，产物互不覆盖；不能并发。
- 要真并行构建：必须各自独立的 checkout（orchestrator worktree worker）。

`node scripts/verify-build-isolation.mjs --build` 因此改成顺序跑两个 tag，并断言后一次构建
没有清掉前一次的产物 —— 这正是并行会话互相踩的那个故障。

## 已知 flake（与本次改动无关）

`electron/process-tree.test.ts` 的 `killProcessTree terminates a child process and its descendants`
在全量并发跑（162 文件）时偶发超时失败；单独跑 2/2 通过。判定为 Windows 上的负载敏感 flake，
未在本次处理范围。

## 堆上限（三层防线，另一条并行会话补齐）

`.npmrc` 的 `node-options` → 入口 `ensureHeapFloor()` 自愈 → 子进程统一 `nodeChildEnv()`，由 `npm run check:node-env` 守（作为 `verify` 每档位第一步）。见 `docs/parallel-agents.md` §5 与 `CONTRIBUTING.md`。

## 第二轮补强（同一天）

| 项 | 做法 | 证据 |
|---|---|---|
| `--changed` 假绿 | 测试选择三档降级（同名 → 同目录 → 反向引用 grep） | `verify.test.mjs` 三档各一条；实测改 `scripts/**` 从「0 个 test」变成 16 个 |
| 提交靠自觉 | `.githooks/pre-commit` + `npm run setup:hooks`（`core.hooksPath`） | `verify-config.test.mjs` 断言钩子存在且跑 `--precommit` |
| CI 仍有手写命令 | `token-guards` 的五步合并为 `verify --ci-full`（无 secret 自动跳过真实会话） | `verify-config.test.mjs` 断言 ci.yml 里不再有裸 `npm run lint` / `npx tsc` / `npm test` |
| 无防回退 | 新增 `scripts/verify-config.test.mjs`（5 条断言锁档位、脚本、CI、钩子） | 37 个相关单测全绿 |
| 日志无界 | `tmp/verify` 只留最近 20 份 | `pruneLogs()` |
| 长步骤静默 | `--verbose` 流式输出 | test 步不再看起来像卡死 |
| 全量并发 flake | `--test-concurrency` 默认 4（`PIFORGE_TEST_CONCURRENCY` 覆盖） | `electron/process-tree` 的偶发超时压力来源 |
| 耗时回归没人看 | 每次运行追加 `verify-trend.csv`（`--no-record` 关闭） | 见该文件 |

顺带修掉一个 env 泄漏：`PIFORGE_HEAP_FLOOR` 标记原本会传给所有步骤子进程，让 `node-env.test.mjs`
的「无标记」断言假红。现在 verify 在 spawn 边界剥掉它（堆已由 NODE_OPTIONS 给足）。


## 第三轮：闸门档位与 flake 治本（同日）

### 修掉一个设计 bug：`--full` 在干净工作区是假绿

第一版 `--full` 沿用了 `--changed` 的「按改动分组门控」，于是工作区干净时
`agent-host` 和 `smoke-agent-host` 被直接 skip —— 「全量绿」其实没验 agent-host。

现在只有 `changed` / `precommit` 两个档位按改动门控；`full` / `ci` / `ci-full` / `prod`
是闸门档位，0 个改动也真跑。`verify-config.test.mjs` 断言 `full` 必须含 `agent-host` + `smoke-agent-host`，
且闸门档位不许用「按需构建」步骤。

### 两个 flake 治本（不是绕过）

| 用例 | 症状 | 修法 |
|---|---|---|
| `electron/process-tree.test.ts` | 全量并发时偶发失败，隔离跑必过 | 轮询窗口 1s → 5s（真泄漏仍快速失败）。因此不需要再压低测试并发度 |
| `agent-host/managed-processes.test.ts` | `EPERM` 删除临时目录（Windows 句柄未释放） | `rmSync(..., maxRetries: 20, retryDelay: 100)`，node 官方的 Windows 语义 |

并发度因此回到 node 默认（= CPU 数），`PIFORGE_TEST_CONCURRENCY` 只在排查时压低。

### 最终实测（Windows 11 / 16 核）

| 档位 | 耗时 | 步骤 |
|---|---|---|
| `--changed` | **7.7s**（干净时）/ 16–28s（改 scripts 时） | node-env · lint-changed · typecheck · sdk-imports · test-changed |
| `--fast` | **24.5s** | node-env · lint · typecheck · sdk-imports |
| `--full` | **221s** | 7 步全跑，含 test 114s、agent-host 11s、smoke-agent-host 31s |

> 测试报告器固定 `--test-reporter=spec`：输出被捕获时 node 默认是 `tap`，1759 个用例会写出几千行。
> 通过管道（CI / 托管进程）跑比直连终端略慢（133s vs 114s），属输出捕获开销。


## `--ci-full` 验证结果与一个既有红叉

11 步里 **10 步绿**（node-env · lint · typecheck · sdk-imports · test 129s · test-processes 15s ·
agent-host 10s · bundle-agent-host 4s · smoke-extension-ui-bundled 5s · measure-increment 通过）。

`smoke-prefix-budget` 红：`codemode:only` 前缀 **9407 tok > 上限 8678 tok**（baseline 记的是 7889）。

### 这不是本次改动引入的

`AGENTS.md` 会被注入系统提示（`measure-prefix` 用 `cwd: repoRoot` + `DefaultResourceLoader`），
实测每 1KB 中文约 +175 tok。据此反推：**本次改动前**的前缀约 9287 tok，已经超上限 8678 ——
ratchet 早就被踩过去了，只是没人在这台机器上跑过这条护栏。
本次往 AGENTS.md 加的内容约占 120–175 tok，已把细节移到 `docs/parallel-agents.md` 收窄（9407）。

### 怎么处理（待决策，不建议偷偷刷 baseline）

- 想真正降下来：减工具 schema / 系统提示体积，目标 −730 tok；
- 或有意刷新 `bench/prefix-baseline.json`（`--update-baseline`）并在提交信息里写明为什么接受这次增长。


## AGENTS.md 体积守卫（已落地）

`AGENTS.md` 会被注入系统提示（`measure-prefix` 以 `cwd=repoRoot` 的 `DefaultResourceLoader` 加载），
所以它的体积直接进 token 预算：实测每 1KB 中文约 **+175 tok**。

- 断言：`scripts/verify-config.test.mjs` 要求 `AGENTS.md` ≤ **11KB**（当前 10781B，余量 483B），
  并断言它指向的 `docs/parallel-agents.md` 真实存在且内容没被掏空。
- 触发：新增 `agents-budget` 步骤（groups = config），`--changed` / `--precommit` 在
  `AGENTS.md` / `CLAUDE.md` / `CONTRIBUTING.md` / `README.md` / `package.json` 等配置类文件改动时自动跑（0.4s）。
- 已证明会红：把 AGENTS.md 临时撑到 12831B → `✗ agents-budget  exit 1`，
  报错直接告诉你「细节放 docs/parallel-agents.md」；恢复后绿。

这条守卫的意义：下次有人往 AGENTS.md 塞细节，提交时就被拦住，而不是三个月后发现 prefix 预算又超了。


## 前缀减重 901 tok（达成）

目标 −730 tok，实际 **9407 → 8506 tok（−901）**，`smoke:prefix-budget` 转绿：

| | 前缀 tok | 上限 8678 |
|---|---|---|
| 减重前 | 9407 | ✗ 超 729 |
| 减重后 | **8506** | ✓ 余 172（仍高于告警线 8126，只告警不失败）|

### 做法：把 `AGENTS.md` 从 10.8KB 砍到 7.7KB

`AGENTS.md` 会进系统提示，是唯一能大幅砍的地方。按「是否每次都必须读到」分家：

- **留在 AGENTS.md**（7.7KB）：架构铁律、UI 铁律、AI 行为准则、Key Traps、构建与运行、globalThis 状态、
  并行会话指针。
- **挪到 `docs/agents-notes.md`**（3.7KB，不注入）：阶段八约束、当前 UI 状态与目录结构、外部参考与指令、
  “This is NOT the Next.js you know”。原文逐字保留，可检索、需要时按需读。

守卫同步收紧：`AGENTS.md` 上限 11KB → **8KB**（当前 7667B，余量 525B）。

