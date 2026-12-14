import assert from "node:assert/strict";
import test from "node:test";

import { topActiveSkills } from "./active-skills.ts";

const at = (name: string, lastReadAt: number, state = "active") => ({ name, health: { state, lastReadAt } });

test("取最近被读过、且状态是 active 的几个", () => {
  const skills = [at("a", 100), at("b", 300), at("c", 200), at("d", 0)];
  assert.deepEqual(topActiveSkills(skills, 2).map((s) => s.name), ["b", "c"]);
});

test("dormant 与从没读过的都不算生效", () => {
  const skills = [at("dormant", 900, "dormant"), at("never", 0), at("live", 10)];
  assert.deepEqual(topActiveSkills(skills).map((s) => s.name), ["live"]);
});

test("不改动入参顺序", () => {
  const skills = [at("a", 1), at("b", 2)];
  topActiveSkills(skills);
  assert.deepEqual(skills.map((s) => s.name), ["a", "b"]);
});
