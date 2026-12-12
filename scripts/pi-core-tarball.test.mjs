import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync, gunzipSync } from "node:zlib";
import { buildUstarTar } from "./pack-pi-core-tarball.mjs";
import { parseTar } from "../electron/pi-core-update.ts";

test("自产 pi-core tgz 能被 electron 侧的 tar 解析器解开", () => {
  // 两侧必须对齐：打包用 scripts/pack-pi-core-tarball.mjs，解包用
  // electron/pi-core-update.ts 的 parseTar（装机环境没有 zip 库）。
  const entries = [
    { name: "pi-core/core.mjs", body: Buffer.from("export const a = 1;\n") },
    // 700 字节：跨一个 512 块，检验 padding。
    { name: "pi-core/chunk-ABC12345.mjs", body: Buffer.alloc(700, 7) },
    { name: "pi-core/meta.json", body: Buffer.from('{"core":"1.8.0","hostApi":1}\n') },
  ];
  const parsed = parseTar(gunzipSync(gzipSync(buildUstarTar(entries))));
  assert.deepEqual(parsed.map((entry) => entry.name), entries.map((entry) => entry.name));
  assert.equal(parsed[0].body.toString("utf8"), "export const a = 1;\n");
  assert.equal(parsed[1].body.length, 700);
  assert.equal(JSON.parse(parsed[2].body.toString("utf8")).hostApi, 1);
});

test("文件名超 100 字节直接报错（不产出坏 tar）", () => {
  assert.throws(() => buildUstarTar([{ name: `${"a".repeat(120)}.mjs`, body: Buffer.alloc(1) }]), /100 字节/u);
});
