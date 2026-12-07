import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

function read(relative: string): string {
  return readFileSync(path.join(process.cwd(), relative), "utf8");
}

/**
 * 预留协作会话这件事有三种状态：等待、成功、失败。
 *
 * 失败态以前是静默 catch —— 于是「host 版本旧了 / 路由没注册 / cwd 不可用」全都
 * 表现成那块「还没有打开会话」的空态。这组断言钉住「失败必须可见且可重试」。
 */
test("预留失败不能被静默吞掉", () => {
  const workbench = read("components/Workbench.tsx");
  assert.ok(
    /catch \(error\)[\s\S]{0,400}setReserveFailure\(/.test(workbench),
    "预留失败要把原因写进状态，交给界面上报",
  );
  assert.ok(
    !/reserveSession\([\s\S]{0,300}catch \{\s*\/\*/.test(workbench),
    "别再写成空 catch",
  );
  assert.ok(
    /reservingRef\.current = key;[\s\S]{0,200}setReserveFailure\(null\)/.test(workbench),
    "重试前先清掉上一次的失败原因",
  );
});

test("失败原因与重试入口要传到协作面板", () => {
  const workbench = read("components/Workbench.tsx");
  assert.ok(
    /reserveError=\{[\s\S]{0,200}reserveFailure\.key === activeKey/.test(workbench),
    "只把当前标签的失败原因传下去（切走再回来不该串台）",
  );
  assert.ok(
    /onRetryReserve=\{\(\) => ensureCollabSessionRef\.current\(\)\}/.test(workbench),
    "重试就是再要一次 id —— 这个动作幂等",
  );
});

test("面板：等待态 → 失败态 → 空态，顺序不能反", () => {
  const surface = read("components/collab/CollabSurface.tsx");
  assert.ok(
    /if \(reserving\) return <ReserveWaiting \/>;[\s\S]{0,200}if \(reserveError\)[\s\S]{0,120}<ReserveFailed/.test(
      surface,
    ),
    "先画等待态，失败了才画失败态（失败态带真实原因，不能落回空态）",
  );
  assert.ok(
    /function ReserveFailed\([\s\S]{0,900}t\("collab\.reserveFailed"\)[\s\S]{0,900}onRetry/.test(
      surface,
    ),
    "失败态要有原因文案和重试按钮",
  );
});
