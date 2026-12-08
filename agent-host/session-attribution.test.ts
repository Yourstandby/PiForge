/**
 * 归属判定的优先级与边界。
 *
 * 这四档错一个地方就会让人不再信任标签，所以每个优先级都单独钉一条：
 *   - 自己写过就是自己的，哪怕别人也认领（但标记成冲突）；
 *   - 别人认领优先于"旧改动"（别人确实动过它）；
 *   - 会话开始前就脏的，不能被算进"未归属"，否则红色常亮；
 *   - 基线之后出现、没人认领的，就是未归属（人手动改 / 脚本 / formatter）。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  attributeChanges,
  normalizeRelative,
  renderAttributionNote,
  summarizeAttribution,
  toRepoRelative,
} from "./session-attribution.ts";

test("四档各自命中", () => {
  const result = attributeChanges({
    changed: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"],
    written: ["src/a.ts"],
    previous: ["src/c.ts"],
    others: [{ name: "UI-2", kind: "seat", claimed: ["src/b.ts"] }],
  });
  assert.deepEqual(
    result.map((entry) => [entry.path, entry.bucket]),
    [
      ["src/a.ts", "mine"],
      ["src/b.ts", "other"],
      ["src/c.ts", "previous"],
      ["src/d.ts", "unclaimed"],
    ],
  );
});

test("自己写过压过别人的认领，同时标记冲突", () => {
  const [entry] = attributeChanges({
    changed: ["src/a.ts"],
    written: ["src/a.ts"],
    previous: ["src/a.ts"],
    others: [{ name: "QA", kind: "seat", claimed: ["./src/a.ts"] }],
  });
  assert.equal(entry.bucket, "mine");
  assert.equal(entry.evidenced, true);
  assert.equal(entry.contested, true);
  assert.deepEqual(entry.owners, ["QA"]);
});

test("别人的认领压过旧改动", () => {
  const [entry] = attributeChanges({
    changed: ["src/a.ts"],
    previous: ["src/a.ts"],
    others: [{ name: "Coder", kind: "session", claimed: ["src/a.ts"] }],
  });
  assert.equal(entry.bucket, "other");
  assert.equal(entry.contested, false);
});

test("多个账户认领同一文件时名字排好序", () => {
  const [entry] = attributeChanges({
    changed: ["src/a.ts"],
    others: [
      { name: "QA", kind: "seat", claimed: ["src/a.ts"] },
      { name: "Coder", kind: "seat", claimed: ["src/a.ts"] },
      { name: "QA", kind: "seat", claimed: ["src/a.ts"] },
    ],
  });
  assert.deepEqual(entry.owners, ["Coder", "QA"]);
});

test("工作区没变的文件即使写过也不出现在结果里", () => {
  const result = attributeChanges({ changed: [], written: ["src/a.ts"] });
  assert.deepEqual(result, []);
});

test("重复路径只出现一次，反斜杠与 ./ 前缀归一", () => {
  const result = attributeChanges({
    changed: ["src\\a.ts", "./src/a.ts", "src/a.ts"],
    written: ["./src/a.ts"],
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].path, "src/a.ts");
  assert.equal(result[0].bucket, "mine");
});

test("大小写敏感默认关闭，打开后 Windows 路径能对上", () => {
  const strict = attributeChanges({ changed: ["Src/A.ts"], written: ["src/a.ts"] });
  assert.equal(strict[0].bucket, "unclaimed");
  const relaxed = attributeChanges({ changed: ["Src/A.ts"], written: ["src/a.ts"], caseInsensitive: true });
  assert.equal(relaxed[0].bucket, "mine");
});

test("normalizeRelative 不动绝对路径的根", () => {
  assert.equal(normalizeRelative("/a/b/"), "/a/b");
  assert.equal(normalizeRelative(".\\a\\b"), "a/b");
});

test("toRepoRelative 只在仓库内返回相对路径", () => {
  assert.equal(toRepoRelative("/repo", "/repo/src/a.ts"), "src/a.ts");
  assert.equal(toRepoRelative("/repo/", "/repo/src/a.ts"), "src/a.ts");
  assert.equal(toRepoRelative("/repo", "/repo"), null);
  assert.equal(toRepoRelative("/repo", "/other/src/a.ts"), null);
  assert.equal(toRepoRelative("/repo", "/repository/src/a.ts"), null);
  assert.equal(toRepoRelative("C:\\work\\repo", "c:\\work\\repo\\src\\a.ts", { caseInsensitive: true }), "src/a.ts");
});

test("summary 按涉及文件数排序并收集冲突", () => {
  const paths = attributeChanges({
    changed: ["a.ts", "b.ts", "c.ts", "d.ts"],
    written: ["a.ts", "d.ts"],
    others: [
      { name: "QA", kind: "seat", claimed: ["b.ts", "c.ts"] },
      { name: "UI-2", kind: "seat", claimed: ["d.ts"] },
    ],
  });
  const summary = summarizeAttribution(paths);
  assert.deepEqual(summary.counts, { mine: 2, other: 2, previous: 0, unclaimed: 0 });
  assert.equal(summary.total, 4);
  assert.deepEqual(summary.accounts, [
    { name: "QA", files: 2 },
    { name: "UI-2", files: 1 },
  ]);
  assert.deepEqual(summary.contested, ["d.ts"]);
});

test("只有自己的改动时不生成给模型的提示", () => {
  const summary = summarizeAttribution(attributeChanges({ changed: ["a.ts"], written: ["a.ts"] }));
  assert.equal(renderAttributionNote(summary), null);
});

test("干净工作区不生成提示", () => {
  assert.equal(renderAttributionNote(summarizeAttribution([])), null);
});

test("提示里带账户名、冲突名单，并按上限截断", () => {
  const summary = summarizeAttribution(
    attributeChanges({
      changed: ["a.ts", "b.ts", "c.ts", "d.ts"],
      written: ["a.ts"],
      others: [
        { name: "A", kind: "seat", claimed: ["a.ts"] },
        { name: "B", kind: "seat", claimed: ["b.ts"] },
        { name: "C", kind: "seat", claimed: ["c.ts"] },
        { name: "D", kind: "seat", claimed: ["d.ts"] },
      ],
    }),
  );
  const note = renderAttributionNote(summary);
  assert.ok(note);
  assert.match(note, /Of 4 changed files/);
  assert.match(note, /1 written by you/);
  assert.match(note, /and 1 more/);
  assert.match(note, /Also touched by someone else.*a\.ts/);
});
