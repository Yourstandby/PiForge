import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  addProjectPathToPreferences,
  applySidebarPreferencePatch,
  defaultSidebarPreferences,
  diffSidebarPreferences,
  mergeSidebarPreferencePatch,
  parseSidebarPreferences,
  pruneMissingProjectPaths,
  readSidebarPreferences,
  sameSidebarPreferences,
  sanitizeSidebarPreferences,
  sidebarPreferencesPath,
  sidebarProjectKey,
  validateSidebarPreferencesPatch,
  writeSidebarPreferences,
} from "./sidebar-preferences.ts";

test("parse keeps valid presentation fields and never throws on junk", () => {
  const parsed = parseSidebarPreferences(JSON.stringify({
    paths: ["D:/Pi", null, 3, "", "D:/Pi"],
    expanded: { "d:/pi": false, "": true, bad: 4 },
    sortMode: "manual",
    projectNames: { "d:/pi": "Pi", "": "x", "d:/bad": 5 },
    hiddenProjects: ["d:/gone", "d:/gone"],
  }));
  assert.deepEqual(parsed.paths, ["D:/Pi"]);
  assert.deepEqual(parsed.expanded, { "d:/pi": false });
  assert.equal(parsed.sortMode, "manual");
  assert.deepEqual(parsed.projectNames, { "d:/pi": "Pi" });
  assert.deepEqual(parsed.hiddenProjects, ["d:/gone"]);
  assert.equal(parseSidebarPreferences("{not json").sortMode, "name");
  assert.deepEqual(sanitizeSidebarPreferences(["nope"]), defaultSidebarPreferences);
});

test("diff reports only the fields this window actually changed", () => {
  const base = { ...defaultSidebarPreferences, paths: ["D:/Pi"], projectOrder: ["d:/pi"] };
  assert.equal(diffSidebarPreferences(base, { ...base }), null);
  const next = { ...base, paths: ["D:/Pi", "D:/Other"], projectAsideOpen: true };
  assert.deepEqual(diffSidebarPreferences(base, next), { paths: ["D:/Pi", "D:/Other"], projectAsideOpen: true });
  const applied = applySidebarPreferencePatch({ ...base, explorerOpen: false }, diffSidebarPreferences(base, next));
  assert.equal(applied.explorerOpen, false);
  assert.deepEqual(applied.paths, ["D:/Pi", "D:/Other"]);
});

test("two windows adding different projects both keep their project", () => {
  const stored = { ...defaultSidebarPreferences, paths: ["D:/Pi"] };
  // 窗口 A 的基线是 ["D:/Pi"]，加了 D:/A；磁盘此刻还只有 ["D:/Pi"]。
  const fromA = mergeSidebarPreferencePatch(stored, { paths: ["D:/Pi"] }, { paths: ["D:/Pi", "D:/A"] });
  assert.deepEqual(fromA.paths, ["D:/Pi", "D:/A"]);
  // 窗口 B 的基线同样只有 ["D:/Pi"]，加了 D:/B：不能把 A 刚写进去的项目抹掉。
  const fromB = mergeSidebarPreferencePatch(fromA, { paths: ["D:/Pi"] }, { paths: ["D:/Pi", "D:/B"] });
  // 顺序以本窗口为准，集合必须是三个都在。
  assert.deepEqual([...fromB.paths].sort(), ["D:/A", "D:/B", "D:/Pi"]);
});

test("a removal from one window still wins over the other window's stale copy", () => {
  const stored = { ...defaultSidebarPreferences, paths: ["D:/Pi", "D:/Gone"] };
  const merged = mergeSidebarPreferencePatch(stored, { paths: ["D:/Pi", "D:/Gone"] }, { paths: ["D:/Pi"] });
  assert.deepEqual(merged.paths, ["D:/Pi"]);
});

test("lookup fields merge per key instead of replacing the whole map", () => {
  const stored = {
    ...defaultSidebarPreferences,
    expanded: { "d:/pi": true, "d:/other": false },
    projectNames: { "d:/pi": "Pi" },
    hiddenProjects: ["d:/gone"],
  };
  const merged = mergeSidebarPreferencePatch(
    stored,
    { expanded: { "d:/pi": true, "d:/other": false }, projectNames: { "d:/pi": "Pi" }, hiddenProjects: ["d:/gone"] },
    { expanded: { "d:/pi": false, "d:/other": false }, projectNames: {}, hiddenProjects: [] },
  );
  assert.deepEqual(merged.expanded, { "d:/pi": false, "d:/other": false });
  assert.deepEqual(merged.projectNames, {});
  assert.deepEqual(merged.hiddenProjects, []);
});

