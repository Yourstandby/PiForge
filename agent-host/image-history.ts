/**
 * 历史图片占位：最近 N 轮保留真图，更早的换成一行文字。
 *
 * 为什么要做：图片按像素计价（`estimateImageTokens` = w*h/750），而且**每轮都会随
 * 历史重发**。贴 10 张 1.15MP 的图，之后每一轮固定多付 ≈15k token，跟编码方式无关
 * —— 这张图在不在上下文里才是价钱。以前没有任何"丢历史图"的逻辑，只能全留或全丢。
 *
 * 为什么用 `context_edit` 而不是删消息：它是 SDK 的一等公民能力，只在**投影**时替换，
 * 原始条目一个字节都不动 —— 界面上照样能点开大图，会话文件里图还在，只有发给模型的
 * 上下文瘦了。跟工具结果外置（context-externalize.ts）共用同一套机制。
 *
 * 为什么只往前推不回滚：一个条目一旦被省略就不再变回真图。前缀稳定性决定 cacheRead
 * 的命中率，来回翻转等于每轮都把缓存打碎。
 */

export const IMAGE_OMITTED_MARKER = "[pi-image-omitted";

/** 默认保留最近几"轮"（按含图的 message 条数算，不是按模型轮次）。 */
export const DEFAULT_KEEP_IMAGE_TURNS = 2;

export function imageHistoryEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PIFORGE_IMAGE_HISTORY !== "0";
}

/** 保留条数：`PIFORGE_IMAGE_HISTORY_KEEP`，非法值退回默认。 */
export function keepImageTurns(env: Record<string, string | undefined> = process.env): number {
  const raw = env.PIFORGE_IMAGE_HISTORY_KEEP;
  if (!raw) return DEFAULT_KEEP_IMAGE_TURNS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_KEEP_IMAGE_TURNS;
  return parsed;
}

export function imagePlaceholder(index: number): string {
  return `${IMAGE_OMITTED_MARKER} 第 ${index} 张图已从上下文省略] 图仍保存在会话记录里、界面可查看；` +
    "要重新识别请让用户再发一次，别猜图里有什么。";
}

export function isImagePlaceholder(text: string): boolean {
  return text.startsWith(IMAGE_OMITTED_MARKER);
}

/** 只依赖这两个方法：主会话、子 Agent、舰队共用同一份实现。 */
export interface SessionManagerLike {
  getBranch(): unknown[];
  appendContextEdit(targetId: string, edit: unknown): void;
}

interface EntryLike {
  id?: string;
  type?: string;
  targetId?: string;
  message?: { role?: string; content?: unknown };
}

interface ContentBlockLike {
  type?: string;
  [key: string]: unknown;
}

export interface TrimImageOptions {
  /** 保留最近几条含图消息，更早的换占位。默认 2。 */
  keep?: number;
  /** 单次最多省略多少条消息，避免一轮里堆出几十次 append。默认 32。 */
  maxPerPass?: number;
}

export interface TrimImageResult {
  /** 被改写的消息条数。 */
  edited: number;
  /** 被省略的图片张数。 */
  omitted: number;
}

function hasImageBlock(content: unknown): boolean {
  return (
    Array.isArray(content) && content.some((block) => (block as ContentBlockLike | null)?.type === "image")
  );
}

/**
 * 把历史里较早的图片换成占位符。幂等：已经有过 `context_edit` 的条目会被跳过，
 * 所以可以每轮调用。
 */
export function trimHistoricalImages(
  manager: SessionManagerLike,
  options: TrimImageOptions = {},
): TrimImageResult {
  const keep = Math.max(0, options.keep ?? DEFAULT_KEEP_IMAGE_TURNS);
  const maxPerPass = Math.max(0, options.maxPerPass ?? 32);
  const branch = manager.getBranch() as EntryLike[];

  const edited = new Set<string>();
  for (const entry of branch) {
    if (entry.type === "context_edit" && typeof entry.targetId === "string") edited.add(entry.targetId);
  }

  const candidates = branch.filter(
    (entry) =>
      entry.type === "message" &&
      typeof entry.id === "string" &&
      !edited.has(entry.id) &&
      hasImageBlock(entry.message?.content),
  );
  /* 最早的最先省略；最近 keep 条是当前轮的工作集，模型还要看图。 */
  const targets = candidates.slice(0, Math.max(0, candidates.length - keep)).slice(0, maxPerPass);

  let editedCount = 0;
  let omitted = 0;
  for (const entry of targets) {
    const content = entry.message?.content;
    if (!Array.isArray(content)) continue;
    let index = 0;
    const next = content.map((block) => {
      const typed = block as ContentBlockLike | null;
      if (typed?.type !== "image") return block;
      index += 1;
      return { type: "text", text: imagePlaceholder(index) };
    });
    if (index === 0) continue;
    manager.appendContextEdit(entry.id as string, { content: next } as never);
    editedCount += 1;
    omitted += index;
  }
  return { edited: editedCount, omitted };
}

export interface ImageHistoryPass {
  /** 每轮调用一次；全局关掉或出错都返回 null。 */
  pass(): TrimImageResult | null;
}

/**
 * 会话侧的接入层：把「开关 + 保留条数 + 出错吞掉」这三件事收成一处。
 *
 * 主会话、子 Agent、舰队会话是三条独立的订阅链（rpc-manager / subagents /
 * herdr-manager），各写一份 env 判断和 try/catch 迟早会漂移成三种行为 ——
 * 这里跟 context-paging 的 createContextPager 保持同一个形状。
 */
export function createImageHistoryPass(
  manager: SessionManagerLike,
  options: {
    keep?: number;
    env?: Record<string, string | undefined>;
    onError?: (error: unknown) => void;
  } = {},
): ImageHistoryPass {
  return {
    pass() {
      const env = options.env ?? process.env;
      if (!imageHistoryEnabled(env)) return null;
      try {
        return trimHistoricalImages(manager, { keep: options.keep ?? keepImageTurns(env) });
      } catch (error) {
        /* 省钱是优化，不是出话的前置条件：一次 append 失败不该让这一轮报错。 */
        options.onError?.(error);
        return null;
      }
    },
  };
}
