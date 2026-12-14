/**
 * Pending leaf selection for cold sessions.
 *
 * Switching branches on a session that is not live only changes what the user
 * is viewing. If they then send a prompt, the Host has to start the session at
 * that leaf instead of the file's last entry, otherwise the new message would
 * attach to the wrong branch. The selection is kept in memory between the
 * switch RPC and `startRpcSession`, and mirrored to disk so a Host restart
 * does not resurrect retracted turns.
 */

import { forgetSessionLeaf, lastEntryIdOf, storedSessionLeaf } from "../lib/session-leaf-store.ts";

const pendingLeaves = new Map<string, string | null>();

export function setPendingSessionLeaf(sessionId: string, leafId: string | null): void {
  if (!sessionId) return;
  pendingLeaves.set(sessionId, leafId);
}

export function hasPendingSessionLeaf(sessionId: string): boolean {
  return pendingLeaves.has(sessionId);
}

/** Apply and consume the pending leaf, if any. */
export function applyPendingSessionLeaf(
  sessionId: string,
  manager: {
    getEntries?(): unknown[];
    branch(branchFromId: string): void;
    resetLeaf(): void;
  },
): void {
  let leafId: string | null = null;
  let hasLeaf = false;
  if (pendingLeaves.has(sessionId)) {
    leafId = pendingLeaves.get(sessionId) ?? null;
    pendingLeaves.delete(sessionId);
    hasLeaf = true;
  } else {
    const entries = manager.getEntries?.() ?? [];
    const stored = storedSessionLeaf(sessionId, lastEntryIdOf(entries));
    if (stored) {
      leafId = stored.leafId;
      hasLeaf = true;
    }
  }
  if (!hasLeaf) return;
  try {
    if (leafId === null) manager.resetLeaf();
    else manager.branch(leafId);
  } catch {
    // 记录里的 leaf 已不在文件里（会话被外部改写）：退回文件默认 leaf。
  }
}

export function forgetPendingSessionLeaf(sessionId: string): void {
  pendingLeaves.delete(sessionId);
  forgetSessionLeaf(sessionId);
}

export function clearPendingSessionLeaves(): void {
  pendingLeaves.clear();
}
