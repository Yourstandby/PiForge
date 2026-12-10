/**
 * 席位工卡的项目级覆盖 —— Host 侧**唯一**读盘入口。
 *
 * 背景：席位（Coder / UI / QA / Ops）的 skills / mcp / model 原本写死在
 * lib/collab/team.ts 的 TEAM_SEATS 里，想换一次就得改代码重启。这里把「出厂默认」
 * 与「这个项目的工卡」分开：默认仍在源码里（浏览器也要用），覆盖落在
 * <cwd>/.pi/collab/seat-config.json，改完下一个 tick 生效。
 *
 * 为什么是项目级而不是 ~/.pi/agent：席位带的是这个仓的技能（.pi/skills/<id>/SKILL.md），
 * 同一个 Coder 在 A 仓和 B 仓该会的本事不同；跟仓走才不会互相串。
 *
 * 三条硬规则：
 *   1. 只覆盖能力与模型（见 lib/collab/team.ts 的 SeatOverride），身份不可改；
 *   2. 坏文件、坏字段一律回退默认并给一句 warning —— 配置坏了，派活还得能跑；
 *   3. 纯读函数（seatFor / mergedSeatTable）不缓存出界：按 mtime+size 判缓存，
 *      人改完文件不用重启 Host。
 */
import { mkdirSync, readFileSync, statSync } from "fs";
import { dirname, join } from "path";
import { writeFileAtomic } from "../lib/atomic-write.ts";
import {
  TEAM_SEATS,
  applySeatOverride,
  findSeat,
  type SeatOverride,
  type TeamSeat,
} from "../lib/collab/team.ts";

export const SEAT_CONFIG_SEGMENTS = [".pi", "collab", "seat-config.json"] as const;

/** key 一律用席位 id（coder / ui / qa / ops），不认名字 —— 名字是显示层。 */
export type SeatConfig = Record<string, SeatOverride>;

export interface SeatConfigRead {
  readonly config: SeatConfig;
  /** 有内容被丢弃/回退时的一句话说明（面板可以照原样显示）。 */
  readonly warning?: string;
}

const MAX_ITEMS = 20;
const MAX_ID_CHARS = 64;
const MAX_MODEL_CHARS = 128;

export function seatConfigPath(cwd: string): string {
  return join(cwd, ...SEAT_CONFIG_SEGMENTS);
}

function cleanList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || id.length > MAX_ID_CHARS || out.includes(id)) continue;
    out.push(id);
    if (out.length >= MAX_ITEMS) break;
  }
  return out;
}

/**
 * 收敛成只含允许字段的配置。未知席位、非对象、空对象全部丢弃并记账 ——
 * 静默吞掉会让人以为改过就生效了。
 */
export function sanitizeSeatConfig(raw: unknown): { config: SeatConfig; dropped: string[] } {
  const dropped: string[] = [];
  const config: SeatConfig = {};
  if (!raw || typeof raw !== "object") return { config, dropped };
  const source = (raw as { seats?: unknown }).seats ?? raw;
  if (!source || typeof source !== "object") return { config, dropped };
  for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
    const seat = findSeat(key);
    if (!seat || !value || typeof value !== "object") {
      dropped.push(key);
      continue;
    }
    const row = value as Record<string, unknown>;
    const override: SeatOverride = {};
    const skills = cleanList(row.skills);
    const mcp = cleanList(row.mcp);
    if (skills) override.skills = skills;
    if (mcp) override.mcp = mcp;
    if (typeof row.model === "string" && row.model.trim() && row.model.trim().length <= MAX_MODEL_CHARS) {
      override.model = row.model.trim();
    }
    if (Object.keys(override).length > 0) config[seat.id] = override;
    else dropped.push(key);
  }
  return { config, dropped };
}

interface CacheRow {
  readonly stamp: string;
  readonly read: SeatConfigRead;
}

const cache = new Map<string, CacheRow>();

function fileStamp(path: string): string | null {
  try {
    const stat = statSync(path);
    return stat.mtimeMs + ":" + stat.size;
  } catch {
    return null;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function readSeatConfig(cwd: string | null | undefined): SeatConfigRead {
  if (!cwd) return { config: {} };
  const path = seatConfigPath(cwd);
  const stamp = fileStamp(path);
  if (stamp === null) {
    cache.delete(path);
    return { config: {} };
  }
  const hit = cache.get(path);
  if (hit && hit.stamp === stamp) return hit.read;
  let read: SeatConfigRead;
  try {
    const { config, dropped } = sanitizeSeatConfig(JSON.parse(readFileSync(path, "utf8")));
    read =
      dropped.length > 0
        ? { config, warning: "忽略无法识别的席位配置：" + dropped.join("、") }
        : { config };
  } catch (error) {
    /* 坏文件不许抛：这是派活链路上的读，抛一次就整条链路失败。 */
    read = { config: {}, warning: "seat-config.json 读不了，已回退默认工卡：" + messageOf(error) };
  }
  cache.set(path, { stamp, read });
  return read;
}

/** 四个席位合并覆盖后的完整工卡（面板 / 调试用）。 */
export function mergedSeatTable(cwd: string | null | undefined): TeamSeat[] {
  const { config } = readSeatConfig(cwd);
  return TEAM_SEATS.map((seat) => applySeatOverride(seat, config[seat.id]));
}

/**
 * 派活链路的唯一入口：有 cwd 就带项目覆盖，没有（或不是席位）就回退出厂默认。
 * 名字/id 都认（findSeat 已经做过归一化）。
 */
export function seatFor(value: string, cwd?: string | null): TeamSeat | undefined {
  const seat = findSeat(value);
  if (!seat) return undefined;
  if (!cwd) return seat;
  const { config } = readSeatConfig(cwd);
  return applySeatOverride(seat, config[seat.id]);
}

export function writeSeatConfig(cwd: string, raw: unknown): SeatConfigRead {
  const { config, dropped } = sanitizeSeatConfig(raw);
  const path = seatConfigPath(cwd);
  mkdirSync(dirname(path), { recursive: true });
  /* 跨进程共享的配置文件：临时文件 + rename，读者不会看到半个 JSON。 */
  writeFileAtomic(path, JSON.stringify({ seats: config }, null, 2) + "\n");
  cache.delete(path);
  return dropped.length > 0
    ? { config, warning: "已忽略无法识别的席位配置：" + dropped.join("、") }
    : { config };
}

/** 测试用：清掉 mtime 缓存（生产不需要，改文件自带失效）。 */
export function resetSeatConfigCache(): void {
  cache.clear();
}
