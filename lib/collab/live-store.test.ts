import assert from "node:assert/strict";
import test from "node:test";
import type { BoardEntry } from "@contract/domains/board";
import { createLiveFeed } from "./live-store.ts";
import { clearBoardCache, readBoardCache, writeBoardCache } from "./board-cache.ts";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  closed = false;
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
  }
  emit(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

function withFakeEventSource(run: () => void) {
  const scope = globalThis as { EventSource?: unknown; window?: unknown };
  const originalEventSource = scope.EventSource;
  const originalWindow = scope.window;
  scope.EventSource = FakeEventSource;
  scope.window = globalThis;
  FakeEventSource.instances = [];
  try {
    run();
  } finally {
    scope.EventSource = originalEventSource;
    scope.window = originalWindow;
  }
}

test("同一 URL 只开一条连接：多个订阅者共享", () => {
  withFakeEventSource(() => {
    const feed = createLiveFeed<{ n: number }>("/api/x/events", (value) => value as { n: number });
    const offA = feed.subscribe(() => undefined);
    const offB = feed.subscribe(() => undefined);
    assert.equal(FakeEventSource.instances.length, 1);
    offA();
    offB();
  });
});

test("快照在模块里留存：新订阅者同步就能拿到上一帧", () => {
  withFakeEventSource(() => {
    const feed = createLiveFeed<{ n: number }>("/api/y/events", (value) => value as { n: number });
    const off = feed.subscribe(() => undefined);
    FakeEventSource.instances[0]!.emit({ n: 7 });
    assert.deepEqual(feed.getSnapshot(), { n: 7 });
    off();
    // 重新挂载（第二个订阅者）同步读到 7，不需要等握手。
    const offAgain = feed.subscribe(() => undefined);
    assert.deepEqual(feed.getSnapshot(), { n: 7 });
    offAgain();
  });
});

test("坏帧被忽略，不覆盖已有快照", () => {
  withFakeEventSource(() => {
    const feed = createLiveFeed<{ n: number }>("/api/z/events", (value) => value as { n: number });
    const off = feed.subscribe(() => undefined);
    FakeEventSource.instances[0]!.emit({ n: 1 });
    FakeEventSource.instances[0]!.onmessage?.({ data: "{not json" });
    assert.deepEqual(feed.getSnapshot(), { n: 1 });
    off();
  });
});

const entry = (seq: number): BoardEntry => ({
  seq,
  at: 1_700_000_000_000 + seq,
  author: { id: "you", name: "You", role: "user" },
  kind: "note",
  text: "row " + seq,
});

test("黑板缓存：切回面板时同步拿到上一页与游标", () => {
  clearBoardCache();
  writeBoardCache("s1", [entry(1), entry(2)], 2);
  const cached = readBoardCache("s1");
  assert.equal(cached?.head, 2);
  assert.deepEqual(cached?.entries.map((row) => row.seq), [1, 2]);
  assert.equal(readBoardCache("s2"), null);
});

test("黑板缓存最多留 400 条（只保留尾部）", () => {
  clearBoardCache();
  const rows = Array.from({ length: 450 }, (_, index) => entry(index + 1));
  writeBoardCache("s1", rows, 450);
  const cached = readBoardCache("s1");
  assert.equal(cached?.entries.length, 400);
  assert.equal(cached?.entries[0]?.seq, 51);
});
