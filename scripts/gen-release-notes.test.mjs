import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildReleaseNotes } from "./gen-release-notes.mjs";

const shipped = JSON.parse(
  readFileSync(new URL("../public/release-notes.json", import.meta.url), "utf8"),
);
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("release notes cover the current package version with both languages", () => {
  const current = shipped.versions.find((entry) => entry.version === pkg.version);
  assert.ok(current, "current version missing from release-notes.json — run npm run gen:release-notes");
  for (const lang of ["en", "zh"]) {
    assert.ok(current[lang]?.title, "missing " + lang + " title");
    assert.ok(current[lang].items.length > 0, "missing " + lang + " items");
  }
});

test("release-notes.json stays in sync with CHANGELOG", () => {
  assert.deepEqual(shipped, buildReleaseNotes());
});
