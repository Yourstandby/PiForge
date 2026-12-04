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
import { RPI_CREATE_HOST_DEADLINE_MS, RPI_SEND_HOST_DEADLINE_MS } from "../contract/rpi-deadlines.ts";
import { getAgentDir } from "./agent-dir.ts";
import {
  buildRpiConfigEnv,
  buildRpiCredentialEnv,
  describeRpiStartupFailure,
} from "./runtimes/rpi-credentials.ts";
import { join } from "node:path";
import { readdirSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { invalidateRpiSessionIndex } from "../lib/rpi-session-index.ts";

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
  /** 上游报的当前模型；还没握手成功时为 null。 */
  model: { provider: string | null; modelId: string } | null;
  host: Awaited<ReturnType<typeof createAgentRuntimeHost>>;
  session: AgentRuntimeSession;
  /** 上游帧 → 桌面事件词汇的有状态映射（累加缓冲跟着会话走）。 */
  mapper: RpiEventMapper;
  /** 已物化过的 entryId：`session_entry_committed` 只带 id，正文得回来取一次。 */
  seenEntries: Set<string>;
  unsubscribe: () => void;
  /** 会话落盘文件；接回时用它，没落盘就是 null。 */
  filePath: string | null;
  events: BufferedEvent[];
  seq: number;
  /** 从开头被丢掉的条数，用来说明"你来晚了"。 */
  dropped: number;
}

const sessions = new Map<string, RpiSessionRecord>();

export class RpiSessionError extends Error {
  readonly code: "SESSION_NOT_FOUND" | "RUNTIME_UNAVAILABLE" | "RUNTIME_TIMEOUT" | "NOT_WIRED";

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
  /**
   * 接回已有会话文件（例如 pi 写下的 v3 会话）。给了就优先用它，
   * 不再只按 id 找 rpi 自己的落盘文件 —— 这是底座之间"接着聊"的入口。
   */
  resumePath?: string | null;
  /** 测试注入点：直接给一个 host。 */
  host?: Awaited<ReturnType<typeof createAgentRuntimeHost>>;
}

/** 测试与特殊场景的预算覆盖；生产走 contract/rpi-deadlines.ts。 */
export interface RpiDeadlineOverrides {
  createMs?: number;
  sendMs?: number;
}

/** 宿主自己到点了：必须变成可读的错误，而不是让调用方沉默到超时。 */
class RpiDeadlineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RpiDeadlineError";
  }
}

/**
 * 给"跨进程那一跳"设上限。
 *
 * 这一跳的调用方（Next 路由 / 桌面）有自己的超时；宿主只要比它慢，用户就会
 * 先看到 `agent.command timed out after 15000ms` /「未送达」，而上游还在跑。
 * 所以宿主的预算必须更短，到点由宿主回一条能读懂的错。
 */
