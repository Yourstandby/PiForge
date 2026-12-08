import assert from "node:assert/strict";
import test from "node:test";
import {
  IMAGE_OMITTED_MARKER,
  createImageHistoryPass,
  imageHistoryEnabled,
  imagePlaceholder,
  keepImageTurns,
  trimHistoricalImages,
} from "./image-history.ts";

interface Entry {
  id?: string;
  type?: string;
  targetId?: string;
  message?: { role?: string; content?: unknown };
}

/** 最小可用的假 SessionManager：appendContextEdit 会把 context_edit 记进 branch。 */
function makeManager(branch: Entry[]) {
  const edits: Array<{ id: string; content: unknown }> = [];
  return {
    edits,
    getBranch: () => branch,
    appendContextEdit(id: string, edit: unknown) {
      edits.push({ id, content: (edit as { content: unknown }).content });
      branch.push({ type: "context_edit", targetId: id });
    },
  };
}

function userWithImage(id: string, text: string, images = 1): Entry {
  return {
    id,
    type: "message",
    message: {
      role: "user",
      content: [
        { type: "text", text },
        ...Array.from({ length: images }, () => ({ type: "image", data: "AAA", mimeType: "image/png" })),
      ],
    },
  };
}

test("只省略最近 keep 条之外的图片，正文块原样保留", () => {
  const branch: Entry[] = [userWithImage("m1", "第一张"), userWithImage("m2", "第二张"), userWithImage("m3", "第三张")];
  const manager = makeManager(branch);
  const result = trimHistoricalImages(manager, { keep: 2 });
  assert.deepEqual(result, { edited: 1, omitted: 1 });
  assert.equal(manager.edits.length, 1);
  assert.equal(manager.edits[0]!.id, "m1");
  const content = manager.edits[0]!.content as Array<{ type: string; text?: string }>;
  /* 顺序不变：文字在前，图片位换成占位文本。 */
  assert.deepEqual(content[0], { type: "text", text: "第一张" });
  assert.equal(content[1]!.type, "text");
  assert.match(String(content[1]!.text), /第 1 张图已从上下文省略/);
});

test("幂等：跑第二遍不再改写已省略的条目", () => {
  const branch: Entry[] = [userWithImage("m1", "a"), userWithImage("m2", "b"), userWithImage("m3", "c")];
  const manager = makeManager(branch);
  assert.equal(trimHistoricalImages(manager, { keep: 1 }).edited, 2);
  const before = manager.edits.length;
  assert.deepEqual(trimHistoricalImages(manager, { keep: 1 }), { edited: 0, omitted: 0 });
  assert.equal(manager.edits.length, before);
});

test("keep=0 时全部省略；没有图片的消息一条都不碰", () => {
  const branch: Entry[] = [
    userWithImage("m1", "x", 2),
    { id: "m2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "只说话" }] } },
  ];
  const manager = makeManager(branch);
  assert.deepEqual(trimHistoricalImages(manager, { keep: 0 }), { edited: 1, omitted: 2 });
  assert.equal(manager.edits.length, 1);
});

test("maxPerPass 限制单次改写条数，剩下的留给下一轮", () => {
  const branch: Entry[] = [userWithImage("m1", "a"), userWithImage("m2", "b"), userWithImage("m3", "c")];
  const manager = makeManager(branch);
  assert.deepEqual(trimHistoricalImages(manager, { keep: 0, maxPerPass: 1 }), { edited: 1, omitted: 1 });
});

test("createImageHistoryPass：开关、出错都退回 null，不抛给调用方", () => {
  const branch: Entry[] = [userWithImage("m1", "a"), userWithImage("m2", "b")];
  const manager = makeManager(branch);
  const pass = createImageHistoryPass(manager, { keep: 0, env: {}, onError: () => {} });
  assert.deepEqual(pass.pass(), { edited: 2, omitted: 2 });
  /* 已经全部省略：再跑一遍是空操作。 */
  assert.deepEqual(pass.pass(), { edited: 0, omitted: 0 });

  const off = createImageHistoryPass(makeManager([userWithImage("m3", "c")]), {
    env: { PIFORGE_IMAGE_HISTORY: "0" },
  });
  assert.equal(off.pass(), null);

  const errors: unknown[] = [];
  const broken = createImageHistoryPass(
    {
      getBranch: () => {
        throw new Error("branch exploded");
      },
      appendContextEdit: () => {},
    },
    { env: {}, onError: (error) => errors.push(error) },
  );
  assert.equal(broken.pass(), null);
  assert.equal(errors.length, 1);
});

test("占位符自识别 + 环境开关", () => {
  assert.ok(imagePlaceholder(2).startsWith(IMAGE_OMITTED_MARKER));
  assert.equal(imageHistoryEnabled({}), true);
  assert.equal(imageHistoryEnabled({ PIFORGE_IMAGE_HISTORY: "0" }), false);
  assert.equal(keepImageTurns({}), 2);
  assert.equal(keepImageTurns({ PIFORGE_IMAGE_HISTORY_KEEP: "5" }), 5);
  /* 非法值不猜，退回默认，别把图片全丢了。 */
  assert.equal(keepImageTurns({ PIFORGE_IMAGE_HISTORY_KEEP: "abc" }), 2);
  assert.equal(keepImageTurns({ PIFORGE_IMAGE_HISTORY_KEEP: "-3" }), 2);
});
