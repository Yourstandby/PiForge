import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkArtifacts, loadArtifactSpecs, parseArtifactSpecs } from "./artifact-gate.ts";

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "pi-artifact-"));
}

test("没声明产物 = 不设闸门", () => {
  assert.deepEqual(parseArtifactSpecs(undefined), { ok: true, specs: [] });
  const dir = workspace();
  try {
    assert.equal(checkArtifacts(dir, []).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("绝对路径与 .. 一律拒绝", () => {
  assert.equal(parseArtifactSpecs(["/etc/passwd"]).ok, false);
  assert.equal(parseArtifactSpecs(["../outside.md"]).ok, false);
  assert.equal(parseArtifactSpecs(["a/../../b.md"]).ok, false);
  assert.equal(parseArtifactSpecs([{ path: "C:/Windows/win.ini" }]).ok, false);
});

test("缺失、太小、内容不符各有指纹，且都带 artifact: 前缀", () => {
  const dir = workspace();
  try {
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs", "readme.md"), "short", "utf8");

    const missing = checkArtifacts(dir, [{ path: "docs/none.md" }]);
    assert.equal(missing.ok, false);
    assert.match(missing.fingerprint, /^artifact:/);
    assert.match(missing.problems.join(), /缺失/);

    const tooSmall = checkArtifacts(dir, [{ path: "docs/readme.md", minBytes: 100 }]);
    assert.equal(tooSmall.ok, false);
    assert.match(tooSmall.problems.join(), /太小/);

    const wrongContent = checkArtifacts(dir, [{ path: "docs/readme.md", mustContain: ["npm run dev"] }]);
    assert.equal(wrongContent.ok, false);
    assert.match(wrongContent.problems.join(), /内容缺/);

    // 不同种类的事故必须得到不同指纹，否则"相同失败"刹车会误判
    assert.notEqual(missing.fingerprint, tooSmall.fingerprint);
    assert.notEqual(tooSmall.fingerprint, wrongContent.fingerprint);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("同样的失败得到同样的指纹（可判相同）", () => {
  const dir = workspace();
  try {
    const specs = [{ path: "docs/readme.md" }];
    assert.equal(checkArtifacts(dir, specs).fingerprint, checkArtifacts(dir, specs).fingerprint);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("产物齐了才 ok，成功指纹唯一", () => {
  const dir = workspace();
  try {
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs", "readme.md"), "# 项目\nnpm run dev\n", "utf8");
    const result = checkArtifacts(dir, [{ path: "docs/readme.md", minBytes: 5, mustContain: ["npm run dev"] }]);
    assert.equal(result.ok, true);
    assert.equal(result.fingerprint, "artifact:ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("契约里顶层与切片的产物声明取并集", () => {
  const dir = workspace();
  try {
    mkdirSync(join(dir, ".pi", "tasks", "t1"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "tasks", "t1", "contract.json"),
      JSON.stringify({
        version: 1,
        artifacts: [{ path: "README.md", minBytes: 10 }],
        slices: [{ id: "w1", artifacts: ["docs/design.md"] }, { id: "w2" }],
      }),
      "utf8",
    );
    const loaded = loadArtifactSpecs(dir, "t1");
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    assert.deepEqual(loaded.specs.map((spec) => spec.path), ["README.md", "docs/design.md"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("没写 artifacts 的老契约不判红", () => {
  const dir = workspace();
  try {
    mkdirSync(join(dir, ".pi", "tasks", "t1"), { recursive: true });
    writeFileSync(join(dir, ".pi", "tasks", "t1", "contract.json"), JSON.stringify({ version: 1, slices: [] }), "utf8");
    const loaded = loadArtifactSpecs(dir, "t1");
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    assert.equal(loaded.specs.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("产物路径写成目录 → 报错而不是静默通过", () => {
  const dir = workspace();
  try {
    mkdirSync(join(dir, "docs"), { recursive: true });
    const result = checkArtifacts(dir, [{ path: "docs" }]);
    assert.equal(result.ok, false);
    assert.match(result.problems.join(), /是目录/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
