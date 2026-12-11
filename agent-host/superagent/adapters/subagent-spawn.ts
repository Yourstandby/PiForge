/**
 * createSubagentSpawn：把 superagent 的 `spawn` 接缝套到 PiForge 的 `spawnSubagent` 上。
 *
 * 为什么要包一层而不是直接传 `spawnSubagent`：
 *   1. 它的签名要 `parentSessionId`，而 Host 里没有"全局主会话"——会话是随客户端连接来的，
 *      所以这里要一个惰性取值器，取不到就**明确失败**（而不是拿假 id 去派活）；
 *   2. 它返回的是 `SpawnSubagentResult`（含 agent view/messages），superagent 只要 `{ok,text,error}`；
 *   3. 它的错误是异常，superagent 要的是"报告失败"，两者不能混：异常会被 executor 记成 failed。
 */
export interface SubagentSpawnDeps {
  /** 真实的派活实现（生产包 `spawnSubagent`）。 */
  spawnSubagent: (input: { name: string; task: string; cwd: string; parentSessionId: string }) => Promise<{
    ok: boolean;
    text: string;
    error?: string;
  }>;
  /** 当前可用作父级的会话 id；会话还没来、或已关闭时返回 undefined。 */
  sessionId: () => string | undefined;
  /** 派活前做点事（例如登记 worktree）；抛错按准备失败处理。 */
  before?: (input: { name: string; cwd: string }) => void | Promise<void>;
  log?: (message: string) => void;
}

export function createSubagentSpawn(deps: SubagentSpawnDeps): (input: { name: string; task: string; cwd: string }) => Promise<{
  ok: boolean;
  text: string;
  error?: string;
}> {
  return async (input) => {
    const parentSessionId = deps.sessionId();
    if (!parentSessionId) {
      // 没有父会话就派不了活：明确失败，由 executor 记成 failed 并让人看见。
      return { ok: false, text: "", error: "没有可用的父会话（Host 尚未连接任何 session）" };
    }
    try {
      await deps.before?.({ name: input.name, cwd: input.cwd });
    } catch (error) {
      return { ok: false, text: "", error: `执行目录准备失败: ${String(error)}` };
    }
    try {
      const result = await deps.spawnSubagent({ ...input, parentSessionId });
      return { ok: result.ok, text: result.text, ...(result.error ? { error: result.error } : {}) };
    } catch (error) {
      deps.log?.(`派活失败（${input.name}）: ${String(error)}`);
      return { ok: false, text: "", error: String(error) };
    }
  };
}
