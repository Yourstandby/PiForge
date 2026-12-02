"use client";

/**
 * 派活结果的卡片：一个任务一张，出站（我派的）与入站（替人跑的）共用同一套时间/状态措辞。
 *
 * 这里只画视图模型已经算好的东西：状态分组、时长、报告解析都在 agent-host/fabric/fabric-view.ts
 * 定死。组件自己再判断一次，就会和调度侧显示成两种样子。
 */
import { useState } from "react";
import { Ban, RotateCcw } from "lucide-react";
import { useI18n } from "./I18nProvider";
import type { TranslationKey } from "../lib/i18n/dictionaries";

export interface FabricTaskReport {
  verdict: "success" | "failed" | "need_help" | null;
  conclusion: string;
  keyChanges: string[];
  nextSteps: string;
  errorTrace: string;
  verified: boolean | null;
  raw: string;
}

export interface FabricTaskTiming {
  kind: "submitted" | "running" | "finished";
  at: number;
  durationMs: number | null;
}

export interface FabricTaskRow {
  taskId: string;
  peerId: string;
  shortPeerId: string;
  state: string;
  stateLabel: string;
  group: "attention" | "active" | "ended";
  deadlineLabel: string;
  remainingMs: number | null;
  overdue: boolean;
  summary: string;
  report: FabricTaskReport;
  error: string;
  prompt: string;
  progress: string;
  progressCode: string;
  progressParams: Record<string, string | number> | null;
  progressLabel: string;
  files: string[];
  hasDiff: boolean;
  timing: FabricTaskTiming;
  updatedAt: number;
  updatedLabel: string;
}

export interface FabricInboundRow {
  taskId: string;
  shortPeerId: string;
  peerName: string;
  state: string;
  stateLabel: string;
  workspaceCwd: string;
  progress: string;
  progressCode: string;
  progressParams: Record<string, string | number> | null;
  files: string[];
  error: string;
  timing: FabricTaskTiming;
  cancellable: boolean;
}

/** 进度文案来自远端：只认识本地有翻译的 code，其余退回远端原话。 */
const PROGRESS_KEYS: Record<string, TranslationKey> = {
  workspace_ready: "fabric.progress.workspace_ready",
  session_started: "fabric.progress.session_started",
  turn_start: "fabric.progress.turn_start",
  turn_text: "fabric.progress.turn_text",
  tool_running: "fabric.progress.tool_running",
  tool_emit: "fabric.progress.tool_emit",
  tool_done: "fabric.progress.tool_done",
  tool_failed: "fabric.progress.tool_failed",
  collecting: "fabric.progress.collecting",
};

type Translate = (key: TranslationKey, values?: Record<string, string | number>) => string;

function progressText(t: Translate, note: { progressCode: string; progressParams: Record<string, string | number> | null; progress: string }): string {
  const key = PROGRESS_KEYS[note.progressCode];
  if (!key) return note.progress;
  const detailed =
    note.progressCode === "tool_running" && note.progressParams?.detail
      ? "fabric.progress.tool_running_detail"
      : key;
  return t(detailed as TranslationKey, note.progressParams ?? {});
}

function clock(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "—";
  }
}

/** 时长用 h/m/s 这种跨语言都能读的形状：加一个「耗时 1 分」的本地化不值得多两条 key。 */
function duration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function timingText(t: Translate, timing: FabricTaskTiming): string {
  if (timing.kind === "finished") {
    return t("fabric.timing.finished", {
      time: clock(timing.at),
      elapsed: duration(timing.durationMs ?? 0),
    });
  }
  if (timing.kind === "running") {
    return t("fabric.timing.running", {
      time: clock(timing.at),
      elapsed: duration(Math.max(0, Date.now() - timing.at)),
    });
  }
  return t("fabric.timing.submitted", { time: clock(timing.at) });
}

const TONE: Record<string, { badge: string; border: string }> = {
  failed: { badge: "bg-[#FBE9E7] text-[#B0443C]", border: "#E2B9B4" },
  lost: { badge: "bg-[#FBE9E7] text-[#B0443C]", border: "#E2B9B4" },
  done: { badge: "bg-[#E8F3EC] text-[#2F7A55]", border: "#CBDDD3" },
  running: { badge: "bg-[#E8EEF9] text-[#2B4E8C]", border: "#C6D2E6" },
  accepted: { badge: "bg-[#E8EEF9] text-[#2B4E8C]", border: "#C6D2E6" },
  submitted: { badge: "bg-[#ECECEF] text-ink-muted", border: "#DCDCE1" },
  cancelled: { badge: "bg-[#ECECEF] text-ink-muted", border: "#DCDCE1" },
};

function toneFor(state: string, overdue: boolean) {
  const base = TONE[state] ?? TONE.submitted;
  return overdue ? { badge: "bg-[#FBF1E0] text-[#9A6B1F]", border: "#E5CDA4" } : base;
}

