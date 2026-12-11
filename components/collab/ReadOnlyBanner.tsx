"use client";

/**
 * 工作区健康哨：把原来那条「红底横幅」收成一枚顶栏药丸 + 一张说明卡。
 *
 * 为什么改位置：横幅压在顶栏下方，全宽铺红，占掉一行 20px，把「对话从哪开始」
 * 往下推，而且和真正的错误（派发失败、通道断开）长得一样 —— 红是「出事了」，
 * 可只读是**常态**：另一个 PiForge 实例开着、或开了两个会话，就会这样。
 * 现在它和「1/1」「工作台」「头像堆叠」同一行，是一个可点开的状态，不是一条警报。
 *
 * 判据在 2026-12 修过一次，这次修的是更根本的一层：
 *   1. 药丸只在**真异常**（readOnly 或 issues 非空）时出现。以前「文件不存在」也算缺源，
 *      而 project.json / 心跳文件都是运行期产物 —— 新工作区 100% 命中，药丸永远亮着，
 *      恒真的告警等于没有告警，人学会的第一件事就是无视它。
 *   2. 「还没启用」归 idle，只进能力面板（回答「这个项目能做什么」那里），不占顶栏。
 *   3. 文案不再写在本文件里：路径与人话的唯一真源是 lib/collab/health-sources。
 *
 * 颜色跟着严重度走，不跟着「有没有问题」走：
 *   - 锁被别的活进程拿着 → 琥珀（你能做的事变了，但页面没坏）；
 *   - 只是有源坏了 / 过期 → 灰（该报，但不喊人）。
 */

import { useCallback, useEffect, useRef, useState } from "react";

import type { CollabHealth } from "@/hooks/useCollabHealth";
import { healthTextOf, isMissingAlarming } from "@/lib/collab/health-sources";
import { formatAge } from "@/lib/collab/format-age";

/** 置灰按钮的 title：一句话说清原因，和药丸用的是同一个判据。 */
export function readOnlyReason(health: CollabHealth | null, now: number = 0): string | undefined {
  if (!health?.readOnly) return undefined;
  const pid = health.holder?.pid ?? 0;
  const age = now && health.holder ? "（" + formatAge(now - health.holder.at) + "）" : "";
  return "本会话只读：工作区锁在 pid " + pid + age + " 手里。派活与合并会被 Host 拒绝。";
}

/** 严重度：红色在这一栏是留给真错误的。 */
type Tone = "warn" | "muted";

function toneOf(health: CollabHealth): Tone {
  return health.readOnly ? "warn" : "muted";
}

/** 一条 issue 的人话：缺失档与坏掉档的措辞不同，别用一句「有问题」糊过去。 */
function issueText(path: string): string {
  return healthTextOf(path, isMissingAlarming(path) ? "missing" : "broken");
}

export function ReadOnlyBanner({
  health,
  now,
  onTakeOver,
}: {
  health: CollabHealth | null;
  now: number;
  /** 「接管工作区」：清掉外人留下的锁。缺省不显示这个动作。 */
  onTakeOver?: (() => void | Promise<void>) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const pillRef = useRef<HTMLButtonElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  /** 关掉时把焦点还给药丸：卡片是 aria-haspopup 打开的同级浮层，不还就得重 Tab 整条顶栏。 */
  const close = useCallback(() => {
    setOpen(false);
    pillRef.current?.focus();
  }, []);

  /* 打开即聚焦卡片 + 点外面 / Esc 关掉：说明卡是浮层，不能靠「再点一次药丸」才能收。 */
  useEffect(() => {
    if (!open) return;
    cardRef.current?.focus();
    const onDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  const takeOver = useCallback(async () => {
    if (!onTakeOver || busy) return;
    setBusy(true);
    try {
      await onTakeOver();
    } finally {
      setBusy(false);
    }
  }, [onTakeOver, busy]);

  if (!health) return null;
  const issues = health.issues ?? [];
  /* idle（没开过 loop / 还没派过活）不算状态：它不该让顶栏多出一枚永远可点的入口。 */
  if (!health.readOnly && issues.length === 0) return null;

  const tone = toneOf(health);
  const holder = health.holder;
  const holderText = holder
    ? "工作区锁在 pid " + holder.pid + "（" + formatAge(now - holder.at) + "）手里"
    : "工作区锁在别的进程手里";
  const label = health.readOnly ? "只读" : "异常";
  const summary = health.readOnly ? "工作区被占用" : issues.length + " 个源异常";

  return (
    <span className="health-sentry" ref={rootRef}>
      <button
        ref={pillRef}
        type="button"
        className="health-pill"
        data-tone={tone}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => (open ? close() : setOpen(true))}
        title={health.readOnly ? holderText + "：派活与合并会被 Host 拒绝" : issues.map(issueText).join("\n")}
      >
        <i aria-hidden="true" />
        <span className="health-pill-label">{label}</span>
        <span className="health-pill-caret" aria-hidden="true">
          {open ? "▴" : "▾"}
        </span>
      </button>

      {open ? (
        <div
          className="health-card"
          data-tone={tone}
          role="dialog"
          aria-label="工作区状态"
          ref={cardRef}
          tabIndex={-1}
        >
          <header className="health-card-head">
            <span className="health-card-dot" aria-hidden="true" />
            <span className="health-card-title" aria-live="polite">
              {summary}
            </span>
            <span className="health-card-sub">{health.readOnly ? "只读" : "提示"}</span>
          </header>

          {health.readOnly ? (
            <p className="health-card-line">
              {holderText}。这是保护而不是故障 —— 两个会话同时改同一批文件会互相覆盖。
              <br />
              <span className="health-card-dim">
                此刻仍可以：读代码、跑命令、在对话里继续问。被挡住的是「派活 / 合并」这两个动作。
              </span>
            </p>
          ) : null}

          {issues.length > 0 ? (
            <ul className="health-card-list">
              {issues.map((path) => (
                <li key={path} title={path}>
                  {issueText(path)}
                </li>
              ))}
            </ul>
          ) : null}

          <footer className="health-card-foot">
            {health.readOnly && onTakeOver ? (
              <button type="button" className="health-card-act" onClick={() => void takeOver()} disabled={busy}>
                {busy ? "接管中…" : "接管工作区"}
              </button>
            ) : null}
            <span className="health-card-hint">
              {health.readOnly
                ? "关掉另一个实例，或等它退出"
                : "这些不影响手动派活；自动跑整个项目要等它们恢复"}
            </span>
          </footer>
        </div>
      ) : null}
    </span>
  );
}
