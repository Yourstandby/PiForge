/**
 * 结构护栏：驻场卡片只许画，不许算。
 *
 * 钉的是纪律，不是像素：
 *   1. 顺序/文案/上限/tone 全来自 Host 的 card.ts —— 组件里出现 sort/slice/文案常量就是越权；
 *   2. 只用 collab 既有令牌（写过 var(--line) 这种不存在的，CSS 不报错、颜色会悄悄退化）；
 *   3. 空态与未启用态必须存在，且不渲染红条（"没启用"不是错误）；
 *   4. 路由只读：GET 转发 superagent.overview，不写库、不发外部请求。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");
const component = read("components/collab/SuperagentCard.tsx");
const route = read("app/api/superagent/route.ts");
const contract = read("contract/domains/superagent.ts");

/** collab 里真实存在的令牌（见 app/collab-v2.css）。 */
const TOKENS = new Set([
  "--accent", "--accent-soft", "--accent-ring",
  "--ink", "--ink-sub", "--ink-mut", "--ink-faint",
  "--surface", "--sunken", "--border", "--bg", "--canvas",
  "--st-work", "--st-idle", "--st-block", "--st-done",
  "--r-sm", "--r-md", "--r-lg",
  "--shadow-card", "--shadow-drawer", "--shadow-lift",
  "--fs-ui", "--fs-body", "--fs-meta", "--fs-display",
]);