export function FabricTaskCard({ task }: { task: FabricTaskRow }) {
  const { t } = useI18n();
  const [diff, setDiff] = useState<{ text: string; truncated: boolean } | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [applyState, setApplyState] = useState<{
    ready: boolean;
    message: string;
    files: string[];
  } | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);

  const tone = toneFor(task.state, task.overdue);
  const conclusion = task.report.conclusion || task.summary;
  const retryable = task.state === "failed" || task.state === "lost";

  const post = async (body: Record<string, unknown>) => {
    const res = await fetch("/api/fabric", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return (await res.json().catch(() => ({}))) as Record<string, unknown>;
  };

  const retry = async () => {
    setRetrying(true);
    setRetryError(null);
    try {
      const payload = await post({
        action: "fabric.dispatch",
        prompt: task.prompt,
        estimatedMs: 300_000,
        deadlineClass: "build",
        // 上次交给谁，这次还是谁：失败大多是「那台机器上没代码」，不是「选错了机器」。
        pin: task.peerId,
      });
      if (payload.ok === false) {
        setRetryError(
          typeof payload.reason === "string"
            ? payload.reason
            : t("fabric.retryFailed").replace("{reason}", "—"),
        );
      }
    } catch (caught) {
      setRetryError(
        t("fabric.retryFailed").replace(
          "{reason}",
          caught instanceof Error ? caught.message : String(caught),
        ),
      );
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div className="rounded border bg-white px-2 py-1.5" style={{ borderColor: tone.border }}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={`rounded px-1 py-0.5 text-[10px] font-medium ${tone.badge}`}>
          {task.stateLabel}
        </span>
        <span className="text-ink-faint">#{task.taskId.slice(0, 8)}</span>
        <span className="text-ink-muted">
          {t("fabric.peer")} #{task.shortPeerId}
        </span>
        {task.overdue && <span className="text-[#9A6B1F]">{t("fabric.overdue")}</span>}
        <span className="ml-auto whitespace-nowrap text-ink-faint" title={task.updatedLabel}>
          {timingText(t, task.timing)}
        </span>
      </div>

      {conclusion ? (
        <p className="mt-1 text-ink">{conclusion}</p>
      ) : task.prompt ? (
        <p className="mt-1 max-h-10 overflow-hidden text-ink-muted">{task.prompt}</p>
      ) : null}

      {task.report.verified !== null && (
        <span
          className={`mt-1 inline-block rounded px-1 py-0.5 text-[10px] ${
            task.report.verified ? "bg-[#E8F3EC] text-[#2F7A55]" : "bg-[#FBF1E0] text-[#9A6B1F]"
          }`}
        >
          {task.report.verified ? t("fabric.report.verified") : t("fabric.report.unverified")}
        </span>
      )}

      {task.report.keyChanges.length > 0 && (
        <details className="mt-1">
          <summary className="cursor-pointer text-ink-muted">
            {t("fabric.report.changes")} · {task.report.keyChanges.length}
          </summary>
          <ul className="mt-0.5 list-disc pl-4 text-ink-muted">
            {task.report.keyChanges.map((item, index) => (
              <li key={`${task.taskId}-${index}`} className="break-words">
                {item}
              </li>
            ))}
          </ul>
        </details>
      )}

      {task.report.nextSteps && (
        <p className="mt-1 text-ink-muted">
          {t("fabric.report.next")}: {task.report.nextSteps}
        </p>
      )}

      {task.error && (
        <p className="mt-1 break-words text-[#B0443C]">
          {t("fabric.error")}: {task.error}
        </p>
      )}

      {(task.state === "running" || task.state === "accepted" || task.state === "submitted") &&
        task.progress && (
          <p className="mt-1 text-ink-muted">
            {t("fabric.progress")}: {progressText(t, task)}
          </p>
        )}

      {task.files.length > 0 && (
        <p className="mt-1 break-words text-ink-muted">{task.files.join(", ")}</p>
      )}

      <div className="mt-1 flex flex-wrap items-center gap-1.5">
        {task.hasDiff && (
          <button
            type="button"
            onClick={() => {
              setDiffError(null);
              setBusy("diff");
              void post({ action: "fabric.diff", taskId: task.taskId })
                .then((payload) => {
                  const text = typeof payload.text === "string" ? payload.text : "";
                  if (!text) {
                    setDiffError(t("fabric.diffNone"));
                    return;
                  }
                  setDiff({ text, truncated: payload.truncated === true });
                })
                .catch((caught: unknown) => {
                  setDiffError(caught instanceof Error ? caught.message : String(caught));
                })
                .finally(() => setBusy(null));
            }}
            disabled={busy !== null}
            className="rounded border border-gray-200 px-1.5 py-0.5 text-ink-muted hover:bg-[#ECECEF] disabled:opacity-50"
          >
            {busy === "diff" ? t("fabric.diffLoading") : t("fabric.diff")}
          </button>
        )}
        {retryable && task.prompt && (
          <button
            type="button"
            onClick={() => void retry()}
            disabled={retrying}
            className="flex items-center gap-1 rounded border border-gray-200 px-1.5 py-0.5 text-ink-muted hover:bg-[#ECECEF] disabled:opacity-50"
          >
            <RotateCcw size={11} />
            {retrying ? t("fabric.retrying") : t("fabric.retry")}
          </button>
        )}
      </div>

      {diffError && <p className="mt-0.5 text-[#9A6B1F]">{diffError}</p>}
      {retryError && <p className="mt-0.5 text-[#B0443C]">{retryError}</p>}

      {task.report.raw && (
        <details className="mt-1">
          <summary className="cursor-pointer text-ink-faint">{t("fabric.report.raw")}</summary>
          <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-[#F5F5F7] p-2 text-[11px] leading-4">
            {task.report.raw}
          </pre>
        </details>
      )}

      {diff && (
        <div className="mt-1">
          <div className="flex items-center gap-2">
            {diff.truncated && <span className="text-[#9A6B1F]">{t("fabric.diffTruncated")}</span>}
            <a
              href={`data:text/x-patch;charset=utf-8,${encodeURIComponent(diff.text)}`}
              download={`${task.taskId}.patch`}
              className="text-accent-strong underline"
            >
              {t("fabric.diffDownload")}
            </a>
            <button
              type="button"
              onClick={() => setDiff(null)}
              className="ml-auto text-ink-faint hover:text-ink"
            >
              {t("fabric.diffClose")}
            </button>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => {
                setBusy("apply");
                setApplyState(null);
                void post({ action: "fabric.applyDiff", taskId: task.taskId, dryRun: true })
                  .then((payload) => {
                    setApplyState({
                      ready: payload.ok === true,
                      message: typeof payload.message === "string" ? payload.message : "",
                      files: Array.isArray(payload.files) ? (payload.files as string[]) : [],
                    });
                  })
                  .catch((caught: unknown) => {
                    setApplyState({
                      ready: false,
                      message: caught instanceof Error ? caught.message : String(caught),
                      files: [],
                    });
                  })
                  .finally(() => setBusy(null));
              }}
              className="rounded border border-gray-200 px-1.5 py-0.5 text-ink-muted hover:bg-[#ECECEF] disabled:opacity-50"
            >
              {busy === "apply" ? t("fabric.applyChecking") : t("fabric.applyCheck")}
            </button>
            {applyState?.ready && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => {
                  // 只有用户第二次点击才真正写仓库：这改的是本机文件。
                  setBusy("apply");
                  void post({ action: "fabric.applyDiff", taskId: task.taskId, dryRun: false })
                    .then((payload) => {
                      setApplyState({
                        ready: false,
                        message: typeof payload.message === "string" ? payload.message : "",
                        files: Array.isArray(payload.files) ? (payload.files as string[]) : [],
                      });
                    })
                    .finally(() => setBusy(null));
                }}
                className="rounded bg-accent px-1.5 py-0.5 text-white disabled:opacity-50"
              >
                {t("fabric.applyConfirm")}
              </button>
            )}
            {applyState?.message && (
              <span className="text-ink-muted">
                {applyState.message}
                {applyState.files.length > 0 && (
                  <span className="text-ink-faint"> · {applyState.files.join(", ")}</span>
                )}
              </span>
            )}
          </div>
          <pre className="mt-1 max-h-64 overflow-auto rounded bg-[#F5F5F7] p-2 text-[11px] leading-4">
            {diff.text}
          </pre>
        </div>
      )}
    </div>
  );
}

