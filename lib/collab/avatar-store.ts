"use client";

/**
 * 头像覆盖：本机偏好，按 agent id 存 localStorage。
 *
 * 为什么是"本机"而不是写进会话：头像不是事实，不该进黑板或会话记录；同一台机器
 * 上换一次就够。真实 Agent 的立绘仍然按 id 派生，这里只是覆盖。
 */
import { ILLUS, type CollabAvatar } from "./model.ts";

const KEY = "piforge.collab.avatar.";
const overrides = new Map<string, string | null>();
const listeners = new Set<() => void>();
let version = 0;

export function getAvatarOverride(id: string): string | null {
  if (typeof window === "undefined") return null;
  if (!overrides.has(id)) overrides.set(id, window.localStorage.getItem(KEY + id));
  return overrides.get(id) ?? null;
}

export function setAvatarOverride(id: string, illusId: string | null): void {
  if (typeof window === "undefined") return;
  if (illusId) window.localStorage.setItem(KEY + id, illusId);
  else window.localStorage.removeItem(KEY + id);
  overrides.set(id, illusId);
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

/** 应用覆盖：找到那张立绘的主色，找不到就回落到原值。 */
export function resolveAvatar(id: string, fallback: CollabAvatar): CollabAvatar {
  const override = getAvatarOverride(id);
  if (!override) return fallback;
  const illus = ILLUS.find((item) => item.id === override);
  return illus ? { illusId: illus.id, hue: illus.hue } : fallback;
}
