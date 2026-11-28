import assert from "node:assert/strict";
import test from "node:test";
import { BUNDLE_FORMAT, buildBundle, bundleSummary, parseBundle, sha256 } from "./session-bundle.ts";

const base = {
  createdAt: "2026-11-28T10:00:00.000Z",
  app: { name: "piforge", version: "0.12.3" },
  env: { node: "24.20.0", platform: "win32", arch: "x64" },
  session: { title: "fix flaky test", sourceFile: "sessions/abc.jsonl" },
  workspace: { root: "D:/Pi/PiForge", branch: "main", head: "d728b26f00", dirtyFiles: ["a.ts"] },
  grants: { paths: ["lib/"], hosts: ["api.github.com"], network: true },
  reproduce: ["npm run verify -- --changed"],
};

test("来回一趟：manifest 与内容都保持一致", () => {
  const text = buildBundle({ manifest: base, contents: { "transcript.md": "# hi\n", "diff.patch": "diff --git a b\n" } });
  const parsed = parseBundle(text);
  assert.equal(parsed.manifest.format, BUNDLE_FORMAT);
  assert.equal(parsed.contents.get("transcript.md")?.toString("utf8"), "# hi\n");
  assert.deepEqual(
    parsed.manifest.files.map((file) => file.path),
    ["diff.patch", "transcript.md"],
  );
});

test("出口自动脱敏：密钥不会进 bundle", () => {
  const text = buildBundle({
    manifest: base,
    contents: { "transcript.md": "key sk-abcdef123456 leaked" },
    secrets: [{ name: "OPENAI_API_KEY", value: "sk-abcdef123456" }],
  });
  assert.ok(!text.includes("sk-abcdef123456"), "bundle 里仍有明文密钥");
  const parsed = parseBundle(text);
  assert.equal(parsed.contents.get("transcript.md")?.toString("utf8"), "key sk-…56 leaked");
});

test("校验挡得住被改过的内容", () => {
  const text = buildBundle({ manifest: base, contents: { "a.txt": "original" } });
  const tampered = text.replace(
    `"${Buffer.from("original").toString("base64")}"`,
    `"${Buffer.from("tampered").toString("base64")}"`,
  );
  assert.throws(() => parseBundle(tampered), /校验失败|字节数不符/);
});

test("非法 format 直接拒绝", () => {
  assert.throws(() => parseBundle(JSON.stringify({ manifest: { format: "zip" } })), /不是 piforge-session-bundle/);
  assert.throws(() => parseBundle("{}"), /不是 piforge-session-bundle/);
});

test("bundleSummary 把该看的信息都列出来（不泄露内容）", () => {
  const parsed = parseBundle(buildBundle({ manifest: base, contents: { "a.txt": "x" } }));
  const lines = bundleSummary(parsed.manifest).join("\n");
  assert.match(lines, /app: piforge 0\.12\.3/);
  assert.match(lines, /workspace: main @ d728b26f00/);
  assert.match(lines, /grant hosts: api\.github\.com/);
  assert.match(lines, /reproduce: npm run verify -- --changed/);
  assert.equal(lines.includes("a.txt (1B)"), true);
});

test("sha256 稳定", () => {
  assert.equal(sha256("abc"), sha256(Buffer.from("abc")));
  assert.equal(sha256("abc").length, 64);
});
