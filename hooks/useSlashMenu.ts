"use client";

/**
 * 斜杠菜单的共享层：单个 Agent 输入框（Composer）与协作输入框（TaskThread）
 * 各调一次，行为与候选来源保持同一份实现。
 *
 * 为什么抽出来：两边各写一份的话，/skills 的过滤规则、停用技能的排除、
 * 查询解析（开头才触发、空格终止）迟早会漂移成两套行为 —— 同一个 / 键
 * 在两个输入框里给出不同候选，是最难解释的那种不一致。
 *
 * 只负责「查询 + 候选 + 技能拉取」；插入与键盘归属由各自的输入框决定
 * （两边的光标处理、是否回车即发送都不一样）。
 */
import { useEffect, useMemo, useState } from "react";
import {
  buildSlashCommandItems,
  getSlashTriggerQuery,
  type SlashCommandItem,
  type SlashSkill,
} from "@/lib/slash-commands";

export interface SlashMenu {
  /** null = 没在输入斜杠命令。 */
  query: string | null;
  items: SlashCommandItem[];
  /** 浮层该不该开：正在查、没被 Esc 关掉、有候选。 */
  open: boolean;
  /** 当前选中下标（键盘与浮层共用一份，避免「箭头动了下标没动」）。 */
  index: number;
  setIndex: (index: number) => void;
  move: (delta: number) => void;
  /** Esc 关掉：记住关掉时的完整输入，改动后才重新打开。 */
  dismiss: () => void;
}

const SKILLS_PATH = "/api/skills?cwd=";

/**
 * value/caret：输入框当前文本与光标位置。
 * cwd：技能列表按项目读，换项目必须重拉。
 */
export function useSlashMenu(value: string, caret: number, cwd: string | null | undefined): SlashMenu {
  const [skills, setSkills] = useState<SlashSkill[]>([]);
  const [index, setIndex] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);

  const query = useMemo(() => getSlashTriggerQuery(value, caret), [value, caret]);
  const items = useMemo(
    () => (query === null ? [] : buildSlashCommandItems(query, skills)),
    [query, skills],
  );

  /* 只在真的开始输入斜杠命令时才拉技能：空转的输入框不该打这个接口。 */
  useEffect(() => {
    if (query === null || !cwd) return;
    const controller = new AbortController();
    fetch(SKILLS_PATH + encodeURIComponent(cwd), { signal: controller.signal })
      .then((res) => res.json())
      .then((data: { skills?: SlashSkill[] }) => setSkills(data.skills ?? []))
      .catch(() => {
        /* 技能拉不到也要保留内置命令：否则斜杠菜单整个消失。 */
      });
    return () => controller.abort();
  }, [cwd, query]);

  /* 候选变短时把下标拉回范围内：否则回车会取到 undefined。 */
  useEffect(() => {
    setIndex((current) => (current >= items.length ? 0 : current));
  }, [items.length]);

  const open = query !== null && dismissed !== value && items.length > 0;

  return {
    query,
    items,
    open,
    index,
    setIndex,
    move: (delta: number) =>
      setIndex((current) => {
        if (items.length === 0) return 0;
        return (current + delta + items.length) % items.length;
      }),
    dismiss: () => setDismissed(value),
  };
}
