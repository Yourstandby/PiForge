import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_APPEARANCE_PREFS,
  applyAppearancePrefs,
  normalizeAppearancePrefs,
} from "./appearance-prefs.ts";

test("坏字段逐项退回默认，好字段保留", () => {
  const prefs = normalizeAppearancePrefs({
    contrast: 42,
    chatWidth: "huge",
    codeFontSize: 15,
    wrapCode: true,
    panelAnimMs: 0,
  });
  assert.equal(prefs.contrast, DEFAULT_APPEARANCE_PREFS.contrast);
  assert.equal(prefs.chatWidth, "comfortable");
  assert.equal(prefs.codeFontSize, 15);
  assert.equal(prefs.wrapCode, true);
  assert.equal(prefs.panelAnimMs, 0);
  assert.deepEqual(normalizeAppearancePrefs(null), DEFAULT_APPEARANCE_PREFS);
});

test("applyAppearancePrefs 写变量、对比度用 color-mix，回默认值时清干净", () => {
  const props = new Map<string, string>();
  const dataset: Record<string, string> = {};
  const root = {
    style: {
      setProperty: (name: string, value: string) => props.set(name, value),
      getPropertyValue: (name: string) => props.get(name) ?? "",
      removeProperty: (name: string) => props.delete(name),
    },
    dataset,
  };
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.document = { documentElement: root };
  globals.getComputedStyle = () => ({
    getPropertyValue: (name: string) => (name === "--border" ? "#e5e7eb" : ""),
  });

  applyAppearancePrefs({
    ...DEFAULT_APPEARANCE_PREFS,
    contrast: 130,
    chatWidth: "wide",
    wrapCode: true,
    surfaceSolidity: 72,
  });
  assert.equal(props.get("--app-chat-width"), "64rem");
  assert.equal(props.get("--app-panel-anim"), "160ms");
  assert.equal(props.get("--app-surface-alpha"), "72%");
  assert.equal(dataset.codeWrap, "on");
  assert.equal(
    props.get("--border"),
    "color-mix(in srgb, #e5e7eb 100%, var(--app-contrast-target) 30%)",
  );

  applyAppearancePrefs(DEFAULT_APPEARANCE_PREFS);
  assert.equal(props.get("--border"), undefined);
  assert.equal(dataset.codeWrap, undefined);
  assert.equal(props.get("--app-chat-width"), "48rem");
});