function withDeadline<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RpiDeadlineError(message)), ms);
  });
  return Promise.race([work, deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

export async function createRpiSession(
  options: CreateRpiSessionOptions,
  overrides: RpiDeadlineOverrides = {},
): Promise<RpiSessionView> {
  const sessionId = options.sessionId?.trim() || `rpi-${randomUUID()}`;
  const existing = sessions.get(sessionId);
  if (existing) return toView(existing);

  let host = options.host;
  if (!host) {
    // 显式建 rpi 会话时不看全局开关：路由本身就是选择，开关只管默认去向。
    const paths = resolveRpiTransportPaths();
    /**
     * rpi 与 pi 共用同一份配置：`RPI_CODING_AGENT_DIR` 指向 pi 的 agent 目录，
     * 于是 rpi 读到的是同一份 auth.json / models.json / settings.json
     * （实测 schema 一致，不需要格式转换）。
     *
     * 环境变量桥仍然并上：有些用户只在 shell 里 export key、没登录过 pi。
     */
    const agentDir = getAgentDir();
    const credentials = buildRpiCredentialEnv({ authPath: join(agentDir, "auth.json") });
    host = createAgentRuntimeHost("rpi", {
      cwd: options.cwd,
      rpiBinaryPath: paths.binaryPath,
      rpiBridgePath: paths.bridgePath,
      rpiJournalPath: paths.bridgePath ? join(agentDir, "rpi-sessions", `${sessionId}.jsonl`) : null,
      rpiSessionDir: join(agentDir, "rpi-sessions"),
      // 重新打开同一场对话：id 固定 + 有落盘文件就接回去，否则就是新会话。
      rpiSessionId: sessionId,
      // 明确的接回目标优先（例如 pi 写下的 v3 会话文件）；否则按 id 找 rpi 自己的落盘文件。
      rpiResumePath:
        options.resumePath ?? findRpiSessionFile(join(agentDir, "rpi-sessions"), sessionId),
      rpiEnv: { ...process.env, ...buildRpiConfigEnv(agentDir), ...credentials.env },
    });
  }

  const createDeadlineMs = overrides.createMs ?? RPI_CREATE_HOST_DEADLINE_MS;
  let session: AgentRuntimeSession;
  try {
    await withDeadline(host.start(), createDeadlineMs, `rpi 未在 ${createDeadlineMs}ms 内就绪`);
    session = await withDeadline(
      host.createSession({ sessionId }),
      createDeadlineMs,
      `rpi 未在 ${createDeadlineMs}ms 内建出会话`,
    );
  } catch (error) {
    /**
     * 起不来的子进程必须在这里收尸：注册表里还没有它，之后没人会再关它。
     * 漏一次就多一条 rpi 进程常驻，下一句 prompt 只能等超时然后「未送达」。
     */
    await host.dispose().catch(() => {});
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof RpiDeadlineError) {
      throw new RpiSessionError("RUNTIME_TIMEOUT", message);
    }
    throw new RpiSessionError("RUNTIME_UNAVAILABLE", describeRpiStartupFailure(message));
  }
  const record: RpiSessionRecord = {
    sessionId,
    cwd: options.cwd,
    createdAt: Date.now(),
    model: null,
    filePath: findRpiSessionFile(join(getAgentDir(), "rpi-sessions"), sessionId),
    running: false,
    host,
    session,
    mapper: new RpiEventMapper(),
    seenEntries: new Set<string>(),
    unsubscribe: () => {},
    events: [],
    seq: 0,
    dropped: 0,
  };
  record.unsubscribe = session.onEvent((frame) => {
    // running 由上游生命周期事件翻转：prompt 的响应只是"受理"。
    if (frame.type === "agent_start") record.running = true;
    if (frame.type === "agent_end") record.running = false;
    if (frame.type === "session_entry_committed") void materializeCommittedEntry(record, frame);
    for (const event of record.mapper.push(frame)) pushEvent(record, event);
  });
  // 上游状态里带当前模型（get_state 的 modelId/provider）。不拿它当初值，
  // 前端就没有任何模型信息可用，模型选择器只能退回显示「Auto」。
  try {
    const state = await session.getState?.();
    const selected = readModelFromState(state);
    if (selected) record.model = selected;
  } catch {
    // 拿不到状态不该让建会话失败：下次切模型时再补。
  }
  sessions.set(sessionId, record);
  return toView(record);
}

/**
 * 把 `session_entry_committed` 变成一条可见消息。
 *
 * 这个帧只有 entryId/entryType，没有正文；正文要用 `get_messages` 回来取。
 * 取不到就静默跳过 —— 流式帧（message_update）负责显示过程，这条只补"落库"。
 */
async function materializeCommittedEntry(
  record: RpiSessionRecord,
  frame: RpiEventFrame,
): Promise<void> {
  const entryId = typeof frame.entryId === "string" ? frame.entryId : null;
  if (!entryId || record.seenEntries.has(entryId)) return;
  record.seenEntries.add(entryId);
  const fetchMessages = record.session.getMessages;
  if (!fetchMessages) return;
  try {
    const page = await fetchMessages.call(record.session, 50);
    const message = lastMessageOf(page);
    if (message) pushEvent(record, { type: "message_end", message, entryId });
  } catch {
    // 会话可能已经关掉：这条消息就只留在流里，不阻塞后续事件。
  }
}

/** 从 get_messages 的几种返回形状里取最后一条消息。 */
function lastMessageOf(page: unknown): Record<string, unknown> | null {
  const pick = (candidate: unknown): Record<string, unknown> | null => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const record = candidate as Record<string, unknown>;
    return typeof record.kind === "string" || typeof record.role === "string" ? record : null;
  };
  if (Array.isArray(page)) {
    for (let index = page.length - 1; index >= 0; index -= 1) {
      const found = pick(page[index]);
      if (found) return found;
    }
    return null;
  }
  if (!page || typeof page !== "object") return null;
  const record = page as Record<string, unknown>;
  if (Array.isArray(record.messages)) {
    for (let index = record.messages.length - 1; index >= 0; index -= 1) {
      const found = pick(record.messages[index]);
      if (found) return found;
    }
  }
  return pick(record.message) ?? pick(record);
}

/**
 * 在 sessionDir 下按会话 id 找落盘文件（rpi 的文件名是 `<时间戳>_<id>.jsonl`，
 * 按 cwd 分子目录）。找不到就是新会话，不猜。
 */
