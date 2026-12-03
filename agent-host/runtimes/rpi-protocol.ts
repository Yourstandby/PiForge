/**
 * rpi RPC 的 JSONL 帧形状。
 *
 * 上游定义在 pi-rust 仓库 `crates/rpi-cli/src/rpc/protocol.rs`：stdin 每行一个
 * 命令对象（`{ id?, type, ... }`），stdout 每行一个帧，帧的三种形态是
 *   `{"type":"ready", ...}`                    启动就绪
 *   `{"type":"response","id":…,"status":"ok"|"error",…}`  命令响应
 *   其余（`message_update` 等）                  事件流
 *
 * 这里只做**形状描述与解析**，不认识具体命令语义：命令集合会随上游长，
 * 把语义一个个抄进来只会让这份文件变成第二份 protocol.rs。
 */

/**
 * 起 rpi 的 RPC 模式。
 *
 * 实测（rpi 0.36.0）：`--rpc-message-updates` 默认是 `compact-deltas`，帧里只有
 * `delta`；`snapshot`（上游叫 legacy）才带完整 message。我们要的是后者 ——
 * 前端 reducer 吃的就是完整消息，让客户端自己累加等于在 TS 里重写一遍上游的拼装，
 * 而且一旦丢帧就永久错位。
 */
export const RPI_MODE_RPC_ARGS = ["--rpc-message-updates", "snapshot", "--mode", "rpc"] as const;

export interface RpiArgsOptions {
  /** 会话落盘目录；不给就由 rpi 自己决定（会写进 <cwd>/.rpi/sessions）。 */
  sessionDir?: string | null;
  /** 固定会话 id（`--session-id`）：重新打开时靠它找回落盘文件。 */
  sessionId?: string | null;
  /** 接回已有会话（`--session <path>`）：必须位于 sessionDir 之下。 */
  resumePath?: string | null;
}

/**
 * 起 rpi 的完整参数。
 *
 * `--session-dir` 必须给：默认目录是 `<cwd>/.rpi/sessions`，等于往用户的项目里
 * 塞运行时数据（我们第一版就踩了，还误提交进仓库）。桌面把会话放到 pi 的
 * agent 目录下，项目目录保持干净。
 */
export function buildRpiModeArgs(options: RpiArgsOptions = {}): string[] {
  const args: string[] = [...RPI_MODE_RPC_ARGS];
  if (options.sessionDir) args.push("--session-dir", options.sessionDir);
  /**
   * 会话要能被重新打开：id 固定下来（`--session-id`），下次按 id 找到落盘文件
   * 再用 `--session <path>` 接回去。实测 `--session` 只认 --session-dir 下面的
   * 文件，且只认 rpi 自己的格式（pi 的 v3 jsonl 读不了，见 docs/agents-notes.md）。
   */
  if (options.sessionId) args.push("--session-id", options.sessionId);
  if (options.resumePath) args.push("--session", options.resumePath);
  return args;
}

/** 上游 protocol.rs 的 `PI_BASELINE`；对不上就是上游改了协议，排障时先看这个。 */
export const RPI_PI_BASELINE = "1.2.0";

/** 与上游 `MAX_FRAME_BYTES` 一致：超长帧直接丢，不把内存交给对端决定。 */
export const RPI_MAX_FRAME_BYTES = 4 * 1024 * 1024;

export interface RpiReadyFrame {
  type: "ready";
  /** 例如 `{ "messageUpdates": "compact-deltas" }`：增量协议语义。 */
  semantics?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface RpiResponseFrame {
  type: "response";
  id: number | string | null;
  status: "ok" | "error";
  /** 上游会带命令名回显，排障时能直接看出是哪条命令的响应。 */
  command?: string | null;
  /** 新字段；老客户端只看 status。两者不一致时以 status 为准。 */
  success?: boolean;
  result?: unknown;
  /** 与 result 同值，为兼容老客户端保留。 */
  data?: unknown;
  error?: unknown;
}

/** 事件帧：`message_update`、`tool_*` 之类，字段由上游定义，原样透传。 */
export interface RpiEventFrame {
  type: string;
  [key: string]: unknown;
}

export type RpiFrame = RpiReadyFrame | RpiResponseFrame | RpiEventFrame;

export function isRpiResponseFrame(frame: RpiFrame): frame is RpiResponseFrame {
  return frame.type === "response";
}

export function isRpiReadyFrame(frame: RpiFrame): frame is RpiReadyFrame {
  return frame.type === "ready";
}

/**
 * 解析一行 stdout。空行、非 JSON、非对象、缺 `type`、超长帧一律返回 null ——
 * 上游可能打印日志，桥不能因为一行杂音就崩。
 */
export function parseRpiFrame(line: string, maxBytes: number = RPI_MAX_FRAME_BYTES): RpiFrame | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (Buffer.byteLength(trimmed, "utf8") > maxBytes) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const frame = parsed as Record<string, unknown>;
  if (typeof frame.type !== "string") return null;
  if (frame.type === "response") {
    const rawId = frame.id;
    const id =
      typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
    return {
      type: "response",
      id,
      status: frame.status === "error" ? "error" : "ok",
      command: typeof frame.command === "string" ? frame.command : null,
      success: typeof frame.success === "boolean" ? frame.success : undefined,
      result: frame.result ?? frame.data,
      data: frame.data,
      error: frame.error,
    };
  }
  if (frame.type === "ready") return { ...frame, type: "ready" } as RpiReadyFrame;
  return frame as RpiEventFrame;
}

/** ready 帧自报的能力：比硬编码的基线版本更能说明"这台 rpi 会什么"。 */
export interface RpiHandshake {
  /** 上游自报兼容的 Pi 基线；缺省回落 RPI_PI_BASELINE。 */
  piBaseline: string;
  supportedCommands: string[];
  supportedEvents: string[];
}

export function readRpiHandshake(frame: RpiReadyFrame): RpiHandshake {
  const commands = Array.isArray(frame.supportedCommands)
    ? frame.supportedCommands.filter((entry): entry is string => typeof entry === "string")
    : [];
  const events = Array.isArray(frame.supportedEvents)
    ? frame.supportedEvents.filter((entry): entry is string => typeof entry === "string")
    : [];
  const baseline =
    typeof frame.piCompatibilityTarget === "string" && frame.piCompatibilityTarget.trim()
      ? frame.piCompatibilityTarget
      : RPI_PI_BASELINE;
  return { piBaseline: baseline, supportedCommands: commands, supportedEvents: events };
}

/**
 * 从 `message_update` 帧里取文本增量。
 *
 * 上游把增量放在 `assistantMessageEvent`（`{type:"text_delta",delta}`），
 * 同时为方便单层解析在帧顶层重复一份 `eventType`/`delta`。两个位置都认，
 * 非文本增量（thinking、tool 参数）返回 null —— 交给调用方按 type 分流。
 */
export function readTextDelta(frame: RpiEventFrame): string | null {
  const inner = frame.assistantMessageEvent;
  if (inner && typeof inner === "object") {
    const record = inner as Record<string, unknown>;
    if (record.type === "text_delta" && typeof record.delta === "string") return record.delta;
  }
  if (frame.eventType === "text_delta" && typeof frame.delta === "string") return frame.delta;
  return null;
}

/** 把上游的 error 字段压成一句人能看懂的失败原因。 */
export function describeRpiError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    for (const key of ["message", "error", "reason", "detail"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value;
    }
    try {
      return JSON.stringify(error);
    } catch {
      return "未知错误";
    }
  }
  return error == null ? "未知错误" : String(error);
}
