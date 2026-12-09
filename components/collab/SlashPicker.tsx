"use client";

/**
 * 协作输入框的斜杠候选浮层。
 *
 * 与单 Agent 输入框共用同一份候选（hooks/useSlashMenu → lib/slash-commands），
 * 这样同一个 `/` 在两个输入框里给出的技能与内置命令完全一致。
 *
 * 高亮下标同样由输入框持有：浮层与键盘是两套事件源，各存一份就会出现
 * 「按 ↓ 屏幕没变化、回车却选了别人」。
 */
import { useMemo } from "react";
import type { SlashCommandItem } from "@/lib/slash-commands";
import { useI18n } from "../I18nProvider";

const KIND_KEY = {
  command: "collab.slash.kindCommand",
  skill: "collab.slash.kindSkill",
  insert: "collab.slash.kindInsert",
} as const;

export function SlashPicker({
  items,
  activeIndex,
  onActiveChange,
  onPick,
}: {
  items: readonly SlashCommandItem[];
  activeIndex: number;
  onActiveChange: (index: number) => void;
  onPick: (item: SlashCommandItem) => void;
}) {
  const { t } = useI18n();
  /* 最多摊 8 条：再长就不是「挑一个」而是「翻目录」了。 */
  const list = useMemo(() => items.slice(0, 8), [items]);
  if (list.length === 0) return null;
  const active = Math.min(Math.max(activeIndex, 0), list.length - 1);

  return (
    <ul
      className="slash-list"
      role="listbox"
      aria-label={t("collab.slash.title")}
      /* 不抢焦点：键盘事件留在 textarea 上，方向键才轮得到我们处理。 */
      onMouseDown={(event) => event.preventDefault()}
    >
      {list.map((item, index) => (
        <li
          key={item.id}
          role="option"
          aria-selected={index === active}
          data-active={index === active ? "true" : "false"}
          className="slash-row"
          onMouseEnter={() => onActiveChange(index)}
          onClick={() => onPick(item)}
        >
          <span className="slash-label">{item.label}</span>
          <span className="slash-desc">{item.description}</span>
          <span className="slash-kind">{t(KIND_KEY[item.kind] as never)}</span>
        </li>
      ))}
    </ul>
  );
}
