import test from "node:test";
import assert from "node:assert/strict";

/**
 * 实时数据源的两条护栏。
 *
 * 它们都是「界面停了但没人报错」那类故障：
 *   1. SSE 只在 Host 推的时候给帧 —— 订阅那刻不补，页面刚打开就是空/旧快照；
 *   2. EventSource 在非 2xx 之后会进入 CLOSED 且**不再自动重连**，而旧实现里
 *      source 仍非 null，open() 的早退让这条流到刷新前都是死的。
 */

interface FakeSource {
  url: string;
  closed: boolean;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onerror: (() => void) | null;
}

const sources: FakeSource[] = [];

class FakeEventSource implements FakeSource {
  static CLOSED = 2;
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  url: string;
  constructor(url: string) {
    this.url = url;
    sources.push(this);
  }
  close() {
    this.closed = true;
  }
}

const globalAny = globalThis as unknown as Record<string, unknown>;
globalAny.window = {};
globalAny.EventSource = FakeEventSource;

const { createLiveFeed } = await import("./live-store.ts");

function reset() {
  sources.length = 0;
}

test("订阅时先补一帧快照，不等 Host 推", async () => {
  reset();
  const feed = createLiveFeed<number[]>("/events", () => null, async () => [1, 2, 3]);
  const unsubscribe = feed.subscribe(() => undefined);
  assert.equal(feed.getSnapshot(), null, "首次挂载不该阻塞渲染");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(feed.getSnapshot(), [1, 2, 3], "没有推送时也要拿到快照端点那一帧");
  unsubscribe();
});

test("补帧只覆盖它有把握的字段：activity 不被空数组抹掉", async () => {
  reset();
  const feed = createLiveFeed<{ sessions: string[]; activity: number[] }>(
    "/events",
    (value) => value as { sessions: string[]; activity: number[] },
    async () => ({ sessions: ["late"], activity: [] }),
    (previous, next) => ({
      sessions: next.sessions,
      activity: next.activity.length > 0 ? next.activity : (previous?.activity ?? []),
    }),
  );
  feed.subscribe(() => undefined);
  /* 推送先到：这一帧带着用量明细。 */
  sources[0]!.onmessage?.({ data: JSON.stringify({ sessions: ["a"], activity: [1, 2] }) });
  assert.deepEqual(feed.getSnapshot(), { sessions: ["a"], activity: [1, 2] });

  /* 补帧只知道自己有把握的那部分：sessions 更新，activity 保留。 */
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(feed.getSnapshot(), { sessions: ["late"], activity: [1, 2] });
});

test("EventSource 进 CLOSED 之后必须自己重连，而不是永久沉默", async () => {
  reset();
  let served = 0;
  const feed = createLiveFeed<number[]>("/events", () => null, async () => {
    served += 1;
    return [served];
  });
  feed.subscribe(() => undefined);
  assert.equal(sources.length, 1);
  const first = sources[0]!;

  /* 非 2xx / 服务端关流：浏览器不再重试，只剩 onerror 可用来救。 */
  first.onerror?.();
  assert.equal(first.closed, true, "死掉的连接要关掉，否则 source 永远非 null");

  await new Promise((resolve) => setTimeout(resolve, 1_200));
  assert.equal(sources.length, 2, "退避后必须重新开一条，而不是到刷新前都不动");
  const second = sources[1]!;
  assert.notEqual(second, first);
  second.onopen?.();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(feed.getSnapshot(), [2], "重连成功要再补一帧，把断流期间漏掉的补上");
});

