/**
 * runner.ts — 后台任务内核（纯 node，不含任何 Pi API 依赖，可单测）
 *
 * 关键约束（见 docs/bg-task-extension-spec.md）：
 *   · ro 任务同 checkout 并行（默认 4 路），rw 任务串行 + 独立 git worktree
 *   · 超时/取消杀进程树，只保留输出尾部
 *   · 输出全量落盘，内存里只留尾部，避免大日志撑爆
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Windows 的中文乱码修复。
 *
 * cmd.exe 用系统 OEM 代码页（中文系统 = GBK）写输出，而日志/回传都按 UTF-8 读，
 * 于是「不是内部或外部命令」这类中文全变成 U+FFFD（不可逆）。
 * 执行前先切到 65001 让子进程按 UTF-8 输出——与 rpc-manager 里 bash 工具的处理一致。
 *
 * 注意：切代码页只影响之后再启动的进程，所以必须放在同一条命令行最前面并用 && 串起来。
 */
export const WIN_UTF8_PREFIX = "chcp 65001>nul && ";

/** 给命令套上平台需要的包装；非 Windows 原样返回。 */
export function shellCommandFor(cmd: string, platform: NodeJS.Platform = process.platform): string {
	return platform === "win32" ? `${WIN_UTF8_PREFIX}${cmd}` : cmd;
}

export type Mode = "ro" | "rw";
export type TaskState =
	| "queued"
	| "running"
	| "done"
	| "failed"
	| "timeout"
	| "cancelled"
	| "conflict";

export interface TaskSpec {
	cmd: string;
	mode: Mode;
	cwd: string;
	label: string;
	timeoutS: number;
	tailLines: number;
	retries: number;
}

export interface TaskRecord {
	id: string;
	spec: TaskSpec;
	state: TaskState;
	exit?: number;
	startedAt: number;
	ms?: number;
	attempts: number;
	logPath: string;
	worktree?: string;
	branch?: string;
	tail?: string;
	pid?: number;
	note?: string;
}

export interface TaskEvent {
	kind: "done" | "failed" | "needs-decision";
	rec: TaskRecord;
}

export interface RunnerOptions {
	tasksDir: string;
	maxRo?: number;
	onEvent: (ev: TaskEvent) => void;
}

const LOG_CAP = 2 * 1024 * 1024; // 单任务日志上限 2MB
const TAIL_READ = 64 * 1024; // 读取尾部 64KB 计算 tail
const META_KEEP = 200; // 最多保留 200 个任务文件
const META_MAX_AGE_MS = 7 * 24 * 3600 * 1000; // 7 天

function killTree(pid: number): void {
	if (process.platform === "win32") {
		spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
			stdio: "ignore",
			windowsHide: true,
		});
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			/* 已退出 */
		}
	}
}

function git(args: string[], cwd: string): { ok: boolean; out: string } {
	const r = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		windowsHide: true,
		timeout: 120_000,
	});
	return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

function tailOf(file: string, lines: number): string {
	try {
		const size = fs.statSync(file).size;
		const start = Math.max(0, size - TAIL_READ);
		const fd = fs.openSync(file, "r");
		const buf = Buffer.alloc(size - start);
		fs.readSync(fd, buf, 0, buf.length, start);
		fs.closeSync(fd);
		const all = buf.toString("utf8").split(/\r?\n/).filter((l) => l.length > 0);
		return all.slice(-Math.max(1, lines)).join("\n");
	} catch {
		return "";
	}
}

function trimLog(file: string): void {
	try {
		const size = fs.statSync(file).size;
		if (size <= LOG_CAP) return;
		const keep = 1024 * 1024;
		const fd = fs.openSync(file, "r");
		const buf = Buffer.alloc(keep);
		fs.readSync(fd, buf, 0, keep, size - keep);
		fs.closeSync(fd);
		fs.writeFileSync(file, `[truncated ${size - keep} bytes]\n` + buf.toString("utf8"));
	} catch {
		/* 忽略 */
	}
}

export class BgRunner {
	private readonly tasks = new Map<string, TaskRecord>();
	private seq = 0;
	private runningRo = 0;
	private runningRw = 0;
	private readonly maxRo: number;
	private readonly tasksDir: string;
	/**
	 * 任务 id 的实例前缀。同一个 `.pi-tasks/` 会被多个 runner 共用（主会话 +
	 * subagent 会话 + 另一个 pi 进程，tasksDir 都是 `<cwd>/.pi-tasks`），而 seq 是
	 * 每个实例各自从 1 数起——只用 seq 会撞 id，后写的 meta/log 直接覆盖前面的。
	 * 前缀 = pid + 3 位随机（base36），保证跨进程、跨实例都不重。
	 */
	private readonly idPrefix: string;
	private readonly onEvent: (ev: TaskEvent) => void;
	private readonly children = new Map<string, ChildProcess>();
	/** 已收尾的任务 id：防止 cancel/超时后迟到的 exit 事件二次改写状态 */
	private readonly settled = new Set<string>();

