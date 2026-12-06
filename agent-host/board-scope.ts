/**
 * 黑板作用域：把「子 agent 的会话」折到「发起它的那个会话」上。
 *
 * 为什么需要这一层：黑板工具在**执行时**只能拿到 `ctx.sessionManager.getSessionId()`，
 * 而子 agent / 舰队 agent 各有自己的会话 id。没有映射的话，四个 worker 会各写一份
 * 自己的黑板 —— 看起来在协作，实际谁都没看见谁。
 *
 * 所以派生方（subagents / herdr-manager）在建会话成功后登记一条映射：
 *   childSessionId → { rootSessionId, role, name }
 * 黑板工具据此把写入落到父会话的黑板上，同时保留自己的作者身份。
 *
 * 递归是设计红线（子 agent 不能再派生），所以映射只有一层；这里仍然带环检测，
 * 免得将来某天放开递归时把进程转死。
 */
export type BoardScopeRole = "parent" | "subagent" | "fleet" | "worker";

export interface BoardScope {
  /** 黑板所属的会话（父会话 id）。 */
  root: string;
  role: BoardScopeRole;
  /** 面板/黑板里显示的名字。 */
  name: string;
}

/** 映射条数上限：派生上千个也不会把内存拖住（按插入顺序淘汰最旧的）。 */
const MAX_SCOPES = 512;

const scopes = new Map<string, BoardScope>();

/** 登记「这个子会话属于哪个父会话的黑板」。重复登记以最后一次为准。 */
export function bindBoardScope(
  sessionId: string,
  scope: { root: string; role: BoardScopeRole; name: string },
): void {
  const root = scope.root.trim();
  if (!sessionId || !root) return;
  scopes.delete(sessionId);
  scopes.set(sessionId, { root, role: scope.role, name: scope.name.trim() || root });
  while (scopes.size > MAX_SCOPES) {
    const oldest = scopes.keys().next();
    if (oldest.done) break;
    scopes.delete(oldest.value);
  }
}

/**
 * 解除映射。**必须**在会话最后一切黑板写入之后调用：映射表是进程级 Map，
 * 上限 512 条按插入顺序淘汰，留着不删的话，映射被淘汰后该子会话（若 id 被复用，
 * 或它在 dispose 之后还有异步写入）会回落到 board=自己，看起来就是"黑板里凭空
 * 多出一条谁也没写的流水"。
 */
export function unbindBoardScope(sessionId: string): void {
  scopes.delete(sessionId);
}

/** 会话 id → 是否还登记着映射（收尾时判重，别重复删）。 */
export function hasBoardScope(sessionId: string): boolean {
  return scopes.has(sessionId);
}

export interface ResolvedBoardScope {
  /** 黑板落在哪个会话上（没有映射时就是自己）。 */
  board: string;
  /** 调用者的角色：父会话 → parent，子会话 → 登记时的角色。 */
  role: BoardScopeRole;
  /** 调用者的显示名。 */
  name: string;
}

/**
 * 解析某会话该用哪块黑板。
 *
 * 没有登记映射的会话（普通主会话、未接线的旧路径）就是自己那块黑板 —— 行为
 * 与没有这一层时完全一致，不会因为缺一次登记就把黑板写丢。
 */
export function resolveBoardScope(sessionId: string): ResolvedBoardScope {
  const seen = new Set<string>();
  let current = sessionId;
  let scope = scopes.get(current);
  while (scope && !seen.has(current)) {
    seen.add(current);
    current = scope.root;
    const parent = scopes.get(current);
    if (!parent) break;
    scope = parent;
  }
  if (current === sessionId) return { board: sessionId, role: "parent", name: sessionId };
  return { board: current, role: scope?.role ?? "subagent", name: scope?.name ?? sessionId };
}

/** 测试钩子。 */
export function resetBoardScopesForTest(): void {
  scopes.clear();
}

export function boardScopeSizeForTest(): number {
  return scopes.size;
}
