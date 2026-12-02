/**
 * index.ts — Pi 扩展：后台任务（bg-task）
 *
 * 用法：bg_task 工具 / /task 命令派活，完成后把**一行 + 指针**注入对话。
 *   done     -> followUp（不打断用户）
 *   failed   -> followUp（附尾部 20 行）
 *   需拍板   -> steer（合并冲突等）
 *
 * 全程不碰 Pi 核心：只用 pi.registerTool / registerCommand / on / sendUserMessage。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BgRunner, DEFAULT_TIMEOUTS, type Mode, type TaskRecord, type TaskSpec } from "./runner.ts";

const MAX_LABEL = 24;
const TASKS_DIR_NAME = ".pi-tasks";

function clip(s: string, n: number): string {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
}

function rel(p: string, base: string): string {
	const r = path.relative(base, p);
	return r && !r.startsWith("..") ? r.split(path.sep).join("/") : p;
}

function fmtMs(ms: number | undefined): string {
	if (!ms) return "0s";
	return ms >= 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${(ms / 1000).toFixed(2)}s`;
}

function oneLine(rec: TaskRecord, base: string): string {
	const head =
		rec.state === "done"
			? `[bg #${rec.id}] done exit=${rec.exit ?? 0} ${fmtMs(rec.ms)}`
			: `[bg #${rec.id}] ${rec.state.toUpperCase()}${rec.exit === undefined ? "" : ` exit=${rec.exit}`} after ${fmtMs(rec.ms)}`;
	return `${head} -> ${rel(rec.logPath, base)}`;
}

/** 失败槽：只有失败才带尾部输出（≈300 token），成功只有一行（≈18 token） */
function failureMessage(rec: TaskRecord, base: string, tailLines: number): string {
	const tail = (rec.tail ?? "").split(/\r?\n/).slice(-tailLines).join("\n");
	const note = rec.note ? ` (${clip(rec.note, 80)})` : "";
	return `${oneLine(rec, base)}${note}
${tail}`.trimEnd();
}

