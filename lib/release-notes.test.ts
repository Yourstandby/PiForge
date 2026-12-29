import test from "node:test";
import assert from "node:assert/strict";
import {
  findReleaseNote,
  pickReleaseSection,
  shouldAnnounceUpdate,
} from "./release-notes.ts";

const payload = {
  versions: [
    {
      version: "0.15.1",
      en: { title: "EN title", theme: "EN theme", items: ["a"] },
      zh: { title: "中文标题", theme: "中文主题", items: ["甲"] },
    },
    { version: "0.15.0", en: { title: "Older", theme: "", items: ["b"] } },
  ],
};

test("findReleaseNote returns the matching version or null", () => {
  assert.equal(findReleaseNote(payload, "0.15.1")?.version, "0.15.1");
  assert.equal(findReleaseNote(payload, "9.9.9"), null);
  assert.equal(findReleaseNote(null, "0.15.1"), null);
});

test("pickReleaseSection follows locale and falls back to the other language", () => {
  assert.equal(pickReleaseSection(payload.versions[0], "zh-CN")?.title, "中文标题");
  assert.equal(pickReleaseSection(payload.versions[0], "en")?.title, "EN title");
  assert.equal(pickReleaseSection(payload.versions[1], "zh-CN")?.title, "Older");
});

test("shouldAnnounceUpdate only fires when a previous version differs", () => {
  assert.equal(shouldAnnounceUpdate("0.15.1", "0.15.0"), true);
  assert.equal(shouldAnnounceUpdate("0.15.1", "0.15.1"), false);
  assert.equal(shouldAnnounceUpdate("0.15.1", null), false);
  assert.equal(shouldAnnounceUpdate("", "0.15.0"), false);
});
