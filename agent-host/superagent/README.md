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

## 开机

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

## 上线节奏（别跳）

1. `acceptMode: "observe"` 跑一周，只看 `would_accept` 记录准不准；
2. 一致率 ≥85% 再切 `auto`；
3. 任何时候把 `paused` 设 true 都能立刻停派工（队列里的行保留）。

## 已经有的、和还没做的

已有：事务化单写者、持久 effect 队列（幂等/退避/保序/重入保护）、崩溃恢复、GitHub 只读源（ETag + 去重 + 读位置）、
准入三层 + observe 模式、研判层（提示词 + JSON 解析 + observe 折返）、执行器（trace 到 spawn 的完整映射）。

已有：`store.prune({ days })` / `runtime.prune()` —— 只删没有活物引用的旧记录（未结束工单引用的 Trigger、
被 follow 的 Thread、挂在活工单上的 Decision 一律保留）。宿主每天调一次。

还没做（P5）：面板（stage 视图 / would_accept 列表 / dropped 消息）、Channel 回写（评论与 PR）、Feishu 源。

## 自检

```bash
node --test --test-force-exit agent-host/superagent/*.test.ts \
  agent-host/superagent/adapters/*.test.ts agent-host/superagent/sources/github/*.test.ts
```
