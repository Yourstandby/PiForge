"use client";

/**
 * SuperagentCard：驻场 Agent 的一张卡。
 *
 * 纪律（见 agent-host/superagent/card.ts 的注释）：
 *   - **只渲染 props**：顺序、文案、上限、tone 全由 Host 的 cardOf() 决定，这里不算；
 *   - **健康不占位置**：sections 为空时只留一行；
 *   - 不用模态/抽屉：点行按 action.kind 上抛，由页面决定路由；
 *   - 只用 collab 既有令牌（通过 Tailwind 任意值引用 CSS 变量），不新增颜色。
 *
 * 挂载位置：CollabSurface 的板头下方、TriageBar 之上。
 */
import type { CardRow, SuperagentCard as CardModel, SuperagentCard } from "../../contract/domains/superagent.ts";

const TONE_DOT: Record<CardModel["status"]["tone"], string> = {
  ok: "bg-[var(--st-done)]",
  busy: "bg-[var(--st-work)]",
  attention: "bg-[var(--st-block)]",
  off: "bg-[var(--ink-faint)]",
};

export interface SuperagentCardProps {
  card: SuperagentCard;
  /** 行点击：交给页面路由（ticket / thread / decision / effect）。 */
  onOpen?: (row: CardRow) => void;
  /** 头部动作：暂停 / 继续 / 详情。 */
  onAction?: (id: CardModel["actions"][number]["id"]) => void;
  /** 「还有 N 条」：打开详情。 */
  onMore?: () => void;
  className?: string;
}

export function SuperagentCardView({ card, onOpen, onAction, onMore, className }: SuperagentCardProps) {
  const quiet = card.sections.length === 0;
  return (
    <section
      role="region"
      aria-label="驻场"
      className={[
        "rounded-[var(--r-md)] border bg-[var(--surface)] shadow-[var(--shadow-card)]",
        quiet ? "px-3 py-2" : "px-3 py-3",
        card.status.tone === "attention" && card.sections.some((section) => section.alarming)
          ? "border-[var(--st-block)]"
          : "border-[var(--border)]",
        card.status.tone === "off" ? "opacity-60" : "",
        className ?? "",
      ].join(" ")}
    >
      <header className="flex items-center gap-2">
        <span aria-hidden className={`size-2 shrink-0 rounded-full ${TONE_DOT[card.status.tone]}`} />
        <h3 className="text-[length:var(--fs-ui)] text-[var(--ink)]">驻场</h3>
        <span className="text-[length:var(--fs-meta)] text-[var(--ink-sub)]">{card.status.label}</span>
        {card.status.detail ? (
          <span className="truncate text-[length:var(--fs-meta)] text-[var(--ink-mut)]">· {card.status.detail}</span>
        ) : null}
        {quiet ? (
          <span className="ml-1 text-[length:var(--fs-meta)] text-[var(--ink-mut)]">没有需要你的事</span>
        ) : (
          <span className="ml-auto font-mono text-[length:var(--fs-meta)] text-[var(--ink-sub)]">
            {card.counts.open + card.counts.ended === 0
              ? "安静"
              : `${card.counts.open} 开 · ${card.counts.ended} 结束`}
          </span>
        )}
        {card.actions.map((action) => (
          <button
            key={action.id}
            type="button"
            onClick={() => onAction?.(action.id)}
            className="rounded-[var(--r-sm)] px-2 py-0.5 text-[length:var(--fs-meta)] text-[var(--ink-sub)] hover:bg-[var(--sunken)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-ring)]"
          >
            {action.label}
          </button>
        ))}
      </header>

      {quiet ? null : (
        <div className="mt-3 flex flex-col gap-4">
          {card.sections.map((section) => (
            <section key={section.kind} aria-labelledby={`superagent-${section.kind}`}>
              <div className="flex items-center gap-2">
                <h4
                  id={`superagent-${section.kind}`}
                  className="text-[length:var(--fs-meta)] uppercase tracking-wide text-[var(--ink-mut)]"
                >
                  {section.title}
                </h4>
                {section.more ? (
                  <button
                    type="button"
                    onClick={onMore}
                    className="text-[length:var(--fs-meta)] text-[var(--ink-sub)] underline-offset-2 hover:underline"
                  >
                    还有 {section.more} 条
                  </button>
                ) : null}
              </div>

              {section.rows.length === 0 && section.empty ? (
                <p className="mt-1 text-[length:var(--fs-meta)] text-[var(--ink-faint)]">{section.empty}</p>
              ) : null}

              <ul className={section.kind === "attention" ? "mt-2 border-l-2 border-[var(--accent)] pl-2" : "mt-1"}>
                {section.rows.map((row) => (
                  <li key={row.id}>
                    <button
                      type="button"
                      onClick={() => onOpen?.(row)}
                      className="flex w-full items-baseline gap-2 rounded-[var(--r-sm)] px-1 py-1 text-left hover:bg-[var(--sunken)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-ring)]"
                    >
                      <span className="truncate text-[length:var(--fs-body)] text-[var(--ink)]" title={row.title}>
                        {row.title}
                      </span>
                      {row.meta ? (
                        <span className="ml-auto shrink-0 text-[length:var(--fs-meta)] text-[var(--ink-mut)]">{row.meta}</span>
                      ) : null}
                    </button>
                    {row.question ? (
                      <p className="line-clamp-2 pl-1 text-[length:var(--fs-body)] text-[var(--ink-sub)]">{row.question}</p>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </section>
  );
}

/** 未启用时不渲染任何东西（不是错误态，不要红条）。 */
export function SuperagentCardHost(props: { card?: SuperagentCard | { enabled: false }; onOpen?: SuperagentCardProps["onOpen"]; onAction?: SuperagentCardProps["onAction"]; onMore?: SuperagentCardProps["onMore"] }) {
  if (!props.card || "enabled" in props.card) return null;
  return <SuperagentCardView card={props.card} onOpen={props.onOpen} onAction={props.onAction} onMore={props.onMore} />;
}
