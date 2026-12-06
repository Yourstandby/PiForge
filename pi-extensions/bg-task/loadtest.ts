/* eslint-disable @typescript-eslint/no-explicit-any -- 替身 pi 对象刻意松类型，只为验证注册表 */
import * as path from "node:path";
const tools: Record<string, any> = {};
const commands: Record<string, any> = {};
const handlers: Record<string, any[]> = {};
const injected: { text: string; deliverAs?: string }[] = [];
const notes: string[] = [];
const pi: any = {
  registerTool: (t: any) => { tools[t.name] = t; },
  registerCommand: (n: string, c: any) => { commands[n] = c; },
  on: (ev: string, fn: any) => { (handlers[ev] ||= []).push(fn); },
  sendUserMessage: (text: string, opts?: { deliverAs?: string }) => { injected.push({ text, deliverAs: opts?.deliverAs }); },
  events: { on() {}, emit() {} },
};
const mod = await import(new URL("./index.ts", import.meta.url).href);
mod.default(pi);
console.log("tools:", Object.keys(tools).join(","), "| commands:", Object.keys(commands).join(","), "| hooks:", Object.keys(handlers).join(","));
const ctx = { cwd: process.cwd(), ui: { notify: (m: string, l: string) => notes.push(`[${l}] ${m}`) } };
for (const fn of handlers.session_start || []) await fn({ type: "session_start", reason: "startup" }, ctx);
console.log("notify:", notes.join(" | "));

// 1) 成功任务（ro）
const r1 = await tools.bg_task.execute("t1", { cmd: "git status --short", mode: "ro", label: "git-status" });
console.log("start:", r1.content[0].text);
// 2) 失败任务（ro，带尾部）
const r2 = await tools.bg_task.execute("t2", { cmd: "node -e process.exit(7)", mode: "ro", label: "fail-probe" });
console.log("start:", r2.content[0].text);
await new Promise((r) => setTimeout(r, 4000));
console.log("--- 注入对话的消息（逐条）:");
for (const m of injected) console.log(JSON.stringify(m));
console.log("--- bg_status 列表:");
const s = await tools.bg_status.execute("t3", {});
console.log(s.content[0].text);
process.exit(0);