test("推送帧是权威整帧：空 activity 必须清空，不能保留上一帧", async () => {
  sources.length = 0;
  let releaseSnapshot: (value: unknown) => void = () => undefined;
  const snapshotPromise = new Promise<unknown>((resolve) => {
    releaseSnapshot = resolve;
  });
  const agents = createLiveFeed<{ sessions: string[]; activity: number[]; usage: number[] }>(
    "/api/agents/events",
    (value) => {
      const data = value as {
        type?: string;
        sessions?: string[];
        activity?: number[];
        usage?: number[];
      } | null;
      if (data?.type !== "agents" || !Array.isArray(data.sessions)) return null;
      return {
        sessions: data.sessions,
        activity: Array.isArray(data.activity) ? data.activity : [],
        usage: Array.isArray(data.usage) ? data.usage : [],
      };
    },
    () =>
      snapshotPromise.then(
        (value) => value as { sessions: string[]; activity: number[]; usage: number[] } | null,
      ),
    /* 推送：activity 权威，usage 空着只是这帧没带（订阅首帧与心跳都带 usage: []）。 */
    (previous, next) => ({
      sessions: next.sessions,
      activity: next.activity,
      usage: next.usage.length > 0 ? next.usage : (previous?.usage ?? []),
    }),
    /* 补帧：快照端点只给 sessions，activity/usage 空着都是"没给"。 */
    (previous, next) => ({
      sessions: next.sessions,
      activity: next.activity.length > 0 ? next.activity : (previous?.activity ?? []),
      usage: next.usage.length > 0 ? next.usage : (previous?.usage ?? []),
    }),
  );
  agents.subscribe(() => undefined);
  const source = sources[0]!;

  /* Host 推了一轮在跑，并带上用量。 */
  source.onmessage?.({
    data: JSON.stringify({ type: "agents", sessions: ["s1"], activity: [7], usage: [1] }),
  });
  assert.deepEqual(agents.getSnapshot()?.activity, [7]);

  /* 补帧（快照端点只给 sessions）不该把已经收到的 activity 抹空。 */
  releaseSnapshot({ type: "agents", sessions: ["s1"], activity: [], usage: [] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(agents.getSnapshot()?.activity, [7], "补帧的空字段要保留上一帧");

  /* 推送空 activity = 真的没人跑了：必须清空，否则界面永远显示「1 个在跑」。 */
  source.onmessage?.({
    data: JSON.stringify({ type: "agents", sessions: ["s1"], activity: [], usage: [] }),
  });
  assert.deepEqual(agents.getSnapshot()?.activity, [], "推送的 activity 必须整帧替换");
  assert.deepEqual(
    agents.getSnapshot()?.usage,
    [1],
    "推送里 usage 空着只表示这帧没带：计费是累计账，清掉就等于计费条变空",
  );
});

test("agents 帧的 pools：缺省空对象，推送/补帧的空 pools 都保留上一帧", async () => {
  const { parseAgentsFrame, mergeAgentsPush, mergeAgentsLoad } = await import("./live-store.ts");
  const pool = { cap: 400_000, spent: 100_000, reserved: 0, remaining: 300_000 };
  const parsed = parseAgentsFrame({ type: "agents", sessions: ["s1"], usage: [], pools: { s1: pool } });
  assert.deepEqual(parsed?.pools, { s1: pool });
  assert.deepEqual(parseAgentsFrame({ type: "agents", sessions: ["s1"] })?.pools, {});
  assert.equal(parseAgentsFrame({ type: "nope", sessions: [] }), null);

  const prev = { sessions: ["s1"], activity: [], usage: [], pools: { s1: pool } };
  const empty = { sessions: ["s1"], activity: [], usage: [], pools: {} };
  assert.deepEqual(mergeAgentsPush(prev, empty).pools, { s1: pool }, "空 pools 不许抹掉上一帧");
  assert.deepEqual(mergeAgentsLoad(prev, empty).pools, { s1: pool }, "补帧同口径");
  const fresh = { cap: 500_000, spent: 10_000, reserved: 0, remaining: 490_000 };
  const next = { sessions: ["s1"], activity: [], usage: [], pools: { s1: fresh } };
  assert.deepEqual(mergeAgentsPush(prev, next).pools, { s1: fresh });
});

test("subagents 帧解析成 {agents, pools}", async () => {
  const { subagentsSnapshotOf } = await import("./live-store.ts");
  const pool = { cap: 400_000, spent: 1, reserved: 2, remaining: 399_997 };
  assert.deepEqual(subagentsSnapshotOf({ agents: [], pools: { s1: pool } }), { agents: [], pools: { s1: pool } });
  assert.deepEqual(subagentsSnapshotOf({ agents: [] }), { agents: [], pools: {} });
  assert.equal(subagentsSnapshotOf({ agents: "nope" }), null);
});
