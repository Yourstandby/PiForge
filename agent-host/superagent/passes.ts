/**
 * Passes：把"世界推着动"的那一半接起来（对应上游 app/passes.ts）。
 *
 * 一次 pass 做两件事，顺序不能反：
 *   1. 跑掉期的 effect（派工、投递、回写都在这条队列里）；
 *   2. `engine.evaluateDue()`：把到期/超时的 Eval 推进一格。
 *
 * 为什么 pass 不等 effect 跑完才 evaluateDue：一个 worker 可能跑十分钟，
 * 等它会让整台机器停摆。Effects 自己有并发与重入保护，evaluateDue 只看域状态、天然幂等。
 */
import type { Engine } from "../../packages/superagent-core/src/core/index.ts";
import type { Effects } from "./effects.ts";

export interface PassesOptions {
  /** 间隔毫秒，默认 2000（与上游一致）。 */
  intervalMs?: number;
  /** pass 里抛出来的错误去哪；默认打到 stderr，绝不静默吞掉。 */
  onError?: (error: unknown) => void;
  /** 是否自己开定时器；测试里传 false，手动调 `tick()`。 */
  autoStart?: boolean;
  /** 每轮 drain 之前先做的事：拉 Source、把 Trigger 送进域。失败要自己吞掉并记健康项。 */
  onTick?: () => Promise<void>;
  /**
   * 是否暂停（docs/003「Pause processing」）：暂停时**仍然拉 Source、仍然记 Trigger**，
   * 但不再派工、不投递、不回写、不推进 Eval。这样恢复后不会丢事件，也不会把活干一半。
   */
  paused?: () => boolean;
}

export class Passes {
  private readonly engine: Engine;
  private readonly effects: Effects;
  private readonly options: PassesOptions;
  private timer: ReturnType<typeof setInterval> | undefined;
  /** stop() 之后拒绝再 tick：关掉的运行时不该还能推事情。 */
  private closed = false;

  constructor(engine: Engine, effects: Effects, options: PassesOptions = {}) {
    this.engine = engine;
    this.effects = effects;
    this.options = options;
  }

  /** 起定时器；重复调用无副作用。 */
  start(): void {
    this.closed = false;
    if (this.timer || this.options.autoStart === false) return;
    this.timer = setInterval(() => { void this.tick().catch((error) => this.fail(error)); }, this.options.intervalMs ?? 2_000);
    this.timer.unref?.();
  }

  stop(): void {
    this.closed = true;
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 一次 pass。测试直接 await 它，就不用跟定时器打交道。 */
  async tick(): Promise<void> {
    if (this.closed) throw new Error("passes 已停止");
    if (this.options.onTick) {
      try {
        await this.options.onTick();
      } catch (error) {
        this.fail(error);
      }
    }
    if (this.options.paused?.()) return; // 暂停：事件已记下，其余一律不动
    await this.effects.drain();
    try {
      this.engine.evaluateDue();
    } catch (error) {
      this.fail(error);
    }
  }

  private fail(error: unknown): void {
    if (this.options.onError) this.options.onError(error);
    else console.error("[superagent] pass 失败:", error);
  }
}
