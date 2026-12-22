import test from "node:test";
import assert from "node:assert/strict";
import { findCheckpointForLeaf, type CheckpointStore } from "./session-checkpoints.ts";

test("按祖先链找 turn 快照，跳过 pre-restore", () => {
  const store: CheckpointStore = {
    sessionId: "s",
    cwd: "/x",
    entries: [
      { id: "ck-1", leafId: "leaf-a", commit: "c1", createdAt: 1, dirtyFiles: 0, kind: "turn" },
      {
        id: "ck-2",
        leafId: "leaf-b",
        commit: "c2",
        createdAt: 2,
        dirtyFiles: 0,
        kind: "pre-restore",
        forCheckpoint: "c1",
      },
    ],
  };
  assert.equal(findCheckpointForLeaf(store, "leaf-x", ["leaf-x", "leaf-b", "leaf-a"])?.id, "ck-1");
  assert.equal(findCheckpointForLeaf(store, "leaf-x", ["leaf-x", "leaf-b"]), null);
});
