import test from "node:test";
import assert from "node:assert/strict";
import { soloAudit } from "./delegate-audit.ts";

const CROSS = ["lib/collab/prose.ts", "agent-host/board.ts"];

test("跨两个顶层目录、没派活也没声明 → 写一条留痕，正文按目录跨度说人话", () => {
  const audit = soloAudit({ touched: CROSS, delegated: false });
  assert.equal(audit.needed, true);
  assert.equal(audit.text, "这轮改了 2 个顶层目录（lib / agent-host），没有派活也没有 solo 声明 —— 记一笔，方便事后核。");
  assert.deepEqual(audit.refs, ["solo:audit"]);
});

test("真派过活 → 不留痕、不挂 refs（哪怕跨了三个目录）", () => {
  const audit = soloAudit({
    touched: [...CROSS, "app/x.css"],
    delegated: true,
    soloReasons: ["我这块自己收"],
  });
  assert.equal(audit.needed, false);
  assert.equal(audit.text, "");
  assert.deepEqual(audit.refs, []);
});

test("人写过 solo 声明 → 不留痕，但 refs 标 solo:declared（解释过的不重复吵）", () => {
  const audit = soloAudit({
    touched: CROSS,
    delegated: false,
    soloReasons: ["这两处是同一处改动的两面"],
  });
  assert.equal(audit.needed, false);
  assert.equal(audit.text, "");
  assert.deepEqual(audit.refs, ["solo:declared"]);
});

test("只改一个顶层目录（10 个文件也算一处）→ 不需要留痕", () => {
  const touched = Array.from({ length: 10 }, (_, i) => `lib/collab/file-${i}.ts`);
  const audit = soloAudit({ touched, delegated: false });
  assert.equal(audit.needed, false);
  assert.equal(audit.text, "");
  assert.deepEqual(audit.refs, []);
});

test("空白 solo 理由不算声明：跨目录照样留痕，且不会被误标成 solo:declared", () => {
  for (const blank of ["", "   ", "\t\n"]) {
    const audit = soloAudit({ touched: CROSS, delegated: false, soloReasons: [blank] });
    assert.equal(audit.needed, true, `空白理由 ${JSON.stringify(blank)} 不该放行`);
    assert.deepEqual(audit.refs, ["solo:audit"]);
  }
});

test("多条 solo 声明取最后一条：最后一条空白视为没声明，最后一条有字才算声明", () => {
  const trailingBlank = soloAudit({
    touched: CROSS,
    delegated: false,
    soloReasons: ["早先那条不算数", "   "],
  });
  assert.equal(trailingBlank.needed, true);
  assert.deepEqual(trailingBlank.refs, ["solo:audit"]);

  const trailingReason = soloAudit({
    touched: CROSS,
    delegated: false,
    soloReasons: ["   ", "最后这条是我写的理由"],
  });
  assert.equal(trailingReason.needed, false);
  assert.deepEqual(trailingReason.refs, ["solo:declared"]);
});

test("minRoots:3 时跨两个目录不算该拆；路径风格归一后同目录只算一处", () => {
  assert.equal(soloAudit({ touched: CROSS, delegated: false }, { minRoots: 3 }).needed, false);

  // 反斜杠 / ./ 前缀由 delegate-gate 的 touchedRoots 归一，不在这里重写一份解析。
  const sameRoot = soloAudit({
    touched: ["agent-host\\a\\b.ts", "./agent-host/c.ts", "agent-host/d.ts"],
    delegated: false,
  });
  assert.equal(sameRoot.needed, false);

  const threeRoots = soloAudit({
    touched: ["agent-host/a.ts", "lib/b.ts", "app/c.css"],
    delegated: false,
  });
  assert.equal(threeRoots.needed, true);
  assert.match(threeRoots.text, /3 个顶层目录（agent-host \/ lib \/ app）/);
  assert.deepEqual(threeRoots.refs, ["solo:audit"]);
});
