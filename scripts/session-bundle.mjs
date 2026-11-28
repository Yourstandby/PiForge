#!/usr/bin/env node
/**
 * Session bundle 命令行：把一次会话压成**一个文件**，别人拿到能复现。
 *
 *   node scripts/session-bundle.mjs create  [--session <file>] [--out <file>] [--title t]
 *   node scripts/session-bundle.mjs inspect <bundle>
 *   node scripts/session-bundle.mjs extract <bundle> --out <dir>
 *
 * 出口自动脱敏（密钥只留掩码）；manifest 带工作区状态、环境与复现命令。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { collectSecrets } from "../lib/secret-redaction.ts";
import { buildBundle, bundleSummary, parseBundle } from "../lib/session-bundle.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function git(args) {
  const result = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" });
  return result.status === 0 ? (result.stdout ?? "").trim() : "";
}

function flags(argv) {
  const out = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      out.set(key, next);
      index += 1;
    } else out.set(key, true);
  }
  return out;
}

function create(rest) {
  const opts = flags(rest);
  const sessionFile = opts.get("session") ? path.resolve(String(opts.get("session"))) : "";
  const out = path.resolve(String(opts.get("out") ?? "session.pi-bundle"));
  const version = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")).version;

  const dirtyFiles = git(["status", "--porcelain"])
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const patch = [git(["diff", "--no-color"]), git(["diff", "--no-color", "--cached"])]
    .filter(Boolean)
    .join("\n");

  const contents = {};
  if (sessionFile && existsSync(sessionFile)) {
    contents["session.jsonl"] = readFileSync(sessionFile, "utf8");
  }
  contents["diff.patch"] = patch || "(no uncommitted changes)\n";

  const text = buildBundle({
    manifest: {
      createdAt: new Date().toISOString(),
      app: { name: "piforge", version },
      env: { node: process.version, platform: process.platform, arch: process.arch },
      session: {
        title: String(opts.get("title") ?? ""),
        sourceFile: sessionFile ? path.relative(repoRoot, sessionFile) : "",
      },
      workspace: {
        root: repoRoot,
        branch: git(["rev-parse", "--abbrev-ref", "HEAD"]),
        head: git(["rev-parse", "HEAD"]),
        dirtyFiles,
      },
      reproduce: ["npm ci", "npm run verify -- --full"],
    },
    contents,
    secrets: collectSecrets(process.env),
  });

  writeFileSync(out, text, "utf8");
  console.log(`✓ ${path.relative(repoRoot, out)} (${Buffer.byteLength(text)}B)`);
  for (const line of bundleSummary(parseBundle(text).manifest)) console.log(`  ${line}`);
  return 0;
}

function inspect(target) {
  if (!target) {
    console.error("用法：inspect <bundle>");
    return 1;
  }
  const bundle = parseBundle(readFileSync(target, "utf8"));
  for (const line of bundleSummary(bundle.manifest)) console.log(line);
  return 0;
}

function extract(target, rest) {
  const opts = flags(rest);
  if (!target) {
    console.error("用法：extract <bundle> --out <dir>");
    return 1;
  }
  const dir = path.resolve(String(opts.get("out") ?? "bundle-out"));
  const bundle = parseBundle(readFileSync(target, "utf8"));
  for (const [file, buffer] of bundle.contents) {
    const destination = path.join(dir, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, buffer);
    console.log(`✓ ${file} → ${destination}`);
  }
  return 0;
}

const [command, ...rest] = process.argv.slice(2);
const positional = rest.filter((token) => !token.startsWith("--"));
const target = positional[0];
if (command === "create") process.exit(create(rest));
else if (command === "inspect") process.exit(inspect(target));
else if (command === "extract") process.exit(extract(target, rest));
else {
  console.error("用法：create [--session f] [--out f] [--title t] | inspect <bundle> | extract <bundle> --out dir");
  process.exit(1);
}