/** 入站卡片：本机正在替别人跑什么，以及「我能不能叫停」。 */
export function FabricInboundCard({ task }: { task: FabricInboundRow }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tone = toneFor(task.state, false);

  const cancel = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/fabric", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "fabric.cancelInbound", taskId: task.taskId }),
      });
      if (!res.ok) throw new Error(t("fabric.inboundCancelFailed"));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded border bg-white px-2 py-1.5" style={{ borderColor: tone.border }}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={`rounded px-1 py-0.5 text-[10px] font-medium ${tone.badge}`}>
          {task.stateLabel}
        </span>
        <span className="text-ink-muted">
          {task.peerName || `#${task.shortPeerId}`}
        </span>
        <span className="text-ink-faint">#{task.taskId.slice(0, 8)}</span>
        <span className="ml-auto whitespace-nowrap text-ink-faint">
          {timingText(t, task.timing)}
        </span>
      </div>

      {task.progress && (
        <p className="mt-1 text-ink-muted">
          {t("fabric.progress")}: {progressText(t, task)}
        </p>
      )}
      {task.workspaceCwd && (
        <p className="mt-1 truncate text-ink-faint" title={task.workspaceCwd}>
          {t("fabric.inboundWorkspace")}: {task.workspaceCwd}
        </p>
      )}
      {task.error && <p className="mt-1 break-words text-[#B0443C]">{task.error}</p>}

      {task.cancellable && (
        <button
          type="button"
          onClick={() => void cancel()}
          disabled={busy}
          className="mt-1 flex items-center gap-1 rounded border border-gray-200 px-1.5 py-0.5 text-ink-muted hover:bg-[#ECECEF] disabled:opacity-50"
        >
          <Ban size={11} />
          {busy ? t("fabric.inboundCancelling") : t("fabric.inboundCancel")}
        </button>
      )}
      {error && <p className="mt-0.5 text-[#B0443C]">{error}</p>}
    </div>
  );
}

