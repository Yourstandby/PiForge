/**
 * rpi 会话注册表：宿主侧唯一持有 `RpiRuntimeHost` 的地方。
 *
 * 为什么不在路由里直接建 host：一条 `rpi --mode rpc` 子进程是稀缺资源
 * （一个进程一场会话），必须有人管生命周期、谁在跑、事件往哪补。放在
 * agent-host 里，Next 路由与桌面 UI 都只是调用方。
 *
 * 事件走环形缓冲 + 单调 seq：SSE 端按 seq 续读，断了能补；缓冲满就丢最旧的，
 * 并让读取方看到 `lagged`，而不是把整个会话堆在内存里。
 */
import { randomUUID } from "node:crypto";
import { createAgentRuntimeHost, type AgentRuntimeSession } from "./runtimes/index.ts";
import { readTextDelta, type RpiEventFrame } from "./runtimes/rpi-protocol.ts";
import { RpiEventMapper } from "./rpi-agent-events.ts";
import { resolveRpiBinary, resolveRpiBridgeBinaryForHost } from "./runtimes/availability.ts";
import type { RpiSessionView } from "../contract/domains/rpi.ts";
import { getAgentDir } from "./agent-dir.ts";

/** 每个会话最多留这么多事件；超了丢最旧的，读取方会看到 `lagged`。 */
const EVENT_BUFFER_LIMIT = 2_000;

interface BufferedEvent {
  seq: number;
  event: Record<string, unknown>;
}

interface RpiSessionRecord {
  sessionId: string;
  cwd: string;
  createdAt: number;
  running: boolean;
  host: Awaited<ReturnType<typeof createAgentRuntimeHost>>;
  session: AgentRuntimeSession;
  /** 上游帧 → 桌面事件词汇的有状态映射（累加缓冲跟着会话走）。 */
  mapper: RpiEventMapper;
  unsubscribe: () => void;
  events: BufferedEvent[];
  seq: number;
  /** 从开头被丢掉的条数，用来说明"你来晚了"。 */
  dropped: number;
}

const sessions = new Map<string, RpiSessionRecord>();

export class RpiSessionError extends Error {
  readonly code: "SESSION_NOT_FOUND" | "RUNTIME_UNAVAILABLE" | "NOT_WIRED";

  constructor(code: RpiSessionError["code"], message: string) {
    super(message);
    this.code = code;
    this.name = "RpiSessionError";
  }
}

/**
 * 上游帧 → 前端可消费的事件。
 *
 * 文本增量单独摊平成 `{type:"text_delta", delta}`：这是 UI 最常吃的一类，
 * 埋在 `assistantMessageEvent` 里每次都要二次解包很蠢。其余帧原样带 type 转发。
 */
export function mapRpiFrameToEvent(frame: RpiEventFrame): Record<string, unknown> {
  const delta = readTextDelta(frame);
  if (delta !== null) return { type: "text_delta", delta, eventType: frame.eventType ?? null };
  return { ...frame };
}

function pushEvent(record: RpiSessionRecord, event: Record<string, unknown>): void {
  record.seq += 1;
  record.events.push({ seq: record.seq, event });
  if (record.events.length > EVENT_BUFFER_LIMIT) {
    const overflow = record.events.length - EVENT_BUFFER_LIMIT;
    record.events.splice(0, overflow);
    record.dropped += overflow;
  }
}

/** 桥优先：打包后走 Rust 边件（背压 + 落盘），否则直连 rpi。 */
function resolveRpiTransportPaths(): { binaryPath: string; bridgePath: string | null } {
  const binaryPath = resolveRpiBinary();
  if (!binaryPath) {
    throw new RpiSessionError("RUNTIME_UNAVAILABLE", "未找到 rpi 可执行文件（设置 PI_RPI_BINARY 或安装 rpi）");
  }
  // 边件在打包后位于 resources/runtime-bridge/，Host 通过 PIFORGE_RESOURCES_PATH 认它。
  return { binaryPath, bridgePath: resolveRpiBridgeBinaryForHost() };
}

export interface CreateRpiSessionOptions {
  cwd: string;
  sessionId?: string;
  /** 测试注入点：直接给一个 host。 */
  host?: Awaited<ReturnType<typeof createAgentRuntimeHost>>;
}

