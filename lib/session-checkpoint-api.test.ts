/**
 * 撤回后的快照匹配：精确 leafId 对不上时（会话树里 user 消息前多插了 system
 * entry），要沿祖先链兜底，否则「回滚文件」按钮永远不出现。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { fetchCheckpointForLeaf } from "./session-checkpoint-api.ts";

function stubFetch(body: unknown) {
  (globalThis as { fetch: typeof fetch }).fetch = (async () =>
    ({ ok: true, json: async () => body })) as unknown as typeof fetch;
}

const ck = (id: string, leafId: string, kind: "turn" | "pre-restore" = "turn") => ({
  id,
  leafId,
  createdAt: 1,
  dirtyFiles: 0,
  kind,
});

test("服务端精确命中时直接用，不再看祖先", async () => {
  stubFetch({ forLeaf: ck("c-exact", "L2"), checkpoints: [ck("c-old", "L1")] });
  const got = await fetchCheckpointForLeaf("s1", "L2", ["L2", "L1"]);
  assert.equal(got?.id, "c-exact");
});

test("精确没命中：沿祖先链找最近的 turn 快照，跳过 pre-restore", async () => {
  stubFetch({
    forLeaf: null,
    checkpoints: [
      ck("c-anc", "L1"),
      ck("c-pre", "L1", "pre-restore"),
      ck("c-far", "L0"),
    ],
  });
  const got = await fetchCheckpointForLeaf("s1", "L2", ["L2", "L1", "L0"]);
  assert.equal(got?.id, "c-anc");
});

test("命中优先最近的祖先，不是最新的快照", async () => {
  stubFetch({
    forLeaf: null,
    checkpoints: [ck("c-near", "L1", "pre-restore"), ck("c-near-turn", "L1"), ck("c-near2", "L1"), ck("c-far", "L0")],
  });
  const got = await fetchCheckpointForLeaf("s1", "L2", ["L2", "L1", "L0"]);
  assert.equal(got?.id, "c-near2", "同一 leaf 取最新的一张 turn 快照");
});

test("祖先链上也没有就返回 null", async () => {
  stubFetch({ forLeaf: null, checkpoints: [ck("c-far", "L9")] });
  const got = await fetchCheckpointForLeaf("s1", "L2", ["L2", "L1"]);
  assert.equal(got, null);
});
