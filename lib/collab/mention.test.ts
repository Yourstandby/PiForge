import assert from "node:assert/strict";
import test from "node:test";
import { filterMentionCandidates } from "./mention.ts";

test("@ 候选默认不含已归档（临时子 Agent 接不了活，列出来只会点到不回话的人）", () => {
  const agents = [
    { id: "coder", name: "Coder" },
    { id: "kf-guard", name: "kf-guard", archived: true },
    { id: "viz-board", name: "viz-board", archived: true },
  ];
  assert.deepEqual(filterMentionCandidates(agents, "").map((row) => row.id), ["coder"]);
  assert.deepEqual(filterMentionCandidates(agents, "kf").map((row) => row.id), [], "打名字也不该冒出归档的");
  /* 显式放行时才列，且归档的仍排在后面。 */
  assert.deepEqual(
    filterMentionCandidates(agents, "", { includeArchived: true }).map((row) => row.id),
    ["coder", "kf-guard", "viz-board"],
  );
});
