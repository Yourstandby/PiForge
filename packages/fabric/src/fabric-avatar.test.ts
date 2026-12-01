import test from "node:test";
import assert from "node:assert/strict";
import {
  AVATAR_COLS,
  AVATAR_ROWS,
  avatarEquals,
  avatarForNodeId,
  shortNodeId,
} from "../../../contract/fabric-avatar.ts";

test("同一 nodeId 永远画出同一张脸，不同 nodeId 画不同的脸", () => {
  const a = avatarForNodeId("0123456789abcdef");
  const same = avatarForNodeId("0123456789abcdef");
  const other = avatarForNodeId("fedcba9876543210");
  assert.deepEqual(a, same);
  assert.equal(avatarEquals(a, other), false);
  assert.equal(avatarEquals(a, same), true);
});

test("图形左右对称，格数固定 25", () => {
  const avatar = avatarForNodeId("deadbeefdeadbeef");
  assert.equal(avatar.cells.length, AVATAR_COLS * AVATAR_ROWS);
  for (let row = 0; row < AVATAR_ROWS; row += 1) {
    for (let col = 0; col < AVATAR_COLS; col += 1) {
      assert.equal(
        avatar.cells[row * AVATAR_COLS + col],
        avatar.cells[row * AVATAR_COLS + (AVATAR_COLS - 1 - col)],
      );
    }
  }
});

test("色相落在 0–359，短 ID 取前 4 位，脏输入不炸", () => {
  for (const id of ["0123456789abcdef", "zzzz", "", "ABCDEF"]) {
    const avatar = avatarForNodeId(id);
    assert.ok(avatar.hue >= 0 && avatar.hue < 360);
    assert.equal(avatar.shortId, shortNodeId(id));
  }
});

test("抽 200 个 nodeId 不撞脸（图 + 色相一起比）", () => {
  const seen = new Map<string, string>();
  for (let index = 0; index < 200; index += 1) {
    const nodeId = index.toString(16).padStart(16, "0");
    const avatar = avatarForNodeId(nodeId);
    const key = `${avatar.hue}:${avatar.cells.map((cell) => (cell ? "1" : "0")).join("")}`;
    const clash = seen.get(key);
    assert.equal(clash, undefined, `${nodeId} 与 ${clash} 撞脸`);
    seen.set(key, nodeId);
  }
});
