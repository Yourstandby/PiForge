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

export interface ContextPager {
  /** 一轮结束后调用。幂等，可以每次 message_end 都调。 */
  afterTurn(): ExternalizeResult | null;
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
  return {
    afterTurn() {
      if (!contextPagingEnabled()) return null;
      try {
        const result = externalizeToolResults(sessionManager, {
          storeDir,
          ...(options.minChars === undefined ? {} : { minChars: options.minChars }),
          ...(options.keepRecent === undefined ? {} : { keepRecent: options.keepRecent }),
        }, { written });
        moved += result.refs.length;
        chars += result.bytes;
        return result;
      } catch (error) {
        options.onError?.(error);
        return null;
      }
    },
    stats: () => ({ moved, chars }),
  };
}
