import assert from "node:assert/strict";
import test from "node:test";
import { projectRootOf, sameProjectRoot } from "./project-root.ts";

test("tool-private dot directories fold into the nearest visible project", () => {
  const root = "D:/Pi/open_design/open-design";
  assert.equal(projectRootOf(`${root}/.od-projects/331a7a1c-c41d-4ba7-9dd8-e1f86e70df88`), root);
  assert.equal(projectRootOf("D:\\Pi\\PiForge\\.git\\worktrees\\x"), "D:/Pi/PiForge");
  assert.equal(projectRootOf("D:\\Pi\\PiForge\\.pi\\orchestrator-worktrees\\w1"), "D:/Pi/PiForge");
  assert.equal(projectRootOf("//wsl.localhost/Ubuntu/home/me/.cache/x"), "//wsl.localhost/Ubuntu/home/me");
});

test("a dot directory that is itself the working directory keeps its identity", () => {
  assert.equal(projectRootOf("D:\\Pi\\PiForge\\.cache"), "D:\\Pi\\PiForge\\.cache");
  assert.equal(projectRootOf("/home/me/.config"), "/home/me/.config");
  assert.equal(projectRootOf("D:/Pi/.config-repo/"), "D:/Pi/.config-repo/");
});

test("ordinary projects and edge cases pass through untouched", () => {
  assert.equal(projectRootOf("D:/Pi/PiForge"), "D:/Pi/PiForge");
  assert.equal(projectRootOf("D:/Pi/Foo/packages/app"), "D:/Pi/Foo/packages/app");
  assert.equal(projectRootOf(""), "");
  assert.equal(projectRootOf("   "), "");
  assert.equal(projectRootOf("/work/Pi"), "/work/Pi");
});

test("roots compare case-insensitively on Windows paths only", () => {
  assert.ok(sameProjectRoot("d:\\pi\\OPEN_DESIGN\\open-design\\", "D:/Pi/open_design/open-design/.od-projects/u1"));
  assert.ok(sameProjectRoot("/work/Pi", "/work/Pi/"));
  assert.equal(sameProjectRoot("/work/Pi", "/work/pi"), false);
  assert.equal(sameProjectRoot("", "D:/Pi"), false);
});
