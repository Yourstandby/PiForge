#!/usr/bin/env node
/**
 * Hot-path harness for fast-anything scan.
 *
 * Exercises the four CPU paths a user actually waits on:
 *   1. opening a big session  (getSessionEntriesAsync -> buildSessionContext)
 *   2. exporting it to .md    (formatEntriesToMarkdown / conversationToMarkdown)
 *   3. the terminal panel     (parseAnsi over a large coloured log)
 *   4. the Git panel          (parseUnifiedDiff / diffLines over a large diff)
 *
 * Usage: node scripts/perf-hotpaths.mjs [sessionFile] [rounds]
 */
import process from "node:process";

const sessionFile =
  process.argv[2] ||
  "C:/Users/Luo Wei/.pi/agent/sessions/--D--Pi-PiForge--/2026-10-21T13-22-26-783Z_01a15ea0-9d5f-7585-8a76-154e07cbda65.jsonl";
const rounds = Number(process.argv[3] || process.env.HOT_ROUNDS || 3);
/* Port recording replays real calls: keep the recorded payload small on purpose. */
const ansiBytes = Number(process.env.HOT_ANSI_KB || 4096) * 1024;

const t = (label, fn) => {
  const t0 = performance.now();
  const out = fn();
  const ms = performance.now() - t0;
  console.log(`  ${label}: ${ms.toFixed(1)} ms`);
  return out;
};

const tAsync = async (label, fn) => {
  const t0 = performance.now();
  const out = await fn();
  const ms = performance.now() - t0;
  console.log(`  ${label}: ${ms.toFixed(1)} ms`);
  return out;
};

function ansiLog(bytes) {
  const colors = ["[31m", "[32m", "[33m", "[34m", "[36m", "[1m", "[0m", "[90m", "[35m"];
  const words = ["npm", "warn", "BUILD", "src/app/page.tsx", "chunk", "compiled", "ok", "error", "✖", "✔", "cached"];
  let s = "";
  let i = 0;
  while (s.length < bytes) {
    const line = [];
    for (let w = 0; w < 12; w += 1) {
      line.push(`\u001b${colors[(i + w) % colors.length]}${words[(i * 7 + w) % words.length]}`);
    }
    s += line.join(" ") + " 123ms\n";
    i += 1;
  }
  return s;
}

function bigDiff(lines) {
  const base = [];
  for (let i = 0; i < lines; i += 1) base.push(`const value_${i} = compute(${i}) + offset(${i % 13});`);
  const changed = base.map((l, i) => (i % 7 === 0 ? l.replace("compute", "recompute") : l));
  const oldText = base.join("\n");
  const newText = changed.join("\n");
  const hunks = ["diff --git a/src/big.ts b/src/big.ts", "index 111..222 100644", "--- a/src/big.ts", "+++ b/src/big.ts"];
  let diff = hunks.join("\n") + "\n";
  const chunk = 40;
  for (let start = 0; start < lines; start += chunk) {
    diff += `@@ -${start + 1},${chunk} +${start + 1},${chunk} @@\n`;
    for (let k = start; k < Math.min(start + chunk, lines); k += 1) {
      const prefix = k % 7 === 0 ? "-" : k % 7 === 3 ? "+" : " ";
      diff += prefix + (k % 7 === 0 ? base[k] : k % 7 === 3 ? changed[k] : base[k]) + "\n";
    }
  }
  return { diff, oldText, newText };
}

const sr = await import("../lib/session-reader.ts");
const sx = await import("../lib/session-export.ts");
const cm = await import("../lib/conversation-markdown.ts");
const ansi = await import("../lib/ansi.ts");
const dl = await import("../lib/diff-lines.ts");

console.log("1) open big session");
const entries = await tAsync("getSessionEntriesAsync", () => sr.getSessionEntriesAsync(sessionFile));
console.log(`  entries: ${entries.length}`);
let ctx = ctxOf();
function ctxOf() {
  return sr.buildSessionContext(entries, sr.getLeafId(entries));
}
for (let r = 0; r < rounds; r += 1) {
  ctx = t(`buildSessionContext #${r + 1} (${entries.length} entries, ${ctx.messages.length} msgs)`, ctxOf);
}

console.log("2) export / copy markdown");
for (let r = 0; r < rounds; r += 1) t(`formatEntriesToMarkdown #${r + 1}`, () => sx.formatEntriesToMarkdown(entries).length);
for (let r = 0; r < rounds; r += 1) t(`conversationToMarkdown #${r + 1}`, () => cm.conversationToMarkdown(ctx.messages).length);

console.log("3) terminal panel");
const log = ansiLog(ansiBytes);
for (let r = 0; r < rounds; r += 1) t(`parseAnsi #${r + 1} (${log.length} chars)`, () => ansi.parseAnsi(log).length);
for (let r = 0; r < rounds; r += 1) t(`stripAnsi #${r + 1}`, () => ansi.stripAnsi(log).length);

console.log("4) git panel");
const d = bigDiff(20000);
for (let r = 0; r < rounds; r += 1) t(`parseUnifiedDiff #${r + 1} (${d.diff.length} chars)`, () => dl.parseUnifiedDiff(d.diff).length);
for (let r = 0; r < rounds; r += 1) t(`diffLines #${r + 1}`, () => dl.diffLines(d.oldText, d.newText).length);
console.log("done");
