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

/** 让 rpi 进 RPC 模式：`rpi --mode rpc`。 */
export const RPI_MODE_RPC_ARGS = ["--mode", "rpc"] as const;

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
  result?: unknown;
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
      result: frame.result,
      error: frame.error,
    };
  }
  if (frame.type === "ready") return { ...frame, type: "ready" } as RpiReadyFrame;
  return frame as RpiEventFrame;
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
