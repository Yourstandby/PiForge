/**
 * createTextComplete：把"一次文本补全"接到宿主上，给研判层用。
 *
 * 为什么不用 PiForge 现有的 aux 分类器通道：那条通道只支持 bool/choice/score，
 * 而研判要回 `title` / `scope` 这类自由文本。所以走一次短会话（spawn），拿回文本。
 *
 * 纪律：
 *   - 超时必抛（研判超时是 unavailable，不是"忽略"）；
 *   - 不在这里重试：重试属于 Eval 的截止时间与 requeue，一处管一件事；
 *   - spawn 由宿主注入，测试用假的，生产包 `spawnSubagent`。
 */
export interface TextCompleteDeps {
  /** 起一次短会话并拿回最终文本；抛错会被上层记成 unavailable。 */
  run: (input: { prompt: string; signal?: AbortSignal }) => Promise<string>;
  /** 毫秒；默认 90 秒（研判不该比一个 Eval 的截止时间还长）。 */
  timeoutMs?: number;
  log?: (message: string) => void;
}

export function createTextComplete(deps: TextCompleteDeps): (prompt: string) => Promise<string> {
  const timeoutMs = deps.timeoutMs ?? 90_000;
  return async (prompt: string): Promise<string> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const text = await Promise.race([
        deps.run({ prompt, signal: controller.signal }),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener("abort", () => reject(new Error(`研判超时（${timeoutMs}ms）`)), { once: true });
        }),
      ]);
      if (!text?.trim()) throw new Error("模型返回空文本");
      return text;
    } finally {
      clearTimeout(timer);
    }
  };
}