export async function createRpiSession(options: CreateRpiSessionOptions): Promise<RpiSessionView> {
  const sessionId = options.sessionId?.trim() || `rpi-${randomUUID()}`;
  const existing = sessions.get(sessionId);
  if (existing) return toView(existing);

  let host = options.host;
  if (!host) {
    // 显式建 rpi 会话时不看全局开关：路由本身就是选择，开关只管默认去向。
    const paths = resolveRpiTransportPaths();
    host = createAgentRuntimeHost("rpi", {
      cwd: options.cwd,
      rpiBinaryPath: paths.binaryPath,
      rpiBridgePath: paths.bridgePath,
      rpiJournalPath: paths.bridgePath
        ? `${getAgentDir()}/rpi-sessions/${sessionId}.jsonl`
        : null,
    });
  }

  await host.start();
  const session = await host.createSession({ sessionId });
  const record: RpiSessionRecord = {
    sessionId,
    cwd: options.cwd,
    createdAt: Date.now(),
    running: false,
    host,
    session,
    mapper: new RpiEventMapper(),
    unsubscribe: () => {},
    events: [],
    seq: 0,
    dropped: 0,
  };
  record.unsubscribe = session.onEvent((frame) => {
    for (const event of record.mapper.push(frame)) pushEvent(record, event);
  });
  sessions.set(sessionId, record);
  return toView(record);
}

function require(sessionId: string): RpiSessionRecord {
  const record = sessions.get(sessionId);
  if (!record) {
    throw new RpiSessionError("SESSION_NOT_FOUND", `rpi 会话不存在：${sessionId}`);
  }
  return record;
}

export async function sendRpiMessage(sessionId: string, text: string): Promise<{ ok: true }> {
  const record = require(sessionId);
  if (!text.trim()) throw new RpiSessionError("NOT_WIRED", "消息为空");
  record.running = true;
  // 前端靠 agent_start 进入 running 阶段：必须在 prompt 之前就发出去，
  // 否则第一段增量会落在一个还没开始的流上。
  for (const event of record.mapper.begin()) pushEvent(record, event);
  try {
    await record.session.sendPrompt(text);
  } finally {
    // 无论成功失败都要收尾：卡在 running 的界面比报错更难查。
    for (const event of record.mapper.settle()) pushEvent(record, event);
    record.running = false;
  }
  return { ok: true };
}

export async function abortRpiSession(sessionId: string): Promise<{ ok: true }> {
  await require(sessionId).session.abort();
  const record = sessions.get(sessionId);
  if (record) record.running = false;
  return { ok: true };
}

export async function closeRpiSession(sessionId: string): Promise<{ ok: true }> {
  const record = sessions.get(sessionId);
  if (!record) return { ok: true };
  sessions.delete(sessionId);
  record.unsubscribe();
  try {
    await record.session.dispose();
  } catch {
    // 会话已经结束：关掉即可。
  }
  await record.host.dispose();
  return { ok: true };
}

export function listRpiSessions(): RpiSessionView[] {
  return [...sessions.values()].map(toView);
}

export interface RpiEventPage {
  events: Array<{ seq: number; event: Record<string, unknown> }>;
  seq: number;
  /** 有事件在你还读到之前就被缓冲挤掉了。 */
  lagged: boolean;
}

export function readRpiEvents(sessionId: string, afterSeq = 0): RpiEventPage {
  const record = require(sessionId);
  const events = record.events.filter((entry) => entry.seq > afterSeq);
  return {
    events,
    seq: record.seq,
    lagged: record.dropped > 0 && afterSeq < record.events[0]!.seq - 1,
  };
}

/** 进程退出 / 热重载时统一收尸：子进程不能留在系统里。 */
export async function closeAllRpiSessions(): Promise<number> {
  const ids = [...sessions.keys()];
  for (const id of ids) {
    await closeRpiSession(id).catch(() => {});
  }
  return ids.length;
}

function toView(record: RpiSessionRecord): RpiSessionView {
  return {
    sessionId: record.sessionId,
    cwd: record.cwd,
    createdAt: record.createdAt,
    running: record.running,
    piBaseline: record.host instanceof Object && "piBaseline" in record.host
      ? (record.host as { piBaseline?: string }).piBaseline ?? null
      : null,
  };
}
