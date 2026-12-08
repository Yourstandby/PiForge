import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardError, CollabBoard } from "./collab-board.ts";

function withBoard(run: (board: CollabBoard) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "collab-lease-"));
  try {
    const board = new CollabBoard({ sessionId: "s1", file: join(dir, "b.jsonl") });
    try {
      run(board);
    } finally {
      board.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const A = { id: "a", name: "Coder", role: "subagent" as const };
const B = { id: "b", name: "QA", role: "subagent" as const };

function claim(board: CollabBoard, author: typeof A, files: string[], extra: Record<string, unknown> = {}) {
  return board.post({ author, kind: "claim", text: "claim", lease: { files }, ...extra });
}

test("claim 写入租约并记下自己的 seq", () => {
  withBoard((board) => {
    const entry = claim(board, A, ["lib/x.ts"]);
    assert.equal(entry.lease?.holderId, "a");
    assert.equal(entry.lease?.state, "held");
    assert.equal(entry.lease?.acquiredSeq, entry.seq);
    assert.ok((entry.lease?.expiresAt ?? 0) > Date.now());
  });
});

test("同一文件被别人占着时写不进去，且失败不烧 seq", () => {
  withBoard((board) => {
    const first = claim(board, A, ["lib/x.ts"]);
    const headBefore = board.head;
    assert.throws(
      () => claim(board, B, ["lib/x.ts"]),
      (error: unknown) => error instanceof BoardError && /lease conflict: lib\/x\.ts ← Coder/.test(error.message),
    );
    assert.equal(board.head, headBefore);
    assert.equal(first.seq, board.head);
  });
});

test("不同文件互不干扰；同持有人可重复认领", () => {
  withBoard((board) => {
    claim(board, A, ["lib/x.ts"]);
    claim(board, A, ["lib/x.ts", "lib/y.ts"]);
    claim(board, B, ["lib/z.ts"]);
    assert.equal(board.head, 3);
  });
});

test("release 记录释放占用，之后别人可认领", () => {
  withBoard((board) => {
    claim(board, A, ["lib/x.ts"]);
    claim(board, A, ["lib/x.ts"], { lease: { files: ["lib/x.ts"], state: "released" } });
    claim(board, B, ["lib/x.ts"]);
    assert.equal(board.head, 3);
  });
});

test("过期租约仍然拦人；带 steal 才能接手", () => {
  withBoard((board) => {
    claim(board, A, ["lib/x.ts"], { lease: { files: ["lib/x.ts"], ttl: 1 } });
    const stalled = board.read({ since: 0 }).entries[0]!.lease!;
    /* 把过期时间拨到过去：等价于「会话崩了半小时后有人来改」 */
    stalled.expiresAt = Date.now() - 1;
    assert.throws(
      () => claim(board, B, ["lib/x.ts"]),
      (error: unknown) => error instanceof BoardError && /已过期，可显式 steal/.test(error.message),
    );
    const taken = claim(board, B, ["lib/x.ts"], { steal: true });
    assert.equal(taken.lease?.steal, true);
    assert.equal(taken.lease?.holderId, "b");
  });
});

test("steal 对仍在占用中的文件无效（红线）", () => {
  withBoard((board) => {
    claim(board, A, ["lib/x.ts"]);
    assert.throws(
      () => claim(board, B, ["lib/x.ts"], { steal: true }),
      (error: unknown) => error instanceof BoardError && /steal rejected/.test(error.message),
    );
  });
});

test("租约只允许挂在 claim 上；路径必须相对且有界", () => {
  withBoard((board) => {
    assert.throws(() => board.post({ author: A, kind: "note", text: "x", lease: { files: ["a"] } }), BoardError);
    assert.throws(() => claim(board, A, []), BoardError);
    assert.throws(() => claim(board, A, ["../escape.ts"]), BoardError);
    assert.throws(() => claim(board, A, ["/abs/x.ts"]), BoardError);
    assert.equal(board.head, 0);
  });
});

test("holderId 由写入口定，不能被冒名", () => {
  withBoard((board) => {
    const entry = board.post({
      author: A,
      kind: "claim",
      text: "claim",
      lease: { files: ["lib/x.ts"], holderId: "b" },
    });
    assert.equal(entry.lease?.holderId, "a");
  });
});

test("租约跟着 JSONL 回放：Host 重启后锁还在", () => {
  const dir = mkdtempSync(join(tmpdir(), "collab-lease-replay-"));
  try {
    const file = join(dir, "b.jsonl");
    const first = new CollabBoard({ sessionId: "s1", file });
    claim(first, A, ["lib/x.ts"]);
    first.close();
    const replayed = new CollabBoard({ sessionId: "s1", file });
    try {
      const entry = replayed.read({ since: 0 }).entries[0];
      assert.equal(entry?.lease?.holderId, "a");
      assert.deepEqual(entry?.lease?.files, ["lib/x.ts"]);
      assert.throws(() => claim(replayed, B, ["lib/x.ts"]), BoardError);
    } finally {
      replayed.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
