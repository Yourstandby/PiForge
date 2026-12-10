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
 * 挂载位置：chip 在 CollabSurface 顶栏右簇（和席位计数/只读药丸/工作台徽标同一条 22px 的排），
 * 点开后的说明卡/驻场卡落在顶栏下面的驻场条 —— 44px 的顶栏装不下一张卡。
 */
import type { CardRow, SuperagentCard as CardModel, SuperagentCard } from "../../contract/domains/superagent.ts";

/**
 * 顶栏那一排的**唯一**控件度量。
 *
 * 这一排（席位计数 / 只读药丸 / 工作台徽标 / 头像堆叠）全是 22px 高、
 * 11px（--fs-meta）500 字重的药丸，见 app/collab-v2.css 的 .health-pill 与 .demo-badge。
 * 驻场 chip 原来走 Tailwind（px-2 py-1 + --fs-meta，没有高度、没有字号行高约束），
 * 结果同一条栏里出现两种身高、两种字形 —— 它看起来像「贴上去的一张标签」而不是控件。
 *
 * 这里不新增 CSS 类（那又要登记 DEVIATIONS），而是把同一套度量写成常量在组件里复用：
 * 改药丸只需要改这一处，chip 和头部按钮跟着一起变。
 */
const CHIP =
  "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--border)] " +
  "px-[7px] text-[length:var(--fs-meta)] font-medium leading-none text-[var(--ink-2)] " +
  "transition-colors hover:bg-[var(--surface)] focus-visible:outline-2 focus-visible:outline-offset-2 " +
  "focus-visible:outline-[var(--accent-ring)]";
/** 22px 是顶栏一排控件的统一高度（.health-pill / .demo-badge 同值）。 */
const CHIP_STYLE = { height: 22 } as const;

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
  /** 收起：回到 chip。缺省不给就是不可收（chip 自己带展开）。 */
  onCollapse?: () => void;
  className?: string;
}

