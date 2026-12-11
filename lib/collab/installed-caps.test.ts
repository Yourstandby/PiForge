import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { listInstalledCaps } from "./installed-caps.ts";
import { CAP_LABELS, capsFromInstalled, capPoolFor, dedupeCaps, defaultCaps, SEAT_CAP_DECL } from "./model.ts";

/**
 * 「可选接入」必须等于「真装得上」。
 *
 * 这一组钉的是那条曾经说谎的清单：CAP_POOL 手写了 ts-refactor / github / sentry，
 * 面板据此渲染按钮，点下去只在黑板上多一条 grant —— 模型那边根本没有那个能力。
 * 现在池子只来自 listInstalledCaps 读到的真实配置，所以这里全部用注入的 loader 测。
 */

test("什么都没装：池子是空的（不编）,默认席位也不再顶着能力开场", async () => {
  const caps = await listInstalledCaps({ loadMcp: async () => [], loadSkills: async () => [] });
  assert.deepEqual(caps, []);
  assert.deepEqual(capsFromInstalled(caps), []);
  for (const seat of ["parent", "subagent", "fleet"] as const) {
    assert.deepEqual(SEAT_CAP_DECL[seat], []);
  }
  assert.deepEqual(defaultCaps("subagent", "a-1"), []);
});

test("装了才列：MCP 带连接状态，skill 只有名字", async () => {
  const caps = await listInstalledCaps({
    loadMcp: async () => [{ id: "filesystem", status: "connected" }],
    loadSkills: async () => [{ name: "ts-refactor" }],
  });
  assert.deepEqual(caps, [
    { id: "filesystem", kind: "mcp", label: "filesystem", status: "connected" },
    { id: "skill-x", kind: "skill", label: "skill-x" },
  ].filter((item) => item.id !== "skill-x").concat([{ id: "ts-refactor", kind: "skill", label: "ts-refactor" }]));
});

test("同名 skill 与 MCP server 是两样东西，不互相顶掉；重复项去重", async () => {
  const caps = await listInstalledCaps({
    loadMcp: async () => [{ id: "github" }, { id: "github" }],
    loadSkills: async () => [{ name: "github" }, { name: "github" }],
  });
  assert.equal(caps.length, 2);
  assert.deepEqual(caps.map((cap) => cap.kind).sort(), ["mcp", "skill"]);
});

test("读不到（loader 抛错）就当没装：宁可少显示，也不编一个装不了的东西", async () => {
  const caps = await listInstalledCaps({
    loadMcp: async () => {
      throw new Error("boom");
    },
    loadSkills: async () => {
      throw new Error("boom");
    },
  });
  assert.deepEqual(caps, []);
});

test("真清单里认识的 id 用中文显示名，不认识的照样能接（用原 id）", () => {
  const decls = capsFromInstalled([
    { id: "ts-refactor", kind: "skill" },
    { id: "my-own-mcp", kind: "mcp" },
  ]);
  assert.equal(decls[0]!.label, CAP_LABELS.find((decl) => decl.id === "ts-refactor")!.label);
  assert.equal(decls[1]!.label, "my-own-mcp");
  assert.equal(decls[1]!.scope, "MCP");
});

test("池子按 kind:id 去重：接上 filesystem 只去掉 MCP 那条，不动同名 skill", () => {
  const installed = capsFromInstalled([
    { id: "filesystem", kind: "mcp" },
    { id: "filesystem", kind: "skill" },
  ]);
  const pool = capPoolFor([{ agentId: "a", kind: "mcp", id: "filesystem", label: "x", granted: true }], installed);
  assert.deepEqual(pool.map((decl) => decl.kind), ["skill"]);
});

test("真机自检：技能读得到（getSkills 返回 {skills,diagnostics}，不是数组）", async (t) => {
  /* 这条不 mock：上一版把 getSkills() 的返回值当数组用，技能永远为空，
     面板里只看得见 MCP —— 而单测全过，因为没人真跑过真实 loader。

     但不能假设「本机装了技能」：CI runner 的 agentDir 是干净的，
     以前那句 `caps.some(kind === "skill")` 在 GitHub Actions 上必红。
     改成在临时目录造一个项目技能（<cwd>/.pi/skills/<name>/SKILL.md），
     由真实 loader 去发现 —— 既钉住返回值形状，又不依赖谁的本机配置。 */
  const cwd = await mkdtemp(join(tmpdir(), "piforge-caps-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const skillDir = join(cwd, CONFIG_DIR_NAME, "skills", "piforge-probe-skill");
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    ["---", "name: piforge-probe-skill", "description: 探针技能：只为验证真实 loader 的返回形状", "---", "", "# probe", ""].join("\n"),
    "utf-8",
  );

  const caps = await listInstalledCaps({ cwd });
  assert.ok(
    caps.some((cap) => cap.kind === "skill" && cap.id === "piforge-probe-skill"),
    "临时项目技能该被真实 loader 读到",
  );
});

test("同名 MCP 与 skill 用 scope 区分，label 不加前缀（按钮宽度按名字算）", () => {
  const decls = capsFromInstalled([
    { id: "fast-anything", kind: "mcp" },
    { id: "fast-anything", kind: "skill" },
  ]);
  assert.deepEqual(decls.map((decl) => decl.label), ["fast-anything", "fast-anything"]);
  assert.deepEqual(decls.map((decl) => decl.scope), ["MCP", "skill"]);
});

test("授权一次只出现一条：黑板记录与乐观态重复时去重（截图里的「本机技能 2/2」）", () => {
  const one = { agentId: "a", kind: "skill", id: "ui-ux-pro-max", label: "ui-ux-pro-max", granted: true } as const;
  assert.deepEqual(dedupeCaps([{ ...one }, { ...one }]), [{ ...one }]);
  assert.deepEqual(capPoolFor([one, { ...one }], capsFromInstalled([{ id: "ui-ux-pro-max", kind: "skill" }])), []);
});

test("去重按 kind:id：同名 MCP 与 skill 两条都留", () => {
  const caps = dedupeCaps([
    { agentId: "a", kind: "mcp", id: "fast-anything", label: "fast-anything", granted: true },
    { agentId: "a", kind: "skill", id: "fast-anything", label: "fast-anything", granted: true },
  ]);
  assert.equal(caps.length, 2);
});
