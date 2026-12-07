import assert from "node:assert/strict";
import test from "node:test";
import {
  createDesktopAutonomyFactory,
  desktopAutonomyInlineExtension,
} from "./desktop-autonomy-extension.ts";
import { AUTONOMY_GUIDELINES } from "./prompts/autonomy.ts";

type Handler = (event: { systemPromptOptions: { promptGuidelines?: string[] } }) => unknown;

function harness(options: { enabled?: () => boolean } = {}) {
  let handler: Handler | null = null;
  createDesktopAutonomyFactory(options)({
    on: (event: string, fn: Handler) => {
      if (event === "before_agent_start") handler = fn;
    },
  } as never);
  const run = (existing?: string[]) => {
    const systemPromptOptions: { promptGuidelines?: string[] } = existing
      ? { promptGuidelines: [...existing] }
      : {};
    handler!({ systemPromptOptions });
    return systemPromptOptions.promptGuidelines ?? [];
  };
  return { run };
}

test("autonomy guidelines are appended once and stay idempotent", () => {
  const { run } = harness();
  const first = run();
  assert.deepEqual(first, [...AUTONOMY_GUIDELINES]);
  const again = run(first);
  assert.equal(again.length, AUTONOMY_GUIDELINES.length, "重复注入不会叠加");
});

test("existing guidelines are preserved in order", () => {
  const { run } = harness();
  const merged = run(["--keep-me--"]);
  assert.equal(merged[0], "--keep-me--");
  assert.deepEqual(merged.slice(1), [...AUTONOMY_GUIDELINES]);
});

test("the collab switch also turns the block off", () => {
  const { run } = harness({ enabled: () => false });
  assert.deepEqual(run(), []);
});

test("hard boundaries are spelled out (发布 / 删数据 / 越权 / 花钱)", () => {
  const boundary = AUTONOMY_GUIDELINES.find((line) => line.includes("硬边界"));
  assert.ok(boundary, "必须有一条硬边界清单");
  for (const keyword of ["force push", "发布", "删用户数据", "越权"]) {
    assert.ok(boundary!.includes(keyword), `硬边界缺 ${keyword}`);
  }
});

test("guidelines are static: no timestamps, ids or absolute paths leak into the prefix", () => {
  for (const line of AUTONOMY_GUIDELINES) {
    assert.doesNotMatch(line, /\d{10,}/, `unexpected timestamp-like token: ${line}`);
    assert.doesNotMatch(line, /[A-Za-z]:\\\\|\\\\Users\\\\|\/home\//, `unexpected absolute path: ${line}`);
    assert.ok(line.length > 20, "each guideline must carry an actionable instruction");
  }
});

test("inline extension is named and exposes a factory", () => {
  const ext = desktopAutonomyInlineExtension();
  assert.equal(typeof ext, "object");
  assert.equal("name" in ext && ext.name, "desktop-autonomy");
  assert.equal("factory" in ext && typeof ext.factory, "function");
});
