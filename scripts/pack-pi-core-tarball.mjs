#!/usr/bin/env node
/**
 * 把 `agent-host/bundle/pi-core/` 打成可上传的核心资产 `release/pi-core-<core>.tgz`。
 *
 * 为什么是 tar.gz 而不是 zip：解包要在用户机器上做，而 Node 没有内置 zip；
 * `electron/pi-core-update.ts` 里已经有一个够用的 ustar+gzip 解析器（当初为 npm
 * tarball 写的），直接复用它，装机环境零新依赖。
 *
 * 资产命名与下载地址约定（作者发版时上传到 GitHub Release）：
 *   pi-core-<coreVersion>.tgz
 *   https://github.com/Yourstandby/PiForge/releases/download/pi-core-v<coreVersion>/
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { gzipSync } from "node:zlib";
import { buildDirs } from "./lib/build-dirs.mjs";

/** 最小 ustar 写入器：足够应付 pi-core 里的短文件名（chunk-XXXXXXXX.mjs …）。 */
export function buildUstarTar(entries) {
  const blocks = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512);
    const name = entry.name;
    if (Buffer.byteLength(name) > 100) throw new Error(`tar: 文件名超过 100 字节：${name}`);
    header.write(name, 0, 100, "utf8");
    header.write("0000644\u0000", 100, 8, "utf8");
    header.write("0000000\u0000", 108, 8, "utf8");
    header.write("0000000\u0000", 116, 8, "utf8");
    header.write(`${entry.body.length.toString(8).padStart(11, "0")}\u0000`, 124, 12, "utf8");
    header.write("00000000000\u0000", 136, 12, "utf8");
    header.write("        ", 148, 8, "utf8");
    header.write("0", 156, 1, "utf8");
    header.write("ustar\u000000", 257, 8, "utf8");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\u0000 `, 148, 8, "utf8");
    blocks.push(header, entry.body);
    const pad = (512 - (entry.body.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

function collectFiles(dir, prefix, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const name = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) collectFiles(full, name, out);
    else out.push({ name, body: readFileSync(full) });
  }
  return out;
}

export function packPiCoreTarball(options = {}) {
  const projectRoot = options.projectRoot ?? process.cwd();
  const dirs = buildDirs(projectRoot);
  const coreDir = path.join(dirs.agentHostBundle, "pi-core");
  const metaPath = path.join(coreDir, "meta.json");
  if (!existsSync(metaPath)) throw new Error("pack-pi-core: 先跑 node scripts/bundle-pi-core.mjs");
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  const entries = collectFiles(coreDir, "pi-core", []);
  const tar = buildUstarTar(entries);
  const outDir = path.join(projectRoot, "release");
  mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `pi-core-${meta.core}.tgz`);
  writeFileSync(outFile, gzipSync(tar, { level: 9 }));
  const size = (statSync(outFile).size / 1048576).toFixed(1);
  console.log(`pack-pi-core: ${entries.length} files · core ${meta.core} · hostApi ${meta.hostApi} → ${path.relative(projectRoot, outFile)} (${size} MB)`);
  return { outFile, meta };
}

if (process.argv[1]?.endsWith("pack-pi-core-tarball.mjs")) packPiCoreTarball();