export function SuperagentCardView({ card, onOpen, onAction, onMore, onCollapse, className }: SuperagentCardProps) {
  const quiet = card.sections.length === 0;
  /**
   * 卡头曾经永远显示「N 开 · M 结束」，安静态还额外挂一句「没有需要你的事」——
   * 于是在「安静」时同一行写着 0 开 · 0 结束 + 没有需要你的事，两个说法都说没事。
   * 现在只有一个口径：有待办才报数，没有就一句话。
   */
  const tallies = card.counts.open + card.counts.ended;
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
        <span className="ml-auto shrink-0 font-mono text-[length:var(--fs-meta)] text-[var(--ink-sub)]">
          {tallies === 0 ? "安静" : `${card.counts.open} 开 · ${card.counts.ended} 结束`}
        </span>
        {onCollapse ? (
          <button
            type="button"
            onClick={onCollapse}
            aria-label="收起驻场"
            className="rounded-[var(--r-sm)] px-2 py-0.5 text-[length:var(--fs-meta)] text-[var(--ink-mut)] hover:bg-[var(--sunken)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-ring)]"
          >
            收起
          </button>
        ) : null}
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

/**
 * 收纳态：一行 chip（≈24px），不占版面。
 *
 * 默认就该是这一态——健康时它只该在视线边缘存在，展开是人的主动选择。
 */
export function SuperagentChip({ card, onExpand }: { card: SuperagentCard; onExpand: () => void }) {
  const attention = card.sections.find((section) => section.kind === "attention")?.rows.length ?? 0;
  return (
    <button
      type="button"
      onClick={onExpand}
      aria-label="展开驻场"
      style={CHIP_STYLE}
      className={CHIP}
    >
      <i aria-hidden className={`block size-1.5 shrink-0 rounded-full ${TONE_DOT[card.status.tone]}`} />
      <span className="text-[var(--ink)]">驻场</span>
      <span className="text-[var(--ink-mut)]">{card.status.label}</span>
      {/* 待办数不是装饰：有它才值得展开，所以给强调色而不是灰。 */}
      {attention > 0 ? <span className="font-mono text-[var(--st-block)]">· {attention}</span> : null}
    </button>
  );
}

/**
 * 未启用态：**也要有一枚 chip**。
 *
 * 留空的话用户只看到"这里什么都没有"，分不清「功能不存在」「构建是旧的」「只是没配」。
 * 展开里给三行可照抄的启用说明，配完重启就变真数据。
 */
/**
 * 启用说明的**取值**拆开存：变量名左侧一列（等宽对齐），右侧一列是取值。
 *
 * 原来是一整块 <pre> 里的六行字符串 —— 抄的人得先在脑子里记住哪段是占位符、
 * 哪段要替换。拆成两列之后，左边一列是"是什么"，右列里唯一的真占位符（owner/repo、
 * ghp_xxx、@你的bot）用强调色标出来，其余默认值（1 / observe）保持灰 ——
 * 一眼能看出只有三个地方要动手。
 */
const ENABLE_VARS: ReadonlyArray<{ key: string; value: string; hint?: string; fill?: boolean }> = [
  { key: "PIFORGE_SUPERAGENT", value: "1", hint: "总开关" },
  { key: "PIFORGE_SUPERAGENT_REPO", value: "owner/repo", hint: "监听的仓（issue）", fill: true },
  { key: "PIFORGE_SUPERAGENT_TOKEN", value: "ghp_xxx", hint: "该仓的 issue 读写", fill: true },
  { key: "PIFORGE_SUPERAGENT_AGENT_LOGINS", value: "你的bot", hint: "不带 @，逗号分隔", fill: true },
  { key: "PIFORGE_SUPERAGENT_ALLOWED", value: "你的账号", hint: "谁能派活，逗号分隔", fill: true },
  { key: "PIFORGE_SUPERAGENT_MODE", value: "observe", hint: "observe 只看 / auto 真派" },
];

/** 统计还有几个占位符没填：直接当标题旁的计数做提示，不额外解释。 */
const ENABLE_TODO = ENABLE_VARS.filter((row) => row.fill).length;

/**
 * 配好之后**它自己是怎么工作的**：一段三步的就地说明。
 *
 * 光列环境变量回答不了「这个驻场功能要怎么用」—— 变量只说明怎么打开开关，
 * 打开以后人该做什么（在 issue 里 @ 一下）、它做什么（研判 → 候选 → 派工 → 回写）、
 * 第一周怎么验收（observe 只看、一致率 ≥85% 再切 auto）都在这张卡上，
 * 用户不必去翻 agent-host/superagent/README.md。
 */
const ENABLE_FLOW: ReadonlyArray<{ step: string; body: string }> = [
  { step: "1", body: "在仓库里发一条 issue 或评论：" },
  { step: "2", body: "它 10 秒内研判 → 卡上「它会接什么」出现候选；observe 模式只记 would_accept，不派工。" },
  { step: "3", body: "看顺了把 MODE 换成 auto，它就把活派给工作台里的席位，做完回写到 issue。" },
];

export function SuperagentDisabledChip({
  open,
  onToggle,
  controls,
}: {
  open: boolean;
  onToggle: () => void;
  /** 说明卡的 id：chip 在顶栏、卡片在驻场条，两处必须指向同一个节点。 */
  controls: string;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      aria-controls={controls}
      title="点开看怎么启用"
      style={CHIP_STYLE}
      className={CHIP}
    >
      {/* 状态点与 .health-pill i 同尺寸（6px）：同一条栏里的圆点不该有三种大小。 */}
      <i aria-hidden className="block size-1.5 shrink-0 rounded-full bg-[var(--st-idle)]" />
      <span className="text-[var(--ink)]">驻场</span>
      <span className="text-[var(--ink-mut)]">未启用</span>
      <span aria-hidden className="text-[10px] opacity-60">{open ? "▴" : "▾"}</span>
    </button>
  );
}

/**
 * 启用说明卡：**不挂在自己 chip 下面**，由 CollabSurface 塞进顶栏下的驻场条。
 *
 * chip 是 22px 药丸，属于顶栏那一排；卡片是三位数像素高的正文块，塞回那一排会把
 * 44px 的顶栏撑破。所以 chip 与卡片分离，只靠 aria-controls/id 连起来。
 */
export function SuperagentDisabledHelp({ id }: { id: string }) {
  return (
    <div
      id={id}
      /**
       * 之前这张卡是"一整块 520px 宽的灰面 + 六行灰字"，和右侧的工作台是同一档白底卡片，
       * 展开时看起来像是主舞台上多长了一张没主的卡。现在：
       *   - 左侧一条 3px 的 accent 竖条把它标成"驻场的说明"，不是主舞台的产物；
       *   - 底色降到 --bg，比 --surface 低一档，压在主舞台下面而不是浮上来；
       *   - 变量拆成左右两列、行高收紧，六行从 160px 缩到一张能一眼扫完的表。
       * 只用既有令牌，不新增颜色（见 surface.test.ts 的令牌白名单）。
       */
      className="max-w-[560px] rounded-[var(--r-md)] border border-[var(--border)] border-l-[3px] border-l-[var(--accent)] bg-[var(--bg)] p-3 pl-3.5 text-[length:var(--fs-meta)] leading-relaxed text-[var(--ink-2)] shadow-[var(--shadow-card)]"
    >
      <header className="flex items-baseline gap-2">
        <h4 className="text-[var(--ink)]">启用驻场</h4>
        <span className="text-[var(--ink-sub)]">
          填 <b className="font-mono font-medium text-[var(--accent)]">{ENABLE_TODO}</b> 处占位符，重启生效
        </span>
      </header>

      {/* 两列网格而不是 flex + 右对齐：取值的左边缘必须对齐成一列，
          否则六行参差着排，扫描成本比直接在终端里 env 一遍还高。 */}
      <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1 rounded-[var(--r-sm)] bg-[var(--sunken)] p-2.5">
        {ENABLE_VARS.map((row) => (
          <div key={row.key} className="contents">
            <dt className="whitespace-nowrap font-mono text-[var(--ink)]">{row.key}</dt>
            <dd className="flex min-w-0 items-baseline gap-2">
              <span className={`font-mono ${row.fill ? "text-[var(--accent)]" : "text-[var(--ink-mut)]"}`}>
                {row.value}
              </span>
              {row.hint ? <span className="truncate text-[var(--ink-faint)]">{row.hint}</span> : null}
            </dd>
          </div>
        ))}
      </dl>

      {/* 「怎么用」与「怎么开」分两段：开关只是前提，人真正要的是打开之后那三步。 */}
      <ol className="mt-3 flex flex-col gap-1 border-t border-[var(--border)] pt-2.5">
        {ENABLE_FLOW.map((row) => (
          <li key={row.step} className="flex gap-2">
            <span
              aria-hidden
              className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full bg-[var(--accent-soft)] font-mono text-[10px] leading-none text-[var(--accent)]"
            >
              {row.step}
            </span>
            <span className="text-[var(--ink-2)]">
              {row.body}
              {row.step === "1" ? (
                <>
                  {" "}
                  <code className="rounded-[3px] bg-[var(--sunken)] px-1 font-mono text-[var(--ink)]">
                    @{"{你的bot}"} 帮我修 X
                  </code>
                </>
              ) : null}
            </span>
          </li>
        ))}
      </ol>

      {/* 无人值守：值守员是 Host 侧的进程（agent-host/collab-watch.ts），面板关了它还在扫黑板。 */}
      <p className="mt-2 text-[var(--ink-mut)]">
        想让它在没人开面板时也接活：加{" "}
        <code className="rounded-[3px] bg-[var(--sunken)] px-1 font-mono text-[var(--ink-2)]">
          PIFORGE_COLLAB_WATCH=1
        </code>
        （Host 侧值守员，账本落盘、不重复派）；再加 PIFORGE_COLLAB_ROUTE=1 它才会自己判断该把目标派给谁。
      </p>
      <p className="mt-1 text-[var(--ink-mut)]">
        只想先看版式：再加一行{" "}
        <code className="rounded-[3px] bg-[var(--sunken)] px-1 font-mono text-[var(--ink-2)]">
          PIFORGE_SUPERAGENT_DEMO=1
        </code>
        。随时点开卡上的「暂停」能立刻停派工。
      </p>
    </div>
  );
}

/** 未启用时不渲染任何东西（不是错误态，不要红条）。 */

export function SuperagentCardHost(props: {
  card?: SuperagentCard | { enabled: false };
  onOpen?: SuperagentCardProps["onOpen"];
  onAction?: SuperagentCardProps["onAction"];
  onMore?: SuperagentCardProps["onMore"];
  onCollapse?: SuperagentCardProps["onCollapse"];
}) {
  if (!props.card || "enabled" in props.card) return null;
  return (
    <SuperagentCardView
      card={props.card}
      onOpen={props.onOpen}
      onAction={props.onAction}
      onMore={props.onMore}
      onCollapse={props.onCollapse}
    />
  );
}
