/**
 * 工具结果外置的接入层：给一个会话装上"每轮结束后把大工具输出搬到磁盘"的能力。
 *
 * 默认开（`PIFORGE_CONTEXT_PAGING=0` 关）：这是长会话省 token 的主要杠杆 ——
 * 现在每轮都会把几十轮前的工具输出全文重发一次（实测单轮 cacheRead 124k）。
 *
 * 失败必须吞掉：外置是优化，不是正确性前置条件；一次磁盘错误不应该让会话停摆。
 */
import { join } from "node:path";
import type { SessionManager } from "./sdk-adapter.ts";
import { externalizeToolResults, type ExternalizeResult } from "./context-externalize.ts";

export function contextPagingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PIFORGE_CONTEXT_PAGING !== "0";
}

/**
 * 外置目录 = `<会话目录>/ctx`。
 *
 * 必须只有这一处拼法：运行期外置、压缩归档、以及 rpc-manager 传参都用它。
 * 曾经分成 `join(dir,"ctx")` 与 `\`${dir}/ctx\`` 两处手写，改目录结构时必然漏一个。
 */
export function contextStoreDir(sessionDir: string): string {
  return join(sessionDir, "ctx");
}

export interface ContextPagerOptions {
  sessionManager: SessionManager;
  /** 默认 `<sessionDir>/ctx`。 */
  storeDir?: string;
  minChars?: number;
  keepRecent?: number;
  onError?: (error: unknown) => void;
}

/** 紧急压缩的默认阈值：比常规 8k 低一个量级，撞上预算时才有东西可外置。 */
export const EMERGENCY_MIN_CHARS = 2_000;

export interface ContextPager {
  /** 一轮结束后调用。幂等，可以每次 message_end 都调。 */
  afterTurn(): ExternalizeResult | null;
  /**
   * 撞上上下文预算时的急救：阈值更低、最近几条也一起外置。
   *
   * 常规 afterTurn 每轮都会跑，到超限那一刻它多半已经没有新东西可搬了 ——
   * 所以急救必须能降低阈值重扫一遍，否则"先压缩再决定要不要停"永远压不出东西。
   * 返回 refs.length === 0 表示压不动，调用方据此真熔断。
   */
  compactNow(options?: { minChars?: number; keepRecent?: number }): ExternalizeResult | null;
  /** 累计外置的字符数与条数（诊断用）。 */
  stats(): { moved: number; chars: number };
}

export function createContextPager(options: ContextPagerOptions): ContextPager {
  const sessionManager = options.sessionManager;
  const storeDir = options.storeDir ?? contextStoreDir(sessionManager.getSessionDir());
  /** 已落盘的 sha：跨轮复用，避免每轮对每条大结果重打 `existsSync`。 */
  const written = new Set<string>();
  let moved = 0;
  let chars = 0;
  const sweep = (sweepOptions: { minChars?: number; keepRecent?: number }): ExternalizeResult | null => {
    try {
      const result = externalizeToolResults(sessionManager, { storeDir, ...sweepOptions }, { written });
      moved += result.refs.length;
      chars += result.bytes;
      return result;
    } catch (error) {
      options.onError?.(error);
      return null;
    }
  };
  return {
    afterTurn() {
      if (!contextPagingEnabled()) return null;
      return sweep({
        ...(options.minChars === undefined ? {} : { minChars: options.minChars }),
        ...(options.keepRecent === undefined ? {} : { keepRecent: options.keepRecent }),
      });
    },
    compactNow(emergency = {}) {
      if (!contextPagingEnabled()) return null;
      return sweep({
        minChars: emergency.minChars ?? EMERGENCY_MIN_CHARS,
        keepRecent: emergency.keepRecent ?? 0,
      });
    },
    stats: () => ({ moved, chars }),
  };
}
