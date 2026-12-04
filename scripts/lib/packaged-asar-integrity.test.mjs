import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPackagedAsarIntegrity, parseAsarHeader } from "./packaged-asar-integrity.mjs";

/**
 * 手搓一个 asar（pickle 头 + 数据区），格式对齐 `@electron/asar` 3.x：
 *
 *   [0..4)   uint32 = 4
 *   [4..8)   uint32 = N
 *   [8..8+N) [uint32 payloadSize][uint32 jsonLen][json][padding]
 *   数据区   从 8 + N 开始，条目 offset 相对它，并带 SHA256 完整性字段
 *
 * 不借 `@electron/asar` 写作的原因：它在 node_modules 里是 electron-builder 的
 * 传递依赖，测试不该依赖"谁碰巧装了它"。解析器对真实产物的兼容性由
 * `smoke-packaged-layout` 在每次打包时验证。
 */
function buildAsar(entries, { integrity = true } = {}) {
  const files = {};
  const chunks = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    const entry = { size: buffer.length, offset: String(offset) };
    if (integrity) {
      const hash = createHash("sha256").update(buffer).digest("hex");
      entry.integrity = { algorithm: "SHA256", hash, blockSize: 4194304, blocks: [hash] };
    }
    // 真归档里目录是嵌套对象（`files` 树），不是扁平键。
    const segments = name.split("/");
    let dir = files;
    for (const segment of segments.slice(0, -1)) {
      dir[segment] ??= { files: {} };
      dir = dir[segment].files;
    }
    dir[segments[segments.length - 1]] = entry;
    chunks.push(buffer);
    offset += buffer.length;
  }
  const json = Buffer.from(JSON.stringify({ files }), "utf8");
  const aligned = Math.ceil(json.length / 4) * 4;
  const headerSize = 8 + aligned;
  const head = Buffer.alloc(8 + headerSize);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(headerSize, 4);
  head.writeUInt32LE(4 + aligned, 8);
  head.writeUInt32LE(json.length, 12);
  json.copy(head, 16);
  return Buffer.concat([head, ...chunks]);
}

