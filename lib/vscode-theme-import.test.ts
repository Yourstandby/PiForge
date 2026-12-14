import test from "node:test";
import assert from "node:assert/strict";
import { convertVscodeTheme, stripJsonc } from "./vscode-theme-import.ts";
import { parseThemeImport, validateThemeFile, THEME_FILE_FORMAT } from "./custom-themes.ts";

const vsDark = {
  name: "Monokai Pro Dark",
  type: "dark",
  colors: {
    "editor.background": "#221f22",
    "editor.foreground": "#fcfcfa",
    "sideBar.background": "#2d2a2e",
    "focusBorder": "#ffd866",
    "button.background": "#ffd866",
    "errorForeground": "#ff6188",
    "list.hoverBackground": "#403e41",
    "editor.findMatchHighlightBackground": "#ffd86655",
    "terminal.background": "#19181a",
  },
};

test("VS Code 主题：暗色识别 + 关键变量映射 + 半透明合成", () => {
  const theme = convertVscodeTheme(vsDark);
  assert.ok(theme);
  assert.equal(theme.id, "vsc-monokai-pro-dark");
  assert.equal(theme.label, "Monokai Pro Dark");
  assert.equal(theme.light["--bg"], "#221f22");
  assert.equal(theme.light["--sidebar"], "#2d2a2e");
  assert.equal(theme.light["--accent"], "#ffd866");
  assert.equal(theme.light["--danger"], "#ff6188");
  assert.equal(theme.light["--terminal-bg"], "#19181a");
  // #ffd86655 按 #221f22 合成后必须是不透明 hex
  assert.match(theme.light["--search-match-bg"] ?? "", /^#[0-9a-f]{6}$/);
  // 明暗两份写同一份，切明暗不会掉回内置配色
  assert.deepEqual(theme.dark, theme.light);
});

test("VS Code 主题：缺少文字色时按画布亮度补白色", () => {
  const theme = convertVscodeTheme({
    name: "No Text",
    colors: { "editor.background": "#101014" },
  });
  assert.ok(theme);
  assert.equal(theme.light["--text"], "#e6e6ea");
  assert.equal(theme.light["--text-strong"], "#e6e6ea");
});

test("VS Code 主题：没有可用画布色时拒绝，而不是产出空主题", () => {
  assert.equal(convertVscodeTheme({ name: "x", colors: {} }), null);
  assert.equal(convertVscodeTheme({ name: "x", colors: { "editor.background": "var(--x)" } }), null);
});

test("VS Code 主题：JSONC（注释 + 尾逗号）能导入，走 parseThemeImport", () => {
  const jsonc = `{
    // 注释
    "name": "Comment Theme",
    "type": "light",
    "colors": { "editor.background": "#ffffff", },
  }`;
  assert.equal(stripJsonc(jsonc).includes("//"), false);
  const result = parseThemeImport(jsonc);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.theme.id, "vsc-comment-theme");
    assert.equal(result.theme.light["--bg"], "#ffffff");
  }
});

test("VS Code 主题产物必须能通过自有格式校验（否则重读 localStorage 时会被丢掉）", () => {
  const theme = convertVscodeTheme(vsDark);
  assert.ok(theme);
  const result = validateThemeFile({ format: THEME_FILE_FORMAT, ...theme });
  assert.equal(result.ok, true);
});

test("自有格式仍走原校验（没被 VS Code 分支吃掉）", () => {
  const result = parseThemeImport(JSON.stringify({ format: "nope" }));
  assert.deepEqual(result, { ok: false, error: "format" });
});
