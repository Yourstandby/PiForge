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
import { Fragment, useMemo } from "react";
import { SLASH_KIND_KEY, type SlashCommandItem } from "@/lib/slash-commands";
import { useI18n } from "../I18nProvider";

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
  /*
   * 不再只摊 8 条：技能一多，排在后面的会被静默藏掉（人以为「没有这个技能」）。
   * 这里给全部候选，浮层自己限高 + 滚动；查询本身就是最好的过滤。
   */
  const list = useMemo(() => items, [items]);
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
        <Fragment key={item.id}>
          {(index === 0 || list[index - 1].kind !== item.kind) && (
            <li className="slash-group" role="presentation">
              {t(SLASH_KIND_KEY[item.kind] as never)}
            </li>
          )}
          <li
            role="option"
            aria-selected={index === active}
            data-active={index === active ? "true" : "false"}
            className="slash-row"
            onMouseEnter={() => onActiveChange(index)}
            onClick={() => onPick(item)}
          >
            <span className="slash-label">{item.label}</span>
            <span className="slash-desc">{item.description}</span>
            {item.manualOnly && <span className="slash-kind" data-manual="true">{t("collab.slash.manualOnly")}</span>}
            <span className="slash-kind">{t(SLASH_KIND_KEY[item.kind] as never)}</span>
          </li>
        </Fragment>
      ))}
    </ul>
  );
}
