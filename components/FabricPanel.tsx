"use client";

/**
 * 跨机机器面板（Fabric）：谁已配对、连没连上、在跑什么。
 *
 * 所有业务判断（在线阈值、档位措辞、剩余时间）都在服务端的 fabric-view 里算好，
 * 这里只负责画 —— 组件自己再算一遍，就会和调度看到不一样的状态。
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2, RefreshCw, Send, Trash2, Wifi, WifiOff } from "lucide-react";
import { useI18n } from "./I18nProvider";
import type { TranslationKey } from "../lib/i18n/dictionaries";

interface PeerRow {
  nodeId: string;
  shortId: string;
  name: string;
  endpoint: string;
  grantsLabel: string;
  labels: string[];
  appVersion: string;
  online: boolean;
  queueDepth: number | null;
  lastSeen: string;
}

/**
 * 进度是远端产生的：只在本地认识这个 code 时用本地语言渲染，
 * 不认识就退回远端那句兜底文案——总比显示空白强。
 */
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

function progressText(
  t: (key: TranslationKey, values?: Record<string, string | number>) => string,
  task: { progressCode: string; progressParams: Record<string, string | number> | null; progress: string },
): string {
  const key = PROGRESS_KEYS[task.progressCode];
  if (!key) return task.progress;
  // 工具带参数时优先用「工具 + 摘要」那条更具体的文案。
  const detailed =
    task.progressCode === "tool_running" && task.progressParams?.detail
      ? "fabric.progress.tool_running_detail"
      : key;
  return t(detailed as TranslationKey, task.progressParams ?? {});
}

interface TaskRow {
  taskId: string;
  shortPeerId: string;
  state: string;
  stateLabel: string;
  deadlineLabel: string;
  remainingMs: number | null;
  overdue: boolean;
  summary: string;
  progress: string;
  progressCode: string;
  progressParams: Record<string, string | number> | null;
  progressLabel: string;
  files: string[];
  updatedLabel: string;
}

interface PairRequestRow {
  nodeId: string;
  name: string;
  address: string;
  port?: number;
  sas: string;
}

interface FabricPayload {
  inboundRequests: PairRequestRow[];
  outboundRequests: PairRequestRow[];
  deniedRequests: string[];
  nodeId: string;
  publicKey: string;
  displayName: string;
  port: number;
  peers: PeerRow[];
  tasks: TaskRow[];
  summary: { online: number; peers: number; running: number; needsAttention: number };
}

