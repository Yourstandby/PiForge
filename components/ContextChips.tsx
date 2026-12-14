"use client";

import { parseContextChips, removeContextChip, type ContextChipItem, type ContextChipKind } from "@/lib/context-chips";

/**
 * composer 的上下文 chip（学 t3 的 context chip）：把已经写进输入框的
 * `@文件`、`$技能`、行首 `/命令` 提出来挂在输入框上方，点 × 就从原文里摘掉。
 *
 * 只做"看得见 + 能摘掉"：真正的解析仍然由发送链路按原文做，chip 不进消息正文，
 * 免得同一份引用既在 chip 里又在文字里各说一遍。
 *
 * 图标同 ThinkingIcon / ToolIcon 一套笔画：16 格、currentColor、1.3 描边、圆头。
 * 颜色明暗两档 light-dark(浅, 深)，跟着 <html> 的 color-scheme 走。
 */
const KIND_COLORS: Record<ContextChipKind, readonly [light: string, dark: string]> = {
  file: ["#1a85d4", "#69b1ff"],
  skill: ["#693acf", "#9d6afb"],
  command: ["#17a5af", "#64d1db"],
};

const KIND_LABEL: Record<ContextChipKind, string> = {
  file: "文件",
  skill: "技能",
  command: "命令",
};

function chipColor(kind: ContextChipKind): string {
  const [light, dark] = KIND_COLORS[kind];
  return `light-dark(${light}, ${dark})`;
}

const SHAPES: Record<ContextChipKind, React.ReactNode> = {
  // 文件：折角纸（和文件列表同一外形）
  file: <path d="M4 2.2h4.5l3.4 3.4v8.2H4Zm4.4.2v3.4h3.3" />,
  // 技能：一颗四角星 + 小点，表示"会一招"
  skill: (
    <>
      <path d="M8 2.6 9.1 6l3.3 1.1-3.3 1.1L8 11.5 6.9 8.2 3.6 7.1 6.9 6z" />
      <circle cx="12.4" cy="3.6" r="0.8" fill="currentColor" stroke="none" />
    </>
  ),
  // 命令：行首的 > 提示符（和终端图标同一形状）
  command: (
    <>
      <path d="M4.2 5.4 7.2 8l-3 2.6" />
      <path d="M8.8 10.9h3.4" />
    </>
  ),
};

function ChipIcon({ kind }: { kind: ContextChipKind }) {
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      {SHAPES[kind]}
    </svg>
  );
}

export function ContextChip({
  kind,
  label,
  onRemove,
  title,
}: {
  kind: ContextChipKind;
  label: string;
  onRemove?: () => void;
  title?: string;
}) {
  const color = chipColor(kind);
  return (
    <span
      title={title ?? `${KIND_LABEL[kind]} · ${label}`}
      className="inline-flex max-w-[22rem] items-center gap-1.5 rounded-lg border px-2 py-1 font-mono text-[14px] font-medium leading-5"
      style={{
        color: `color-mix(in srgb, ${color} 88%, black)`,
        borderColor: `color-mix(in srgb, ${color} 42%, transparent)`,
        backgroundColor: `color-mix(in srgb, ${color} 13%, transparent)`,
      }}
    >
      <ChipIcon kind={kind} />
      <span className="min-w-0 truncate">{label}</span>
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          aria-label={`移除 ${KIND_LABEL[kind]} ${label}`}
          className="ml-0.5 shrink-0 rounded p-0.5 opacity-60 transition-opacity hover:opacity-100"
        >
          <svg width={13} height={13} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      )}
    </span>
  );
}

/**
 * 输入框上方那一条：chip 由调用方持有（t3 的做法 —— chip 是"挂上去的上下文"，
 * 和正文是两回事，所以草稿清空了 chip 也还在）。没有 chip 就整条不渲染。
 */
export function ContextChipRow({
  chips,
  onRemove,
}: {
  chips: ContextChipItem[];
  onRemove: (chip: ContextChipItem) => void;
}) {
  if (chips.length === 0) return null;
  return (
    <div className="mb-1.5 flex flex-wrap items-center gap-1 px-2">
      {chips.map((chip) => (
        <ContextChip
          key={`${chip.kind}-${chip.raw}`}
          kind={chip.kind}
          label={chip.label}
          onRemove={() => onRemove(chip)}
        />
      ))}
    </div>
  );
}

/**
 * 把"已经写完"的 @文件 / $技能 从草稿里摘出来交给 chip（token 后面要有空白或到结尾，
 * 打字打到一半不动手）。返回摘干净之后的正文。
 */
export function absorbContextChips(next: string): { text: string; chips: ContextChipItem[] } {
  const done = parseContextChips(next).filter((chip) => {
    const after = next.slice(chip.index + chip.raw.length);
    return after.length === 0 || /^\s/u.test(after);
  });
  if (done.length === 0) return { text: next, chips: [] };
  let text = next;
  for (const chip of [...done].reverse()) text = removeContextChip(text, chip);
  return { text: text.replace(/[ \t]{2,}/gu, " "), chips: done };
}
