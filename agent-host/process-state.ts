/**
 * Managed-process state machine.
 *
 * Kept pure so the legal transitions can be unit-tested and documented.
 *
 *   starting ──► running ──► stopping ──► stopped
 *      │           │            │
 *      │           ├──► exited  └──► crashed (cleanup failed)
 *      │           ├──► stopped (killed from outside the host)
 *      └──► crashed / exited / stopped
 *
 * Terminal states (stopped/crashed/exited) never transition on their own.
 * `restart()` is the only edge back to `starting`, and it is modeled
 * separately so an accidental `transition("stopped", "running")` still fails.
 */
import type {
  ManagedProcessExitReason,
  ManagedProcessStatus,
} from "../contract/domains/processes.ts";

export const PROCESS_TRANSITIONS: Readonly<
  Record<ManagedProcessStatus, readonly ManagedProcessStatus[]>
> = {
  starting: ["running", "stopping", "stopped", "crashed", "exited"],
  // running ──► stopped: an external kill (signal / force-kill) is not a crash,
  // and it must not be reported as one. It stays restartable like any stop.
  running: ["stopping", "stopped", "exited", "crashed"],
  stopping: ["stopped", "crashed"],
  stopped: [],
  crashed: [],
  exited: [],
};

/** Statuses a `restart()` may start from (terminal only). */
export const PROCESS_RESTARTABLE: readonly ManagedProcessStatus[] = [
  "stopped",
  "crashed",
  "exited",
];

export class ProcessStateError extends Error {
  readonly from: ManagedProcessStatus;
  readonly to: ManagedProcessStatus;

  constructor(from: ManagedProcessStatus, to: ManagedProcessStatus) {
    super(`Illegal managed-process transition: ${from} → ${to}`);
    this.name = "ProcessStateError";
    this.from = from;
    this.to = to;
  }
}

export function isTerminalStatus(status: ManagedProcessStatus): boolean {
  return PROCESS_TRANSITIONS[status].length === 0;
}

export function canTransition(
  from: ManagedProcessStatus,
  to: ManagedProcessStatus,
): boolean {
  return PROCESS_TRANSITIONS[from].includes(to);
}

/** Throws on an illegal edge so a bug can never silently corrupt the view. */
export function assertTransition(
  from: ManagedProcessStatus,
  to: ManagedProcessStatus,
): void {
  if (!canTransition(from, to)) throw new ProcessStateError(from, to);
}

export function canRestart(status: ManagedProcessStatus): boolean {
  return PROCESS_RESTARTABLE.includes(status);
}

/**
 * Signals that mean "someone terminated this", not "the program broke".
 * Anything else (SIGSEGV, SIGABRT, SIGBUS, SIGFPE, SIGILL) stays a crash.
 */
const TERMINATION_SIGNALS: ReadonlySet<string> = new Set([
  "SIGTERM",
  "SIGINT",
  "SIGKILL",
  "SIGHUP",
  "SIGQUIT",
  "SIGBREAK",
  "SIGPWR",
  "SIGUSR1",
  "SIGUSR2",
]);

export interface ExitEvidence {
  /** Host platform. Windows reports no signal for a force-kill. */
  platform?: NodeJS.Platform;
  /** Did the process ever write to stderr? A crash usually does, a kill cannot. */
  errorOutput?: boolean;
}

/**
 * Status + reason from a natural `exit` event.
 *
 * A stop request wins over the exit code: termination signals are expected and
 * must not be reported as a crash, and stopped processes must not fire
 * completion notifications.
 *
 * An exit we did not ask for is a crash only when there is evidence of one:
 * - a crash signal (SIGSEGV/SIGABRT/...), or
 * - a non-zero exit code that a kill cannot explain.
 * A termination signal, or the Windows `taskkill /F` signature (code 1, no
 * signal, nothing on stderr — `TerminateProcess` gives the wrapper code 1 and
 * the killed child never gets to print), is reported as `killed`.
 */
export function statusAfterExit(
  current: ManagedProcessStatus,
  code: number | null,
  signal: string | null,
  evidence: ExitEvidence = {},
): { status: ManagedProcessStatus; exitReason: ManagedProcessExitReason } {
  if (current === "stopping") {
    return { status: "stopped", exitReason: "stopped" };
  }
  if (signal !== null) {
    return TERMINATION_SIGNALS.has(signal)
      ? { status: "stopped", exitReason: "killed" }
      : { status: "crashed", exitReason: "crashed" };
  }
  if (code === 0) {
    return { status: "exited", exitReason: "natural" };
  }
  // Windows force-kill: `taskkill /F` terminates with code 1 and no signal, so
  // the code alone cannot distinguish it from `exit(1)` — stderr is the only
  // tie-breaker available without Job Objects.
  const killSignature =
    (evidence.platform ?? process.platform) === "win32" &&
    code === 1 &&
    evidence.errorOutput !== true;
  if (killSignature) {
    return { status: "stopped", exitReason: "killed" };
  }
  return { status: "crashed", exitReason: "crashed" };
}
