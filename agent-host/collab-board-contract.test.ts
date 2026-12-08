import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardError, CollabBoard } from "./collab-board.ts";

const author = { id: "main", name: "Director", role: "parent" as const };

function withBoard(run: (board: CollabBoard) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "collab-contract-"));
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

test("两个席位抢同一个文件：派活当场被拒，且不烧 seq", () => {
  withBoard((board) => {
    assert.throws(
      () =>
        board.post({
          author,
          kind: "task",
          text: "派活",
          assign: [
            { seat: "Coder", task: "改 model", files: ["lib/collab/model.ts"] },
            { seat: "UI", task: "改样式", files: ["./lib/collab/model.ts"] },
          ],
        }),
      (error: unknown) =>
        error instanceof BoardError &&
        /assign contract violation/.test(error.message) &&
        /lib\/collab\/model\.ts 被 Coder 与 UI 同时认领/.test(error.message),
    );
    assert.equal(board.head, 0);
  });
});

test("文件不相交的正常派活照常写入", () => {
  withBoard((board) => {
    const entry = board.post({
      author,
      kind: "task",
      text: "派活",
      assign: [
        { seat: "Coder", task: "改逻辑", files: ["lib/collab/model.ts"] },
        { seat: "UI", task: "改样式", files: ["components/collab/card.tsx"] },
      ],
    });
    assert.equal(entry.assign?.length, 2);
  });
});

test("绝对路径/跳出仓库/目录声明在写入口就被拒", () => {
  withBoard((board) => {
    for (const files of [["/abs/x.ts"], ["../x.ts"], ["lib/collab/"]]) {
      assert.throws(
        () => board.post({ author, kind: "task", text: "派活", assign: [{ seat: "Coder", task: "改", files }] }),
        BoardError,
      );
    }
    assert.equal(board.head, 0);
  });
});

test("回放不做契约校验：历史记录里已有的重叠不能把整块黑板读坏", () => {
  const dir = mkdtempSync(join(tmpdir(), "collab-contract-replay-"));
  try {
    const file = join(dir, "b.jsonl");
    const first = new CollabBoard({ sessionId: "s1", file });
    first.post({
      author,
      kind: "task",
      text: "只有一个席位，合法",
      assign: [{ seat: "Coder", task: "改", files: ["lib/x.ts"] }],
    });
    first.close();
    const replayed = new CollabBoard({ sessionId: "s1", file });
    try {
      assert.equal(replayed.read({ since: 0 }).entries.length, 1);
    } finally {
      replayed.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
