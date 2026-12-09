/**
 * 结构护栏：红框那组「泳道」按钮必须和标签栏的视图开关区分开，而且退出协作
 * 界面时泳道要跟着收回单 Agent。
 *
 * 为什么钉住：
 *   1. 两组按钮文案一模一样（协作 / 单 Agent），却不标一行「泳道」，人只会以为
 *      是同一个开关的副本 —— 于是「界面在协作、这里还写着单 Agent」被读成功能没接上；
 *   2. 进协作界面**不**该偷偷切泳道：默认单 Agent 泳道保留 edit/write/bash，人在
 *      协作面板里照样能自己动手。自动切会把写工具裁掉，这是不可接受的默认值；
 *   3. 退出协作界面必须把泳道收回单 Agent，否则界面回到普通聊天、工具集还停在
 *      协作泳道的裁剪结果上，表现就是「单 Agent 界面里 Director 写不了文件」。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");
const laneSwitch = read("components/collab/LaneSwitch.tsx");
const surface = read("components/collab/CollabSurface.tsx");
const workbench = read("components/Workbench.tsx");

test("泳道按钮带「泳道」前缀与含义说明，不与视图开关混为一谈", () => {
  assert.ok(laneSwitch.includes("label?: string"), "LaneSwitch 要接受前缀标签");
  assert.ok(laneSwitch.includes("hint?: string"), "LaneSwitch 要接受含义说明");
  assert.ok(
    laneSwitch.includes("{props.label ? ("),
    "前缀标签必须有渲染分支，光有 prop 等于没接",
  );
  assert.ok(
    surface.includes('label={t("collab.lane.label")}') &&
      surface.includes('hint={t("collab.lane.hint")}'),
    "协作面板必须把泳道的标签与说明传下去",
  );
});

test("切换被拦时把原因写在按钮下方，不静默回弹", () => {
  assert.ok(laneSwitch.includes('result.reason === "busy"'), "busy 要有人话提示");
  assert.ok(laneSwitch.includes('result.reason === "dirty"'), "dirty 要有人话提示");
  assert.ok(laneSwitch.includes("result.blockedBy ?? []"), "dirty 要把阻塞文件数写出来");
});

test("进入协作界面不自动切泳道：默认保留写工具", () => {
  const enter = workbench.slice(
    workbench.indexOf('function handleCollaborationChange'.replace("function ", "const ")),
  );
  const body = enter.slice(0, enter.indexOf("[setCollabEnabled]"));
  assert.ok(
    !/sendCollabLane\([^)]*"collab"/.test(body),
    "进协作界面时不得自动把泳道切成 collab —— 那会裁掉 edit/write/bash",
  );
  assert.ok(body.includes("ensureCollabSessionRef.current()"), "进协作界面仍要预留会话");
});

test("退出协作界面把泳道收回单 Agent，且不因脏工作区卡住", () => {
  assert.ok(
    /sendCollabLane\(sid, "solo", \{ allowDirty: true \}\)/.test(workbench),
    "退出协作必须发 collab_lane solo；dirty 时也得收回，否则写工具还不回来",
  );
  assert.ok(
    workbench.includes("releaseCollabLaneRef.current()"),
    "退出路径必须真的调到收回逻辑",
  );
});

test("打开文件这类自动回退同样走统一出口，不漏收回", () => {
  const openFile = workbench.slice(
    workbench.indexOf("const handleOpenFile = useCallback("),
    workbench.indexOf("const handleCloseFile"),
  );
  assert.ok(
    openFile.includes('handleCollaborationChange("single")'),
    "打开文件回退到单 Agent 视图时要走统一出口",
  );
  assert.ok(
    !openFile.includes("setCollabEnabled(false)"),
    "不能再旁路直接 setCollabEnabled(false)：那条路会漏掉泳道收回",
  );
});
