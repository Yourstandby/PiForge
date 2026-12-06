/**
 * 发言人色：协作流水里「谁在说话」的第一眼线索。
 *
 * 色值不另起一套 —— 直接取头像立绘的主色（lib/collab/model.ts 的 ILLUS）：
 * 认不出立绘时还能认颜色，两处必须是同一个值，否则同一个人在界面上有两套身份线。
 * 组件只负责把色值落成 CSS 变量 `--pf-hue`，配色逻辑全部留在样式层
 * （app/collab-patches.css 的「墨彩手稿」段），组件里不写颜色字面量。
 */
import type { CSSProperties } from "react";
import { avatarForId } from "./model.ts";

/** 挂到 .msg（或任意发言人容器）上的行内变量；缺省时样式层回落到 --accent。 */
export function speakerStyle(id: string): CSSProperties {
  return { "--pf-hue": avatarForId(id).hue } as CSSProperties;
}
