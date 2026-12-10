# superagent（PiForge 版）

从 [dsh-superagent](https://github.com/deepseek-ai/dsh-superagent-prototype) 汲取的"驻场运行时"：
外部事件 → 准入 → 研判 → 工单 → 派工 → 回报。core 是 vendor 来的（见 `packages/superagent-core/UPSTREAM.md`），
其余都是 PiForge 的适配层。

## 宿主只需要接四个接缝

| 接缝 | 类型 | 生产实现 | 不做会怎样 |
| --- | --- | --- | --- |
| `spawn` | `(input:{name,task,cwd}) => Promise<{ok,text,error?}>` | 包 `spawnSubagent` | 什么都派不出去 |
| `complete` | `(prompt) => Promise<string>` | `createTextComplete({ run })` 包一次短会话 | 研判永远 unavailable |
| `policy` | `() => Policy` | `createPolicy(rules, scope)`，规则现读 | 用不了准入 |
| `sources` | `{ poll(): Promise<{triggers}> }[]` | `GitHubSource` + `createGitHubClient` | 只能人推，没有外部事件 |

## 开机（推荐：一个函数）

```ts
import { createSuperagentHost } from "./index.ts";

const { runtime, assessor } = createSuperagentHost({
  stateDir, repo: "acme/app", token,
  agentLogins: ["pi-forge-bot"], allowed: [...], acceptMode: "observe", enabledRules: ["bug"],
  complete,                                  // 一次文本补全
  spawnSubagent: async (input) => { ... },   // 包 spawnSubagent
});
await runtime.start();
```

手动组装（需要更多控制时）：

```ts
import { SuperagentRuntime, PromptAssessor, createPolicy, GitHubSource, createGitHubClient, createTextComplete } from "./index.ts";

const runtime = new SuperagentRuntime({
  stateDir: "<某个目录>",
  policy: () => createPolicy(rules, scope),
  scope: { scope: (input) => ({ listened: true, observed: false, row: "issue" }) },
  assessor: new PromptAssessor({ complete, policy: () => policy(), engine: () => runtime.engine }),
  outbox: { send() {}, status: () => undefined, withdraw() {} },
  spawn: async (input) => { const result = await spawnSubagent({ ...input, parentSessionId, cwd: input.cwd }); return { ok: result.ok, text: result.text, error: result.error }; },
  sources: [new GitHubSource({ client: createGitHubClient({ repo, token }), cursors: { get: (k) => runtime.store.kv.get(k), set: (k, v) => runtime.store.kv.set(k, v) }, agentLogins: ["pi-forge-bot"] })],
});
await runtime.start();   // 恢复中断的 Assignment + 起 pass（每 2s）
```

## 零接线模式（默认）

只设环境变量就够，Host 自己接线：

```bash
PIFORGE_SUPERAGENT=1 \
PIFORGE_SUPERAGENT_REPO=acme/app \
PIFORGE_SUPERAGENT_TOKEN=ghp_xxx \
PIFORGE_SUPERAGENT_AGENT_LOGINS=pi-forge-bot \
PIFORGE_SUPERAGENT_ALLOWED=alice,bob \
PIFORGE_SUPERAGENT_RULES=bug \
PIFORGE_SUPERAGENT_MODE=observe \
PIFORGE_SUPERAGENT_STATE_DIR=~/.piforge/superagent
```

它怎么接的：派活 = `spawnSubagent`，`parentSessionId` 取「第一个活会话」；研判 = 同一个短会话拿文本。
第一次打开协作页（卡片发起 RPC）时会补一次启动——因为 Host 先起来、会话后才到。
要自己接管就调 `registerSuperagentProviders`，显式注册永远优先。

## 手动接线（需要更多控制时）

```ts
import { registerSuperagentProviders, createSubagentSpawn, createTextComplete } from "./agent-host/superagent/index.ts";

const sessionId = () => /* 当前可用作父级的会话 id；没有就 undefined */;

registerSuperagentProviders({
  spawnSubagent: createSubagentSpawn({ spawnSubagent, sessionId }),          // worker-<ticketId> 派活
  complete: createTextComplete({                                           // 研判：一次短会话
    run: async ({ prompt }) => (await spawnSubagent({
      name: "superagent-assess", task: prompt, cwd: execRoot, parentSessionId: sessionId()!,
    })).text,
  }),
});
```

要点：`sessionId` 是惰性的（会话随客户端连接来，没有就用不了父会话），
没有父会话时 `createSubagentSpawn` 会**明确失败**而不是拿假 id 去派活。
注册可以晚于 `startSuperagentFromEnv`：后到会补一次启动。

## 真跑清单（第一周只看不接）

1. 配好上面 8 个环境变量，`MODE=observe`；
2. 打开协作页 → 板头下方出现「驻场」卡片；
3. 在仓库里发一条 `@pi-forge-bot 帮我修 X`；10 秒内卡片「它会接什么」应出现一条候选；
4. 连续一周，每天看一眼：候选是否合理、有没有该接没接的；
5. 一致率 ≥85% 再切 `MODE=auto`，并在同一张卡上点「暂停」可以随时停。

出问题看这三处：卡片「卡住」段 → `runtime.health()` → `superagent.sqlite` 的 `effect` 表。

## 上线节奏（别跳）

1. `acceptMode: "observe"` 跑一周，只看 `would_accept` 记录准不准；
2. 一致率 ≥85% 再切 `auto`；
3. 任何时候把 `paused` 设 true 都能立刻停派工（队列里的行保留）。

## 已经有的、和还没做的

已有：事务化单写者、持久 effect 队列（幂等/退避/保序/重入保护）、崩溃恢复、GitHub 只读源（ETag + 去重 + 读位置）、
准入三层 + observe 模式、研判层（提示词 + JSON 解析 + observe 折返）、执行器（trace 到 spawn 的完整映射）。

已有：`store.prune({ days })` / `runtime.prune()` —— 只删没有活物引用的旧记录（未结束工单引用的 Trigger、
被 follow 的 Thread、挂在活工单上的 Decision 一律保留）。宿主每天调一次。

回写：`EffectOutbox`（幂等、保序、会话没了记 dropped、源关了 Later）+ `createGitHubChannel`（POST 评论，404/410/403 → gone）。
健康：`runtime.health()` 给出连续失败 ≥3 次的 effect 行（面板与告警只看这一个快照）。
清理：`runtime.start()` 后每天自动 prune 一次（`maintenanceIntervalMs` 可调，0 关闭）。

面板数据：`runtime.overview()` / `views.overview(store, effects)` —— 等人（含问题原文）/ 在干 / 空闲 / `wouldAccept` /
没发出去的话（带原因）/ 连续失败的副作用。UI 只管画，判断全在这里。

worktree：`host.prepareDir(ticket)` 就是接入点，给了它就不再默默 mkdir；抛错按"准备失败"报 failed。

还没做：真正的 UI（数据已经有了）、Feishu 源、后台作业保槽（上游"shell job 未完成则留 slot + 30 分钟上限"）、
worktree 自动创建（钩子是 `createSubagentSpawn({ before })`）。

## 自检

```bash
node --test --test-force-exit agent-host/superagent/*.test.ts \
  agent-host/superagent/adapters/*.test.ts agent-host/superagent/sources/github/*.test.ts
```
