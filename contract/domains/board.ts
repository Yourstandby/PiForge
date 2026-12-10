/**
 * Collab Board：多个 agent 共用的一块「黑板」的线上契约。
 *
 * 现状的问题：子 agent / 舰队 agent / worktree worker / 远端 peer 各自只和父
 * agent 有一条点对点通道，兄弟之间完全不可见 —— 于是「A 已经改了这个文件」
 * 这种信息只能靠父 agent 复述，复述一次就丢一次精度。
 *
 * 这里定义的是**唯一真源**：一条只追加（append-only）的编号事件流。
 * 四种隔离边界上跑的都是同一份语义：
 *   - 同进程（sub-agent / fleet）：直接订阅内存事件；
 *   - 跨进程（orchestrator worker）：走 NDJSON 帧；
 *   - 跨机器（fabric peer）：走 fabric 能力位。
 *
 * 刻意不做的事：不做覆盖写、不做删除、不做「谁赢」的仲裁。黑板只解决
 * 「看见了什么」，冲突处理仍然交给 git 与合回流程。
 */

/** 一条黑板记录的类别。注意这是给人和 agent 读的语义标签，不驱动权限。 */
export const BOARD_KINDS = ["note", "claim", "question", "answer", "artifact", "task", "grant"] as const;
export type BoardKind = (typeof BOARD_KINDS)[number];

/** 作者角色：决定了 UI 上的图标与「能不能被叫醒」，不改变写权限。 */
export const BOARD_ROLES = ["parent", "subagent", "fleet", "worker", "remote", "user"] as const;
export type BoardRole = (typeof BOARD_ROLES)[number];

export interface BoardAuthor {
  /** 稳定 id：sub-agent / herdr agent / orchestrator task / fabric peer 的 id。 */
  id: string;
  /** 显示名，可重复（人类可读优先）。 */
  name: string;
  role: BoardRole;
}

/**
 * 派活：这条记录里谁做什么。
 *
 * 为什么不是散文：「按改动文件集不重叠切给不同席位」这句话，人能读，UI 读不出 ——
 * 读者还得去右边对照谁是谁。把分配写进结构化字段，面板才能画成卡片、点进去看人。
 * 全部字段可选：不写 assign 的记录行为与以前完全一致。
 */
export interface BoardAssignment {
  /** 席位名：默认席位（Coder/UI/QA/Ops）或子 agent 的显示名。 */
  seat: string;
  /** 这一位具体做什么，一句话。 */
  task: string;
  /** 这次改动落在哪些文件：判断「能不能并行」的唯一硬依据。 */
  files?: string[];
}

/** 一句话汇报的上限：一行就读完，装得下"做完什么 + 待你什么"。 */
export const BOARD_MAX_SUMMARY_CHARS = 40;

export const BOARD_MAX_ASSIGN = 12;
export const BOARD_MAX_ASSIGN_SEAT_CHARS = 60;
export const BOARD_MAX_ASSIGN_TASK_CHARS = 300;
export const BOARD_MAX_ASSIGN_FILES = 20;

/**
 * 「范围被拦下」那条催办记录的 ref。
 *
 * 这一条是**提议**而不是派活：它带着 assign 骨架（files = 真实索引里算出的候选），
 * 面板据此渲染成可点的范围卡，派发侧（board-dispatch 的 planSeatDispatch）见到它就
 * 跳过自己 —— 催办照原样派出去等于绕过人工确认，把被拦下的活又送出去一次。
 */
export const BOARD_SCOPE_NUDGE_REF = "scope-nudge";

/**
 * 一条黑板记录的附件（图/文件的落地路径）。
 *
 * 为什么不把图片塞进 text：text 有 4000 字上限，也不该为一句话再复制一份 base64
 * （既截断又双倍 token）。附件只存会话附件目录里的路径，模型要读就 read 它。
 */
export interface BoardAttachment {
  kind: "image" | "file";
  /** 相对仓库根（或会话 cwd）的路径，正文里只出现它。 */
  path: string;
  /** 原始文件名，UI 上显示用。 */
  name: string;
  /** 字节数；未知时缺省。 */
  size?: number;
  /**
   * **实际传给模型**的那份图片的像素尺寸（已按视觉模型长边/像素预算缩过）。
   *
   * 为什么不是显示原图尺寸：缩略图看着很大，进 prompt 的其实是被压到
   * ≤1568px 长边、≤1.15MP 的那份。人问「这一张到底多少 token」，能答的只有
   * 这两个数（视觉 token ≈ w×h/750）；存原图尺寸会让面板报出 4~10 倍的假数字。
   */
  width?: number;
  height?: number;
}

export const BOARD_MAX_ATTACHMENTS = 8;

