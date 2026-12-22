/**
 * 写盘归属：给 edit / write 工具的每次调用记一条 before/after，撤回时只反打本会话这一轮。
 *
 * 只读不改：不拦参数、不改结果，读文件失败一律吞掉——记录失败不能影响工具本身。
 * bash 里的 sed -i / 重定向绕不过这条通道，那类改动仍走 git 快照兜底。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionFactory, InlineExtension } from "./sdk-adapter.ts";
import { recordFileWrite } from "../lib/file-writes.ts";
import { captureSessionCheckpoint } from "../lib/session-checkpoints.ts";

const WRITE_TOOLS = new Set(["edit", "write"]);

function pathFromArgs(args: unknown): string | null {
  if (!args || typeof args !== "object") return null;
  const record = args as Record<string, unknown>;
  for (const key of ["path", "file_path", "filePath"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

function readOrNull(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

interface PendingWrite {
  sessionId: string;
  turnId: string | null;
  parentLeaf: string | null;
  path: string;
  before: Buffer | null;
}

export function createDesktopFileWriteFactory(): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    const pending = new Map<string, PendingWrite>();
    // 每轮开始时用宿主自己的 leaf 拍快照：客户端的分支状态是懒加载的（常为
    // null/过期），靠它记 leaf 会让撤回永远对不上号、看不到「回滚文件」。
    pi.on("before_agent_start", async (_event, ctx) => {
      try {
        const sessionId = ctx.sessionManager.getSessionId();
        if (!sessionId) return;
        // 必须等它拍完：异步跑会和本轮第一个工具写盘抢跑，快照里就混进改动后的内容。
        await captureSessionCheckpoint({
          sessionId,
          cwd: ctx.cwd,
          leafId: ctx.sessionManager.getLeafId(),
        });
      } catch {
        /* 快照失败不影响开轮 */
      }
    });
    pi.on("tool_execution_start", (event, ctx) => {
      if (!WRITE_TOOLS.has(event.toolName)) return;
      const raw = pathFromArgs(event.args);
      if (!raw) return;
      try {
        const branch = ctx.sessionManager.getBranch();
        let turnId: string | null = null;
        let parentLeaf: string | null = null;
        for (let i = branch.length - 1; i >= 0; i -= 1) {
          const entry = branch[i] as { id?: string; parentId?: string; message?: { role?: string } };
          if (entry.message?.role === "user") {
            turnId = entry.id ?? null;
            parentLeaf = entry.parentId ?? null;
            break;
          }
        }
        const path = resolve(ctx.cwd, raw);
        pending.set(event.toolCallId, {
          sessionId: ctx.sessionManager.getSessionId(),
          turnId,
          parentLeaf,
          path,
          before: readOrNull(path),
        });
        if (pending.size > 256) {
          const oldest = pending.keys().next();
          if (!oldest.done) pending.delete(oldest.value);
        }
      } catch {
        /* 记归属失败不能拦住工具 */
      }
    });
    pi.on("tool_execution_end", (event) => {
      const item = pending.get(event.toolCallId);
      if (!item) return;
      pending.delete(event.toolCallId);
      if (event.isError) return;
      try {
        recordFileWrite({
          sessionId: item.sessionId,
          turnId: item.turnId,
          parentLeaf: item.parentLeaf,
          tool: event.toolName,
          path: item.path,
          before: item.before,
          after: readOrNull(item.path),
        });
      } catch {
        /* 同上：记录失败只意味着这次撤回没有归属数据 */
      }
    });
  };
}

export function desktopFileWriteInlineExtension(): InlineExtension {
  return { name: "desktop-file-write", factory: createDesktopFileWriteFactory() };
}