	constructor(opts: RunnerOptions) {
		this.tasksDir = opts.tasksDir;
		this.maxRo = Math.max(1, opts.maxRo ?? 4);
		this.onEvent = opts.onEvent;
		this.idPrefix = `${process.pid.toString(36)}${Math.random().toString(36).slice(2, 5)}`;
		fs.mkdirSync(this.tasksDir, { recursive: true });
	}

	list(): TaskRecord[] {
		return [...this.tasks.values()];
	}

	get(id: string): TaskRecord | undefined {
		return this.tasks.get(id);
	}

	submit(spec: TaskSpec): TaskRecord {
		const id = `${this.idPrefix}-${++this.seq}`;
		const rec: TaskRecord = {
			id,
			spec,
			state: "queued",
			startedAt: 0,
			attempts: 0,
			logPath: path.join(this.tasksDir, `${id}.log`),
		};
		this.tasks.set(id, rec);
		this.writeMeta(rec);
		this.pump();
		return rec;
	}

	cancel(id: string): boolean {
		const rec = this.tasks.get(id);
		if (!rec) return false;
		if (rec.state === "queued") {
			rec.state = "cancelled";
			this.writeMeta(rec);
			return true;
		}
		if (rec.state === "running") {
			const pid = rec.pid;
			this.settled.add(rec.id);
			rec.state = "cancelled";
			rec.ms = Date.now() - rec.startedAt;
			if (pid) killTree(pid);
			this.children.delete(id);
			if (rec.spec.mode === "rw") this.runningRw = Math.max(0, this.runningRw - 1);
			else this.runningRo = Math.max(0, this.runningRo - 1);
			rec.tail = tailOf(rec.logPath, rec.spec.tailLines);
			this.writeMeta(rec);
			this.pump();
			return true;
		}
		return false;
	}

	/** 清理过期的任务文件（session_start 时调用） */
	prune(): number {
		let removed = 0;
		let entries: string[] = [];
		try {
			entries = fs.readdirSync(this.tasksDir);
		} catch {
			return 0;
		}
		const files = entries
			.filter((f) => f.endsWith(".log") || f.endsWith(".meta.json"))
			.map((f) => {
				const full = path.join(this.tasksDir, f);
				let mtime = 0;
				try {
					mtime = fs.statSync(full).mtimeMs;
				} catch {
					/* ignore */
				}
				return { full, mtime };
			})
			.sort((a, b) => b.mtime - a.mtime);
		const now = Date.now();
		for (let i = 0; i < files.length; i++) {
			const f = files[i]!;
			if (i >= META_KEEP * 2 || now - f.mtime > META_MAX_AGE_MS) {
				try {
					fs.unlinkSync(f.full);
					removed++;
				} catch {
					/* ignore */
				}
			}
		}
		return removed;
	}

	private pump(): void {
		for (const rec of this.tasks.values()) {
			if (rec.state !== "queued") continue;
			if (rec.spec.mode === "rw") {
				if (this.runningRw >= 1) continue;
				this.runningRw++;
			} else {
				if (this.runningRo >= this.maxRo) continue;
				this.runningRo++;
			}
			this.start(rec);
		}
	}

	private start(rec: TaskRecord): void {
		rec.state = "running";
		rec.startedAt = Date.now();
		rec.attempts++;

		let cwd = rec.spec.cwd;
		if (rec.spec.mode === "rw") {
			const prepared = this.prepareWorktree(rec);
			if (!prepared) {
				this.finish(rec, "conflict", undefined, "worktree 创建失败");
				return;
			}
			cwd = rec.worktree!;
		}

		const fd = fs.openSync(rec.logPath, "a");
		let child: ChildProcess;
		try {
			child = spawn(shellCommandFor(rec.spec.cmd), {
				cwd,
				shell: true,
				detached: process.platform !== "win32",
				stdio: ["ignore", fd, fd],
				windowsHide: true,
			});
		} catch (e) {
			fs.closeSync(fd);
			this.finish(rec, "failed", undefined, String(e));
			return;
		}
		fs.closeSync(fd);
		rec.pid = child.pid ?? undefined;
		this.children.set(rec.id, child);
		this.writeMeta(rec);

		const timer = setTimeout(() => {
			if (this.settled.has(rec.id)) return;
			this.settled.add(rec.id);
			const pid = rec.pid;
			if (pid) killTree(pid);
			this.finish(rec, "timeout", undefined, `超时 ${rec.spec.timeoutS}s`);
		}, Math.max(1, rec.spec.timeoutS) * 1000);
		if (typeof timer.unref === "function") timer.unref();

		child.on("exit", (code, signal) => {
			clearTimeout(timer);
			if (this.settled.has(rec.id)) return;
			this.settled.add(rec.id);
			const exit = typeof code === "number" ? code : signal ? 124 : 1;
			this.finish(rec, exit === 0 ? "done" : "failed", exit);
		});
		child.on("error", (err) => {
			clearTimeout(timer);
			if (this.settled.has(rec.id)) return;
			this.settled.add(rec.id);
			this.finish(rec, "failed", undefined, String(err));
		});
	}

