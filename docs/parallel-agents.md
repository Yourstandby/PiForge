# 并行会话与子 agent 的派活契约

这个仓库经常同时有多个 pi 会话 / worktree worker 在改。没有契约时，最常见的损失不是写得慢，
而是**互相覆盖**和**越界改动混进别人的提交**。

## 1. 派活前先声明路径所有权

每个子 agent / 并行会话的第一件事是写下自己拥有的路径，二选一：

```bash
# A. 环境变量（临时、最快）
AGENT_SCOPE="lib/, agent-host/agent-host.ts" npm run verify -- --precommit

# B. 落到文件（worktree / 长期任务）
mkdir -p .pi && cat > .pi/agent-scope.json <<'JSON'
{ "owner": "agent-3", "paths": ["lib/", "contract/protocol.ts"], "maxLines": 400 }
JSON
```

规则：

- **任意两个并发声明的 paths 不许相交**。相交就是切错了，先合并任务或改切分。
- 声明之外的文件一律视为越界，`node scripts/check-diff-scope.mjs` 会指名。
- 发现声明内的文件已被别人改过（`git diff` 里出现你没写的改动）→ 停下来上报，不许覆盖。

## 2. 永远不许改的路径（`check-diff-scope` 硬红线）

`release/`、`out*/`、`.next*`、`agent-host/dist*`、`agent-host/bundle*`、`electron/dist/`、
`node_modules/`、`package-lock.json`、`*.lock`、`.github/`。

需要动这些（加 CI 步骤、加依赖）→ 单开一次主会话自己做，不要夹在并行任务里。

## 3. 验收命令必须自跑并贴回

```bash
npm run verify -- --changed      # 默认：只跑改动相关（秒级）
npm run verify -- --fast         # lint + tsc + SDK 边界
npm run verify -- --full         # 全量测试 + agent-host 构建 + 冒烟
npm run verify -- --precommit    # 越界检查 + 快速验证
```

提交时把 `--changed`（或更强档位）的真实输出贴进报告。没有输出的「我改好了」不算交付。

## 4. 提交要求

- 一个可独立回滚的 commit，信息写清「改了什么、为什么」，不夹带无关格式改动。
- diff ≤ 400 行为预算（`maxLines`），> 800 行 `check-diff-scope` 直接失败 —— 这不是一次可 review 的提交，先拆。
- 提交前跑 `npm run verify -- --precommit`。

## 5. 并行构建（同一个 checkout 里同时构建）

默认产物目录共享，两个会话同时构建会互相清目录。要并行构建就各自带 tag：

```bash
PIFORGE_BUILD_TAG=alice npm run build:static     # → out-alice/ + .next-static-alice/
PIFORGE_BUILD_TAG=bob   npm run build:static     # → out-bob/   + .next-static-bob/
```

`agent-host` 同理：`agent-host/dist-alice/` + `agent-host/bundle-alice/`。
不设 tag 时路径与历史完全一致，打包链路（`pack` / `dist`）不受影响。

## 6. 工作树隔离：一会话一树，自动调度交给 loop_run

声明制（第 1 节）只能**事后归因**，改不了闸门的输入：`verify --precommit` 看的是整棵
工作树的改动，所以别人改到一半的 `agent-host/*.ts` 会让你的 `test-changed` 红。彻底的解法
是让每棵树只有自己的改动；「谁该干什么、验过了没有、能不能合」由 `loop_run` 串（§8）。

```bash
# 一会话一工作树（软链 node_modules，不复制 200MB）
node scripts/session-worktree.mjs create ui      # → ../PiForge-ui + 分支 work/ui
node scripts/session-worktree.mjs list           # 每棵树：分支 / 脏不脏 / 领先几个提交
node scripts/session-worktree.mjs remove ui      # 脏或未合并默认拒绝，--force 才丢

# 自动调度不要手搓：用 loop_run 工具（agent-host/loop-*，见 §8）
```

**自动 loop 的止停理由**（`loop_run` 的 outcome，判据在 `agent-host/loop-tick.ts`）：

| outcome | 含义 |
| --- | --- |
| `complete` | 全部节点 verified，且集成验证通过 |
| `awaiting-approval` | 有任务等人看产物：`loop_approve` 批准 / `loop_reject` 带上要改什么 |
| `stalled` | 有未终结节点，但既没有可派的、也没有在跑的 —— 死锁，通常说明契约切错了 |
| `budget-exhausted` | 预算到顶 |
| `integration-verify-failed` | 每片都绿、合起来红（跨切片接口错位） |

熔断看的是 DAG 上的事实（有没有可派的活、有没有在跑的），不是数字阈值 ——
所以它不会误杀「一个跑了三小时的大任务」。

