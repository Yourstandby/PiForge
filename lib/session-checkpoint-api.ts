/**
 * 「撤回 + 回滚文件」的客户端入口。
 *
 * 快照（capture）在发送消息时 fire-and-forget 地拍：拍失败、不是 git 仓库
 * 都不影响发送 —— 撤回照常，只是没有「回滚文件」这一步。
 */
export interface SessionCheckpointInfo {
  id: string;
  leafId: string | null;
  createdAt: number;
  dirtyFiles: number;
  /** turn = 发消息前拍的；pre-restore = 文件回滚前拍的（撤销回滚用）。 */
  kind?: "turn" | "pre-restore";
}

export interface CheckpointDiff {
  checkpoint: SessionCheckpointInfo | null;
  restore: string[];
  remove: string[];
  available?: boolean;
}

export interface RollbackAvailability {
  checkpoint: SessionCheckpointInfo | null;
  available: boolean;
}

export interface CheckpointRestoreResult {
  checkpoint: SessionCheckpointInfo | null;
  restored: string[];
  removed: string[];
  failed: Array<{ path: string; error: string }>;
  /** 回滚前的现场快照：有它才谈得上「撤销回滚」。 */
  undo: SessionCheckpointInfo | null;
}

function leafParam(leafId: string | null): string {
  return leafId === null ? "root" : leafId;
}

/** 发消息前拍快照：结果无关紧要，只有失败会静默。 */
export async function captureTurnCheckpoint(sessionId: string, leafId: string | null): Promise<void> {
  if (!sessionId) return;
  try {
    await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/checkpoints`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "capture", leafId }),
    });
  } catch {
    // 快照是加分项：网络/宿主抖动不该冒出任何提示。
  }
}

/**
 * 撤回之后问一句：这一轮有快照吗？有才给「回滚文件」入口。
 *
 * 先认服务端的精确命中；没命中就沿 chain（leaf 自己 → 祖先，近的在前）兜底。
 * 发送时记的快照 leafId 来自客户端分支状态，会话树里 user 消息前面常多插一层
 * system entry，于是 parentId ≠ 快照 leafId，只认精确匹配会永远看不到按钮。
 */
export async function fetchRollbackForLeaf(
  sessionId: string,
  leafId: string | null,
  chain: readonly string[] = [],
): Promise<RollbackAvailability> {
  if (!sessionId) return { checkpoint: null, available: false };
  try {
    const query = `leafId=${encodeURIComponent(leafParam(leafId))}&chain=${encodeURIComponent(chain.join(","))}`;
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/checkpoints?${query}`);
    if (!res.ok) return { checkpoint: null, available: false };
    const body = (await res.json()) as {
      forLeaf?: SessionCheckpointInfo | null;
      checkpoints?: SessionCheckpointInfo[];
      rollbackAvailable?: boolean;
    };
    let checkpoint: SessionCheckpointInfo | null = body.forLeaf ?? null;
    if (!checkpoint) {
      const entries = body.checkpoints ?? [];
      for (const id of [leafId, ...chain]) {
        if (!id) continue;
        // 同一 leaf 取最新一张，且不认 pre-restore（那是「撤销回滚」用的现场）。
        for (let index = entries.length - 1; index >= 0; index -= 1) {
          const entry = entries[index];
          if (entry.leafId === id && (entry.kind ?? "turn") === "turn") {
            checkpoint = entry;
            break;
          }
        }
        if (checkpoint) break;
      }
    }
    return { checkpoint, available: Boolean(body.rollbackAvailable || checkpoint) };
  } catch {
    return { checkpoint: null, available: false };
  }
}

export async function fetchCheckpointForLeaf(
  sessionId: string,
  leafId: string | null,
  chain: readonly string[] = [],
): Promise<SessionCheckpointInfo | null> {
  return (await fetchRollbackForLeaf(sessionId, leafId, chain)).checkpoint;
}

async function post<T>(sessionId: string, payload: Record<string, unknown>): Promise<T> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/checkpoints`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = (await res.json()) as T & { error?: string };
  if (!res.ok || body.error) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

/** 回滚前先看清楚会写回 / 删除哪些文件。 */
export function fetchCheckpointDiff(
  sessionId: string,
  leafId: string | null,
  chain: readonly string[] = [],
): Promise<CheckpointDiff> {
  return post<CheckpointDiff>(sessionId, { action: "diff", leafId, chain });
}

export function applyCheckpointRestore(
  sessionId: string,
  leafId: string | null,
  chain: readonly string[] = [],
): Promise<CheckpointRestoreResult> {
  return post<CheckpointRestoreResult>(sessionId, { action: "restore", leafId, chain });
}

/** 撤销回滚：把工作区写回「上一次回滚之前」的现场快照。 */
export function undoCheckpointRestore(
  sessionId: string,
  checkpointId: string,
): Promise<CheckpointRestoreResult> {
  return post<CheckpointRestoreResult>(sessionId, { action: "undo-restore", checkpointId });
}
