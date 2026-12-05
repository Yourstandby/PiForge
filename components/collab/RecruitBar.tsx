"use client";

/**
 * 招募条：策略三档 + 名额 + 派生表单 + 待批准卡。
 *
 * - `ask`（默认）：先落一张虚线待批准卡，点「批准」才真的派生 —— 和设计稿一致；
 * - `auto`：直接派生；
 * - `off`：入口只读，写明原因。
 *
 * 名额按设计稿：每人（这个会话的主 Agent）2 个、全局 9 个。触顶时按钮禁用并写明原因，
 * 没有「释放名额」—— 名额只被"还活着的子 Agent"占用，它们结束就自动归还。
 */
import { useEffect, useState } from "react";
import type { TranslationKey } from "@/lib/i18n";
import type { CollabAgent } from "@/lib/collab/model";
import { useI18n } from "../I18nProvider";

const POLICY_KEY = "piforge.collab.recruitPolicy";
const LIMITS = { perParent: 2, global: 9 } as const;

type Policy = "ask" | "auto" | "off";
interface PendingRecruit {
  id: string;
  name: string;
  task: string;
}

const POLICY_LABEL: Record<Policy, TranslationKey> = {
  ask: "collab.recruit.policyAsk",
  auto: "collab.recruit.policyAuto",
  off: "collab.recruit.policyOff",
};

function readPolicy(): Policy {
  if (typeof window === "undefined") return "ask";
  const stored = window.localStorage.getItem(POLICY_KEY);
  return stored === "auto" || stored === "off" || stored === "ask" ? stored : "ask";
}

