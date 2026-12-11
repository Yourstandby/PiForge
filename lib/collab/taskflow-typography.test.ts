import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * Task Flow 版式的守卫。
 *
 * 这四条不是审美偏好，是「生成感」的具体指纹：每次改动都很容易不知不觉把它们请回来
 * （加一个小写转大写的标签、给某段小字顺手套等宽、再拼一句 · 分隔的元信息）。
 * 用测试钉住，比在 review 里靠眼睛发现可靠。
 */
const patches = readFileSync(new URL("../../app/collab-patches.css", import.meta.url), "utf8");
const board = readFileSync(new URL("../../components/collab/CollabBoard.tsx", import.meta.url), "utf8");

/**
 * 取某个类里最后一条「带字体声明」的块。
 *
 * 补丁层里同一个选择器会有多条规则：先改字体，后面又补一条只管 min-width/ellipsis
 * 的覆盖。那种规则不含 font，不该让字体断言落空。
 */
function lastFontRule(selector: string): string {
  const pattern = new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*\\{([^}]*)\\}", "g");
  let match: RegExpExecArray | null;
  let last = "";
  while ((match = pattern.exec(patches)) !== null) {
    const body = match[1] ?? "";
    if (/(^|[;{\s])font(-family)?\s*:/.test(body)) last = body;
  }
  return last;
}

/** 该选择器的任意一条规则里是否出现某个声明（补丁层会把一条规则拆成多条）。 */
function anyRule(selector: string, pattern: RegExp): boolean {
  const blocks = new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*\\{([^}]*)\\}", "g");
  let match: RegExpExecArray | null;
  while ((match = blocks.exec(patches)) !== null) {
    if (pattern.test(match[1] ?? "")) return true;
  }
  return false;
}

/** 取某个类的声明块（最后一条为准：补丁层会覆盖设计稿）。 */
function lastRule(selector: string): string {
  const pattern = new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*\\{([^}]*)\\}", "g");
  let match: RegExpExecArray | null;
  let last = "";
  while ((match = pattern.exec(patches)) !== null) last = match[1] ?? "";
  return last;
}

/** 去掉注释再断言：注释里讲这件事的文字不该被当成规则本身。 */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

test("任务流内不再对大写做修饰（uppercase 会让每个标签都在喊）", () => {
  const tail = stripComments(patches.slice(patches.indexOf("Task Flow 版式重做")));
  assert.ok(!/text-transform:\s*uppercase/.test(tail), "新版式里又出现了 uppercase");
  assert.ok(tail.includes("text-transform: none"), "缺少显式 none 覆盖设计稿里的 uppercase");
});

test("系统说的话用 Inter，等宽只留给数字与命令", () => {
  assert.match(lastFontRule(".node-name"), /Inter/);
  assert.match(lastFontRule(".node-role"), /Inter/);
  assert.match(lastFontRule(".node-log"), /Inter/);
  /* 数字反而必须等宽 + tabular：否则秒数跳动时整行会抖。 */
  assert.match(lastFontRule(".node-pct"), /mono/i);
  assert.ok(anyRule(".node-pct", /tabular-nums/), "数字必须 tabular-nums，秒数跳动时整行不抖");
});

test("板头不再拼 · 分隔的元信息，零值不显示", () => {
  /* 去掉块注释：注释里引用旧写法说明「为什么改」，不该被当成代码。 */
  const code = board.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.ok(!/nodes · /.test(code), "板头又回到了「N nodes · M active」的写法");
  assert.match(code, /boardSignals/, "副行应只列非零信号");
  assert.ok(!/files · .*todo · .*fail/.test(code), "副行又变成一串全是零的统计");
});

test("idle 不画空进度条（纯装饰且读作「没干完」）", () => {
  assert.match(board, /pctText && \(agent\.status === "working"/, "进度条的显示条件被改掉了");
});

/* ── 席位抽屉：与 Task Flow 同一套原则 ────────────────────────────────────────
 * 抽屉是同一批痕迹的集中版（全大写字段名 + 等宽包办 + 实现词），
 * 这里用同样的方式钉住，避免以后又漂回去。 */

const drawer = readFileSync(new URL("../../components/collab/CollabDrawer.tsx", import.meta.url), "utf8");

test("抽屉标签是人话，不再有 Status / Progress / Turns / Tools 字段名", () => {
  const code = drawer
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
  for (const word of ["Status", "Progress", "Turns", "Tools"]) {
    assert.ok(
      !new RegExp("<span className=\"dr-k\">" + word + "</span>").test(code),
      "抽屉标签又用回了字段名：" + word,
    );
  }
});

test("抽屉不再出现 depth / 血缘 / 挂载 这类实现词", () => {
  /* 多行块注释与 JSX 里的单行 {/* *\/} 都要去掉：解释「为什么改」的文字不该算代码。 */
  const code = drawer
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
  for (const word of ["血缘", "挂载"]) {
    assert.ok(!code.includes(word), "抽屉里又出现了实现词：" + word);
  }
  /*
   * depth 只判「印在人眼前」的那种：出现在字符串字面量里才算违规。
   * `agent.depth > 0` 这种取值表达式是正当的 —— 逻辑要用它，只是不该把
   * "depth 0" 印给用户看。
   */
  /* 限制在「同一行、引号内、不含代码符号」：跨行匹配会把 `? "…"` 这种表达式误判成文案。 */
  const printedDepth = code
    .split("\n")
    .filter((line) => /["'`][^"'`\n]*depth [^"'`\n]*["'`]/.test(line) && !line.includes("agent.depth"));
  assert.deepEqual(printedDepth, [], "抽屉又把 depth 印给用户看了");
});

test("抽屉的标签与值用 Inter，只有数字与 id 用等宽", () => {
  const tail = patches.slice(patches.indexOf("席位抽屉：与 Task Flow 同一套字体与层级"));
  const rule = (selector: string) => {
    const pattern = new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*\\{([^}]*)\\}");
    return tail.match(pattern)?.[1] ?? "";
  };
  assert.match(rule(".pf-collab.pf-collab .dr-k"), /Inter/, "标签应当用 Inter");
  assert.match(rule(".pf-collab.pf-collab .dr-v "), /Inter/, "值应当用 Inter");
  assert.match(rule(".pf-collab.pf-collab .dr-v.mono"), /mono/i, "真正的数字仍要等宽");
});

test("用量条必须占到自己的一行（.app 是三行网格）", () => {
  /*
   * 踩过一次：用量条作为 .app 的第三个子元素插入，但设计稿只声明了两行，
   * 第三个孩子落到隐式行上、被 1fr 主体挤到底边之外 —— 组件渲染了却看不见，
   * 排查了很久都以为是数据问题。这条断言就是那个坑的封条。
   */
  const tail = patches.slice(patches.indexOf("用量条必须占到自己的一行"));
  assert.match(tail, /grid-template-rows:\s*46px minmax\(0,\s*1fr\) auto/, ".app 的网格行被改回去了，用量条会再次被挤出视口");
});
