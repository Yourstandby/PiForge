import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allSkills, matchSkills, parseSkillHeader, renderSkills } from "./loop-skills.ts";

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "pi-skills-"));
}

function writeSkill(root: string, name: string, description: string): void {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, "SKILL.md"), "---\nname: " + name + "\ndescription: " + description + "\n---\n\n正文\n", "utf8");
}

test("解析头部 name/description", () => {
  const header = parseSkillHeader("---\nname: ui-motion\ndescription: 交互动效\n---\n", "fallback");
  assert.equal(header.name, "ui-motion");
  assert.equal(header.description, "交互动效");
});

test("没有头部就退回目录名", () => {
  assert.equal(parseSkillHeader("正文", "fallback").name, "fallback");
});

test("扫多个根目录并去重", () => {
  const dir = workspace();
  try {
    writeSkill(join(dir, ".pi", "skills"), "rust-anything", "把热点函数移植到 Rust");
    writeSkill(join(dir, ".agents", "skills"), "ui-motion", "交互动效");
    writeSkill(join(dir, ".agents", "skills"), "rust-anything", "重复");
    const names = allSkills(dir).map((note) => note.name).sort();
    assert.deepEqual(names, ["rust-anything", "ui-motion"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("按 brief 匹配：名字命中优先，零分不挂", () => {
  const skills = [
    { name: "rust-anything", description: "移植 Rust", path: "/a/SKILL.md" },
    { name: "ui-motion", description: "交互动效", path: "/b/SKILL.md" },
    { name: "sag", description: "语义检索", path: "/c/SKILL.md" },
  ];
  const matched = matchSkills("把这个热点函数移植到 Rust，顺便看看交互动效", skills);
  assert.equal(matched[0].name, "rust-anything");
  assert.equal(matched.some((note) => note.name === "sag"), false);
});

test("最多挂 3 个，渲染只给名字、路径、描述摘要", () => {
  const skills = [1, 2, 3, 4, 5].map((index) => ({ name: "skill" + index, description: "通用 skill", path: "/s" + index }));
  const matched = matchSkills("通用 skill", skills);
  assert.equal(matched.length, 3);
  const lines = renderSkills(matched).join("\n");
  assert.match(lines, /skill1/);
  assert.match(lines, /SKILL 路径|\/s1/);
});
