/** JSON-lines protocol between the Host orchestrator and its worker process. */
import type { BoardEntry } from "../contract/domains/board.ts";
import type {
  SubagentToolCallView,
  SubagentVerification,
} from "../contract/domains/subagents.ts";

export interface OrchestratorWorkerConfig {
  version: 1;
  taskId: string;
  name: string;
  task: string;
  cwd: string;
  /** 发起 spawn 的仓库根；统计归因与日志过滤都按它。 */
  parentCwd?: string;
  parentSessionId: string;
  parentTaskId: string | null;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  /**
   * 是否授予 worker `bash`（默认 false）。
   *
   * worktree 只是 cwd 约定，不是内核围栏：给了 bash 就能 `cd ..` 写到主干。
   * 所以命令执行必须由调用方显式申请，而不是默认打开。
   */
  allowBash?: boolean;
  /**
   * 本次 worker 的上下文预算（tokens）。缺省 = 不设闸门（保持旧行为）。
   *
   * 分档决策留在 Host 侧（resolveWorkerBudget），worker 只负责执行两级判断，
   * 免得同一个问题在两个进程里各有一套标准。
   */
  contextBudgetTokens?: number;
  /**
   * 黑板接线：worker 进程自己写不了这块黑板（seq 只能有一个权威，见
   * board-transport.ts），所以它带着 Host 的会话 id 过来，所有读写都回传 Host。
   */
  board?: {
    sessionId: string;
    author: { id: string; name: string; role: "worker" };
  };
}

export type OrchestratorWorkerMessage =
  | { type: "ready"; pid: number }
  | { type: "progress"; text: string }
  | { type: "tool"; call: SubagentToolCallView }
  | {
      type: "finished";
      ok: boolean;
      output: string;
      toolCalls: SubagentToolCallView[];
      verification: SubagentVerification;
      filesChanged: string[];
      /** 本轮 token 与美元用量。缺省 = 没统计到，消费方别当 0。 */
      usage?: import("../contract/domains/orchestrator.ts").OrchestratorUsage;
      error?: string;
    }
  | { type: "error"; message: string }
  /** worker → Host：一次黑板调用（seq 由 Host 分配，worker 只领结果）。 */
  | {
      type: "board";
      requestId: string;
      op: "post" | "read" | "wait";
      input: Record<string, unknown>;
    }
  /** Host → worker：黑板调用结果。 */
  | {
      type: "board-result";
      requestId: string;
      ok: boolean;
      text?: string;
      head?: number;
      entries?: BoardEntry[];
      error?: string;
    };
