import assert from "node:assert/strict";
import test from "node:test";
import { describeAttachFailures, postReset, submitBlock } from "./composer-submit.ts";

const base = { text: "", attachments: 0, posting: false, attaching: false, committing: false, hasWorkspace: true };

test("空正文且无附件 = 不能发", () => {
  assert.equal(submitBlock(base), "empty");
});

test("只有附件没文字也算一条（贴张图不该被判空）", () => {
  assert.equal(submitBlock({ ...base, attachments: 1 }), null);
});

test("有附件却没有工作区：必须拦下，否则附件整批丢掉", () => {
  assert.equal(submitBlock({ ...base, attachments: 2, hasWorkspace: false }), "no-workspace");
  assert.equal(submitBlock({ ...base, text: "只有文字", hasWorkspace: false }), null, "纯文字不需要工作区");
});

test("发送中 / 附件写入中 / 提交中都不许再发", () => {
  assert.equal(submitBlock({ ...base, text: "x", posting: true }), "busy");
  assert.equal(submitBlock({ ...base, text: "x", attaching: true }), "busy");
  assert.equal(submitBlock({ ...base, text: "x", committing: true }), "busy");
});

test("附件全部写成功：清正文与提及", () => {
  assert.deepEqual(postReset({ saved: ["a.png"], failures: [] }), {
    clearText: true,
    clearMentions: true,
    keepAttachmentNames: [],
  });
});

test("有附件没写进去：正文与提及都留着，只留失败的那几条", () => {
  const reset = postReset({
    saved: ["a.png"],
    failures: [{ name: "b.png", reason: "超过 8MB" }],
  });
  assert.equal(reset.clearText, false, "清了等于把人写好的字吞掉");
  assert.equal(reset.clearMentions, false, "提及还属于那段字");
  assert.deepEqual(reset.keepAttachmentNames, ["b.png"]);
});

test("失败原因拼成一行；没有失败返回空串", () => {
  assert.equal(describeAttachFailures([]), "");
  assert.equal(
    describeAttachFailures([
      { name: "a.png", reason: "超过 8MB" },
      { name: "b.pdf", reason: "不是图片" },
    ]),
    "a.png：超过 8MB；b.pdf：不是图片",
  );
});
