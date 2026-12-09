/**
 * 结构护栏：泳道状态不该在对话流里刷屏；头像必须点得开、改得动。
 *
 * 为什么钉住：
 *   1. Host 每切一次泳道就往黑板写一条记录，人来回切三次，左栏就多六行
 *      「进入协作模式 / 退出协作模式」——它是状态，不是谁说的话；
 *   2. 这些记录的作者是 agent:<sessionId>，人认不出是谁，"这条谁发的"的疑问
 *      正好落在头像上，所以头像既要稳定派生，也要能在原地换成另一张。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isLaneRef } from "../../lib/collab/model.ts";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");
const stream = read("components/collab/CollabStream.tsx");
const model = read("lib/collab/model.ts");

test("泳道痕迹被认出来：只有 mode:collab / mode:solo 算", () => {
  assert.equal(isLaneRef(["mode:collab"]), true);
  assert.equal(isLaneRef(["mode:solo"]), true);
  assert.equal(isLaneRef([" mode:collab "]), true, "ref 可能带空格");
  assert.equal(isLaneRef(["task:t1", "mode:collab"]), true);
  assert.equal(isLaneRef(["mode:custom"]), false, "别的 mode: 不是泳道");
  assert.equal(isLaneRef(undefined), false);
  assert.equal(isLaneRef([]), false);
});

test("黑板记录进流水前先滤掉泳道条", () => {
  assert.ok(
    model.includes("if (isLaneRef(entry.refs)) continue;"),
    "buildView 的 board 循环里必须跳过泳道条，否则左栏被「进入/退出协作模式」刷满",
  );
  assert.ok(
    model.includes("export function isLaneRef(") &&
      model.includes("/^mode:(collab|solo)$/"),
    "判定只认这两条 ref：板尾这条 ref 还是 readLane 恢复泳道的事实来源，不能一起清掉",
  );
});

test("对话流里的头像点得开，改完立刻生效", () => {
  assert.ok(stream.includes("<AvatarPicker id={group.authorId}"), "头像要能就地打开选择器");
  assert.ok(
    stream.includes("setAvatarFor((current) => (current === group.authorId ? null : group.authorId))"),
    "再点一次要能收起，不能只能靠点别处",
  );
  assert.ok(
    stream.includes("avatar={avatarForId(group.authorId)}"),
    "认不出的作者也要有稳定派生的一张脸（avatarForId 按 id 哈希）",
  );
  const picker = read("components/collab/AvatarPicker.tsx");
  for (const call of ["setAvatarOverride(id, item.id)", "setAvatarDataUrl(id, await readAsDataUrl(file))"]) {
    assert.ok(picker.includes(call), "选择器要走与抽屉同一套覆盖存储：" + call);
  }
  assert.ok(
    picker.includes("setAvatarOverride(id, null)"),
    "要能恢复默认，否则选错了没法回头",
  );
});
