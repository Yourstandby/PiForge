"use client";

/**
 * 工作区健康哨：把原来那条「红底横幅」收成一枚顶栏药丸 + 一张说明卡。
 *
 * 为什么改位置：横幅压在顶栏下方，全宽铺红，占掉一行 20px，把「对话从哪开始」
 * 往下推，而且和真正的错误（派发失败、通道断开）长得一样 —— 红是「出事了」，
 * 可只读是**常态**：另一个 PiForge 实例开着、或开了两个会话，就会这样。
 * 现在它和「1/1」「工作台」「头像堆叠」同一行，是一个可点开的状态，不是一条警报。
 *
 * 颜色跟着严重度走，不跟着「有没有问题」走：
 *   - 锁被别的活进程拿着 → 琥珀（你能做的事变了，但页面没坏）；
 *   - 只是缺 loop 计划 / 心跳文件 → 灰（这两个功能本来就没开，不该喊人）。
 * 说明卡里分三行：是什么 / 你怎么看 / 你能做什么。派生层不读系统时间，now 由外层给。
 */

import { useCallback, useEffect, useRef, useState } from "react";

import type { CollabHealth } from "@/hooks/useCollabHealth";
import { formatAge } from "@/lib/collab/format-age";

/** 置灰按钮的 title：一句话说清原因，和药丸用的是同一个判据。 */
export function readOnlyReason(health: CollabHealth | null, now: number = 0): string | undefined {
  if (!health?.readOnly) return undefined;
  const pid = health.holder?.pid ?? 0;
  const age = now && health.holder ? "（" + formatAge(now - health.holder.at) + "）" : "";
  return "本会话只读：工作区锁在 pid " + pid + age + " 手里。派活与合并会被 Host 拒绝。";
}

/** 缺源的人话：技术路径放 tooltip，正文只说「这会影响什么」。 */
const ABSENT_TEXT: Record<string, string> = {
  ".pi/project.json": "没有 loop 计划：自动跑整个项目那套用不了，手动派活不受影响。",
  ".pi/supervision/last-beat": "没有监督心跳：收尾守卫还没跑过（首次派活后才会出现）。",
  ".pi/session.lock": "没有会话锁文件：说明还没有 Host 接管过这个会话。",
};

function absentLabel(path: string): string {
  return ABSENT_TEXT[path] ?? path + " 缺失。";
}

/** 严重度：红色在这一栏是留给真错误的。 */
type Tone = "warn" | "muted";

function toneOf(health: CollabHealth): Tone {
  return health.readOnly ? "warn" : "muted";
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

  /* 点外面 / Esc 关掉：说明卡是浮层，不能靠「再点一次药丸」才能收。 */
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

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
  const absent = health.absent ?? [];
  if (!health.readOnly && absent.length === 0) return null;

  const tone = toneOf(health);
  const holder = health.holder;
  const holderText = holder
    ? "工作区锁在 pid " + holder.pid + "（" + formatAge(now - holder.at) + "）手里"
    : "工作区锁在别的进程手里";
  const label = health.readOnly ? "只读" : "缺源";
  const summary = health.readOnly ? "工作区被占用" : absent.length + " 个源未就绪";

  return (
    <span className="health-sentry" ref={rootRef}>
      <button
        type="button"
        className="health-pill"
        data-tone={tone}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((value) => !value)}
        title={health.readOnly ? holderText + "：派活与合并会被 Host 拒绝" : absent.map(absentLabel).join("\n")}
      >
        <i aria-hidden="true" />
        <span className="health-pill-label">{label}</span>
        <span className="health-pill-caret" aria-hidden="true">
          {open ? "▴" : "▾"}
        </span>
      </button>

      {open ? (
        <div className="health-card" data-tone={tone} role="dialog" aria-label="工作区状态">
          <header className="health-card-head">
            <span className="health-card-dot" aria-hidden="true" />
            <span className="health-card-title">{summary}</span>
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

          {absent.length > 0 ? (
            <ul className="health-card-list">
              {absent.map((path) => (
                <li key={path} title={path}>
                  {absentLabel(path)}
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
              {health.readOnly ? "关掉另一个实例，或等它退出" : "需要时再开 loop / 派活"}
            </span>
          </footer>
        </div>
      ) : null}
    </span>
  );
}
