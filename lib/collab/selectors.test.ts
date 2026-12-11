/**
 * 视图派生：这三张表原来是长在 CollabBoard 里的现算逻辑。
 *
 * 挪出来的原因不是"更好看"：同一个派生写两遍就会在两栏给出两个答案；
 * 返回新对象还会让 memo 的浅比较永远不相等（每张卡每次都重画）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gateTargetsOf, latestToolByAgent, nextByAgentOf, recentToolsByAgent, roleTextOf } from "./selectors.ts";
import type { CollabAgent, CollabHandoff, CollabStreamItem } from "./model.ts";

const tool = (authorId: string, text: string, at: number): CollabStreamItem =>
  ({ kind: "tool", authorId, text, at, id: authorId + at }) as unknown as CollabStreamItem;
const note = (authorId: string, at: number): CollabStreamItem =>
  ({ kind: "board", authorId, text: "x", at, id: "b" + at }) as unknown as CollabStreamItem;

test("最近一次工具调用：每人取最后一条，非工具条目不算", () => {
  const pulse = latestToolByAgent([
    tool("session:s", "read", 1),
    note("session:s", 2),
    tool("session:s", "edit", 3),
    tool("sub:1", "bash", 4),
  ]);
  assert.equal(pulse["session:s"]?.text, "edit", "后出现的覆盖先出现的");
  assert.equal(pulse["session:s"]?.at, 3);
  assert.equal(pulse["sub:1"]?.text, "bash");
  assert.equal(Object.keys(pulse).length, 2, "没有工具调用的作者不出现");
});

test("准入条件指到具体的人：没通过的那几条才点得开", () => {
  const agent = (patch: Partial<CollabAgent>) => ({ id: "a", name: "a", ...patch }) as CollabAgent;
  const agents = [
    agent({ id: "s1", status: "working" }),
    agent({ id: "s2", status: "blocked", unverified: true }),
    agent({ id: "s3", status: "idle" }),
  ];
  const targets = gateTargetsOf(agents, { blockedBy: ["verified", "running", "deliver"] });
  assert.deepEqual(targets.verified, ["s2"], "未通过校验的人才解释得了这条");
  assert.deepEqual(targets.running, ["s1"], "在跑的人解释「没有运行中的 Agent」");
  assert.equal(targets.deliver, undefined, "纯黑板条件不该给出假目标");
});

test("最近几条工具：按人分组、保留新的几条、带上成/败语气", () => {
  const withTone = (authorId: string, text: string, at: number, tone: string) =>
    ({ kind: "tool", authorId, text, at, tone, id: authorId + at }) as unknown as CollabStreamItem;
  const map = recentToolsByAgent([
    withTone("session:s", "read", 1, "ok"),
    withTone("session:s", "edit", 2, "ok"),
    withTone("session:s", "bash", 3, "fail"),
    withTone("session:s", "grep", 4, "info"),
    note("session:s", 5),
  ]);
  /* 只留最近 limit 条（默认 3），丢掉更早的 read。 */
  assert.deepEqual(map["session:s"]?.map((tool) => tool.text), ["edit", "bash", "grep"]);
  assert.equal(map["session:s"]?.[1]?.tone, "fail", "失败的那次要能染红");
  assert.equal(Object.keys(map).length, 1);
  assert.equal(recentToolsByAgent([], 3)["session:s"], undefined);
});

test("交接去向：解析不到目标的人不进来（不留空箭头）", () => {
  const byId = {
    "session:s": { id: "session:s", name: "Director" },
    "sub:1": { id: "sub:1", name: "Coder", inbound: "spec" },
  } as unknown as Record<string, CollabAgent>;
  const handoffs = [
    { from: "session:s", to: "sub:1" },
    { from: "sub:1", to: "sub:missing" },
  ] as CollabHandoff[];
  const next = nextByAgentOf(handoffs, byId);
  assert.deepEqual(next["session:s"], { name: "Coder", label: "spec" });
  assert.equal(next["sub:1"], undefined, "目标不存在时不写半截交接");
});

test("角色行：职责 > 主 Agent > 任务 > 状态文案", () => {
  const agent = (patch: Partial<CollabAgent>) => ({ seat: "subagent", task: "", ...patch }) as CollabAgent;
  assert.equal(roleTextOf(agent({ role: "实现", task: "t" }), "Idle"), "实现");
  assert.equal(roleTextOf(agent({ seat: "parent", task: "t" }), "Idle"), "主 Agent");
  assert.equal(roleTextOf(agent({ task: "写测试" }), "Idle"), "写测试");
  assert.equal(roleTextOf(agent({}), "Idle"), "Idle", "什么都没写就退回状态文案");
});

