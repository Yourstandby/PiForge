/**
 * 断点转交的宿主侧实现：读任意基座的会话文件 → canonical 转录 → 写目标基座的
 * 开场文件 + 一条可审计的记录。
 *
 * 只读源文件（谁的文件谁负责），只在目标基座自己的目录里写新文件。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "./agent-dir.ts";
import { encodeSessionDirName } from "./agent-sessions.ts";
import {
  buildHandoffRecord,
  buildHandoffTranscript,
  handoffFileName,
  newHandoffSessionId,
  renderHandoffSessionJsonl,
  type HandoffRecord,
  type HandoffTurn,
} from "../lib/session-handoff.ts";

/** 从一段 message.content 里取正文与工具名。字符串、块数组都认。 */
function readMessageParts(content: unknown): { text: string; tools: string[] } {
  if (typeof content === "string") return { text: content, tools: [] };
  if (!Array.isArray(content)) return { text: "", tools: [] };
  const texts: string[] = [];
  const tools: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const record = part as Record<string, unknown>;
    if (typeof record.text === "string") texts.push(record.text);
    const type = typeof record.type === "string" ? record.type : "";
    const name = typeof record.name === "string" ? record.name : typeof record.toolName === "string" ? record.toolName : null;
    if (name && /tool/i.test(type)) tools.push(name);
  }
  return { text: texts.join("\n"), tools };
}

/** 归一成「轮次」：user / assistant 各算一条；工具调用折成名字挂到所属 assistant 上。 */
function pushTurn(turns: HandoffTurn[], role: string, content: unknown): void {
  if (role !== "user" && role !== "assistant") return;
  const { text, tools } = readMessageParts(content);
  if (!text.trim() && tools.length === 0) return;
  const last = turns[turns.length - 1];
  if (last && last.role === role && role === "assistant") {
    // 连续 assistant 帧（工具往返）合成一条，避免转交后满屏碎片。
    last.text = [last.text, text].filter((piece) => piece.trim().length > 0).join("\n").trim();
    if (tools.length > 0) last.tools = [...(last.tools ?? []), ...tools];
    return;
  }
  turns.push({ role, text, ...(tools.length > 0 ? { tools } : {}) });
}

/**
 * 读源会话。v3（pi）与 v4（rpi）都认，判据是第一行的 header。
 *
 * 用一次性整读而不是流式：转交是用户显式点的低频动作，几 MB 的文件读一次比
 * 维护两套流式解析器便宜。
 */
export function readHandoffSource(path: string): HandoffTurn[] {
  const text = readFileSync(path, "utf8");
  const lines = text.split("\n");
  const turns: HandoffTurn[] = [];
  let format: "v3" | "v4" | null = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // 半写入的行：跳过
    }
    if (!format) {
      if (entry.type === "session") format = "v3";
      else if (entry.kind === "header") format = "v4";
      else return turns; // 认不出的文件：没有可转交的内容
      continue;
    }
    if (format === "v3") {
      if (entry.type !== "message") continue;
      const message = entry.message as Record<string, unknown> | undefined;
      if (!message) continue;
      pushTurn(turns, String(message.role ?? ""), message.content);
      continue;
    }
    // v4：条目是 {kind:"entry", type:"message", message:{kind,role,content}}；
    // 其余 kind（record/lane/fact）在对话里没有对应物，跳过。
    if (entry.kind !== "entry" || entry.type !== "message") continue;
    const message = entry.message as Record<string, unknown> | undefined;
    if (!message) continue;
    pushTurn(turns, String(message.role ?? ""), message.content);
  }
  return turns;
}

/**
 * 读回一场会话的转交记录（没有就是 null）。
 *
 * 界面据此在会话上标一句「由 X 转交 · 保留 N 段」：没有这个标记，
 * 用户切过去只看到一段眼熟的历史，不知道它是复制出来的、也不知道裁过。
 */
export function readHandoffRecord(agentDir: string, sessionId: string): HandoffRecord | null {
  if (!sessionId.trim()) return null;
  const path = join(agentDir, "handoffs", sessionId + ".record.json");
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as HandoffRecord;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.toSessionId !== sessionId) return null;
    return parsed;
  } catch {
    return null; // 半写入 / 损坏：当作没有标记，不影响会话本身
  }
}

export interface CreateHandoffOptions {
  sourcePath: string;
  sourceSessionId?: string | null;
  /** 新会话的工作目录（沿用源会话的 cwd）。 */
  cwd: string;
  targetRuntime: "pi" | "rpi";
  limitTurns?: number;
  /** 测试注入点。 */
  agentDir?: string;
  now?: Date;
}

export interface HandoffResult {
  sessionId: string;
  path: string;
  recordPath: string;
  runtime: "pi" | "rpi";
  turns: number;
  droppedTurns: number;
}

/**
 * 生成一次转交：源文件只读，新文件写进目标基座自己的地盘。
 *
 * - 目标 pi：写进 <agentDir>/sessions/<slug>/，pi 按 id 就能打开（也立刻出现在侧栏）；
 * - 目标 rpi：写进 <agentDir>/handoffs/，随后 rpi.create 用 resumePath 导入 v3。
 * 记录一律落 <agentDir>/handoffs/<id>.record.json，可审计、可回退。
 */
export function createHandoff(options: CreateHandoffOptions): HandoffResult {
  const agentDir = options.agentDir ?? getAgentDir();
  const now = options.now ?? new Date();
  const turns = readHandoffSource(options.sourcePath);
  const transcript = buildHandoffTranscript(turns, { limitTurns: options.limitTurns });
  if (transcript.turns.length === 0) {
    throw new Error("源会话里没有可转交的消息（可能是空会话或格式不认识）");
  }
  const sessionId = newHandoffSessionId(options.targetRuntime);
  const fileName = handoffFileName(sessionId, now);
  const dir =
    options.targetRuntime === "pi"
      ? join(agentDir, "sessions", encodeSessionDirName(options.cwd))
      : join(agentDir, "handoffs");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, fileName);
  writeFileSync(
    path,
    renderHandoffSessionJsonl({ sessionId, cwd: options.cwd, transcript, timestamp: now }),
    "utf8",
  );
  const recordDir = join(agentDir, "handoffs");
  mkdirSync(recordDir, { recursive: true });
  const recordPath = join(recordDir, sessionId + ".record.json");
  writeFileSync(
    recordPath,
    JSON.stringify(
      buildHandoffRecord({
        fromSessionId: options.sourceSessionId ?? null,
        fromPath: options.sourcePath,
        toRuntime: options.targetRuntime,
        toSessionId: sessionId,
        toPath: path,
        transcript,
        timestamp: now,
      }),
      null,
      2,
    ) + "\n",
    "utf8",
  );
  return {
    sessionId,
    path,
    recordPath,
    runtime: options.targetRuntime,
    turns: transcript.turns.length,
    droppedTurns: transcript.droppedTurns,
  };
}
