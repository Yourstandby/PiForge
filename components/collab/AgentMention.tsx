"use client";

/**
 * 协作输入框里的 `@` 提及：列出 Task Flow 里真实存在的 agent，选中即插入。
 *
 * 为什么必须是「绑定 id 的 chip」而不是一段 `@名字` 文本：
 *   - 名字会重名（两个会话都叫 UI），也可能改名或被归档；纯文本只能靠字符串去猜，
 *     猜错就是"消息发给了一个不存在的人"，而人看不出任何异常。
 *   - 带 id 之后，主语是确定的：派发/写板时直接带 `refs: [`assign:${id}`]`，
 *     Host 侧不需要做任何模糊匹配。
 *
 * 为什么候选里包含已归档的 agent：人常常要回看"刚才那个 Coder 做完了什么"，
 * 再补一句"接着改"。归档只是它不在跑，不是它不存在。已归档的在列表里标出来，
 * 免得人选了才发现对方已经收工。
 */
import { useMemo } from "react";

import type { CollabAgent } from "@/lib/collab/model";
import {
  dedupeMentionCandidates,
  filterMentionCandidates as filterCandidates,
  mentionQueryAt,
  moveMentionCursor,
  type AgentMention,
  type MentionQuery,
} from "@/lib/collab/mention";
import { useI18n } from "../I18nProvider";
import { AgentAvatar } from "./AgentAvatar";

/* 纯逻辑住在 lib/collab/mention.ts（能直接被 node --test 加载），组件只做渲染。 */
export { mentionQueryAt, moveMentionCursor };
export type { AgentMention, MentionQuery };

/** CollabAgent → 候选：组件层把「归档」这个领域事实映射成候选需要的布尔。 */
export function filterMentionCandidates(
  agents: readonly CollabAgent[],
  query: string,
): CollabAgent[] {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const rows = filterCandidates(
    agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      archived: agent.state === "archived",
    })),
    query,
  );
  /* 同名兜底去重：席位接管修好之后理论上不该重名，但子 Agent / 舰队 / 黑板三条
     来源都可能给出同名的两个人（两个会话各有一位 UI）。人看到两行一样的人只会
     困惑，选哪个都像随机，所以列表层面只留第一个。 */
  return dedupeMentionCandidates(rows).map((row) => byId.get(row.id)!);
}

export function AgentMentionPicker({
  agents,
  query,
  activeIndex,
  onActiveChange,
  onPick,
}: {
  agents: readonly CollabAgent[];
  query: string;
  /**
   * 高亮的候选下标由**输入框**持有，不在这里另留一份。
   *
   * 浮层和键盘是两套事件源：各自存一个 active，方向键改的是那个，
   * 画出来的却是这个 —— 人按 ↓ 屏幕上没有任何变化，回车却选了别的人。
   */
  activeIndex: number;
  onActiveChange: (index: number) => void;
  onPick: (agent: CollabAgent) => void;
}) {
  const { t } = useI18n();
  const list = useMemo(() => filterMentionCandidates(agents, query).slice(0, 8), [agents, query]);

  if (list.length === 0) return null;
  /* 候选变少时下标可能越界：回车拿到的必须是屏幕上高亮的那一条。 */
  const active = Math.min(Math.max(activeIndex, 0), list.length - 1);

  return (
    <ul
      className="mention-list"
      role="listbox"
      aria-label={t("collab.mention.title")}
      /* 浮层不抢焦点：焦点留在 textarea 上，键盘事件才不会被截断。 */
      onMouseDown={(event) => event.preventDefault()}
    >
      {list.map((agent, index) => (
        <li
          key={agent.id}
          role="option"
          aria-selected={index === active}
          data-active={index === active ? "true" : "false"}
          className="mention-row"
          onMouseEnter={() => onActiveChange(index)}
          onClick={() => onPick(agent)}
        >
          <AgentAvatar
            id={agent.id}
            avatar={agent.avatar}
            status={agent.status}
            size={18}
            dot={false}
          />
          <span className="mention-name">{agent.name}</span>
          {agent.seat !== "parent" && (
            <span className="mention-role">{agent.seat === "fleet" ? "fleet" : "sub"}</span>
          )}
          {/* 归档标出来：人常常是"找那个人接着改"，不该选完才发现对方已收工。 */}
          {agent.state === "archived" && (
            <span className="mention-archived">{t("collab.mention.archived")}</span>
          )}
        </li>
      ))}
    </ul>
  );
}


/**
 * 提交前把 `@名字` 已经被删掉的提及剔掉。
 *
 * 人把正文里的 `@小王` 删了，界面上看不出还挂着一条收件人；如果照发，
 * 板上的 refs 里就会出现一条「谁都没提到的指派」——事实与人以为的不一致，
 * 而且没人能从这个界面里发现。所以以正文为唯一真相：名字还在，提及才在。
 */
export function aliveMentions(
  text: string,
  mentions: readonly AgentMention[],
): AgentMention[] {
  return mentions.filter((mention) => text.includes("@" + mention.name));
}
