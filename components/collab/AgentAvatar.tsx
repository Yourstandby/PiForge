"use client";

import { useSyncExternalStore } from "react";
import { STATUS_COLOR, type CollabAvatar, type CollabStatus } from "@/lib/collab/model";
import {
  avatarVersion,
  getMotionMode,
  resolveAvatar,
  subscribeAvatarOverrides,
} from "@/lib/collab/avatar-store";

/**
 * 头像：15 张模型拟人立绘，按 id 稳定派生。
 *
 * 立绘是全身竖幅，所以框是圆角矩形（宽 = 高 × 0.8 + contain + 底部锚点），
 * 不是圆形头肩裁切 —— 圆形会把站姿的脑袋切掉。脚下的主色光晕在 20px 下
 * 是唯一的身份线索：认不出脸的时候还能认出颜色。
 */
export function AgentAvatar({
  avatar,
  status,
  size = 32,
  dim = false,
  id,
}: {
  avatar: CollabAvatar;
  status: CollabStatus;
  size?: number;
  dim?: boolean;
  /** 有 id 才会去查本机头像覆盖。 */
  id?: string;
}) {
  // 订阅本机头像覆盖：覆盖一变，这个组件就重画（version 只当订阅信号）。
  useSyncExternalStore(subscribeAvatarOverrides, avatarVersion, () => 0);
  const resolved = id ? resolveAvatar(id, avatar) : avatar;
  const motion = getMotionMode();
  const width = Math.max(16, Math.round(size * 0.8));
  return (
    <span
      aria-hidden="true"
      className={`relative inline-flex shrink-0 items-end justify-center overflow-hidden rounded-[28%] bg-[#F4F6F9] ring-1 ring-[#E3E7ED] ${dim ? "opacity-60 saturate-50" : ""}`}
      style={{ width, height: size }}
    >
      <span
        className="pointer-events-none absolute bottom-[3%] left-1/2 h-[13%] w-[58%] -translate-x-1/2 rounded-full blur-[2px]"
        style={{ background: resolved.hue, opacity: 0.22 }}
      />
      {/* eslint-disable-next-line @next/next/no-img-element -- 固定 256px webp，next/image 的优化器在这里只多一层 IPC */}
      <img
        src={resolved.dataUrl ?? `/collab/${resolved.illusId}.webp`}
        alt=""
        width={width}
        height={size}
        loading="lazy"
        decoding="async"
        draggable={false}
        className={
          (motion === "off" ? "" : "collab-bob ") + "relative z-10 h-full w-full object-contain object-bottom"
        }
        style={{ animationDelay: `${((size % 7) * -0.7).toFixed(1)}s` }}
      />
      <span
        className="absolute bottom-0 right-0 h-1.5 w-1.5 rounded-full ring-2 ring-white"
        style={{ background: STATUS_COLOR[status] }}
      />
    </span>
  );
}
