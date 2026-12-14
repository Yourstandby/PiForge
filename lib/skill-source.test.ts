import test from "node:test";
import assert from "node:assert/strict";
import { describeSkillSource } from "./skill-source.ts";

test("npm 安装在 .pi 下的技能算 package，不套项目级准入", () => {
  const r = describeSkillSource(
    "C:\\Users\\x\\.pi\\agent\\npm\\node_modules\\@d\\ponytail\\skills\\a",
    undefined,
    "global",
  );
  assert.deepEqual(r, { scope: "global", origin: "package" });
});

test("项目级 .pi/skills 与 .agents/skills 各自归类", () => {
  assert.equal(describeSkillSource("D:/repo/.pi/skills/x", undefined, "project").origin, "pi");
  assert.equal(describeSkillSource("C:/Users/x/.agents/skills/m", undefined, "global").origin, "agents");
  assert.equal(describeSkillSource("/tmp/whatever", undefined, "global").origin, "other");
});
