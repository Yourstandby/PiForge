/**
 * 结构护栏：红框那组「泳道」按钮必须和标签栏的视图开关区分开，而且退出协作
 * 界面时泳道要跟着收回单 Agent。
 *
 * 为什么钉住：
 *   1. 两组按钮文案一模一样（协作 / 单 Agent），却不标一行「泳道」，人只会以为
 *      是同一个开关的副本 —— 于是「界面在协作、这里还写着单 Agent」被读成功能没接上；
 *   2. 进协作界面要**默认跟随**成协作泳道：界面在协作、工具集还是单 Agent 的
 *      全集，人只会以为开关没接上。跟随失败（主 Agent 在跑）要重试，最终失败必须
 *      写在按钮下方，不能静默留在单 Agent 泳道；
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
  assert.ok(laneSwitch.includes("notice?: string | null"), "自动跟随的结论要从外面传进来");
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

test("要读路由包在 data 里的结论，不能把成功读成「未知原因」", () => {
  const dispatch = read("lib/collab/dispatch.ts");
  assert.ok(
    dispatch.includes("const payload = wrapped.data;"),
    "POST /api/agent/[id] 回的是 { success, data }：不解这一层，ok 永远是 undefined",
  );
  assert.ok(
    dispatch.includes("payload && typeof payload === \"object\" ? payload : body"),
    "解完之后要把它当返回值，调用方才能看到 ok / mode / reason",
  );
});

test("切换被拦时把原因写在按钮下方，不静默回弹", () => {
  assert.ok(laneSwitch.includes('result.reason === "busy"'), "busy 要有人话提示");
  assert.ok(laneSwitch.includes('result.reason === "dirty"'), "dirty 要有人话提示");
  assert.ok(laneSwitch.includes("result.blockedBy ?? []"), "dirty 要把阻塞文件数写出来");
});

test("进协作界面默认跟随：把泳道推成协作，busy 要重试、失败要说话", () => {
  assert.ok(
    surface.includes('sendCollabLane(sessionId, "collab", { allowDirty: true })'),
    "进协作界面必须自动把泳道切成 collab —— 否则界面协作、工具集还是单 Agent",
  );
  assert.ok(
    surface.includes('result.reason === "busy" && attempt < 40'),
    "主 Agent 在跑时要重试，不能一次失败就留在单 Agent 泳道",
  );
  assert.ok(
    surface.includes("setLaneFollowNotice("),
    "最终失败必须说出来，静默留在单 Agent 泳道等于骗人",
  );
  assert.ok(
    surface.includes("laneFollowed.current === sessionId"),
    "跟随要按会话记：同标签换会话（sessionId 变）也必须再跟随一次",
  );
  assert.ok(
    surface.includes("notice={laneFollowNotice}"),
    "跟随失败的原因要接到泳道按钮下方的提示位上",
  );
  const enter = workbench.slice(
    workbench.indexOf("const handleCollaborationChange"),
  );
  assert.ok(
    enter.slice(0, enter.indexOf("[setCollabEnabled]")).includes("ensureCollabSessionRef.current()"),
    "进协作界面仍要预留会话（泳道要等会话 id）",
  );
});

test("手动选过泳道就让人一次：切标签回来不再被默认跟随覆盖", () => {
  assert.ok(
    surface.includes("getCollabUi(memoryKey).lane"),
    "跟随前必须先看标签级记忆里有没有人手动选过",
  );
  assert.ok(
    surface.includes("onManualSwitch={(next) => remember({ lane: next })}"),
    "手动切成功要记到标签记忆里，否则切标签回来就被覆盖",
  );
  assert.ok(
    laneSwitch.includes("props.onManualSwitch?.(settled)"),
    "按钮要在 Host 确认之后才上报选择（失败也要收手，别记错）",
  );
  assert.ok(
    read("hooks/useCollabUiMemory.ts").includes('lane: "solo" | "collab" | null'),
    "记忆里要有泳道字段",
  );
});

test("重新从标签栏进协作会清掉手动选择，默认值仍成立", () => {
  assert.ok(
    workbench.includes("patchCollabUi(activeKeyRef.current, { lane: null })"),
    "进协作时清空该标签的手动选择，否则默认跟随被永久压制",
  );
});

test("退出协作界面把泳道收回单 Agent，且不因脏工作区卡住", () => {
  assert.ok(
    read("agent-host/collab-lane.ts").includes('input.running && input.to === "collab"'),
    "busy 只拦进协作方向：退出时主 Agent 常正在跑，不能因此把人锁在协作泳道里",
  );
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