export interface BoardEntry {
  /** 单调递增，从 1 开始；跨进程/跨机器重放时按它做游标。 */
  seq: number;
  at: number;
  author: BoardAuthor;
  kind: BoardKind;
  /**
   * 正文。对新记录来说它就是"这一轮做了什么"的一段话；
   * 一句话汇报放 summary，全文放 detail。
   */
  text: string;
  /**
   * 一句话汇报（可选，≤BOARD_MAX_SUMMARY_CHARS）：流里只渲染它。
   *
   * 为什么要单独一个字段：黑板原来只存整轮回答，几百字铺进左栏，
   * 一屏四条就扫不动了。摘要由写方（模型优先，本地兜底截断）给出，
   * 读者不必再猜正文哪句是结论。缺省时读者退回 text。
   */
  summary?: string;
  /** 全文（可选）：抽屉里展开看。缺省时 text 就是全文。 */
  detail?: string;
  /** 指向仓库路径、commit、任务 id 之类的外部锚点（可选）。 */
  refs?: string[];
  /** 人贴在协作对话框里的图片/文件（可选，≤BOARD_MAX_ATTACHMENTS）。 */
  attachments?: BoardAttachment[];
  /** 派活明细（可选）：谁做什么、碰哪些文件。 */
  assign?: BoardAssignment[];
  /** 文件租约（可选，只挂在 claim 记录上）：谁占了哪些文件、到什么时候。 */
  lease?: BoardLease;
}

/** 读黑板：`since` 是「我已经看到第几条」，不是页码。 */
export const BOARD_LEASE_STATES = ["held", "released", "stalled"] as const;
export type BoardLeaseState = (typeof BOARD_LEASE_STATES)[number];

/** 租约类别只允许挂在 claim 记录上：别的 kind 带 lease 会让折叠规则含糊。 */
export const BOARD_LEASE_KIND = "claim" as const;
/** 租约时长上限 6 小时：再长就不是「租」，是需要人过目的长任务。 */
export const BOARD_MAX_LEASE_MS = 6 * 60 * 60 * 1000;
/** 租约时长下限 1 分钟：太短的租约会让正常一轮编辑中途过期。 */
export const BOARD_MIN_LEASE_MS = 60 * 1000;
/** 缺省租约：30 分钟够一次多文件改动，又不会在会话崩掉后长期占位。 */
export const BOARD_DEFAULT_LEASE_MS = 30 * 60 * 1000;
/** 一次认领最多声明几个文件（与派活的 files 上限一致）。 */
export const BOARD_MAX_LEASE_FILES = BOARD_MAX_ASSIGN_FILES;

export interface BoardLease {
  /** 认领的文件（相对仓库根）。 */
  files: string[];
  /** 持有人：与 author.id 一致。租约**不可转让** —— 转让会绕过「谁改的」审计。 */
  holderId: string;
  holderName: string;
  /** 生效的那条记录 seq：过期/释放都靠它定位，不靠时间戳比较先后。 */
  acquiredSeq: number;
  acquiredAt: number;
  expiresAt: number;
  state: BoardLeaseState;
  /** 转 stalled 的时刻：只由折叠时计算，用来在面板上标黄。 */
  stalledAt?: number;
  /**
   * 抢占：持有人已 stalled 时，别人显式带 steal 才能接手。
   * 记在这条新记录上，原记录不动 —— 抢锁要留痕。
   */
  steal?: boolean;
  /*
   * 提交/校验证据**不在这里**：那是记录级的，用 refs 的
   * `commit:<sha>` 与 `verify:<exit>:<cmd>` 表达（见 lib/collab/evidence.ts）。
   * 租约只管「谁占着哪些文件」，塞进证据会让两种生命周期混在一起。
   */
}

export interface BoardQuery {
  /** 只返回 seq > since 的记录。缺省 0 = 从头。 */
  since?: number;
  /** 最多返回多少条，缺省 50，上限 BOARD_MAX_PAGE。 */
  limit?: number;
  /** 只看某一类。 */
  kind?: BoardKind;
  /** 只看某个作者。 */
  authorId?: string;
}

export interface BoardPage {
  sessionId: string;
  /** 当前黑板头部 seq；下次轮询传它即可，不会漏也不会重。 */
  head: number;
  entries: BoardEntry[];
}

/** 内存里保留的条数上限；磁盘 JSONL 不受此限（审计与回放要用）。 */
export const BOARD_MAX_ENTRIES = 500;
/** 单条正文上限。超了不是截断而是报错 —— 黑板不是文件传输通道。 */
export const BOARD_MAX_TEXT_CHARS = 4_000;
export const BOARD_MAX_REFS = 20;
export const BOARD_MAX_REF_CHARS = 300;
export const BOARD_MAX_AUTHOR_ID_CHARS = 120;
export const BOARD_MAX_AUTHOR_NAME_CHARS = 60;
/** 一次 read 的翻页上限。 */
export const BOARD_MAX_PAGE = 200;
/** wait 的最长阻塞时间：再长就该让 agent 去做别的事，而不是挂着。 */
export const BOARD_MAX_WAIT_MS = 120_000;

/**
 * 认领租约（lease）：把「我要改这几个文件」从一句提示变成有归属、有时限的占用。
 *
 * 为什么需要：黑板现在只解决「看见了什么」，冲突靠人眼发现、靠合并时爆炸。
 * 文件级租约让冲突在**写之前**暴露，而且崩溃的会话不会把文件永久锁死。
 *
 * 三条设计红线：
 *  1. 粒度是**文件**，不是目录。目录级（尤其仓库根）等于一把全局锁。
 *  2. 过期**不自动释放**，而是转 "stalled"：静默释放会让丢了的工作不留痕。
 *  3. 只追加：释放是再写一条 claim（state="released"），不改原记录。
 */