test("组件只引用真实存在的令牌", () => {
  const used = [...component.matchAll(/var\((--[a-z-]+)\)/g)].map((match) => match[1]!);
  assert.ok(used.length > 0, "组件应当用令牌而不是硬编码颜色");
  for (const token of used) assert.ok(TOKENS.has(token), "用了不存在的令牌 " + token);
  assert.doesNotMatch(component, /#[0-9a-fA-F]{3,6}\b/, "不许硬编码颜色");
});

test("组件不算：没有排序、截断、上限", () => {
  assert.doesNotMatch(component, /\.sort\(/, "顺序由 Host 定");
  assert.doesNotMatch(component, /\.slice\(/, "上限由 Host 定");
  assert.doesNotMatch(component, /limit/, "上限只能来自 Host");
});

test("空态与未启用态都在：未启用有 chip + 启用说明，不画错误态", () => {
  const surface = read("components/collab/CollabSurface.tsx");
  assert.match(component, /section\.empty/, "段空态要画");
  /* 安静态由 tallies === 0 说一句话（「安静」）；原先它还额外挂「没有需要你的事」，
     同一行两个说法都说没事 —— 现在只剩一个口径。 */
  assert.match(component, /tallies === 0 \? "安静"/, "安静态要有一句话");
  assert.match(component, /const tallies = card\.counts\.open \+ card\.counts\.ended;/, "卡头只有一个计数口径");
  /* 不许再出现一个「没有需要你的事」的 JSX 文本（注释里说明历史可以）。 */
  assert.doesNotMatch(component, />没有需要你的事</, "安静态不许再说第二遍");
  assert.match(component, /"enabled" in props\.card/, "卡片本体在未启用时不渲染");
  assert.doesNotMatch(component, /role="alert"/, "未启用不是错误态");
  // 未启用必须有一枚 chip + 可照抄的启用说明，否则用户只看到"这里什么都没有"。
  // 只留一枚 chip（已启用/未启用合并）：两枚会让同一条 22px 的栏里出现两种结构，改一处忘一处。
  assert.doesNotMatch(component, /export function SuperagentDisabledChip/);
  assert.match(component, /export function SuperagentChip/);
  assert.match(component, /PIFORGE_SUPERAGENT_REPO/);
  /* 开关 ≠ 用法：卡上既要能照抄地开，也要说清开了以后人做什么（@ bot → 研判候选 → 看顺了切 auto）。
     只列环境变量的话，用户读完仍然问「这功能怎么用」。 */
  assert.match(component, /const ENABLE_FLOW/, "启用说明要带使用流程");
  assert.match(component, /would_accept/, "要说清 observe 模式只记不派");
  assert.match(component, /MODE 换成 auto/, "要说清验收后怎么切自动");
});

test("只渲染 props：不 fetch、不 import Host", () => {
  assert.doesNotMatch(component, /fetch\(/);
  assert.doesNotMatch(component, /from "[^"]*agent-host/, "注释里可以提，import 不行");
  assert.match(component, /contract\/domains\/superagent\.ts/, "类型只能来自 contract");
});

test("无障碍：region + label + 段用 labelledby + 可见焦点", () => {
  assert.match(component, /role="region"/);
  assert.match(component, /aria-label="驻场"/);
  assert.match(component, /aria-labelledby=/);
  assert.match(component, /focus-visible:outline/);
});

test("路由：GET 只读，POST 只转发 superagent.pause", () => {
  assert.match(route, /export async function GET/);
  assert.match(route, /export async function POST/);
  // 只允许这两个方法名，多一个就说明有人把写操作塞进来了
  const called = [...route.matchAll(/\.call\("([a-z.]+)"/g)].map((match) => match[1]!).sort();
  assert.deepEqual(called, ["superagent.overview", "superagent.pause"]);
  assert.doesNotMatch(route, /fetch\(/, "外部请求只能由 Host 发");
  assert.doesNotMatch(route, /writeFile|restart|reload/, "不写配置、不重启");
  assert.match(route, /no-store/, "快照必须禁用缓存");
});

test("已挂载：CollabSurface 在板头下方渲染它，且轮询有清理", () => {
  const surface = read("components/collab/CollabSurface.tsx");
  assert.match(surface, /<SuperagentCardHost/, "卡片必须真的挂上去，否则再好的组件也不存在");
  assert.match(surface, /setInterval\(load, 10_000\)/, "轮询节奏 10s，与 watchdog 同级");
  assert.match(surface, /clearInterval\(timer\)/, "卸载要清定时器");
  // 收纳是默认态：健康时只该占一枚 chip，铺开必须是人的动作。
  assert.match(surface, /SuperagentChip/);
  assert.match(surface, /useState\(false\)/, "默认收纳（open 初始 false）");
  assert.match(component, /export function SuperagentChip/);
  assert.match(surface, /fetchSuperagentCard/, "数据只从 /api 来");
});

test("展开不占网格：chip 在顶栏，内容落在脱流的浮层里", () => {
  const surface = read("components/collab/CollabSurface.tsx");
  const laid = read("app/collab-v2.css");
  /* .app 只有三个直接子元素：顶栏 / 主舞台 / 用量条。展开的内容绝不能再进网格 ——
     它一旦占一行 auto，主舞台的 minmax(0,1fr) 就被顶掉，"点开挤压画面"就是这么来的。 */
  assert.match(laid, /grid-template-rows: 44px minmax\(0, 1fr\) auto/, ".app 三行：顶栏 / 主舞台 / 用量条");
  assert.doesNotMatch(laid, /44px auto minmax\(0, 1fr\)/, ".app 不许再给驻场条留一行");
  assert.match(laid, /\.sa-pop \{[^}]*position: absolute/, "浮层必须脱流（绝对定位）");
  assert.match(surface, /className="sa-anchor"/, "chip 要包在锚点里，点外面才知道关谁");
  assert.match(surface, /className="sa-pop"/, "展开内容落在浮层里");
  assert.doesNotMatch(surface, /px-3 pb-2/, "旧的常驻驻场条必须删掉");
  /* chip 在顶栏里（工作台徽标之后、头像堆叠之前），不许回到顶栏下面自成一行。 */
  const header = surface.slice(surface.indexOf('className="demo-badge"'), surface.indexOf('className="stack"'));
  assert.match(header, /<SuperagentChip/, "chip 在顶栏药丸排里");
  assert.match(header, /className="sa-pop"/, "浮层挂在 chip 的锚点上");
  assert.match(surface, /<SuperagentDisabledHelp \/>/, "说明卡落在浮层里");
  /* 关闭路径：Esc 与点外面都要有，Esc 还要把焦点还给 chip。 */
  assert.match(surface, /event\.key !== "Escape"/, "Esc 必须能关");
  assert.match(surface, /addEventListener\("pointerdown"/, "点外面必须能关");
});
test("契约与 Host 同形：字段名只在 contract 定义一次", () => {
  for (const field of ["CardTone", "CardRow", "CardSection", "SuperagentCard", "SuperagentCardResult"]) {
    const pattern = new RegExp("export (type|interface) " + field);
    assert.match(contract, pattern, "契约缺少 " + field);
  }
  const cardSource = read("agent-host/superagent/card.ts");
  assert.match(cardSource, /contract\/domains\/superagent\.ts/, "Host 侧类型必须来自 contract，不许本地另起一份");
});
