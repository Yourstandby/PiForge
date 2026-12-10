/**
 * SuperagentRuntime：组合根（对应上游 app/runtime.ts），这里不放任何域规则。
 *
 * 启动顺序是有讲究的，换一下就会出"派了两次"或"复活已结束的工单"：
 *   1. 开库（进程级只有一个写者，靠文件锁在上层保证）；
 *   2. 建 executor/effects/engine，把 launch 接到队列上；
 *   3. **恢复中断的 Assignment**：库里 running 的，先让域决定"重启还是补投递"；
 *   4. 起 pass，最后才 drain 一次——此时新产生的 launch 行才被执行。
 *
 * 关闭：停 pass → 关库。队列里没跑的行留着，下次启动接着跑（这是 durable 的意义）。
 */
import { join } from "node:path";
import {
  Engine,
  latestAssignment,
  type Assessor,
  type DomainEvent,
  type OutboundMessage,
  type Outbox,
  type Policy,
  type SourceScope,
  type Trigger,
} from "../../packages/superagent-core/src/core/index.ts";
import { Effects } from "./effects.ts";
import { Passes } from "./passes.ts";
import { overview, type Overview } from "./views.ts";
import { PiForgeExecutor, type PiForgeExecutorOptions } from "./adapters/pi-executor.ts";
import { SuperagentStore } from "./store.ts";
import { EffectOutbox, type SendResult } from "./outbox.ts";

/** Source 只需要这一个方法：拉一轮，给 Trigger。读位置记在 Source 自己里。 */
export interface SourceLike {
  poll(): Promise<{ triggers: Trigger[] }>;
}

export interface SuperagentRuntimeOptions {
  /** 状态目录；库是 `<stateDir>/superagent.sqlite`。 */
  stateDir: string;
  /** 执行根目录，默认 `<stateDir>/work`。 */
  root?: string;
  policy: () => Policy;
  scope: SourceScope;
  assessor: Assessor;
  /** 直接给一个 Outbox，或者只给 `send`（运行时替你造一个带幂等与保序的 EffectOutbox）。 */
  outbox?: Outbox;
  send?: (message: OutboundMessage) => Promise<SendResult>;
  /** 清理周期（毫秒）；默认 24 小时，传 0 关闭。 */
  maintenanceIntervalMs?: number;
  /** 旧记录保留天数，默认 30。 */
  retentionDays?: number;
  spawn: PiForgeExecutorOptions["spawn"];
  /** Source 列表：每轮 pass 先拉一遍，把 Trigger 送进域（只读，回写走 Outbox）。 */
  sources?: SourceLike[];
  stopWorker?: PiForgeExecutorOptions["stop"];
  concurrency?: number;
  intervalMs?: number;
  clock?: () => string;
  emit?: (event: DomainEvent) => void;
  log?: (message: string) => void;
}

export class SuperagentRuntime {
  readonly store: SuperagentStore;
  readonly effects: Effects;
  readonly executor: PiForgeExecutor;
  readonly engine: Engine;
  readonly passes: Passes;
  readonly outbox: Outbox;
  private maintenance: ReturnType<typeof setInterval> | undefined;
  /** 暂停只挡住派工/Eval/投递/回写；Source 继续记录事件（docs/003）。 */
  private pausedFlag = false;
  private readonly options: SuperagentRuntimeOptions;
  private started = false;

