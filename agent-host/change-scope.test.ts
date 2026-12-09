import test from "node:test";
import assert from "node:assert/strict";
import type { BoardEntry } from "../contract/domains/board.ts";
import { HOT_PATH_GLOBS, globToRegExp, matchGlob, resolveChangeScope } from "./change-scope.ts";

/**
 * 这一层的全部价值在"判不了就拒"：一旦允许模糊通过，主 Agent 就会用一句
 * "改一下这块"把活留在自己手上，协作退化成单 Agent。
 */
function entry(over: Partial<BoardEntry> = {}): BoardEntry {
  return {
    seq: 1,
    at: 1_000,
    kind: "task",
    text: "实现 backpressure",
    author: { id: "user:local", name: "You", role: "user" },
    ...over,
  };
}

const INDEX = [
  "lib/a.ts",
  "lib/b.ts",
  "lib/x/c.ts",
  "components/Card.tsx",
  "package.json",
  ".github/workflows/ci.yml",
];

test("glob 语义：**/ 要能匹配零层目录", () => {
  assert.equal(matchGlob("lib/x/c.ts", "lib/**/*.ts"), true);
  assert.equal(matchGlob("lib/a.ts", "lib/**/*.ts"), true);
  assert.equal(matchGlob("lib/a.js", "lib/**/*.ts"), false);
  assert.equal(matchGlob("./lib/a.ts", "lib/a.ts"), true);
  assert.equal(globToRegExp("lib/a?.ts").test("lib/ab.ts"), true);
});

test("两条不相交的派活 = 并行", () => {
  const scope = resolveChangeScope({
    entry: entry({
      assign: [
        { seat: "Coder", task: "写 backpressure", files: ["lib/a.ts"] },
        { seat: "UI", task: "改卡片", files: ["components/**"] },
      ],
    }),
    index: INDEX,
  });
  assert.equal(scope.ok, true);
  if (!scope.ok) return;
  assert.equal(scope.kind, "parallel-change");
  assert.deepEqual(scope.files, ["components/Card.tsx", "lib/a.ts"]);
});

test("一条派活 = 串行（不为了并行而并行）", () => {
  const scope = resolveChangeScope({
    entry: entry({ assign: [{ seat: "Coder", task: "写", files: ["lib/a.ts"] }] }),
    index: INDEX,
  });
  assert.equal(scope.ok, true);
  if (!scope.ok) return;
  assert.equal(scope.kind, "serial-change");
});

test("没声明范围就拒，并给候选路径", () => {
  const scope = resolveChangeScope({ entry: entry({ text: "改一下 lib 里的解析" }), index: INDEX });
  assert.equal(scope.ok, false);
  if (scope.ok) return;
  assert.equal(scope.reason, "no-files");
  assert.ok(scope.candidates.length > 0, "催办要能给出可直接勾选的候选");
});

test("范围匹配不到任何文件就拒（写错路径不能靠猜蒙过去）", () => {
  const scope = resolveChangeScope({
    entry: entry({ assign: [{ seat: "Coder", task: "写", files: ["lib/zzz/*.ts"] }] }),
    index: INDEX,
  });
  assert.equal(scope.ok, false);
  if (scope.ok) return;
  assert.equal(scope.reason, "unmatched-glob");
  assert.match(scope.detail, /lib\/zzz/);
});

test("超过单次派活上限就拒", () => {
  const wide = Array.from({ length: 25 }, (_, i) => "lib/g" + i + ".ts");
  const scope = resolveChangeScope({
    entry: entry({ assign: [{ seat: "Coder", task: "写", files: ["lib/g*.ts"] }] }),
    index: wide,
  });
  assert.equal(scope.ok, false);
  if (scope.ok) return;
  assert.equal(scope.reason, "too-broad");
});

test("命中热文件就拒：并行改这些必然撞车", () => {
  for (const spec of ["package.json", ".github/workflows/**"]) {
    const scope = resolveChangeScope({
      entry: entry({ assign: [{ seat: "Ops", task: "改 CI", files: [spec] }] }),
      index: INDEX,
    });
    assert.equal(scope.ok, false, spec + " 应当被拒");
    if (scope.ok) continue;
    assert.equal(scope.reason, "hot-file");
  }
});

test("两个席位抢同一批文件就拒", () => {
  const scope = resolveChangeScope({
    entry: entry({
      assign: [
        { seat: "Coder", task: "写", files: ["lib/**"] },
        { seat: "UI", task: "也写", files: ["lib/a.ts"] },
      ],
    }),
    index: INDEX,
  });
  assert.equal(scope.ok, false);
  if (scope.ok) return;
  assert.equal(scope.reason, "overlap");
  assert.deepEqual(scope.candidates, ["lib/a.ts"]);
});

test("审稿类不要范围：它不改文件", () => {
  const scope = resolveChangeScope({ entry: entry({ kind: "artifact", text: "产物在这" }), index: INDEX });
  assert.equal(scope.ok, true);
  if (!scope.ok) return;
  assert.equal(scope.kind, "review-only");
  assert.deepEqual(scope.moves, []);
});

test("gate 交接 = release，正文里的「改动范围：」也认", () => {
  const release = resolveChangeScope({
    entry: entry({ refs: ["inbound:gate"], assign: [{ seat: "Ops", task: "发版", files: ["lib/a.ts"] }] }),
    index: INDEX,
  });
  assert.equal(release.ok, true);
  if (!release.ok) return;
  assert.equal(release.kind, "release");

  const inline = resolveChangeScope({
    entry: entry({ text: "@coder 改解析\n改动范围：lib/a.ts, lib/b.ts" }),
    index: INDEX,
  });
  assert.equal(inline.ok, true);
  if (!inline.ok) return;
  assert.equal(inline.kind, "serial-change");
  assert.deepEqual(inline.moves[0]!.files, ["lib/a.ts", "lib/b.ts"]);
});

test("热文件清单本身不许退化成「什么都要审」", () => {
  assert.ok(HOT_PATH_GLOBS.length <= 20, "清单越长，硬拒就越像全员阻塞");
});
