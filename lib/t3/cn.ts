import { cx, type CxOptions } from "class-variance-authority";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * `cn` for the ported T3 Code components (MIT © 2026 T3 Tools Inc.).
 *
 * Same contract as T3's `~/lib/utils` `cn`: class-variance-authority 的 cx 负责拼接，
 * tailwind-merge 负责让后写的 className 真的盖掉前面的变体类。少了后者，
 * `bg-primary` 和 `className="bg-red-500"` 只会同时存在，谁生效取决于 Tailwind 生成顺序。
 *
 * PiForge 自己没有 cn（组件都是手拼字符串），所以这份只给 components/t3/** 用。
 */
const twMerge = extendTailwindMerge({
  extend: {
    theme: { text: ["2xs", "3xs", "4xs", "5xs"] },
    classGroups: { "bg-image": [{ bg: ["composer-seam-below", "composer-seam-above"] }] },
  },
});

export function cn(...inputs: CxOptions) {
  return twMerge(cx(inputs));
}