  constructor(options: SuperagentRuntimeOptions) {
    this.options = options;
    this.store = new SuperagentStore(join(options.stateDir, "superagent.sqlite"));
    this.effects = new Effects(this.store);
    this.outbox = options.outbox ?? new EffectOutbox(this.store, this.effects, {
      send: options.send ?? (async () => "gone" as const),
      log: options.log,
    });
    this.executor = new PiForgeExecutor(() => this.engine, {
      root: options.root ?? join(options.stateDir, "work"),
      spawn: options.spawn,
      stop: options.stopWorker,
      concurrency: options.concurrency,
      effects: this.effects,
      readTicket: (id) => this.store.tickets.get(id),
      log: options.log,
    });
    this.engine = new Engine({
      repo: this.store,
      policy: options.policy,
      scope: options.scope,
      assessor: options.assessor,
      executor: this.executor,
      outbox: this.outbox,
      prepareTicket: (ticket, outcome) => this.executor.prepare(ticket, outcome),
      ...(options.clock ? { now: options.clock } : {}),
      ...(options.emit ? { emit: options.emit } : {}),
    });
    // handler 注册没有副作用，构造时就接上：这样哪怕有人忘了 start，tick 也能派工。
    this.executor.connect();
    this.passes = new Passes(this.engine, this.effects, {
      paused: () => this.pausedFlag,
      onTick: options.sources?.length ? () => this.pollSources(options.sources!) : undefined,
      intervalMs: options.intervalMs,
      onError: (error) => options.log?.(`pass 失败: ${String(error)}`),
    });
  }

  /** 恢复 + 起 pass + 跑一轮。重复调用无副作用。 */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.executor.connect();
    this.resumeInterrupted();
    this.passes.start();
    this.startMaintenance();
    await this.effects.drain();
  }

  /** 停 pass 并关库；队列里没跑完的行保留，下次启动继续。 */
  async stop(): Promise<void> {
    this.passes.stop();
    if (this.maintenance) clearInterval(this.maintenance);
    this.maintenance = undefined;
    this.started = false;
    this.store.close();
  }

  /** 一轮把每个 Source 拉一遍；单条坏数据由 Source 自己计 skipped，不打断其他 Source。 */
  private async pollSources(sources: SourceLike[]): Promise<void> {
    for (const source of sources) {
      try {
        const { triggers } = await source.poll();
        for (const trigger of triggers) this.engine.receive(trigger);
      } catch (error) {
        this.options.log?.(`Source 拉取失败: ${String(error)}`);
      }
    }
  }

  /** 当前是否暂停。 */
  isPaused(): boolean {
    return this.pausedFlag;
  }

  /** 暂停/恢复。不中断正在跑的 turn（与上游一致）；返回设置后的值。 */
  setPaused(paused: boolean): boolean {
    this.pausedFlag = paused;
    return this.pausedFlag;
  }

  /** 面板数据：人等什么、在干什么、本来会接什么、哪句话没发出去。 */
  overview(): Overview {
    return overview(this.store, this.effects);
  }

  /** 卡住的副作用（连续失败 ≥3 次）：面板与告警只看这一个快照。 */
  health(): { struggling: ReturnType<Effects["struggling"]>; pending: boolean } {
    return { struggling: this.effects.struggling(), pending: this.effects.pending() };
  }

  /** 每天自动清一次旧记录；宿主也可以手动 `prune()`。 */
  private startMaintenance(): void {
    const interval = this.options.maintenanceIntervalMs ?? 24 * 60 * 60_000;
    if (!interval || this.maintenance) return;
    this.maintenance = setInterval(() => {
      try {
        this.prune({ days: this.options.retentionDays ?? 30 });
      } catch (error) {
        this.options.log?.(`清理失败: ${String(error)}`);
      }
    }, interval);
    this.maintenance.unref?.();
  }

  /** 清理旧记录（默认保留 30 天）。宿主每天调一次即可；不调，库会一直涨。 */
  prune(options: { days?: number; now?: () => string } = {}): ReturnType<SuperagentStore["prune"]> {
    return this.store.prune(options);
  }

  /**
   * 库里还标着 running 的 Assignment，说明上个进程死在半路。
   * 交给域判断：报告已是 waiting/ready/blocked/failed 的就补投递，否则带恢复说明重启
   * （见 core/assignments.ts 的 `interrupted`）。这里只负责把事实报到域里，不做决定。
   */
  private resumeInterrupted(): void {
    for (const ticket of this.store.tickets.open()) {
      const assignment = latestAssignment(ticket);
      if (assignment?.state !== "running") continue;
      try {
        this.engine.assignmentInterrupted(ticket.id, assignment.id);
      } catch (error) {
        this.options.log?.(`恢复 ${ticket.id} 失败: ${String(error)}`);
      }
    }
  }
}
