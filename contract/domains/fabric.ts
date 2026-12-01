/**
 * Fabric：多台已安装 PiForge 的机器互相配对、派活、取产物的线上契约。
 *
 * 传输不新开协议——复用 Agent Host 的 NDJSON 字节流（见 contract/protocol.ts），
 * 只在这里定义帧类型、授权档位、错误码和 deadline 分档，作为全仓唯一真源。
 */

/** 共享上下文名最大长度（落在发现包与 arena 名里）。 */
export const FABRIC_CTX_MAX_CHARS = 64;
/** 默认 TCP 端口（同一份配置两台机器都用它，由 is_hub 决定谁是监听方）。 */
export const FABRIC_DEFAULT_PORT = 7788;

/**
 * 线上协议版本：帧语义或发现包格式发生**破坏性**变化时 +1，握手与 SBF 回包都带它。
 *
 * 为什么必须有：没有版本号时，「扫不到对端」分不清是防火墙、用户关掉了广播，
 * 还是双方协议对不上——这一条只能靠日志猜。带上版本号，拒绝时就能直接说人话。
 */
export const FABRIC_PROTOCOL_VERSION = 1;
/** 本机能接受的对端版本区间（闭区间）。破坏性升级时同时抬高 MIN。 */
export const FABRIC_PROTOCOL_MIN = 1;
export const FABRIC_PROTOCOL_MAX = 1;

export type ProtocolCheck =
  | { ok: true; version: number }
  | { ok: false; reason: string };

/** 校验对端声明的协议版本；不合法一律给出能直接进日志/界面的原因。 */
export function checkProtocolVersion(raw: unknown): ProtocolCheck {
  const version = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isInteger(version) || version <= 0) {
    return { ok: false, reason: `对端没有声明协议版本（本机支持 v${FABRIC_PROTOCOL_MIN}~v${FABRIC_PROTOCOL_MAX}）` };
  }
  if (version < FABRIC_PROTOCOL_MIN) {
    return { ok: false, reason: `对端协议 v${version} 太旧，本机最低支持 v${FABRIC_PROTOCOL_MIN}，请升级对端` };
  }
  if (version > FABRIC_PROTOCOL_MAX) {
    return { ok: false, reason: `对端协议 v${version} 比本机新，本机最高支持 v${FABRIC_PROTOCOL_MAX}，请升级本机` };
  }
  return { ok: true, version };
}

/** hello 里声明的能力；两端取交集决定可用方法（主版本相等即可连）。 */
export const FABRIC_FEATURES = [
  "fabric.pair.v1",
  "fabric.task.v1",
  "fabric.artifact.v1",
] as const;

export type FabricFeature = (typeof FABRIC_FEATURES)[number];

/** 配对时定档，之后每次远程任务按档位放行（不弹窗）。 */
export type FabricGrant = "read-only" | "workspace-rw" | "workspace-rw+bash";

export const FABRIC_GRANTS: readonly FabricGrant[] = [
  "read-only",
  "workspace-rw",
  "workspace-rw+bash",
];

/**
 * 每个档位可用的工具。
 *
 * 与 FLEET_ALLOWED_TOOLS 同名同义，但少了 bash 的档位是真的没有 bash——
 * 远程越权必须由这张静态表拦，不能靠人肉审批（无人值守的机器上审批等于拒绝）。
 */
export const FABRIC_TOOLS_BY_GRANT: Record<FabricGrant, readonly string[]> = {
  "read-only": ["find", "grep", "ls", "read"],
  "workspace-rw": ["edit", "find", "grep", "ls", "read", "write"],
  "workspace-rw+bash": ["bash", "edit", "find", "grep", "ls", "read", "write"],
};

export function grantAllows(grant: FabricGrant, tool: string): boolean {
  return FABRIC_TOOLS_BY_GRANT[grant].includes(tool);
}

/** 派活兜底时长：统一值必然在「短任务等太久」和「长任务被误杀」之间二选一。 */
export type FabricDeadlineClass = "quick" | "build" | "long";

export const FABRIC_DEADLINE_MS: Record<FabricDeadlineClass, number> = {
  quick: 60_000,
  build: 600_000,
  long: 1_800_000,
};

/** 已配对机器（也是 $HOME/.pi/agent/fabric/peers.json 的落盘形状）。 */
export interface FabricPeer {
  /** sha256(身份公钥 SPKI) 前 16 位十六进制。 */
  nodeId: string;
  name: string;
  /** 对端可达地址（主机名 / 内网 IP / MagicDNS 名）。 */
  address: string;
  port: number;
  grants: FabricGrant;
  features: FabricFeature[];
  appVersion: string;
  pairedAt: number;
  createdAt: number;
  updatedAt: number;
  lastSeenAt: number | null;
}


/**
 * 进度note：机器可读的代码 + 参数，附带一句本机语言的兜底文案。
 *
 * 为什么不是纯字符串：进度是在**对端机器**上产生的，纯字符串会把那台机器的语言
 * 一成不变地显示到我这边的面板上（英文 UI 里冒出中文进度）。结构化之后，
 * 文案由接收方按自己的 locale 渲染，兜底 text 只用于日志与未知代码。
 */
export type FabricProgressCode =
  | "workspace_ready"
  | "session_started"
  | "turn_start"
  | "turn_text"
  | "tool_running"
  | "tool_emit"
  | "tool_done"
  | "tool_failed"
  | "collecting";

export interface FabricProgressNote {
  code: FabricProgressCode;
  params?: Record<string, string | number>;
  /** 兜底文案（产生方的语言），接收方认识 code 时不会用它。 */
  text: string;
}

export function progressNote(
  code: FabricProgressCode,
  params: Record<string, string | number> | undefined,
  text: string,
): FabricProgressNote {
  return params ? { code, params, text } : { code, text };
}

export type FabricPairRejectCode =
  | "E_PAIR_WINDOW_CLOSED"
  | "E_PAIR_LOCKED"
  | "E_PAIR_SAS_MISMATCH"
  | "E_PAIR_USED"
  | "E_PAIR_UNSUPPORTED";

export type FabricErrorCode =
  | FabricPairRejectCode
  | "E_FORBIDDEN"
  | "E_PEER_UNKNOWN"
  | "E_PEER_LIMIT"
  | "E_INVALID_PARAMS";