function writeAsar(t, archive, name = "app.asar") {
  const root = mkdtempSync(join(tmpdir(), "piforge-asar-integrity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "resources", name);
  mkdirSync(join(root, "resources"), { recursive: true });
  writeFileSync(file, archive);
  return file;
}

const GOOD_PACKAGE_JSON = JSON.stringify({ name: "piforge", main: "electron/dist/main.js" });

function goodEntries() {
  return [
    ["package.json", GOOD_PACKAGE_JSON],
    ["electron/dist/main.js", "'use strict';\nconsole.log('main');\n"],
    ["electron/dist/preload.js", "module.exports = {};\n"],
  ];
}

test("parseAsarHeader reads the pickle layout", () => {
  const archive = buildAsar(goodEntries());
  const { header, dataStart, dataEnd } = parseAsarHeader(archive);
  assert.deepEqual(Object.keys(header.files).sort(), ["electron", "package.json"]);
  assert.deepEqual(Object.keys(header.files.electron.files.dist.files).sort(), ["main.js", "preload.js"]);
  assert.equal(dataEnd, archive.length);
  assert.ok(dataStart > 16 && dataStart < archive.length);
});

test("intact package passes and verifies every file", (t) => {
  const file = writeAsar(t, buildAsar(goodEntries()));
  const result = checkPackagedAsarIntegrity(file);
  assert.equal(result.ok, true, result.problems.join("\n"));
  assert.equal(result.details.files, 3);
  assert.equal(result.details.verified, 3);
  assert.equal(result.details.packageJson, "ok");
  assert.equal(result.details.mainEntry, "electron/dist/main.js");
});

test("a single flipped byte in the data region is caught", (t) => {
  const archive = buildAsar(goodEntries());
  // 数据区最后一字节属于 preload.js：长度不变、内容变了 —— 正是 2026-12-01 那个坏包。
  archive[archive.length - 1] ^= 0xff;
  const result = checkPackagedAsarIntegrity(writeAsar(t, archive));
  assert.equal(result.ok, false);
  assert.equal(result.details.mismatched.length, 1);
  assert.match(result.problems.join("\n"), /SHA256 与归档头不一致/);
});

test("shifted content (garbage package.json) is reported as invalid JSON", (t) => {
  const entries = goodEntries();
  entries[0] = ["package.json", "c,EAAC,cAAG,CAAC,UAAU,EAAE,CAAC,CAAC;IAElD"];
  const result = checkPackagedAsarIntegrity(writeAsar(t, buildAsar(entries)));
  assert.equal(result.ok, false);
  assert.equal(result.details.packageJson, "broken");
  assert.match(result.problems.join("\n"), /package\.json 不是合法 JSON/);
});

test("main pointing at a file that is not in the archive fails", (t) => {
  const entries = goodEntries();
  entries[0] = ["package.json", JSON.stringify({ name: "piforge", main: "electron/dist/missing.js" })];
  const result = checkPackagedAsarIntegrity(writeAsar(t, buildAsar(entries)));
  assert.equal(result.ok, false);
  assert.match(result.problems.join("\n"), /main 指向 electron\/dist\/missing\.js/);
});

test("package.json without main fails", (t) => {
  const entries = goodEntries();
  entries[0] = ["package.json", JSON.stringify({ name: "piforge" })];
  const result = checkPackagedAsarIntegrity(writeAsar(t, buildAsar(entries)));
  assert.equal(result.ok, false);
  assert.match(result.problems.join("\n"), /没有 main 字段/);
});

test("entry offsets outside the data region fail", (t) => {
  const archive = buildAsar(goodEntries());
  const { header, dataStart } = parseAsarHeader(archive);
  header.files.electron.files.dist.files["main.js"].offset = String(archive.length * 4);
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const aligned = Math.ceil(json.length / 4) * 4;
  const headerSize = 8 + aligned;
  const head = Buffer.alloc(8 + headerSize);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(headerSize, 4);
  head.writeUInt32LE(4 + aligned, 8);
  head.writeUInt32LE(json.length, 12);
  json.copy(head, 16);
  const patched = Buffer.concat([head, archive.subarray(dataStart)]);
  const result = checkPackagedAsarIntegrity(writeAsar(t, patched));
  assert.equal(result.ok, false);
  assert.match(result.problems.join("\n"), /偏移量越出数据区/);
});

test("archives without integrity hashes still get the structure + main check", (t) => {
  const result = checkPackagedAsarIntegrity(writeAsar(t, buildAsar(goodEntries(), { integrity: false })));
  assert.equal(result.ok, true, result.problems.join("\n"));
  assert.equal(result.details.verified, 0);
  assert.equal(result.details.skipped.length, 3);
});

test("missing archive fails with an actionable message", (t) => {
  const file = writeAsar(t, buildAsar(goodEntries()));
  rmSync(file);
  const result = checkPackagedAsarIntegrity(file);
  assert.equal(result.ok, false);
  assert.match(result.problems.join("\n"), /缺少 app\.asar/);
});

test("zero-byte archive fails without throwing", (t) => {
  const result = checkPackagedAsarIntegrity(writeAsar(t, Buffer.alloc(0)));
  assert.equal(result.ok, false);
  assert.match(result.problems.join("\n"), /0 字节/);
});

test("truncated archive header fails without throwing", (t) => {
  const archive = buildAsar(goodEntries()).subarray(0, 12);
  const result = checkPackagedAsarIntegrity(writeAsar(t, archive));
  assert.equal(result.ok, false);
  assert.match(result.problems.join("\n"), /asar/);
});

/**
 * 端点加密（`%TSD-Header-###%` 前缀）后的 icon.png 长度稳定、哈希自洽，
 * 但 Electron 解不出来。这种包必须红，否则窗口图标静默变默认图标。
 */
test("an encrypted icon.png is rejected even when hashes match", (t) => {
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from("payload"),
  ]);
  const stamped = Buffer.concat([Buffer.from("%TSD-Header-###%"), Buffer.alloc(64), png]);
  const result = checkPackagedAsarIntegrity(
    writeAsar(t, buildAsar([...goodEntries(), ["build/icon.png", stamped]])),
  );
  assert.equal(result.ok, false);
  assert.deepEqual(result.details.notImages, ["build/icon.png"]);
  assert.match(result.problems.join("\n"), /build\/icon\.png 不是有效图像/);
});

test("a clean icon.png passes the image-magic check", (t) => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  const result = checkPackagedAsarIntegrity(
    writeAsar(t, buildAsar([...goodEntries(), ["build/icon.png", png]])),
  );
  assert.equal(result.ok, true, result.problems.join("\n"));
  assert.deepEqual(result.details.notImages, []);
});

test("repo paths leaking into the archive are reported", (t) => {
  // electron-builder 平台 `files` 只写否定项时会 prepend `**/*`，整个仓库进包
  // （实测 2.4 GB）——长度/哈希都自洽，只有路径集合能看出来。
  const entries = [...goodEntries(), [".next/standalone/server.js", "leaked"]];
  const result = checkPackagedAsarIntegrity(writeAsar(t, buildAsar(entries)));
  assert.equal(result.ok, false);
  assert.deepEqual(result.details.unexpected, [".next/standalone/server.js"]);
  assert.match(result.problems.join("\n"), /混进了不该进包的路径/);
});