契约切错了要重切：`agent-host/loop-replan.ts` 的 `suggestReplan` / `replanContract`
（纯函数，跑在 loop 停下来之后；**没有 CLI** —— 它需要人看建议再决定，不该做成一条命令）。
`selectGateTargets` 负责「只重跑上次红的那几片」。

三条红线：

- **闸门只验提交**：脏树一律先等提交。验草稿等于验一个即将被 amend 掉的东西。
- **冲突不解**：`task-merge` 冲突 = 路径所有权切错了，abort 后改契约，别在合流阶段手工解。
- **状态不入库**：`.pi/tasks/*/state.json` 已进 `.gitignore`；它记录哪棵树验过，是机器事实。

## 7. 故障与恢复

loop 是长跑：状态文件会丢、树会撞、合流会冲突。每一类都给了「脚本自己怎么处理」和「人怎么接手」。

| 症状 | 真实原因 | 处理 |
| --- | --- | --- |
| `session-worktree create` 报「目录已存在」 | 上一轮残留 | 想复用就直接进那个目录；要重建先 `remove` |
| `session-worktree remove` 拒绝 | 树里还有未提交改动，或分支没合并 | 这是保护：回收不是丢弃。确认不要了再加 `--force` |
| `loop_run` 报 `stalled` | 死锁：有未终结节点，但没有可派的、也没有在跑的 | 契约切错了 —— 用 `suggestReplan` / `replanContract` 重切，别重派同一份契约 |
| 合流冲突 | 路径所有权切错了，不是技术问题 | `replanContract` 会给出可执行的 paths 迁移（`move-ownership` / `declare-missing` / `split-file` / `self-conflict`，含 from → to）；祖先目录那类会拒绝并说明原因。**不要手工解冲突** |
| 集成验证失败 | 跨切片接口错位 | 留在 `integration/<projectId>` 分支上，现场留给人看；改完补提交再跑一次 |
| `E_VERIFY_CWD_GONE` | worker 的工作树在 verify 之前没了 | 按失败计，**不回落主仓**（回落会把「没改动」验成绿）。查 orchestrator 是否提前回收了那棵树 |

退出码约定（给 CI / 编排用）：

- `0` 成功；`1` 失败（闸门红、主仓脏、契约不成立、冲突、`cleanup` 有树没回收）
- `status` 在 `stalled` 时返回 `1`，其余阶段返回 `0` —— 它回答的是「下一步」，不是「成了没」

## 8. 与 agent-host `loop_run` 的关系（别造第二套）

仓库里有两个名字像「loop」的东西，职责必须分清，否则会各写一套决策机：

| | `agent-host/loop-*` + `loop_run` 工具 | `agent-host/loop-replan.ts` |
| --- | --- | --- |
| 定位 | **唯一驱动者**：决策、预算、熔断、审批、崩溃恢复 | **停下来之后的人工接管**：重切契约、只重跑红片 |
| 决策 | `decideTick`（纯函数，DAG 死锁判据，不猜阈值） | 不做决定，只算「契约该怎么改」 |
| 合流 | worker 分支 → `integration/<projectId>`，绝不碰主干 | 不参与 |
| 何时用 | 人不在场、要自己跑完 | `stalled` / 合流冲突之后 |

历史说明：`scripts/collab-loop.mjs`（671 行）曾把这批能力重写一遍，审计确认**零真实使用**
且与 `agent-host/loop-*` 重复，已删除；只剩这三个纯函数搬进 `agent-host/loop-replan.ts`。
不要再造第三个驱动：`loop-driver` 是 `.pi/project.json` 的唯一写者且不可重入。

### verify 的锚点（假绿防线）

orchestrator 早就演化成「一个任务一棵树」，而 `loop-driver` 的 verify 曾经锚在 `deps.cwd`（主仓）。
后果是**假绿**：worker 在 A 树改完，verify 在干净的主仓跑 → 全绿 → 合流的是没被验过的代码。

现在 `DispatchResult.cwd` 会把 worker 的树带回来，记进 `PlanNode.workerCwd`，verify 与产物检查都在那棵树里跑：

- worker 报了树 → 必须在那棵树里验；
- 树已经不在 → 按失败计（`E_VERIFY_CWD_GONE`），**不回落主仓** —— 回落就是把「没改动」验成「通过」；
- worker 没报树（老计划/同树时代）→ 用 `deps.cwd`，行为不变。
`node scripts/verify-build-isolation.mjs --build` 会真跑两次并发构建来验证。

## 6. review 侧

- 机器先否掉越界、超预算、无验证输出的提交，人只看剩下的判断类问题。
- 每个提交都要能让 review 者用一条命令复现结论：`npm run verify -- --changed`。