test("validation rejects unknown fields and wrong types", () => {
  assert.equal(validateSidebarPreferencesPatch({ paths: ["D:/Pi"] }), null);
  assert.equal(validateSidebarPreferencesPatch({ nope: 1 }), "Unknown preference field: nope");
  assert.equal(validateSidebarPreferencesPatch({ paths: [1] }), "paths must be an array of strings");
  assert.equal(validateSidebarPreferencesPatch({ sortMode: "weird" }), "sortMode must be name | recent | manual");
  assert.equal(validateSidebarPreferencesPatch({ explorerOpen: "yes" }), "explorerOpen must be a boolean");
  assert.notEqual(validateSidebarPreferencesPatch(null), null);
});

test("adding a directory dedupes by project root and revives a removed project", () => {
  const base = { ...defaultSidebarPreferences, paths: ["D:/Pi"], hiddenProjects: ["d:/gone"] };
  assert.equal(sidebarProjectKey("D:\\pi\\"), "d:/pi");
  // 同一项目根的另一种写法：没有任何变化，返回原对象（上游 memo 不会白跑）。
  assert.equal(addProjectPathToPreferences(base, "D:\\pi\\"), base);
  const revived = addProjectPathToPreferences(base, "D:/Gone");
  assert.deepEqual(revived.paths, ["D:/Pi", "D:/Gone"]);
  assert.deepEqual(revived.hiddenProjects, []);
  assert.equal(addProjectPathToPreferences(base, "   "), base);
});

test("projects whose directory vanished leave the list but stay recoverable", () => {
  const base = { ...defaultSidebarPreferences, paths: ["D:/Pi", "D:/Gone", "D:/Ok"] };
  const absent = (path: string) => path !== "D:/Gone";
  // 第一次观测到缺失只记账，不动列表：外接盘没挂、网络盘抖一下都不该丢项目。
  const first = pruneMissingProjectPaths(base, absent);
  assert.deepEqual(first.missing, ["D:/Gone"]);
  assert.deepEqual(first.removed, []);
  assert.equal(first.preferences, base);
  // 第二次仍然缺失才真正移出。
  const { preferences, removed } = pruneMissingProjectPaths(base, absent, { previouslyMissing: new Set(first.missing) });
  assert.deepEqual(removed, ["D:/Gone"]);
  assert.deepEqual(preferences.paths, ["D:/Pi", "D:/Ok"]);
  assert.deepEqual(preferences.hiddenProjects, ["d:/gone"]);
  // 目录回来后再添加同一目录即可恢复，hiddenProjects 里的记录随之清掉。
  const revived = addProjectPathToPreferences(preferences, "D:/Gone");
  assert.deepEqual(revived.paths, ["D:/Pi", "D:/Ok", "D:/Gone"]);
  assert.deepEqual(revived.hiddenProjects, []);
  // 一个都在的项目：原对象返回，不产生无谓写盘。
  assert.equal(pruneMissingProjectPaths(base, () => true).preferences, base);
});

test("preferences round-trip through the agent directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-sidebar-prefs-"));
  try {
    assert.equal(readSidebarPreferences(dir), null);
    const saved = writeSidebarPreferences(dir, {
      ...defaultSidebarPreferences,
      paths: ["D:/Pi"],
      expanded: { "d:/pi": true },
      sortMode: "manual",
      projectOrder: ["d:/pi"],
    });
    assert.equal(sidebarPreferencesPath(dir).endsWith("sidebar-preferences.json"), true);
    const reloaded = readSidebarPreferences(dir);
    assert.deepEqual(reloaded, saved);
    assert.equal(sameSidebarPreferences(reloaded!, saved), true);
    assert.deepEqual(mergeSidebarPreferencePatch(reloaded!, null, { paths: ["D:/Pi", "D:/New"] }).paths, ["D:/Pi", "D:/New"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
