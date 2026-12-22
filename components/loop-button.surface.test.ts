import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildLoopPrompt, LOOP_PROMPT } from "../lib/loop-prompt.ts";

const root = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

test("Loop 按钮挂在对话栏右上角，且按当前会话投 prompt", () => {
  const surface = read("components/ChatSurface.tsx");
  assert.match(surface, /<LoopButton/, "按钮必须由对话栏渲染");
  assert.match(surface, /loopSlot=\{loopButton\}/);
  // 默认在输入框右上角；技能 badge 出现时同一行居右，必须排在附件/队列之前
  const composer = read("components/Composer.tsx");
  assert.ok(!composer.includes('className="absolute right-2.5 top-2.5 z-20 flex"'), "不能再用 absolute 浮层");
  assert.match(composer, /\{loopSlot && <div className="ml-auto shrink-0">\{loopSlot\}<\/div>\}/);
  assert.match(composer, /\(sessionSkills\.length > 0 \|\| loopSlot\) &&/);
  const loopRow = composer.indexOf('className="mb-2 flex flex-wrap items-center gap-1.5 px-1"');
  assert.ok(loopRow > 0 && loopRow < composer.indexOf("{(images.length > 0 || pendingImages.length > 0) && ("), "Loop 行必须在附件/队列之前，默认落在右上角");
  assert.ok(!read("components/SessionTabBar.tsx").includes("LoopButton"), "不能再挂在标签栏");
  const wb = read("components/Workbench.tsx");
  // 必须走 ChatSurface 的发送路径：直连 API 会绕过乐观气泡与运行态上报
  assert.match(wb, /const send = tabSendersRef\.current\.get\(key\)/);
  assert.match(wb, /send\(buildLoopPrompt\(goal, tier\)\)/);
  assert.ok(!wb.includes("message: buildLoopPrompt(goal)"), "不能直连 /api/agent/<id> 发 prompt");
  assert.match(surface, /onRegisterSend\(\(text: string\) => void handleSendRef\.current\(text\)\)/);
  assert.match(wb, /onRegisterSend=\{handlers\.onRegisterSend\}/);
});