test("组件只是消费者：派生不再长在 CollabBoard 里", () => {
  const board = readFileSync(join(process.cwd(), "components/collab/CollabBoard.tsx"), "utf8");
  assert.ok(board.includes("latestToolByAgent(view.stream)"), "最近工具走 selectors");
  assert.ok(board.includes("nextByAgentOf(view.handoffs, view.byId)"), "交接去向走 selectors");
  assert.ok(board.includes("roleTextOf(agent, t(STATUS_KEY[agent.status]))"), "角色行走 selectors");
  assert.equal(
    board.includes("out[item.authorId] = { text: item.text, at: item.at };"),
    false,
    "组件里不该再留一份自己的汇总逻辑",
  );

  /* 左右互定位：点右边的人，左边要滚过去；反之亦然。 */
  const thread = readFileSync(join(process.cwd(), "components/collab/TaskThread.tsx"), "utf8");
  assert.ok(
    thread.includes(`host.querySelectorAll<HTMLElement>('[data-agent="'`),
    "右栏选中后左栏要滚到那个人的最后一条",
  );
  assert.ok(
    board.includes(`host.querySelector<HTMLElement>('[data-node="'`),
    "左栏点名字后右栏要把节点滚进视野",
  );
  /* 卡片上要铺开这一轮的工具链路，而不是只有「最近一条」。 */
  assert.ok(board.includes("recentToolsByAgent(view.stream)"), "最近几条工具走 selectors");
  assert.ok(board.includes("recent={toolsByAgent[agent.id] ?? null}"), "要传进节点卡");
  assert.ok(board.includes('className="node-tools"'), "卡片要画这一行");
  /* 待办落点：未决提问的作者节点下面直接给答案按钮（左栏有 DecisionPrompt，右栏原来没有）。 */
  assert.ok(board.includes("ask && ask.agentId === agent.id"), "答案要挂在提问作者那张卡上");
  /* 答案按钮抽成了 AskChoices（最多 4 条），语义不变：点下去必须真的回调 onDecide。 */
  assert.ok(board.includes("onPick={(choice) => onDecide?.(choice)}"), "点了要能真的放行");
  assert.ok(board.includes('className="node-ask"'), "要有可样式化的容器");
  /* 持续连线：一次性光点之后，链路形状仍留在板上。 */
  assert.ok(board.includes('data-link={nextOf(agent.id) ? "true" : "false"}'), "有交接去向的人要常亮");
  /**
   * 先归一换行再断言。
   *
   * 仓库里所有 CSS 都是 CRLF（git autocrlf），而这里断言的是多行片段：
   * 直接拿原串比对，永远匹配不上 —— 这不是「动效丢了」，是断言自己写错了换行，
   * 于是这条测试长期红着，谁都不敢信。
   */
  const css = readFileSync(join(process.cwd(), "app/collab-patches.css"), "utf8").replace(/\r\n/g, "\n");
  assert.ok(css.includes('.slot[data-link="true"]::before'), "常亮样式要落在补丁层");
  /* 方向：沿导轨持续流动的一小段亮线，且必须带退让。 */
  assert.ok(board.includes('<span className="link-flow"'), "有去向的节点要渲染流动线");
  assert.ok(css.includes("@keyframes collab-link-flow"), "流动线要有自己的 keyframes");
  assert.ok(
    css.includes('.pf-collab.pf-collab .app[data-motion="off"] .link-flow'),
    "data-motion=off 要停掉流动",
  );
  assert.ok(
    css.includes("@media (prefers-reduced-motion: reduce) {\n  .pf-collab.pf-collab .link-flow"),
    "reduced-motion 要停掉流动",
  );
  /* 自动聚焦：新开工的人要自己滚进视野。 */
  assert.ok(board.includes("const workingIds = useRef<Set<string>>(new Set());"), "要记住谁已经在跑");
  assert.ok(board.includes('node?.scrollIntoView({ block: "nearest" });'), "新开工的节点要滚进来");

  /* 准入项可下钻：没通过且能指到人时，点它跳到第一个卡住的人。 */
  assert.ok(board.includes("gateTargetsOf(view.agents, view.gate)"), "条件到人的映射走 selectors");
  assert.ok(board.includes("if (stuck[0]) onPick?.(stuck[0]);"), "条件行点击要跳人");
});
