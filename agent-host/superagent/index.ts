/**
 * superagent 的对外门面：宿主只认这一个文件。
 *
 * 四个可替换的接缝（每个都有默认实现，或者必须注入）：
 *   1. `spawn`   —— 派活给子 Agent（必填，宿主侧包 spawnSubagent）
 *   2. `complete` —— 一次文本补全，给研判层（可用 createTextComplete 包 spawn）
 *   3. `policy`   —— 设置里的规则，现读现建
 *   4. `sources`  —— 谁来推事件（GitHub 只读实现已就位）
 *
 * 其余一切（事务、队列、恢复、observe 模式）都在模块内，宿主管不着。
 */
export { SuperagentRuntime, type SourceLike, type SuperagentRuntimeOptions } from "./runtime.ts";
export { createSuperagentHost, type SuperagentHost, type SuperagentHostConfig } from "./host.ts";
export { EffectOutbox, type OutboxReceipt, type SendResult } from "./outbox.ts";
export { overview, wouldAcceptOf, type Overview, type TicketRow, type AcceptedWouldRow } from "./views.ts";
export { cardOf, type CardModel, type CardSection, type CardRow, type CardTone, type CardOptions } from "./card.ts";
export { SuperagentStore, SCHEMA_VERSION } from "./store.ts";
export { Effects, Later } from "./effects.ts";
export { Passes } from "./passes.ts";
export { PiForgeExecutor, shortName, briefOf } from "./adapters/pi-executor.ts";
export { createTextComplete, type TextCompleteDeps } from "./adapters/subagent-complete.ts";
export { createSubagentSpawn, type SubagentSpawnDeps } from "./adapters/subagent-spawn.ts";
export { PromptAssessor, buildPrompt, parseAssessment } from "./assessor.ts";
export { createPolicy, assessmentOutcome, defaultAdmission, type AdmissionRow, type AcceptMode, type PolicyRules } from "./policy.ts";
export { GitHubSource, type Cursors, type GitHubClient } from "./sources/github/poll.ts";
export { createGitHubClient } from "./sources/github/client.ts";
export { createGitHubChannel } from "./sources/github/channel.ts";
export { toTrigger, addressedTo, isBot, type GitHubEvent } from "./sources/github/read.ts";
