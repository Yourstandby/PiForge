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
  assert.match(lastRule(".node-name"), /Inter/);
  assert.match(lastRule(".node-role"), /Inter/);
  assert.match(lastRule(".node-log"), /Inter/);
  /* 数字反而必须等宽 + tabular：否则秒数跳动时整行会抖。 */
  assert.match(lastRule(".node-pct"), /mono/i);
  assert.match(lastRule(".node-pct"), /tabular-nums/);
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
