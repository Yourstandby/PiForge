/**
 * 生成「更新简述」数据（public/release-notes.json）。
 * 数据源：CHANGELOG.zh-CN.md 与 CHANGELOG.md —— 每个 `## vX.Y.Z` 条目取标题、主题与「改了什么 / What changed」要点。
 * 发版改了 CHANGELOG 后跑 `npm run gen:release-notes`；测试会校验两者同步。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function plainText(value) {
  return value
    .replace(/\*\*/g, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** 把一份 CHANGELOG 解析为 [{version, title, theme, items}]（按文件顺序，新版本在前）。 */
export function parseChangelog(text, lang) {
  const heading = /^## v(\d+\.\d+\.\d+)\s*(?:——|—|--)\s*(.+)$/;
  const sectionsHeading = lang === "zh" ? /^### 改了什么\s*$/ : /^### What changed\s*$/;
  const themePrefix = lang === "zh" ? /^主题：/ : /^Theme:/;
  const entries = [];
  let current = null;
  let inItems = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const headingMatch = line.match(heading);
    if (headingMatch) {
      current = { version: headingMatch[1], title: plainText(headingMatch[2]), theme: "", items: [] };
      entries.push(current);
      inItems = false;
      continue;
    }
    if (!current) continue;
    if (/^## /.test(line)) {
      current = null;
      inItems = false;
      continue;
    }
    if (themePrefix.test(line)) {
      current.theme = plainText(line.replace(themePrefix, ""));
      continue;
    }
    if (sectionsHeading.test(line)) {
      inItems = true;
      continue;
    }
    if (/^### /.test(line)) {
      inItems = false;
      continue;
    }
    if (!inItems) continue;
    if (/^- /.test(line)) {
      current.items.push(plainText(line.slice(2)));
    } else if (/^\s+\S/.test(line) && current.items.length > 0) {
      // 续行并回上一条
      current.items[current.items.length - 1] = plainText(current.items.at(-1) + " " + line.trim());
    }
  }
  return entries.filter((entry) => entry.items.length > 0);
}

function readChangelog(name) {
  return readFileSync(join(root, name), "utf8");
}

export function buildReleaseNotes() {
  const zh = parseChangelog(readChangelog("CHANGELOG.zh-CN.md"), "zh");
  const en = parseChangelog(readChangelog("CHANGELOG.md"), "en");
  const byVersion = new Map();
  for (const entry of en) {
    byVersion.set(entry.version, { version: entry.version, en: { title: entry.title, theme: entry.theme, items: entry.items } });
  }
  for (const entry of zh) {
    const existing = byVersion.get(entry.version) ?? { version: entry.version };
    existing.zh = { title: entry.title, theme: entry.theme, items: entry.items };
    byVersion.set(entry.version, existing);
  }
  return { versions: [...byVersion.values()] };
}

if (resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1] ?? "")) {
  const payload = buildReleaseNotes();
  const out = join(root, "public", "release-notes.json");
  writeFileSync(out, JSON.stringify(payload, null, 2) + "\n");
  console.log("release-notes.json:", payload.versions.length, "versions");
}
