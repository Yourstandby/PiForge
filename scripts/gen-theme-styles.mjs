
import { readFileSync, writeFileSync } from "node:fs";
const data = JSON.parse(readFileSync("tmp/theme-palettes.json", "utf8"));
const BEGIN = "/* >>> 主题包样式（生成物：scripts/gen-theme-styles.mjs → t3code themePalettes） */";
const END = "/* <<< 主题包样式 */";
const block = (selector, vars) =>
  selector + " {\n" + Object.entries(vars).map(([k, v]) => "  " + k + ": " + v + ";").join("\n") + "\n}";
const parts = [BEGIN];
for (const theme of data) {
  parts.push(block(':root[data-style="' + theme.id + '"]', theme.light));
  parts.push(block(':root[data-style="' + theme.id + '"][data-theme="dark"]', theme.dark));
}
parts.push(END);
const css = "\n" + parts.join("\n\n") + "\n";

const path = "app/globals.css";
const current = readFileSync(path, "utf8");
const start = current.indexOf(BEGIN);
const stripped = start === -1 ? current : current.slice(0, start).trimEnd() + "\n";
writeFileSync(path, stripped + css, "utf8");
console.log("blocks", data.length * 2, "css bytes", css.length);