export function RecruitBar({
  sessionId,
  cwd,
  agents,
}: {
  sessionId: string;
  cwd: string | null;
  agents: readonly CollabAgent[];
}) {
  const { t } = useI18n();
  const [policy, setPolicy] = useState<Policy>(readPolicy);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [task, setTask] = useState("");
  const [pending, setPending] = useState<PendingRecruit[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    window.localStorage.setItem(POLICY_KEY, policy);
  }, [policy]);

  /** 画布快捷键（设计稿的 A/R/N）：输入框里不接管。 */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(input|textarea|select)$/i.test(target.tagName))) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === "n" && !blockedReason) {
        event.preventDefault();
        setOpen(true);
        return;
      }
      const first = pending[0];
      if (!first) return;
      if (key === "a") {
        event.preventDefault();
        setPending((previous) => previous.filter((row) => row.id !== first.id));
        void spawn({ name: first.name, task: first.task });
      } else if (key === "r") {
        event.preventDefault();
        setPending((previous) => previous.filter((row) => row.id !== first.id));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  /** 席位占位不是"在跑的 Agent"：它们不占名额，也不该出现在计数里。 */
  const children = agents.filter((agent) => agent.seat !== "parent" && !agent.placeholder);
  const activeChildren = children.filter((agent) => agent.state === "active");
  const blockedReason = !cwd
    ? t("collab.recruit.noCwd")
    : activeChildren.length >= LIMITS.perParent
      ? t("collab.recruit.limitParent", { count: LIMITS.perParent })
      : activeChildren.length >= LIMITS.global
        ? t("collab.recruit.limitGlobal", { count: LIMITS.global })
        : policy === "off"
          ? t("collab.recruit.offHint")
          : null;

  const spawn = async (target: { name: string; task: string }) => {
    if (!cwd) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/subagents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "spawn",
          sessionId,
          cwd,
          name: target.name,
          task: target.task,
        }),
      });
      const data = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
      setTask("");
      setName("");
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const submit = () => {
    const cleanName = name.trim() || `agent-${children.length + 1}`;
    const cleanTask = task.trim();
    if (!cleanTask) return;
    if (policy === "ask") {
      setPending((previous) => [
        ...previous,
        { id: `${Date.now()}-${previous.length}`, name: cleanName, task: cleanTask },
      ]);
      setTask("");
      setOpen(false);
      return;
    }
    void spawn({ name: cleanName, task: cleanTask });
  };

  return (
    <div className="shrink-0 border-b border-[#E8EAEE] bg-[#FBFBFD] px-3 py-1.5">
      <div className="flex items-center gap-1.5">
        <div className="flex items-center gap-0.5" role="radiogroup" aria-label={t("collab.recruit.policy")}>
          {(["ask", "auto", "off"] as const).map((option) => (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={policy === option}
              onClick={() => setPolicy(option)}
              className={`h-5 rounded-[6px] px-1.5 text-[10px] leading-none transition-colors ${
                policy === option
                  ? "bg-white font-medium text-[#374151] shadow-[0_1px_2px_rgba(16,24,40,.08)] ring-1 ring-[#E4E7ED]"
                  : "text-[#8A93A3] hover:text-[#4B5563]"
              }`}
            >
              {t(POLICY_LABEL[option])}
            </button>
          ))}
        </div>
        <span className="font-mono text-[9px] text-[#9AA3B0]">
          {t("collab.recruit.quota", { active: activeChildren.length, limit: LIMITS.perParent })}
        </span>
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          disabled={Boolean(blockedReason) && policy !== "off"}
          title={blockedReason ?? t("collab.recruit.action")}
          className="ml-auto h-5 shrink-0 rounded-[6px] border border-[#DDE3EC] bg-white px-1.5 text-[10px] leading-none text-[#374151] transition-colors hover:border-[#C7CBF5] hover:text-[#4F46E5] disabled:opacity-50"
        >
          {open ? t("common.cancel") : t("collab.recruit.action")}
        </button>
      </div>

      {blockedReason && <p className="mt-1 text-[10px] leading-4 text-[#B45309]">{blockedReason}</p>}

      {open && (
        <div className="mt-1.5 space-y-1">
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t("collab.recruit.name")}
            className="h-6 w-full rounded-[6px] border border-[#E1E6EE] px-1.5 text-[11px] outline-none placeholder:text-[#9AA3B0] focus:border-[#C7CBF5]"
          />
          <textarea
            value={task}
            onChange={(event) => setTask(event.target.value)}
            rows={2}
            placeholder={t("collab.recruit.task")}
            className="block w-full resize-none rounded-[6px] border border-[#E1E6EE] px-1.5 py-1 text-[11px] leading-[1.6] outline-none placeholder:text-[#9AA3B0] focus:border-[#C7CBF5]"
          />
          <div className="flex items-center gap-1.5">
            {error && <span className="min-w-0 truncate text-[10px] text-[#B42318]">{error}</span>}
            <button
              type="button"
              onClick={submit}
              disabled={busy || task.trim().length === 0}
              className="ml-auto h-6 shrink-0 rounded-[7px] bg-[#4F46E5] px-2 text-[10.5px] font-medium text-white transition-colors hover:bg-[#4338CA] disabled:bg-[#C7CBF5]"
            >
              {busy ? t("collab.recruit.spawning") : policy === "ask" ? t("collab.recruit.queue") : t("collab.recruit.spawn")}
            </button>
          </div>
        </div>
      )}

      {pending.length > 0 && (
        <ul className="mt-1.5 space-y-1">
          {pending.map((item) => (
            <li
              key={item.id}
              className="rounded-[8px] border border-dashed border-[#DDE3EC] bg-white px-2 py-1"
            >
              <p className="flex items-center gap-1.5 text-[10.5px] text-[#4B5563]">
                <span className="min-w-0 truncate font-medium text-[#0F1729]">{item.name}</span>
                <span className="shrink-0 rounded-[4px] bg-[#FDF1E3] px-1 font-mono text-[9px] leading-4 text-[#8A4008]">
                  {t("collab.recruit.pending")}
                </span>
              </p>
              <p className="mt-0.5 line-clamp-2 text-[10px] leading-4 text-[#8A93A3]">{item.task}</p>
              <div className="mt-1 flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setPending((previous) => previous.filter((row) => row.id !== item.id));
                    void spawn({ name: item.name, task: item.task });
                  }}
                  disabled={busy}
                  className="h-5 rounded-[6px] bg-[#15803D] px-1.5 text-[10px] leading-none text-white transition-colors hover:bg-[#12682F] disabled:opacity-50"
                >
                  {t("collab.recruit.approve")}
                </button>
                <button
                  type="button"
                  onClick={() => setPending((previous) => previous.filter((row) => row.id !== item.id))}
                  className="h-5 rounded-[6px] border border-[#E1E6EE] px-1.5 text-[10px] leading-none text-[#6B7280] transition-colors hover:bg-[#F7F8FA]"
                >
                  {t("collab.recruit.reject")}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
