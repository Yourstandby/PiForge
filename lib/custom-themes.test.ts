import test from "node:test";
import assert from "node:assert/strict";
import {
  parseThemeFile,
  serializeThemeFile,
  upsertCustomTheme,
  RESERVED_THEME_IDS,
  THEME_FILE_FORMAT,
} from "./custom-themes.ts";

const good = {
  format: THEME_FILE_FORMAT,
  id: "my-night",
  label: "My Night",
  light: { "--bg": "#fafafa", "--accent": "oklch(0.62 0.18 260)" },
  dark: { "--bg": "#101014", "--accent": "rgb(120 140 255)" },
};

test("自定义主题：合法文件通过并保留颜色", () => {
  const result = parseThemeFile(JSON.stringify(good));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.theme.id, "my-night");
    assert.equal(result.theme.dark["--bg"], "#101014");
  }
});

test("自定义主题：只给一份 palette 时镜像到另一边", () => {
  const result = parseThemeFile(JSON.stringify({ ...good, dark: undefined }));
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.theme.dark["--bg"], "#fafafa");
});

test("自定义主题：保留 id 一律拒绝", () => {
  for (const id of ["default", "system", "light", "dark", "grove", "t3-code"]) {
    assert.equal(RESERVED_THEME_IDS.has(id), true, id);
    const result = parseThemeFile(JSON.stringify({ ...good, id }));
    assert.deepEqual(result, { ok: false, error: "reserved" });
  }
});

test("自定义主题：未知变量名与非法颜色值都拒绝（防注入）", () => {
  assert.deepEqual(
    parseThemeFile(JSON.stringify({ ...good, light: { "--evil": "#fff" } })),
    { ok: false, error: "colors" }
  );
  assert.deepEqual(
    parseThemeFile(
      JSON.stringify({ ...good, light: { "--bg": "red; } :root { display: none" } })
    ),
    { ok: false, error: "colors" }
  );
});

test("自定义主题：格式串 / json / label 不对时给出对应错误", () => {
  assert.deepEqual(parseThemeFile("{"), { ok: false, error: "json" });
  assert.deepEqual(parseThemeFile(JSON.stringify({ ...good, format: "x" })), {
    ok: false,
    error: "format",
  });
  assert.deepEqual(parseThemeFile(JSON.stringify({ ...good, label: "" })), {
    ok: false,
    error: "label",
  });
  assert.deepEqual(parseThemeFile(JSON.stringify({ ...good, id: "Bad ID" })), {
    ok: false,
    error: "id",
  });
});

test("自定义主题：导出再导入能还原，同 id 导入是覆盖不是追加", () => {
  const result = parseThemeFile(JSON.stringify(good));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const roundTrip = parseThemeFile(serializeThemeFile(result.theme));
  assert.equal(roundTrip.ok, true);
  const updated = { ...result.theme, label: "Renamed" };
  const list = upsertCustomTheme([result.theme], updated);
  assert.equal(list.length, 1);
  assert.equal(list[0].label, "Renamed");
  const appended = upsertCustomTheme(list, { ...result.theme, id: "another" });
  assert.equal(appended.length, 2);
});
