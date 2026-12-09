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
