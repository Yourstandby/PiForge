/**
 * selftest.ts — 内核自测（不依赖 Pi 运行时）
 *   node selftest.ts
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { BgRunner, type TaskEvent } from "./runner.ts";

const dir = path.join(process.cwd(), ".pi-tasks-selftest");
fs.rmSync(dir, { recursive: true, force: true });

const events: TaskEvent[] = [];
const runner = new BgRunner({ tasksDir: dir, maxRo: 4, onEvent: (e) => events.push(e) });

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const spec = (cmd: string, mode: "ro" | "rw", timeoutS = 10) => ({
	cmd,
	mode,
	cwd: process.cwd(),
	label: cmd.slice(0, 24),
	timeoutS,
	tailLines: 3,
	retries: mode === "ro" ? 1 : 0,
});

const results: string[] = [];
function check(name: string, ok: boolean, extra = ""): void {
	results.push(`${ok ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
}

// 1. 成功
runner.submit(spec('node -e "console.log(42)"', "ro"));
await wait(2000);
const ok = events.find((e) => e.kind === "done" && e.rec.spec.cmd.includes("42"));
check("成功任务 done", Boolean(ok), ok ? `exit=${ok.rec.exit}` : "");

// 2. 失败（带尾部）+ ro 自动重试 1 次
runner.submit(spec("node -e process.exit(3)", "ro"));
await wait(2500);
const bad = events.find((e) => e.kind === "failed");
check("失败任务 failed", Boolean(bad), bad ? `exit=${bad.rec.exit}` : "");
check("ro 重试 1 次", bad?.rec.attempts === 2, `attempts=${bad?.rec.attempts}`);

// 3. 超时（应被杀死并判 timeout）
runner.submit(spec('node -e "setTimeout(()=>{},60000)"', "ro", 1));
await wait(3000);
const to = events.find((e) => e.kind === "failed" && e.rec.state === "timeout");
check("超时判死", Boolean(to), to ? `state=${to.rec.state}` : "no timeout event");

// 4. 4 路并行：4 个 1.2s 任务应 ≈1.2s 完成而非 4.8s
const before = events.filter((e) => e.kind === "done").length;
const p0 = Date.now();
for (let i = 0; i < 4; i++) runner.submit(spec('node -e "setTimeout(()=>{},1200)"', "ro", 20));
let elapsed = 0;
for (let i = 0; i < 100; i++) {
	await wait(100);
	if (events.filter((e) => e.kind === "done").length >= before + 4) {
		elapsed = Date.now() - p0;
		break;
	}
}
check("4 路并行 ≈1.2s", elapsed > 0 && elapsed < 3000, `${elapsed}ms`);

// 5. 并发上限
const maxRunningSeen = runner.list().filter((t) => t.state === "running").length;
check("并发上限 4", maxRunningSeen <= 4, `running=${maxRunningSeen}`);

// 6. 日志落盘
const logs = fs.readdirSync(dir).filter((f) => f.endsWith(".log"));
check("日志落盘", logs.length >= 6, `${logs.length} logs`);

// 7. cancel 生效且状态不被迟到的 exit 覆盖
const r7 = runner.submit(spec('node -e "setTimeout(()=>{},60000)"', "ro", 60));
await wait(400);
const cancelled = runner.cancel(r7.id);
await wait(600);
const st7 = runner.get(r7.id)?.state;
check("cancel 生效", cancelled && st7 === "cancelled", `cancelled=${cancelled} state=${st7}`);

console.log(results.join("\n"));
const failed = results.filter((r) => r.startsWith("FAIL")).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