export function findRpiSessionFile(sessionRoot: string, sessionId: string): string | null {
  if (!sessionId) return null;
  const dirs = [sessionRoot];
  try {
    for (const entry of readdirSync(sessionRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(join(sessionRoot, entry.name));
    }
  } catch {
    return null;
  }
  for (const dir of dirs) {
    try {
      const matches = readdirSync(dir).filter(
        (name) => name.endsWith(`_${sessionId}.jsonl`) && !name.includes(".progress."),
      );
      if (matches.length > 0) return join(dir, matches[matches.length - 1]!);
    } catch {
      // 子目录不可读：继续下一个。
    }
  }
  return null;
}

/** 已提交的消息（供重新打开会话时补历史）。 */
export async function readRpiMessages(sessionId: string, limit = 200): Promise<unknown> {
  const record = require(sessionId);
  const fetchMessages = record.session.getMessages;
  if (!fetchMessages) return { messages: [] };
  return fetchMessages.call(record.session, limit);
}

function require(sessionId: string): RpiSessionRecord {
  const record = sessions.get(sessionId);
  if (!record) {
    throw new RpiSessionError("SESSION_NOT_FOUND", `rpi 会话不存在：${sessionId}`);
  }
  return record;
}

export async function sendRpiMessage(
  sessionId: string,
  text: string,
  overrides: RpiDeadlineOverrides = {},
): Promise<{ ok: true }> {
  const record = require(sessionId);
  if (!text.trim()) throw new RpiSessionError("NOT_WIRED", "消息为空");
  const sendDeadlineMs = overrides.sendMs ?? RPI_SEND_HOST_DEADLINE_MS;
  record.running = true;
  for (const event of record.mapper.begin()) pushEvent(record, event);
  try {
    // 实测上游对 prompt 只回 `{accepted:true}`：这是**受理**，不是跑完。
    // 所以这里不能收尾 —— running 要等上游的 agent_end 事件来关。
    await withDeadline(
      record.session.sendPrompt(text),
      sendDeadlineMs,
      `rpi 未在 ${sendDeadlineMs}ms 内受理这条消息`,
    );
  } catch (error) {
    record.running = false;
    for (const event of record.mapper.settle()) pushEvent(record, event);
    if (error instanceof RpiDeadlineError) {
      /**
       * 已经没人再等这条 prompt 了：把上游也掐掉。
       * 否则会话会卡在一个"没人收、也没人取消"的任务上，下一次发送就是会话忙。
       */
      await record.session.abort().catch(() => {});
      throw new RpiSessionError("RUNTIME_TIMEOUT", error.message);
    }
    throw error;
  }
  return { ok: true };
}

export async function abortRpiSession(sessionId: string): Promise<{ ok: true }> {
  await require(sessionId).session.abort();
  const record = sessions.get(sessionId);
  if (record) record.running = false;
  return { ok: true };
}

/**
 * 切 rpi 会话的模型（上游 `set_model`）。
 *
 * 以前这条走的是 `agent.command`，而 Host 只在自己的 pi 会话表里查 id ——
 * rpi 会话不在那张表里，于是每次都是「切换模型失败」。
 */
export async function setRpiSessionModel(
  sessionId: string,
  provider: string | null,
  modelId: string,
): Promise<{ provider: string | null; modelId: string }> {
  const record = require(sessionId);
  const setModel = record.session.setModel;
  if (!setModel) {
    throw new RpiSessionError("NOT_WIRED", "该 rpi 会话不支持切换模型");
  }
  if (!modelId.trim()) {
    throw new RpiSessionError("NOT_WIRED", "modelId 不能为空");
  }
  const selected = await setModel.call(record.session, provider, modelId);
  record.model = selected;
  return selected;
}

/** 从 `get_state` 里宽松地取当前模型：字段名上游改过，几种都认。 */
export function readModelFromState(
  state: unknown,
): { provider: string | null; modelId: string } | null {
  if (!state || typeof state !== "object") return null;
  const record = state as Record<string, unknown>;
  const rawId = record.modelId ?? record.model ?? record.id;
  const modelId = typeof rawId === "string" && rawId.trim() ? rawId : null;
  if (!modelId) return null;
  const rawProvider = record.provider ?? record.providerId;
  return { provider: typeof rawProvider === "string" && rawProvider.trim() ? rawProvider : null, modelId };
}

/** 会话文件旁边的伴生文件：不留下来，下次扫描会当成半写入的残留。 */
const SESSION_SIDECAR_SUFFIXES = [".lock", ".progress.jsonl"] as const;

async function removeRpiSessionFiles(filePath: string | null): Promise<void> {
  if (!filePath) return;
  for (const suffix of ["", ...SESSION_SIDECAR_SUFFIXES]) {
    await unlink(`${filePath}${suffix}`).catch(() => {});
  }
  invalidateRpiSessionIndex();
}

export async function closeRpiSession(
  sessionId: string,
  options: { deleteFile?: boolean } = {},
): Promise<{ ok: true }> {
  const record = sessions.get(sessionId);
  if (!record) {
    // 进程已经不在了也可能只是"关一个没跑起来的会话"：删除文件是幂等的。
    if (options.deleteFile) {
      await removeRpiSessionFiles(findRpiSessionFile(join(getAgentDir(), "rpi-sessions"), sessionId));
    }
    return { ok: true };
  }
  sessions.delete(sessionId);
  record.unsubscribe();
  try {
    await record.session.dispose();
  } catch {
    // 会话已经结束：关掉即可。
  }
  await record.host.dispose();
  // 侧栏删除：文件不删掉，下一次索引扫描它又回来了（用户以为删除没生效）。
  if (options.deleteFile) {
    await removeRpiSessionFiles(
      record.filePath ?? findRpiSessionFile(join(getAgentDir(), "rpi-sessions"), sessionId),
    );
  }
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
    path: record.filePath,
    model: record.model,
    piBaseline: record.host instanceof Object && "piBaseline" in record.host
      ? (record.host as { piBaseline?: string }).piBaseline ?? null
      : null,
  };
}
