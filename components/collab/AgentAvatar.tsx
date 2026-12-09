"use client";

import { useSyncExternalStore } from "react";
import { STATUS_COLOR, type CollabAvatar, type CollabStatus } from "@/lib/collab/model";
import {
  AVATAR_SERVER_KEY,
  avatarStateKey,
  motionFromKey,
  resolveAvatar,
  subscribeAvatarOverrides,
} from "@/lib/collab/avatar-store";

/**
 * 头像：15 张模型拟人立绘，按 id 稳定派生。
 *
 * 立绘是全身竖幅，所以框是圆角矩形（宽 = 高 × 0.8 + contain + 底部锚点），
 * 不是圆形头肩裁切 —— 圆形会把站姿的脑袋切掉。脚下的主色光晕在 20px 下
 * 是唯一的身份线索：认不出脸的时候还能认出颜色。
 *
 * 宽度用 `min()` 而不是写死像素：节点卡在窄列里（抽屉展开、Task Flow 被压窄）
 * 时立绘要跟着缩，否则它把同行的名字挤到卡片外面。高度保持 size，缩放由
 * object-contain 吸收 —— 立绘始终完整，不会被裁。
 */
export function AgentAvatar({
  avatar,
  status,
  size = 32,
  dim = false,
  dot = true,
  id,
}: {
  avatar: CollabAvatar;
  status: CollabStatus;
  size?: number;
  dim?: boolean;
  /**
   * 状态点：跟随 AgentAvatar 右下角。小尺寸（≤18px）时它比立绘本身还显眼，
   * 一行一条的流水里每行都顶个色点就成了噪点，这类场景传 false。
   */
  dot?: boolean;
  /** 有 id 才会去查本机头像覆盖。 */
  id?: string;
}) {
  /**
   * 订阅本机头像覆盖 + 动效档位。服务端（与 hydration 首帧）拿到的是空快照，
   * 一律按回落立绘 + idle 渲染；hydration 完成后 React 立刻切到真实快照重画。
   * 这样 img src 与 data-motion 不会在服务端/客户端首帧之间打架。
   */
  const key = useSyncExternalStore(
    subscribeAvatarOverrides,
    () => avatarStateKey(id ?? null),
    () => AVATAR_SERVER_KEY,
  );
  const hydrated = key !== AVATAR_SERVER_KEY;
  const resolved = id && hydrated ? resolveAvatar(id, avatar) : avatar;
  const motion = motionFromKey(key);
  const width = Math.max(16, Math.round(size * 0.8));
  return (
    <span
      aria-hidden="true"
      className={`relative inline-flex shrink-0 items-end justify-center overflow-hidden rounded-[28%] bg-[#F4F6F9] ring-1 ring-[#E3E7ED] ${dim ? "opacity-60 saturate-50" : ""}`}
      style={{ width: `min(${width}px, 100%)`, height: size, maxWidth: "100%" }}
    >
      <span
        className="pointer-events-none absolute bottom-[3%] left-1/2 h-[13%] w-[58%] -translate-x-1/2 rounded-full blur-[2px]"
        style={{ background: resolved.hue, opacity: 0.22 }}
      />
      {/*
        立绘图是**白底** webp，不是透明底。原来只给外壳加了 rounded + overflow，
        img 自身仍是直角矩形且 object-contain 会在两侧留出背景 —— 于是头像外框
        与图之间露出一圈白方框（抽屉里那几张尤其明显，因为尺寸大）。
        这里给 img 自己同样的圆角与底色，白底就等于外框底色，方框消失。
      */}
      {/* eslint-disable-next-line @next/next/no-img-element -- 572×1024 的 webp，next/image 的优化器在这里只多一层 IPC */}
      <img
        src={resolved.dataUrl ?? `/collab/${resolved.illusId}.webp`}
        alt=""
        width={width}
        height={size}
        loading="lazy"
        decoding="async"
        draggable={false}
        className={
          (motion === "off" ? "" : "collab-bob ") +
          "relative z-10 h-full w-full rounded-[28%] bg-[#F4F6F9] object-contain object-bottom"
        }
        style={{ animationDelay: `${((size % 7) * -0.7).toFixed(1)}s` }}
      />
      {dot && (
        <span
          className="absolute bottom-0 right-0 h-1.5 w-1.5 rounded-full ring-2 ring-white"
          style={{ background: STATUS_COLOR[status] }}
        />
      )}
    </span>
  );
}
