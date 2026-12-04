/**
 * 结构护栏：「分支」面板必须收得起来。
 *
 * 踩过的坑：面板展开后只有「再点一次那条 20px 高的标题」这一条退出路径 ——
 * 点外面不收、Esc 不收、选中分支也不收，用户的感觉就是「点了收不起来」。
 * 这里把三条退出路径和受控/非受控的统一入口都钉死。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = readFileSync(join(process.cwd(), "components/BranchNavigator.tsx"), "utf8");

test("开合只走 requestOpen（受控 open+onToggle 时通知父组件）", () => {
  assert.equal(src.includes("const requestOpen = useCallback("), true);
  assert.equal(src.includes("if (openProp !== undefined) {"), true);
  // 受控模式下必须回调父组件，否则点标题永远不生效。
  assert.equal(src.includes("if (next !== openProp) onToggle?.();"), true);
  // 除了 requestOpen 内部，组件里不许再直接改内部 state。
  const direct = src.match(/setOpenInternal\(/g) ?? [];
  assert.equal(direct.length, 1, "setOpenInternal( 只允许出现在 requestOpen 内部");
  assert.equal(src.includes("const [openInternal, setOpenInternal] = useState(false);"), true);
});

test("两条标题按钮都走同一入口，并带上 aria-expanded", () => {
  const toggles = src.match(/onClick=\{\(\) => requestOpen\(!open\)\}/g) ?? [];
  assert.equal(toggles.length, 2, "inline 与非 inline 两个标题按钮都要接上");
  assert.equal(src.includes("onToggle ? onToggle() : setOpenInternal"), false);
  assert.equal((src.match(/aria-expanded=\{open\}/g) ?? []).length, 2);
});

test("面板外面点一下 / 按 Esc 都能收起", () => {
  assert.equal(src.includes('document.addEventListener("pointerdown", onPointerDown, true)'), true);
  assert.equal(src.includes('document.addEventListener("keydown", onKeyDown)'), true);
  assert.equal(src.includes('if (event.key === "Escape") requestOpen(false);'), true);
  // 标题按钮自己负责 toggle，捕获阶段不能抢着再收一次，否则点了等于没点。
  assert.equal(src.includes("if (btnRef.current?.contains(target)) return;"), true);
  assert.equal((src.match(/ref=\{panelRef\}/g) ?? []).length, 2, "两个面板都要能被判成「里面」");
});

test("选中分支后自动收起面板", () => {
  assert.equal(src.includes("const close = () => requestOpen(false);"), true);
  assert.equal(src.includes("void Promise.resolve(onLeafChange(id)).finally(close);"), true);
  assert.equal(/setDistilling\(false\);\s+close\(\);/.test(src), true);
});
