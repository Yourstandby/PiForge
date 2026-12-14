import assert from "node:assert/strict";
import test from "node:test";

import { loadedSkillNames, skillNamesFromSection } from "./active-skills.ts";

const AVAILABLE = `<skill>
  <name>ponytail</name>
  <description>lazy</description>
</skill>
<skill>
  <name>shadcn</name>
  <description>ui</description>
</skill>`;

test("从 skills 段里抽出可用技能名", () => {
  assert.deepEqual(skillNamesFromSection(AVAILABLE), ["ponytail", "shadcn"]);
});

test("只有名字同时是 sections 的 key 才算已加载", () => {
  const sections = { skills: AVAILABLE, ponytail: "PONYTAIL MODE ACTIVE", preamble: "x" };
  assert.deepEqual(loadedSkillNames(sections, skillNamesFromSection(AVAILABLE)), ["ponytail"]);
});

test("没有 system 段落时返回空", () => {
  assert.deepEqual(loadedSkillNames(null, ["ponytail"]), []);
  assert.deepEqual(skillNamesFromSection(undefined), []);
});