test("按钮带待批数字，动作后立刻刷新状态（不等 15s）", () => {
  const wb = read("components/Workbench.tsx");
  assert.ok(wb.includes("refreshLoopStatusRef.current()"), "start/stop 收尾都要刷一次");
  assert.match(wb, /setLoopPending\(data\.pendingApprovals\?\.length \?\? 0\)/);
  assert.match(read("components/LoopButton.tsx"), /\{!!pending && <span className="font-mono/);
});

test("有待批时点按钮 = 去批准入口（不是又开一轮 loop）", () => {
  assert.match(read("components/LoopButton.tsx"), /onClick=\{pending \? onOpenPending : running \? onStop : onStart\}/);
  assert.match(read("components/Workbench.tsx"), /onOpenLoopPending=\{\(\) => handleCollaborationChange\("collab"\)\}/);
});

test("loop 在跑时按钮变成停止，点它中断本会话这一轮", () => {
  const wb = read("components/Workbench.tsx");
  assert.match(wb, /\{ type: "abort" \}/);
  // 跑没跑跟会话自己的一轮走（账本的 finishedAt 搜索循环不会写，会永远停在「停止」）
  assert.match(wb, /!!loopKeys\[activeKey\]/);
  assert.match(wb, /tabActivity\[activeKey\]\?\.live === "running"/);
  assert.ok(!wb.includes("setLoopRunning("), "不能再靠 iteration.finishedAt 判运行态");
  const btn = read("components/LoopButton.tsx");
  assert.match(btn, /onClick=\{pending \? onOpenPending : running \? onStop : onStart\}/);
});

test("启动指令要求先开迭代，否则指示灯不亮", () => {
  assert.match(read("lib/loop-prompt.ts"), /iteration_start/);
});

test("启动指令是搜索循环：读 .pi/search.json，按分数留或回滚", () => {
  const prompt = read("lib/loop-prompt.ts");
  assert.match(prompt, /\.pi\/search\.json/);
  assert.match(prompt, /results\.tsv/);
  assert.match(prompt, /git reset --hard/);
  assert.match(prompt, /frozen/);
  assert.ok(!prompt.includes("loop_run"), "搜索循环不该再让 agent 去调 DAG 调度器");
});

test("没目标不发 loop 指令；这一轮还在跑也不再往队列里堆", () => {
  const wb = read("components/Workbench.tsx");
  assert.match(wb, /const goal = \(drafts\[key\] \?\? ""\)\.trim\(\)/);
  assert.match(wb, /if \(!goal\) \{\s*\n\s*setLoopError\(t\("loop\.needGoal"\)\)/);
  assert.match(wb, /live === "running" \|\| live === "waiting"/);
  assert.match(wb, /setLoopError\(t\("loop\.runningHint"\)\)/);
});

test("点停止同时关掉迭代账本，按钮才不会永远停在「停止 Loop」", () => {
  const wb = read("components/Workbench.tsx");
  assert.match(wb, /fetch\("\/api\/loop\/abort"[\s\S]{0,120}JSON\.stringify\(\{ cwd: activeCwd \}\)/);
  assert.ok(read("app/api/loop/abort/route.ts").includes('.call("loop.abort"'));
  assert.ok(read("contract/methods.ts").includes('"loop.abort"'));
});

test("被拦下的原因要看得见（不是只藏在 title 里）", () => {
  assert.match(read("components/LoopButton.tsx"), /role="alert"/);
});

test("buildLoopPrompt 把目标放最前，后面接契约与循环步骤", () => {
  const prompt = buildLoopPrompt("把 p95 降到 50ms 以内");
  assert.ok(prompt.startsWith("目标"));
  assert.ok(prompt.includes("把 p95 降到 50ms 以内"));
  assert.ok(prompt.includes(LOOP_PROMPT));
  const body = prompt.slice(prompt.indexOf(LOOP_PROMPT));
  assert.ok(!body.includes("三行"), "目标已由用户给，不再让模型先写三行");
});

test("实验开关默认关：关掉时按钮、面板读数与人审按钮一起收起", () => {
  assert.match(read("lib/desktop-settings.ts"), /loopEnabled: false/);
  assert.match(
    read("agent-host/rpc-manager.ts"),
    /desktopLoopInlineExtension\(\{ isEnabled: \(\) => desktop\.loopEnabled === true \}\)/,
  );
  assert.match(read("components/Workbench.tsx"), /onStartLoop=\{\s*loopEnabled/);
  assert.match(read("components/collab/CollabSurface.tsx"), /\{loopEnabled && <LoopIterationBar/);
  assert.match(read("components/collab/LoopApprovalActions.tsx"), /if \(!loopEnabled\) return null/);
  const dict = read("lib/i18n/dictionaries.ts");
  for (const key of ["settings.runtime.loop", "settings.runtime.loopHint"]) {
    assert.equal(dict.split(`"${key}":`).length - 1, 2, key);
  }
});

test("ask_user：模型能弹可点选项，不再绑 loop 实验开关", () => {
  const ask = read("agent-host/desktop-ask-extension.ts");
  assert.match(ask, /name: ASK_USER_TOOL_NAME/);
  assert.match(ask, /await ctx\.ui\.select\(question, marked\)/);
  assert.match(ask, /raw\.length < 2/);
  // defaultActive:false 会把工具从模型的工具列表摘掉 —— 模型看不到就没有选择框
  assert.match(ask, /defaultActive: true/);
  // 工具预设名单才是最终闸门：不在 PRESET_DEFAULT/FULL 里照样被 setActiveToolsByName 摘掉
  assert.match(read("lib/approval-policy.ts"), /"ask_user"/);
  // 主对话也要用得上：系统提示词里得有一条规则，否则模型不会主动去问
  assert.match(ask, /pi\.on\("before_agent_start"/);
  assert.match(ask, /ASK_GUIDELINE/);
  assert.match(
    read("agent-host/rpc-manager.ts"),
    /desktopAskInlineExtension\(\{ isEnabled: \(\) => desktop\.askUserEnabled !== false \}\)/,
  );
  assert.match(read("lib/desktop-settings.ts"), /askUserEnabled: true/);
  assert.match(read("components/GeneralSettingsModal.tsx"), /saveAskUserEnabled/);
  assert.match(read("lib/loop-prompt.ts"), /ask_user/);
});

test("选项对话框整行可点、推荐项高亮、数字键直选", () => {
  const dialog = read("components/ExtensionUiDialog.tsx");
  assert.match(dialog, /role="listbox"/);
  assert.match(dialog, /role="option"/);
  assert.match(dialog, /data-option-index=/);
  assert.match(dialog, /splitRecommended/);
  assert.ok(dialog.includes("/^[1-9]$/.exec(event.key)"), "数字键 1–9 直选");
  assert.match(dialog, /event\.key !== "Escape"/);
});

test("ask 面板内联在输入框上方（T3 式），不遮罩不抢焦点", () => {
  const dialog = read("components/ExtensionUiDialog.tsx");
  assert.match(dialog, /ui-ask-panel/);
  assert.match(dialog, /item\.description/, "选项带一行说明");
  assert.match(dialog, /isEditableTarget\(event\.target\) && !event\.altKey/, "输入框里打数字不算选中");
  // select 面板不能是 aria-modal 弹窗，也不能挂在 backdrop 里
  const inline = dialog.slice(dialog.indexOf("request.method === \"select\""), dialog.indexOf("aria-modal"));
  assert.ok(!inline.includes("aria-modal") && !inline.includes("fixed inset-0"), "select 不遮挡正文");
  const surface = read("components/ChatSurface.tsx");
  assert.match(surface, /chat\.extensionUiRequest\?\.method === "select" && \(/);
  assert.match(surface, /chat\.extensionUiRequest\?\.method === "select" \? null : chat\.extensionUiRequest/);
  // 选项说明走「标签\n说明」：桥接只能传字符串数组
  assert.match(read("agent-host/desktop-ask-extension.ts"), /label \+ "\\n" \+ description/);
});

test("「自己输入」项换成统一铅笔图标并展开输入框（不吃 emoji）", () => {
  const dialog = read("components/ExtensionUiDialog.tsx");
  assert.match(dialog, /CUSTOM_LABEL/, "识别 自己输入/Other 这类选项");
  assert.match(dialog, /<Pencil size=\{9\}/, "用 lucide 铅笔图标代替 emoji");
  assert.match(dialog, /customOpen && \(/, "选中后原地展开输入框");
  // 自定义答案不该被选项映射截断成第一行
  assert.match(read("agent-host/desktop-ask-extension.ts"), /chosen \? chosen\.label : answer\.trim\(\)/);
  const dict = read("lib/i18n/dictionaries.ts");
  assert.equal(dict.split('"dialog.customAnswer":').length - 1, 2);
});

test("Loop 的 i18n key 中英都有", () => {
  const dict = read("lib/i18n/dictionaries.ts");
  for (const key of ["loop.start", "loop.busy", "loop.startHint", "loop.stop", "loop.stopHint", "loop.lastOutcome", "loop.pendingHint", "loop.needGoal", "loop.runningHint"]) {
    assert.equal(dict.split(`"${key}":`).length - 1, 2, key);
  }
});