export default function bgTaskExtension(pi: ExtensionAPI) {
	let ctx: ExtensionContext | undefined;
	let runner: BgRunner | undefined;
	let baseDir = process.cwd();

	const ensureRunner = (cwd: string): BgRunner => {
		if (runner) return runner;
		baseDir = cwd;
		const tasksDir = path.join(cwd, TASKS_DIR_NAME);
		runner = new BgRunner({
			tasksDir,
			maxRo: 4,
			onEvent: (ev) => {
				const { rec } = ev;
				const tailLines = rec.spec.tailLines;
				let text: string;
				let deliverAs: "followUp" | "steer" = "followUp";
				if (ev.kind === "done") {
					text = oneLine(rec, baseDir);
				} else if (ev.kind === "failed") {
					text = failureMessage(rec, baseDir, tailLines);
				} else {
					text = `[bg #${rec.id}] NEEDS-DECISION: ${clip(rec.note ?? "rw 任务需要人工处理", 120)} -> ${rel(rec.logPath, baseDir)}`;
					deliverAs = "steer";
				}
				try {
					pi.sendUserMessage(text, { deliverAs });
				} catch {
					// 会话正在流式输出等情况下 sendUserMessage 可能抛错，降级为 UI 通知
					try {
						ctx?.ui.notify(clip(text, 160), ev.kind === "done" ? "info" : "warning");
					} catch {
						/* 忽略 */
					}
				}
			},
		});
		return runner;
	};

	pi.on("session_start", async (_event, c) => {
		ctx = c;
		const cwd = c.cwd ?? process.cwd();
		const r = ensureRunner(cwd);
		const removed = r.prune();
		const gitignore = path.join(cwd, ".gitignore");
		try {
			const cur = fs.existsSync(gitignore) ? fs.readFileSync(gitignore, "utf8") : "";
			if (!cur.includes(`${TASKS_DIR_NAME}/`)) {
				fs.appendFileSync(gitignore, `${cur && !cur.endsWith("\n") ? "\n" : ""}${TASKS_DIR_NAME}/\n`);
			}
		} catch {
			/* 忽略 */
		}
		// 就绪是常态，不该每开一个会话弹一次：只有真清理了东西才说，
		// 而且说清「清理了什么、在哪」，别只喊一句 ready。
		if (removed > 0) {
			c.ui.notify(
				`bg-task: cleaned ${removed} stale task file${removed > 1 ? "s" : ""}\n${TASKS_DIR_NAME}/`,
				"info",
			);
		}
	});

	pi.registerTool({
		name: "bg_task",
		label: "Background Task",
		description:
			"Dispatch a shell command as a background task. Returns immediately; the result is injected back as one line with a log pointer when it finishes.",
		promptSnippet:
			"Dispatch long commands in the background; result comes back as a single line pointer, never as full output.",
		promptGuidelines: [
			"Prefer bg_task over blocking bash for anything that may exceed ~2s (builds, tests, scans).",
			"Use mode:'ro' for read-only commands (build/test/scan/grep); it allows 4-way parallelism and 1 auto-retry.",
			"Use mode:'rw' only for commands that modify files; it runs in an isolated git worktree and merges back on success.",
			"When a done line arrives, do NOT restate the result; read the log path only if the user asks for details.",
		],
		parameters: Type.Object({
			cmd: Type.String({ description: "Shell command to run" }),
			mode: Type.Optional(
				Type.Union([Type.Literal("ro"), Type.Literal("rw")], {
					description: "ro = read-only (parallel, retry once) / rw = writes files (worktree, serial)",
				}),
			),
			cwd: Type.Optional(Type.String({ description: "Working directory, defaults to project root" })),
			label: Type.Optional(Type.String({ description: "Short label (<=24 chars), shown in the status line" })),
			timeout_s: Type.Optional(Type.Number({ description: "Timeout in seconds (default 120 for commands, 300 for scans)" })),
			tail_lines: Type.Optional(Type.Number({ description: "Tail lines attached only on failure (default 20)" })),
		}),
		async execute(_toolCallId, params) {
			const r = ensureRunner(ctx?.cwd ?? process.cwd());
			const mode: Mode = params.mode ?? "rw";
			const cwd = params.cwd ?? ctx?.cwd ?? process.cwd();
			const label = clip(params.label ?? params.cmd, MAX_LABEL);
			const timeoutS = params.timeout_s ?? DEFAULT_TIMEOUTS.command;
			const spec: TaskSpec = {
				cmd: params.cmd,
				mode,
				cwd,
				label,
				timeoutS,
				tailLines: params.tail_lines ?? 20,
				retries: mode === "ro" ? 1 : 0,
			};
			const rec = r.submit(spec);
			return {
				content: [
					{
						type: "text" as const,
						text: `started bg #${rec.id} [${mode}] ${label} (timeout ${timeoutS}s, log ${rel(rec.logPath, baseDir)})`,
					},
				],
				details: { id: rec.id, mode, log: rec.logPath },
			};
		},
	});

	pi.registerTool({
		name: "bg_status",
		label: "Background Task Status",
		description: "List background tasks, or show one task's tail by id.",
		promptSnippet: "Check background task status or read a task's tail by id.",
		parameters: Type.Object({
			id: Type.Optional(Type.String({ description: "Task id; omit to list all" })),
			tail_lines: Type.Optional(Type.Number({ description: "Tail lines for a single task (default 20)" })),
		}),
		async execute(_toolCallId, params) {
			const r = ensureRunner(ctx?.cwd ?? process.cwd());
			if (!params.id) {
				const rows = r.list();
				if (rows.length === 0) {
					return { content: [{ type: "text" as const, text: "no background tasks" }], details: {} };
				}
				const text = `${rows.length} task(s)\n` +
					rows
						.map((t) => `#${t.id} ${t.state} ${t.spec.mode} ${fmtMs(t.ms)} ${t.spec.label}`)
						.join("\n");
				return { content: [{ type: "text" as const, text }], details: {} };
			}
			const rec = r.get(params.id);
			if (!rec) {
				return { content: [{ type: "text" as const, text: `no such task #${params.id}` }], details: {} };
			}
			const n = params.tail_lines ?? 20;
			const tail = (rec.tail ?? "").split(/\r?\n/).slice(-n).join("\n");
			return {
				content: [{ type: "text" as const, text: `${oneLine(rec, baseDir)}\n${tail}`.trimEnd() }],
				details: {},
			};
		},
	});

	pi.registerCommand("task", {
		description: "Background task: /task run <cmd> | /task list | /task cancel <id>",
		handler: async (args, c) => {
			ctx = c;
			const r = ensureRunner(c.cwd ?? process.cwd());
			const [sub, ...rest] = args.trim().split(/\s+/);
			if (!sub || sub === "list") {
				const rows = r.list();
				if (rows.length === 0) {
					c.ui.notify("no background tasks", "info");
					return;
				}
				// 一行一条：挤在单行里用 " | " 分隔，任务一多就没人读得懂。
				const now = Date.now();
				const lines = rows.map((t) => {
					const ms = t.ms ?? (t.state === "running" || t.state === "queued" ? now - t.startedAt : 0);
					const exit = t.exit === undefined ? "" : ` exit=${t.exit}`;
					return `#${t.id}  ${t.state}${exit}  ${fmtMs(ms)}  ${t.spec.label}`;
				});
				const running = rows.filter((t) => t.state === "running" || t.state === "queued").length;
				const bad = rows.some((t) => t.state === "failed" || t.state === "timeout" || t.state === "conflict");
				c.ui.notify(
					`${rows.length} background task${rows.length > 1 ? "s" : ""}${running ? ` · ${running} running` : ""}\n${lines.join("\n")}`,
					bad ? "warning" : "info",
				);
				return;
			}
			if (sub === "cancel") {
				const id = rest[0] ?? "";
				const ok = r.cancel(id);
				c.ui.notify(ok ? `cancelled bg #${id}` : `cannot cancel #${id} (not queued or running)`, ok ? "info" : "warning");
				return;
			}
			if (sub === "run") {
				const cmd = rest.join(" ");
				if (!cmd) {
					c.ui.notify("usage: /task run <cmd>", "warning");
					return;
				}
				const rec = r.submit({
					cmd,
					mode: "rw",
					cwd: c.cwd ?? process.cwd(),
					label: clip(cmd, MAX_LABEL),
					timeoutS: DEFAULT_TIMEOUTS.command,
					tailLines: 20,
					retries: 0,
				});
				c.ui.notify(`started bg #${rec.id}`, "info");
				return;
			}
			c.ui.notify("usage: /task run <cmd> | /task list | /task cancel <id>", "warning");
		},
	});

	// Pi 的会话结束事件名为 session_shutdown（不是 session_end）
	pi.on("session_shutdown", async () => {
		const r = runner;
		if (!r) return;
		for (const t of r.list()) {
			if (t.state === "running" || t.state === "queued") r.cancel(t.id);
		}
	});
}
