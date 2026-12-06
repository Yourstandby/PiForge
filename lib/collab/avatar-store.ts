"use client";

/**
 * 头像与动效：本机偏好，按 agent id / 全站标志存 localStorage。
 *
 * 为什么是"本机"而不是写进会话：头像不是事实，不该进黑板或会话记录；同一台机器
 * 上换一次就够。真实 Agent 的立绘仍然按 id 派生，这里只是覆盖。
 *
 * 覆盖有两种：选一张内置立绘，或上传一张本机图片（dataURL）。上传图只在本机内存
 * 与 localStorage 里，不进会话、不上传服务端 —— 刷新即失是设计稿写明的边界。
 */
import { ILLUS, type CollabAvatar } from "./model.ts";

const KEY = "piforge.collab.avatar.";
const MOTION_KEY = "piforge.collab.motion";

/** 全站头像动效：off 静止 / idle 呼吸 / scripted 按状态脚本。 */
export type MotionMode = "off" | "idle" | "scripted";

export type AvatarOverride = { kind: "illus"; illusId: string } | { kind: "custom"; dataUrl: string };

const overrides = new Map<string, AvatarOverride | null>();
const listeners = new Set<() => void>();
let version = 0;

function parse(raw: string | null): AvatarOverride | null {
  if (!raw) return null;
  if (raw.startsWith("data:")) return { kind: "custom", dataUrl: raw };
  if (raw.startsWith("{")) {
    try {
      const value = JSON.parse(raw) as { illusId?: string; dataUrl?: string };
      if (value.dataUrl) return { kind: "custom", dataUrl: value.dataUrl };
      if (value.illusId) return { kind: "illus", illusId: value.illusId };
    } catch {
      return null;
    }
    return null;
  }
  // 旧格式：直接存 illusId。
  return { kind: "illus", illusId: raw };
}

function write(id: string, value: AvatarOverride | null): void {
  if (typeof window === "undefined") return;
  const raw = value ? (value.kind === "illus" ? value.illusId : JSON.stringify(value)) : null;
  if (raw) window.localStorage.setItem(KEY + id, raw);
  else window.localStorage.removeItem(KEY + id);
  overrides.set(id, value);
  version += 1;
  for (const listener of listeners) listener();
}

export function getAvatarOverride(id: string): AvatarOverride | null {
  if (typeof window === "undefined") return null;
  if (!overrides.has(id)) overrides.set(id, parse(window.localStorage.getItem(KEY + id)));
  return overrides.get(id) ?? null;
}

/** 选内置立绘；传 null 恢复默认。 */
export function setAvatarOverride(id: string, illusId: string | null): void {
  write(id, illusId ? { kind: "illus", illusId } : null);
}

/** 上传本机图片；传 null 恢复默认。 */
export function setAvatarDataUrl(id: string, dataUrl: string | null): void {
  write(id, dataUrl ? { kind: "custom", dataUrl } : null);
}

export function getMotionMode(): MotionMode {
  if (typeof window === "undefined") return "idle";
  const raw = window.localStorage.getItem(MOTION_KEY);
  return raw === "off" || raw === "scripted" ? raw : "idle";
}

export function setMotionMode(mode: MotionMode): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(MOTION_KEY, mode);
  version += 1;
  for (const listener of listeners) listener();
}

export function subscribeAvatarOverrides(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function avatarVersion(): number {
  return version;
}

/** dataURL 可能上兆，快照里只放它的摘要：变没变要判得准，又不该每次渲染都拼一遍。 */
const digestCache = new Map<string, string>();

function digestOf(value: string): string {
  const cached = digestCache.get(value);
  if (cached) return cached;
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const out = (hash >>> 0).toString(36) + ":" + value.length;
  if (digestCache.size > 32) digestCache.clear();
  digestCache.set(value, out);
  return out;
}

/**
 * 本机偏好的稳定快照，给 useSyncExternalStore 用。
 *
 * 为什么需要它：覆盖与动效都存在 localStorage 里，服务端渲染读不到。若在 render
 * 期直接读，服务端与客户端首帧的 img src / data-motion 就会不同 —— React 报
 * hydration mismatch，然后整棵子树重画（立绘会闪一下）。
 *
 * 约定：服务端与 hydration 期用空串（= 一律回落），hydration 完成后 React 立刻
 * 用客户端快照重算。``空串`` 因此同时表示"还没 hydrate"。
 */
export const AVATAR_SERVER_KEY = "";

export function avatarStateKey(id: string | null): string {
  if (typeof window === "undefined") return AVATAR_SERVER_KEY;
  const motion = getMotionMode();
  const override = id ? getAvatarOverride(id) : null;
  const mark = override
    ? override.kind === "illus"
      ? "i:" + override.illusId
      : "c:" + digestOf(override.dataUrl)
    : "d";
  return motion + "|" + mark;
}

/** 快照里的动效档位；空快照（未 hydrate）按 idle，与服务端渲染一致。 */
export function motionFromKey(key: string): MotionMode {
  if (!key) return "idle";
  const motion = key.slice(0, key.indexOf("|"));
  return motion === "off" || motion === "scripted" ? motion : "idle";
}

/** 应用覆盖：找到那张立绘的主色；自传图沿用回落立绘的主色。 */
export function resolveAvatar(id: string, fallback: CollabAvatar): CollabAvatar {
  const override = getAvatarOverride(id);
  if (!override) return fallback;
  if (override.kind === "custom") return { ...fallback, dataUrl: override.dataUrl };
  const illus = ILLUS.find((item) => item.id === override.illusId);
  return illus ? { illusId: illus.id, hue: illus.hue } : fallback;
}