export function FabricPanel() {
  const { t } = useI18n();
  const [data, setData] = useState<FabricPayload | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [pair, setPair] = useState({ nodeId: "", publicKey: "", name: "", address: "", port: "7788", sas: "" });
  const [request, setRequest] = useState({ address: "", port: "7788", name: "", grants: "workspace-rw" });
  const [diff, setDiff] = useState<{ taskId: string; text: string; truncated: boolean } | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [applyState, setApplyState] = useState<{
    taskId: string;
    ready: boolean;
    message: string;
    files: string[];
  } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/fabric", { cache: "no-store" });
      const json = (await res.json()) as { fabric?: FabricPayload };
      if (!res.ok || !json.fabric) throw new Error(t("fabric.loadFailed"));
      setData(json.fabric);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [t]);

  useEffect(() => {
    void load();
    // 兜底轮询：SSE 断了也不至于看不到对端状态。
    const timer = setInterval(() => void load(), 15_000);
    return () => clearInterval(timer);
  }, [load]);

  useEffect(() => {
    // 有人敲门要配对时后端会推 fleet.changed：收到就立刻刷新，不等轮询。
    if (typeof EventSource === "undefined") return;
    const source = new EventSource("/api/fleet/events");
    const refresh = () => void load();
    source.addEventListener("message", refresh);
    return () => {
      source.removeEventListener("message", refresh);
      source.close();
    };
  }, [load]);

  const act = useCallback(
    async (action: string, body: Record<string, unknown> = {}) => {
      setBusy(action);
      setError(null);
      try {
        const res = await fetch("/api/fabric", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action, ...body }),
        });
        if (!res.ok) {
          const detail = (await res.json().catch(() => ({}))) as { error?: unknown };
          throw new Error(typeof detail.error === "string" ? detail.error : `${action} failed`);
        }
        await load();
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        setBusy(null);
      }
    },
    [load],
  );

  const summary = data?.summary;
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-auto p-3 text-[12px]">
      <header className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-ink">{t("fabric.title")}</span>
        {summary && (
          <span className="text-ink-muted">
            {t("fabric.summary")
              .replace("{online}", String(summary.online))
              .replace("{peers}", String(summary.peers))
              .replace("{running}", String(summary.running))
              .replace("{attention}", String(summary.needsAttention))}
          </span>
        )}
        <span className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={() => void act("fabric.reconcile")}
            disabled={busy !== null}
            className="flex items-center gap-1 rounded border border-gray-200 px-2 py-1 hover:bg-[#ECECEF] disabled:opacity-50"
          >
            {busy === "fabric.reconcile" ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
            {t("fabric.reconcile")}
          </button>
          <button
            type="button"
            onClick={() => void act("fabric.sweep")}
            disabled={busy !== null}
            className="flex items-center gap-1 rounded border border-gray-200 px-2 py-1 hover:bg-[#ECECEF] disabled:opacity-50"
          >
            {t("fabric.sweep")}
          </button>
        </span>
      </header>

      {error && <div className="rounded border border-[#B0443C]/40 bg-[#B0443C]/5 px-2 py-1 text-[#B0443C]">{error}</div>}

      {data && data.peers.length === 0 && (
        <p className="text-ink-muted">{t("fabric.empty")}</p>
      )}

      {data?.inboundRequests.map((incoming) => (
        <div
          key={incoming.nodeId}
          className="rounded border border-[#2F7A55]/40 bg-[#2F7A55]/5 px-2 py-1.5"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-ink">
              {t("fabric.pairIncoming").replace("{name}", incoming.name)}
            </span>
            <span className="font-mono text-[13px] text-[#2F7A55]">
              {t("fabric.pairSasValue").replace("{sas}", incoming.sas)}
            </span>
            <span className="text-ink-muted">{incoming.address}</span>
          </div>
          <div className="mt-1 flex items-center gap-1">
            <select
              value={request.grants}
              onChange={(event) => setRequest({ ...request, grants: event.target.value })}
              className="rounded border border-gray-200 px-1 py-0.5"
            >
              <option value="read-only">{t("fabric.grantReadOnly")}</option>
              <option value="workspace-rw">{t("fabric.grantReadWrite")}</option>
              <option value="workspace-rw+bash">{t("fabric.grantBash")}</option>
            </select>
            <button
              type="button"
              onClick={() =>
                void act("fabric.confirmPair", {
                  nodeId: incoming.nodeId,
                  accept: true,
                  grants: request.grants,
                  name: incoming.name,
                })
              }
              disabled={busy !== null}
              className="rounded bg-[#2F7A55] px-2 py-0.5 text-white disabled:opacity-50"
            >
              {t("fabric.pairAllow")}
            </button>
            <button
              type="button"
              onClick={() => void act("fabric.confirmPair", { nodeId: incoming.nodeId, accept: false })}
              disabled={busy !== null}
              className="rounded border border-gray-200 px-2 py-0.5 disabled:opacity-50"
            >
              {t("fabric.pairDeny")}
            </button>
            <span className="text-ink-faint">{t("fabric.pairCheckSas")}</span>
          </div>
        </div>
      ))}

      {(data?.deniedRequests ?? []).map((nodeId) => (
        <div key={`denied-${nodeId}`} className="rounded border border-[#B0443C]/40 bg-[#B0443C]/5 px-2 py-1.5 text-[#B0443C]">
          {t("fabric.pairDenied").replace("{id}", nodeId.slice(0, 6))}
        </div>
      ))}

      {data?.outboundRequests.map((outgoing) => (
        <div key={outgoing.nodeId} className="rounded border border-gray-200 bg-white/50 px-2 py-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-ink">
              {t("fabric.pairWaiting").replace("{name}", outgoing.name)}
            </span>
            <span className="font-mono text-[13px] text-ink">{outgoing.sas}</span>
            <span className="text-ink-muted">
              {outgoing.address}
              {outgoing.port ? `:${outgoing.port}` : ""}
            </span>
            <button
              type="button"
              onClick={() => void load()}
              disabled={busy !== null}
              className="ml-auto rounded border border-gray-200 px-2 py-0.5 disabled:opacity-50"
            >
              {t("fabric.pairCheck")}
            </button>
          </div>
        </div>
      ))}

      <details className="rounded border border-gray-200 px-2 py-1.5" open={(data?.peers.length ?? 0) === 0}>
        <summary className="cursor-pointer font-medium text-ink">{t("fabric.pair")}</summary>
        <p className="mt-1 text-ink-muted">{t("fabric.pairHint")}</p>
        <div className="mt-1 flex flex-wrap items-center gap-1">
          <input
            value={request.address}
            onChange={(event) => setRequest({ ...request, address: event.target.value })}
            placeholder={t("fabric.pairAddress")}
            className="min-w-[9rem] flex-1 rounded border border-gray-200 px-1.5 py-1"
          />
          <input
            value={request.port}
            onChange={(event) => setRequest({ ...request, port: event.target.value })}
            placeholder={t("fabric.port")}
            className="w-16 rounded border border-gray-200 px-1.5 py-1"
          />
          <button
            type="button"
            onClick={() => {
              void act("fabric.requestPair", {
                address: request.address,
                port: Number(request.port),
                name: request.name || undefined,
              });
            }}
            disabled={busy !== null || !request.address}
            className="rounded bg-accent px-2 py-1 text-white disabled:opacity-50"
          >
            {busy === "fabric.requestPair" ? t("fabric.pairing") : t("fabric.pairRequest")}
          </button>
        </div>
        <p className="mt-1 text-ink-faint">{t("fabric.pairManual")}</p>
        {data && (
          <p className="mt-1 break-all text-ink-faint">
            {t("fabric.self")}: {data.displayName} · #{data.nodeId} · {t("fabric.port")} {data.port}
          </p>
        )}
        {data?.publicKey && (
          <textarea
            readOnly
            value={data.publicKey}
            rows={2}
            aria-label={t("fabric.pairPublicKey")}
            className="mt-1 w-full resize-none rounded border border-gray-200 bg-[#F5F5F7] px-1.5 py-1 font-mono text-[10px]"
          />
        )}
        <div className="mt-1 grid grid-cols-2 gap-1">
          <input
            value={pair.name}
            onChange={(event) => setPair({ ...pair, name: event.target.value })}
            placeholder={t("fabric.pairName")}
            className="rounded border border-gray-200 px-1.5 py-1"
          />
          <input
            value={pair.address}
            onChange={(event) => setPair({ ...pair, address: event.target.value })}
            placeholder={t("fabric.pairAddress")}
            className="rounded border border-gray-200 px-1.5 py-1"
          />
          <input
            value={pair.nodeId}
            onChange={(event) => setPair({ ...pair, nodeId: event.target.value })}
            placeholder={t("fabric.pairNodeId")}
            className="col-span-2 rounded border border-gray-200 px-1.5 py-1"
          />
          <textarea
            value={pair.publicKey}
            onChange={(event) => setPair({ ...pair, publicKey: event.target.value })}
            placeholder={t("fabric.pairPublicKey")}
            rows={2}
            className="col-span-2 resize-none rounded border border-gray-200 px-1.5 py-1 font-mono text-[10px]"
          />
          <input
            value={pair.port}
            onChange={(event) => setPair({ ...pair, port: event.target.value })}
            placeholder={t("fabric.port")}
            className="rounded border border-gray-200 px-1.5 py-1"
          />
          <input
            value={pair.sas}
            onChange={(event) => setPair({ ...pair, sas: event.target.value })}
            placeholder={t("fabric.pairSas")}
            className="rounded border border-gray-200 px-1.5 py-1"
          />
        </div>
        <button
          type="button"
          onClick={() => {
            void act("fabric.pair", {
              nodeId: pair.nodeId,
              publicKey: pair.publicKey,
              name: pair.name || pair.address,
              address: pair.address,
              port: Number(pair.port),
              // 新配对默认只读：要给 bash 必须重新配对一次，不能悄悄继承。
              grants: "read-only",
              ...(pair.sas ? { sas: pair.sas } : {}),
            }).then(() => setPair({ nodeId: "", publicKey: "", name: "", address: "", port: "7788", sas: "" }));
          }}
          disabled={busy !== null || !pair.nodeId || !pair.publicKey || !pair.address}
          className="mt-1 rounded bg-accent px-2 py-1 text-white disabled:opacity-50"
        >
          {busy === "fabric.pair" ? t("fabric.pairing") : t("fabric.pairConfirm")}
        </button>
      </details>

      {data?.peers.map((peer) => (
        <div key={peer.nodeId} className="rounded border border-gray-200 bg-white/60 px-2 py-1.5">
          <div className="flex items-center gap-2">
            {peer.online ? (
              <Wifi size={13} className="text-[#2F7A55]" aria-label={t("fabric.online")} />
            ) : (
              <WifiOff size={13} className="text-[#9CA3AF]" aria-label={t("fabric.offline")} />
            )}
            <span className="font-medium">{peer.name}</span>
            <span className="text-ink-faint">#{peer.shortId}</span>
            <span className="text-ink-muted">{peer.endpoint}</span>
            {peer.queueDepth !== null && peer.queueDepth > 0 && (
              <span className="text-[#9A6B1F]">{t("fabric.busy").replace("{n}", String(peer.queueDepth))}</span>
            )}
            <button
              type="button"
              onClick={() => void act("fabric.unpair", { nodeId: peer.nodeId })}
              disabled={busy !== null}
              title={t("fabric.unpairHint")}
              className="ml-auto flex items-center gap-1 rounded px-1 text-ink-faint hover:text-[#B0443C] disabled:opacity-50"
            >
              <Trash2 size={12} />
              {t("fabric.unpair")}
            </button>
          </div>
          <div className="mt-0.5 flex flex-wrap gap-x-3 text-ink-muted">
            <span>{peer.grantsLabel}</span>
            {peer.labels.length > 0 && <span>{t("fabric.labels")}: {peer.labels.join(", ")}</span>}
            {peer.appVersion && <span>v{peer.appVersion}</span>}
            <span>{t("fabric.lastSeen")}: {peer.lastSeen}</span>
          </div>
        </div>
      ))}

      <section className="flex flex-col gap-1">
        <span className="font-medium text-ink">{t("fabric.tasks")}</span>
        {data && data.tasks.length === 0 && <p className="text-ink-muted">{t("fabric.noTasks")}</p>}
        {data?.tasks.map((task) => (
          <div
            key={task.taskId}
            className="rounded border border-gray-200 px-2 py-1"
            style={{ borderColor: task.overdue ? "#9A6B1F" : undefined }}
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{task.stateLabel}</span>
              <span className="text-ink-faint">#{task.taskId.slice(0, 8)}</span>
              <span className="text-ink-muted">{t("fabric.peer")}: #{task.shortPeerId}</span>
              <span className="text-ink-muted">{task.deadlineLabel}</span>
              {task.overdue && <span className="text-[#9A6B1F]">{t("fabric.overdue")}</span>}
              <span className="ml-auto text-ink-faint">{task.updatedLabel}</span>
            </div>
            {task.summary && <p className="mt-0.5 text-ink">{task.summary}</p>}
            {task.progress && (
              <p className="mt-0.5 text-ink-muted">
                {t("fabric.progress")}: {progressText(t, task)}
              </p>
            )}
            {task.files.length > 0 && (
              <p className="mt-0.5 text-ink-muted">{task.files.join(", ")}</p>
            )}
            <div className="mt-0.5">
              <button
                type="button"
                onClick={() => {
                  setDiffError(null);
                  setBusy(`diff:${task.taskId}`);
                  void fetch("/api/fabric", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ action: "fabric.diff", taskId: task.taskId }),
                  })
                    .then(async (response) => {
                      if (!response.ok) throw new Error(t("fabric.diffNone"));
                      const payload = (await response.json()) as {
                        text?: string;
                        truncated?: boolean;
                      };
                      setDiff({
                        taskId: task.taskId,
                        text: payload.text ?? "",
                        truncated: payload.truncated === true,
                      });
                    })
                    .catch((caught: unknown) => {
                      setDiffError(caught instanceof Error ? caught.message : String(caught));
                    })
                    .finally(() => setBusy(null));
                }}
                disabled={busy !== null}
                className="rounded border border-gray-200 px-1.5 py-0.5 text-ink-muted hover:bg-[#ECECEF] disabled:opacity-50"
              >
                {busy === `diff:${task.taskId}` ? t("fabric.diffLoading") : t("fabric.diff")}
              </button>
            </div>
            {diffError && task.taskId === diff?.taskId && (
              <p className="mt-0.5 text-[#9A6B1F]">{diffError}</p>
            )}
            {diff?.taskId === task.taskId && (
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
                      setBusy(`apply:${task.taskId}`);
                      setApplyState(null);
                      void fetch("/api/fabric", {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({
                          action: "fabric.applyDiff",
                          taskId: task.taskId,
                          dryRun: true,
                        }),
                      })
                        .then(async (response) => {
                          const payload = (await response.json()) as {
                            ok?: boolean;
                            message?: string;
                            files?: string[];
                          };
                          setApplyState({
                            taskId: task.taskId,
                            ready: payload.ok === true,
                            message: payload.message ?? "",
                            files: Array.isArray(payload.files) ? payload.files : [],
                          });
                        })
                        .catch((caught: unknown) => {
                          setApplyState({
                            taskId: task.taskId,
                            ready: false,
                            message: caught instanceof Error ? caught.message : String(caught),
                            files: [],
                          });
                        })
                        .finally(() => setBusy(null));
                    }}
                    className="rounded border border-gray-200 px-1.5 py-0.5 text-ink-muted hover:bg-[#ECECEF] disabled:opacity-50"
                  >
                    {busy === `apply:${task.taskId}` ? t("fabric.applyChecking") : t("fabric.applyCheck")}
                  </button>
                  {applyState?.taskId === task.taskId && applyState.ready && (
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => {
                        // 只有用户第二次点击才真正写仓库：这改的是本机文件。
                        setBusy(`apply:${task.taskId}`);
                        void fetch("/api/fabric", {
                          method: "POST",
                          headers: { "content-type": "application/json" },
                          body: JSON.stringify({
                            action: "fabric.applyDiff",
                            taskId: task.taskId,
                            dryRun: false,
                          }),
                        })
                          .then(async (response) => {
                            const payload = (await response.json()) as {
                              ok?: boolean;
                              message?: string;
                              files?: string[];
                            };
                            setApplyState({
                              taskId: task.taskId,
                              ready: false,
                              message: payload.message ?? "",
                              files: Array.isArray(payload.files) ? payload.files : [],
                            });
                          })
                          .finally(() => setBusy(null));
                      }}
                      className="rounded bg-accent px-1.5 py-0.5 text-white disabled:opacity-50"
                    >
                      {t("fabric.applyConfirm")}
                    </button>
                  )}
                  {applyState?.taskId === task.taskId && applyState.message && (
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
        ))}
      </section>

      <section className="mt-auto flex flex-col gap-1">
        <span className="font-medium text-ink">{t("fabric.dispatch")}</span>
        <textarea
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          placeholder={t("fabric.dispatchPlaceholder")}
          rows={3}
          className="w-full resize-none rounded border border-gray-200 px-2 py-1"
        />
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              const text = prompt.trim();
              if (!text) return;
              void act("fabric.dispatch", {
                prompt: text,
                // 默认按「构建类」估 5 分钟：低于 60s 的任务宿主会直接判本地更快而拒绝派发。
                estimatedMs: 300_000,
                deadlineClass: "build",
              }).then(() => setPrompt(""));
            }}
            disabled={busy !== null || !prompt.trim()}
            className="flex items-center gap-1 rounded bg-accent px-2 py-1 text-white disabled:opacity-50"
          >
            {busy === "fabric.dispatch" ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
            {t("fabric.dispatch")}
          </button>
          <span className="text-ink-faint">{t("fabric.dispatchHint")}</span>
        </div>
      </section>

      {data && (
        <footer className="text-ink-faint">
          {t("fabric.self")}: #{data.nodeId.slice(0, 6)} · {t("fabric.port")} {data.port}
        </footer>
      )}
    </div>
  );
}

export default FabricPanel;
