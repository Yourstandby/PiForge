#!/usr/bin/env node
/**
 * 黑板编码体检 / 修补。
 *
 * U+FFFD 意味着「字节按 UTF-8 解码失败」。最常见来路：汉字先按 GBK(cp936) 编码成字节，
 * 再被当 UTF-8 解码 —— 一个汉字两字节全非法，塌成两个 U+FFFD，ASCII 却完好，
 * 于是正文变成「半截可读 + 一片替换符」。这不可逆：原字节已丢，只能靠同内容的干净副本回填。
 *
 * 写入侧已经拦住（CollabBoard.post -> assertDecodable），本脚本负责翻旧账：
 *   node scripts/board-encoding.mjs scan
 *   node scripts/board-encoding.mjs repair <file> <seq> <cleanSeq>
 *   node scripts/board-encoding.mjs drop <file> <seq>
 * 黑板根目录默认 <home>/.pi/agent/collab，可用 --root 或 PI_BOARD_ROOT 覆盖。
 * repair / drop 会先写 <file>.bak-<时间戳>，不做静默覆盖。
 */
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const FFFD = "\uFFFD";

function defaultRoot() {
  return process.env.PI_BOARD_ROOT || join(homedir(), ".pi", "agent", "collab");
}

function readLines(file) {
  return readFileSync(file, "utf8").split("\n").filter((line) => line.trim().length > 0);
}

function badCount(text) {
  return text.split(FFFD).length - 1;
}

function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function scan(root) {
  if (!existsSync(root)) {
    console.error("黑板目录不存在：" + root);
    process.exitCode = 1;
    return;
  }
  let dirty = 0;
  for (const name of readdirSync(root).filter((n) => n.endsWith(".jsonl"))) {
    const file = join(root, name);
    for (const line of readLines(file)) {
      const entry = parse(line);
      if (!entry) {
        dirty += 1;
        console.log(name + ": 无法解析的行（" + line.length + " 字符）");
        continue;
      }
      const n = badCount(entry.text || "");
      if (n === 0) continue;
      dirty += 1;
      console.log(file + " seq=" + entry.seq + " kind=" + entry.kind + " U+FFFD=" + n);
      console.log("  " + JSON.stringify((entry.text || "").slice(0, 90)));
    }
  }
  console.log(dirty === 0 ? "干净：没有含 U+FFFD 的条目" : "共 " + dirty + " 条脏记录");
}

function rewrite(file, lines) {
  const tmp = file + ".bak-" + new Date().toISOString().replace(/[:.]/g, "-");
  copyFileSync(file, tmp);
  writeFileSync(file, lines.join("\n") + "\n", "utf8");
  return tmp;
}

function findSeq(lines, seq) {
  for (const line of lines) {
    const entry = parse(line);
    if (entry && String(entry.seq) === String(seq)) return entry;
  }
  return null;
}

/** seq 会撞号（多进程各自从文件尾起算），所以找脏行要同时匹配 seq 与 U+FFFD。 */
function findDirty(lines, seq) {
  for (const line of lines) {
    const entry = parse(line);
    if (entry && String(entry.seq) === String(seq) && badCount(entry.text || "") > 0) return entry;
  }
  return null;
}

/** 回填源：同 seq、干净、且 kind/refs 对得上（撞号时会存在多条同 seq 的行）。 */
function findClean(lines, seq, bad) {
  for (const line of lines) {
    const entry = parse(line);
    if (!entry || String(entry.seq) !== String(seq)) continue;
    if (badCount(entry.text || "") > 0) continue;
    if (bad && (entry.kind !== bad.kind || !sameRefs(entry.refs, bad.refs))) continue;
    return entry;
  }
  return null;
}

function sameRefs(a, b) {
  return JSON.stringify(a || []) === JSON.stringify(b || []);
}

function repair(file, seq, cleanSeq) {
  const lines = readLines(file);
  const bad = findDirty(lines, seq);
  const good = findClean(lines, cleanSeq, bad);
  if (!bad) throw new Error("找不到 seq=" + seq);
  if (!good) throw new Error("找不到 seq=" + cleanSeq);
  if (badCount(bad.text || "") === 0) throw new Error("seq=" + seq + " 本来就不含 U+FFFD");
  if (badCount(good.text || "") > 0) throw new Error("seq=" + cleanSeq + " 自己也是脏的");
  if (bad.kind !== good.kind) throw new Error("kind 不一致：" + bad.kind + " vs " + good.kind);
  if (!sameRefs(bad.refs, good.refs)) throw new Error("refs 不一致，无法确认是同一条内容");
  let patched = 0;
  const out = lines.map((line) => {
    const entry = parse(line);
    if (!entry || String(entry.seq) !== String(seq) || badCount(entry.text || "") === 0) return line;
    patched += 1;
    return JSON.stringify({ ...entry, text: good.text });
  });
  if (patched === 0) throw new Error("seq=" + seq + " 没有可修补的脏行");
  console.log("seq=" + seq + " 已用 seq=" + cleanSeq + " 的正文回填；备份：" + rewrite(file, out));
}

function drop(file, seq) {
  const lines = readLines(file);
  if (!findSeq(lines, seq)) throw new Error("找不到 seq=" + seq);
  const out = lines.filter((line) => {
    const entry = parse(line);
    return !entry || String(entry.seq) !== String(seq) || badCount(entry.text || "") === 0;
  });
  console.log("seq=" + seq + " 已删除；备份：" + rewrite(file, out));
}

const [command, ...args] = process.argv.slice(2);
const rootFlag = args.indexOf("--root");
const root = rootFlag >= 0 ? resolve(args[rootFlag + 1]) : defaultRoot();
const positional = args.filter(
  (_, i) => !(rootFlag >= 0 && (i === rootFlag || i === rootFlag + 1)) && !args[i].startsWith("--"),
);

try {
  if (command === "scan") scan(root);
  else if (command === "repair") repair(resolve(positional[0]), positional[1], positional[2]);
  else if (command === "drop") drop(resolve(positional[0]), positional[1]);
  else {
    console.log("用法：scan | repair <file> <seq> <cleanSeq> | drop <file> <seq> [--root <dir>]");
    if (command) process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
