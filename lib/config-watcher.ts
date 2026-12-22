import { watch, type FSWatcher, type Stats } from "node:fs";
import { stat, readdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * Hot-reload for external pi config (~/.pi/agent/**).
 *
 * The desktop app is a UI over the `pi` CLI's on-disk state. When the user (or
 * the CLI itself) edits `models.json`, `auth.json`, `extensions/`, `skills/`,
 * MCP config, …, running sessions must pick it up without an app restart.
 *
 * Two layers:
 *   - `fs.watch(agentDir, { recursive: true })` for instant notifications
 *     (Windows/macOS support recursive; Linux may throw → polling fallback).
 *   - a slow mtime poll as a safety net for editors that replace files with
 *     rename dances or for platforms without recursive watch.
 *
 * On every detected change we bump a version, mark live sessions for a lazy
 * resource reload, and notify SSE subscribers (`/api/config/events`).
 */

export interface ConfigChange {
  version: number;
  changedAt: number;
}

type Listener = (change: ConfigChange) => void;

declare global {
  var __piforgeConfigWatcher: {
    version: number;
    listeners: Set<Listener>;
    watcher: FSWatcher | null;
    pollTimer: ReturnType<typeof setInterval> | null;
    debounceTimer: ReturnType<typeof setTimeout> | null;
    lastSnapshot: string;
    started: boolean;
  } | undefined;
}

/**
 * 配置白名单：只有这些顶层文件/目录的改动才会触发热重载。
 *
 * 之前用黑名单（sessions / collab / session-checkpoints …），漏一个运行态文件
 * 就是一次重载风暴：实测 30 分钟里 piforge-session-cache.json 85 次、
 * sidebar-preferences.json 45 次、file-writes/* 20 次，每次都调
 * `agent.reloadResources` 并把会话标脏。改成白名单后，新增的运行态文件默认不触发。
 */
const CONFIG_FILES = new Set([
  "models.json",
  "models-store.json",
  "auth.json",
  "mcp.json",
  "custom-providers.json",
  "settings.json",
  "desktop-settings.json",
  "project-settings.json",
  "paste-image-to-model.json",
]);

/** 目录内部（含增删子项）算配置变更：extensions / skills 装东西要热生效，bin 是用户脚本。 */
const CONFIG_DIRS = new Set(["extensions", "skills", "bin"]);

/** 原子写入的临时件与备份不是配置本身（`sidebar-preferences.json.tmp-27204-xxx`、`models.json.bak2-…`）。 */
function isWriteNoise(normalized: string): boolean {
  const tail = normalized.split("/").pop() ?? "";
  return /\.tmp[-.]/.test(tail) || /\.bak(\d|[-.])/.test(tail) || tail.endsWith(".tmp") || tail.endsWith(".lock");
}

/**
 * `fs.watch(recursive)` 回调给的是**相对 agentDir 的路径**，例如
 * `extensions/foo.ts` 或 `sessions/--D--Pi-PiForge--/2026-….jsonl`。
 * 只看首段：白名单文件只在顶层，白名单目录看子路径（目录自身改名也算）。
 */
export function isConfigPath(name: string): boolean {
  if (!name) return false;
  const normalized = name.replace(/\\/g, "/").replace(/^\/+/, "");
  const head = normalized.split("/")[0] ?? "";
  if (!head || head.startsWith(".") || isWriteNoise(normalized)) return false;
  if (CONFIG_DIRS.has(head)) return normalized.includes("/");
  return !normalized.includes("/") && CONFIG_FILES.has(head);
}

const POLL_INTERVAL_MS = 5000;
const DEBOUNCE_MS = 250;

function state() {
  if (!globalThis.__piforgeConfigWatcher) {
    globalThis.__piforgeConfigWatcher = {
      version: 0,
      listeners: new Set(),
      watcher: null,
      pollTimer: null,
      debounceTimer: null,
      lastSnapshot: "",
      started: false,
    };
  }
  return globalThis.__piforgeConfigWatcher;
}

async function snapshot(agentDir: string): Promise<string> {
  // Cheap fingerprint: mtime+size of the top-level config files plus the
  // directory mtimes of extensions/skills. Avoids recursively hashing
  // potentially large directories on every poll tick.
  const parts: string[] = [];
  const entries = await readdir(agentDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!isConfigPath(entry.name)) continue;
    const full = join(agentDir, entry.name);
    const info: Stats | null = await stat(full).catch(() => null);
    if (!info) continue;
    parts.push(`${entry.name}:${info.mtimeMs}:${info.size}`);
    if (entry.isDirectory() && (entry.name === "extensions" || entry.name === "skills")) {
      const children = await readdir(full).catch(() => []);
      parts.push(`${entry.name}/[${children.sort().join(",")}]`);
    }
  }
  return parts.join("|");
}

function emit(agentDir: string, reason: string): void {
  const s = state();
  s.version += 1;
  const change: ConfigChange = { version: s.version, changedAt: Date.now() };
  console.error(`[config-watcher] ${reason} → reload v${change.version}`);
  for (const listener of s.listeners) {
    try {
      listener(change);
    } catch (error) {
      console.error("config-watcher listener failed:", error);
    }
  }
  // Lazy session reload in the Agent Host: the next prompt uses fresh
  // extensions/skills/MCP.
  void import("./agent-host-client.ts")
    .then(({ getAgentHostClient }) => getAgentHostClient().call("agent.reloadResources", {}))
    .catch(() => {
      /* host not running yet — nothing to reload */
    });
  // Refresh the fingerprint so the poll does not fire again for this change.
  void snapshot(agentDir).then((next) => {
    state().lastSnapshot = next;
  });
}

function schedule(agentDir: string, reason: string): void {
  const s = state();
  if (s.debounceTimer) clearTimeout(s.debounceTimer);
  s.debounceTimer = setTimeout(() => {
    s.debounceTimer = null;
    emit(agentDir, reason);
  }, DEBOUNCE_MS);
}

/** Start the watcher once per server process (idempotent, HMR-safe). */
export function startAgentConfigWatcher(agentDir: string): void {
  const s = state();
  if (s.started) return;
  s.started = true;

  try {
    s.watcher = watch(agentDir, { recursive: true, persistent: false }, (_event, filename) => {
      const name = filename ? String(filename) : "";
      // 空 filename 无法判断是不是配置，宁可漏一次也别随运行态抖动重载。
      if (!isConfigPath(name)) return;
      schedule(agentDir, `watch ${name}`);
    });
    s.watcher.on("error", (error) => {
      console.error("config-watcher fs.watch error:", error);
    });
  } catch (error) {
    // Linux without recursive watch support: polling still keeps us fresh.
    console.error("config-watcher recursive watch unavailable:", error);
  }

  void snapshot(agentDir).then((value) => {
    state().lastSnapshot = value;
  });

  s.pollTimer = setInterval(() => {
    void snapshot(agentDir).then((next) => {
      if (next !== state().lastSnapshot) {
        state().lastSnapshot = next;
        schedule(agentDir, "poll");
      }
    });
  }, POLL_INTERVAL_MS);
}

export function getConfigVersion(): number {
  return state().version;
}

export function onConfigChange(listener: Listener): () => void {
  const s = state();
  s.listeners.add(listener);
  return () => s.listeners.delete(listener);
}
