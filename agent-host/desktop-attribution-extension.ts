/**
 * 归属摘要注入（before_agent_start）。
 *
 * 症状：同一项目并行两个会话时，模型拿 git status 当镜子，只能说「有不是我做的改动」。
 * 这里把归属结论在每轮开始时告诉它：哪些是自己的、哪些是别人的、哪些是会话开始前就脏的。
 *
 * 两条硬约束：
 *   1. **只在摘要变化时追加**——appendSystemPrompt 在 system prompt 尾部，一变就让整段
 *      历史掉出 prefix cache。所以用 latch 记住上一份，相同就不动。
 *   2. **只在真的并发时才计算**——没有别的会话共用 checkout 时直接返回，不额外起
 *      git status 子进程（那是 UI 20s 一轮、host CPU 上实打实的开销）。
 *
 * 刷新节流 30s：归属是给人看清来龙去脉的，不需要每轮都是最新毫秒。
 */
import type { ExtensionAPI, ExtensionFactory } from "./sdk-adapter.ts";
import { renderAttributionNote } from "./session-attribution.ts";
import {
  buildRepoAttribution,
  changedPathsInRepo,
  recentSessionsInRepo,
  repoRootFor,
} from "./session-attribution-io.ts";

export interface AttributionRef {
  /** 会话 id：创建时还拿不到，建好后由 rpc-manager 回填。 */
  sessionId: string;
}

interface Latch {
  note: string | null;
  nextCheckAt: number;
  repoRoot: string | null;
}

const REFRESH_MS = 30_000;
const MAX_LATCHES = 256;
const latches = new Map<string, Latch>();

export function resetAttributionLatchForTest(): void {
  latches.clear();
}

function latchFor(sessionId: string): Latch {
  const existing = latches.get(sessionId);
  if (existing) return existing;
  const fresh: Latch = { note: null, nextCheckAt: 0, repoRoot: null };
  latches.set(sessionId, fresh);
  while (latches.size > MAX_LATCHES) {
    const oldest = latches.keys().next();
    if (oldest.done) break;
    latches.delete(oldest.value);
  }
  return fresh;
}

/**
 * 算一份归属摘要。没有别的会话共用这个 checkout 时返回 null（不花任何 git 调用）。
 * 任何异常都吞掉：这是提示词增强，不能影响一轮对话的启动。
 */
export async function attributionNoteFor(input: {
  sessionId: string;
  cwd: string;
  now?: number;
}): Promise<string | null> {
  if (!input.sessionId || !input.cwd) return null;
  const now = input.now ?? Date.now();
  const latch = latchFor(input.sessionId);
  if (now < latch.nextCheckAt) return latch.note;
  latch.nextCheckAt = now + REFRESH_MS;
  try {
    const repoRoot = latch.repoRoot ?? (await repoRootFor(input.cwd));
    latch.repoRoot = repoRoot;
    if (!repoRoot) {
      latch.note = null;
      return null;
    }
    const others = recentSessionsInRepo({ repoRoot, limit: 4 }).filter((s) => s.sessionId !== input.sessionId);
    if (others.length === 0) {
      latch.note = null;
      return null;
    }
    const changed = await changedPathsInRepo(repoRoot);
    const attribution = await buildRepoAttribution({
      repoRoot,
      cwd: input.cwd,
      sessionId: input.sessionId,
      changed,
      others: others.map((s) => ({ sessionId: s.sessionId, name: s.sessionId.slice(0, 8) })),
    });
    latch.note = renderAttributionNote(attribution.summary);
    return latch.note;
  } catch {
    latch.note = null;
    return null;
  }
}

export function createDesktopAttributionExtension(ref: AttributionRef, cwd: string): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.on("before_agent_start", async (event) => {
      const note = await attributionNoteFor({ sessionId: ref.sessionId, cwd });
      if (!note) return;
      const current = event.systemPromptOptions.appendSystemPrompt;
      // 同一份摘要重复追加等于白占 token，也没必要。
      if (current && current.includes(note)) return;
      event.systemPromptOptions.appendSystemPrompt = current ? current + "\n\n" + note : note;
    });
  };
}