	private finish(rec: TaskRecord, state: TaskState, exit?: number, note?: string): void {
		rec.ms = Date.now() - rec.startedAt;
		rec.exit = exit;
		rec.note = note;
		this.children.delete(rec.id);

		if (rec.spec.mode === "rw") this.runningRw = Math.max(0, this.runningRw - 1);
		else this.runningRo = Math.max(0, this.runningRo - 1);

		trimLog(rec.logPath);
		rec.tail = tailOf(rec.logPath, rec.spec.tailLines);

		// ro 任务抖动自愈：只读任务失败自动重试 1 次（重试要清掉 settled 标记）
		if (state === "failed" && rec.spec.mode === "ro" && rec.attempts <= rec.spec.retries) {
			rec.state = "queued";
			this.settled.delete(rec.id);
			this.writeMeta(rec);
			this.pump();
			return;
		}

		if (state === "done" && rec.spec.mode === "rw") {
			const merged = this.mergeWorktree(rec);
			if (!merged.ok) {
				rec.state = "conflict";
				rec.note = merged.note;
				this.writeMeta(rec);
				this.onEvent({ kind: "needs-decision", rec });
				return;
			}
		}

		rec.state = state;
		this.writeMeta(rec);

		if (state === "done") this.onEvent({ kind: "done", rec });
		else if (state === "cancelled") return;
		else this.onEvent({ kind: "failed", rec });

		this.pump();
	}

	private prepareWorktree(rec: TaskRecord): boolean {
		const repo = git(["rev-parse", "--show-toplevel"], rec.spec.cwd);
		if (!repo.ok) {
			rec.note = "不是 git 仓库，rw 任务必须走 worktree";
			return false;
		}
		const root = repo.out.split(/\r?\n/)[0]!;
		const branch = `bg/${rec.id}-task`;
		const wt = path.join(root, ".pi-tasks", "wt", rec.id);
		fs.mkdirSync(path.dirname(wt), { recursive: true });
		const add = git(["worktree", "add", "-b", branch, wt, "HEAD"], root);
		if (!add.ok) {
			rec.note = `worktree add 失败: ${add.out.slice(0, 200)}`;
			return false;
		}
		rec.worktree = wt;
		rec.branch = branch;
		rec.spec = { ...rec.spec, cwd: wt };
		return true;
	}

	private mergeWorktree(rec: TaskRecord): { ok: boolean; note?: string } {
		const repo = git(["rev-parse", "--show-toplevel"], rec.spec.cwd);
		if (!repo.ok) return { ok: true };
		const root = repo.out.split(/\r?\n/)[0]!;
		const m = git(
			["merge", "--no-ff", rec.branch!, "-m", `bg #${rec.id}: ${rec.spec.label}`],
			root,
		);
		if (!m.ok) {
			git(["merge", "--abort"], root);
			return { ok: false, note: `合并冲突: ${m.out.split(/\r?\n/)[0] ?? ""}` };
		}
		git(["worktree", "remove", "--force", rec.worktree!], root);
		return { ok: true };
	}

	private writeMeta(rec: TaskRecord): void {
		try {
			fs.writeFileSync(
				path.join(this.tasksDir, `${rec.id}.meta.json`),
				JSON.stringify(
					{
						id: rec.id,
						state: rec.state,
						exit: rec.exit,
						ms: rec.ms,
						attempts: rec.attempts,
						label: rec.spec.label,
						mode: rec.spec.mode,
						cwd: rec.spec.cwd,
						cmd: rec.spec.cmd,
						timeoutS: rec.spec.timeoutS,
						log: rec.logPath,
						branch: rec.branch,
						note: rec.note,
					},
					null,
					2,
				),
			);
		} catch {
			/* 忽略 */
		}
	}
}

export const DEFAULT_TIMEOUTS = { command: 120, scan: 300, llm: 90 };