## 7. 提交闸门（钩子）

```bash
npm run setup:hooks    # 每个 clone 一次：git config core.hooksPath .githooks
```

之后每次 `git commit` 自动跑 `node scripts/verify.mjs --precommit --no-record`：
越界检查 + lint(改动) + tsc + 测试(改动相关)。确需跳过用 `git commit --no-verify`。

## 8. 验证的其它开关

| 开关 | 用途 |
|---|---|
| `--verbose` | 长步骤（test 50s+）实时流式输出，不再静默 |
| `--json` | 机器可读结果（每步 id/耗时/日志路径），给 CI 注释用 |
| `--no-record` | 不写 `docs/measurements/verify-trend.csv` |
| `PIFORGE_TEST_CONCURRENCY` | 测试并发度，默认 4（Windows 上更高的并发会让 process-tree 这类用例偶发超时） |

## 9. 子 agent 默认不给 shell（命令执行边界）

`orchestrator_spawn` 的 `allowBash` **缺省关闭**：`agent-host/orchestrator-worker.ts` 的
`resolveWorkerTools(allowBash)` 只在显式 `true` 时把 bash 交给 worker。这不是偏好，别顺手打开。

原因：**worktree 是工作目录，不是沙箱**。一旦开 bash，`cd ..`、绝对路径、`git -C <主仓库>`、
符号链接都能写到 worktree 之外；这些改动不进 worker 分支，`orchestrator merge` 时完全不可见，
也不会出现在 report 里。同一个 worktree 跟主仓库共享 `.git`，`reset --hard` / `clean -xdf` /
`stash` / 改 hooks 都能反噬主线。

默认流程（三条，别省）：

1. `orchestrator_spawn` 不开 `allowBash` → worker 只产出文件改动；
2. 主会话进该 worktree 跑 `npm run verify -- --changed`（改到类型/公共接口再升档）；
3. 绿了才 `orchestrator merge`。

只有「worker 必须自己跑测试或构建」才开 `allowBash`，且必须同时满足：

- 契约已过 `npm run task:check`，路径与其他 worker 不相交（见本文 §1）；
- 简报里写明：只允许 worktree 内的相对路径，禁止 `../`、绝对路径、任何 `git` 写操作、安装依赖；
- 禁止读 `~/.ssh`、`~/.aws` 与密钥类环境变量，禁止对外发请求；
- 开之前 `git status --short` 存快照，跑完逐条对比；worktree 外出现任何改动 → 判定污染，
  先查清再合并，不要「先合了再说」。

需要真隔离（执行不可信代码、跑第三方依赖）时才上容器：worker 在容器内跑，**不挂 `.git`**，
产物用 `git diff > x.patch` 导出，回主会话 `git apply`。否则「共享仓库」会把隔离抵消掉。

`--changed` 的测试选择分三档降级：同名同目录 test → 同目录全部 test → 反向引用（git grep）命中的 test。
宁可多跑几个，也不出现「绿了但没测」。

## 10. 同一项目里并发两个对话：改动归属

共享 checkout 时最容易崩的不是文件冲突，而是**模型拿 `git status` 当镜子**：镜子里有别人的
改动，它只能说「有不是我做的改动」。归属层就是为了把那面脏镜子换成有标注的镜子。

四档（`agent-host/session-attribution.ts`，纯函数，判定优先级从上到下）：

| 档 | 含义 | 数据来源 |
|---|---|---|
| `mine` | 本会话写过 | 会话 JSONL 的 `toolCall.arguments.path`（增量 tail） |
| `other` | 其他账户认领 | 同仓库落盘会话的同一份写入记录 |
| `previous` | 会话开始前就脏 | 最早那张 turn 快照对父提交的 `diff-tree` |
| `unclaimed` | 基线之后出现但没人认领 | 手工改 / 脚本 / formatter 产物 |

`mine ∩ other` 同时成立时仍归 `mine`，但 `contested` 置真——宁可显示冲突，也不给一个自信的
错误答案。

消费方：`GET /api/git/attribution?cwd=&sessionId=`（文件树徽标旁的圆点）与
`before_agent_start` 注入的摘要（`agent-host/desktop-attribution-extension.ts`）。摘要**只在
变化时**追加，且**只在真有并发会话时**才计算——两条都是前缀缓存的硬约束。

已知边界：子 agent / 席位是 `SessionManager.inMemory()`，不落盘，所以它们不出现在「其他账户」
里；席位归属要走黑板汇总（`unbindBoardScope` 的 dispose 出口）。给 bash 的席位，写入只能归到
树、归不到席位——两个席位同时改同一文件时四档会显示 `contested`，判定不出谁覆盖了谁。
