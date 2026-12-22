/**
 * 迭代（iteration）—— 一轮 loop 交付之后，下一轮从哪儿开始。
 *
 * cowork-forge 的迭代有三件事：归档上一轮的工件、把知识带进下一轮、以及"什么时候
 * 算这一轮结束"。这里落到磁盘上就是三样东西：`.pi/iterations/<id>/`（归档）、
 * `.pi/iterations.json`（账本）、`.pi/knowledge.jsonl`（继承的事实）。
 *
 * 为什么归档要复制 tasks 目录：契约是判据，判据属于那一轮的意图。下一轮改需求后
 * 覆盖了契约，就再也回答不了"上一轮到底承诺了什么"。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { appendKnowledge } from "./loop-knowledge.ts";
import { loadProjectPlan } from "./project-plan.ts";

export type InheritanceMode = "full" | "partial" | "none";

export interface IterationRecord {
  id: string;
  requirement: string;
  startedAt: number;
  finishedAt: number | null;
  outcome: string | null;
  verified: number;
  total: number;
  /** 本轮重试次数（各任务 attempt-1 之和）。 */
  retries: number;
  /** 本轮花费 token 数。 */
  tokens: number;
  inheritance: InheritanceMode;
}

export interface IterationLedger {
  version: 1;
  current: IterationRecord | null;
  history: IterationRecord[];
}

export const MAX_ITERATION_HISTORY = 20;

export function iterationLedgerPath(cwd: string): string {
  return join(cwd, ".pi", "iterations.json");
}

export function iterationArchiveDir(cwd: string, id: string): string {
  return join(cwd, ".pi", "iterations", id);
}

function emptyLedger(): IterationLedger {
  return { version: 1, current: null, history: [] };
}

export function readIterations(cwd: string): IterationLedger {
  const file = iterationLedgerPath(cwd);
  if (!existsSync(file)) return emptyLedger();
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<IterationLedger>;
    const normalize = (record: Partial<IterationRecord> | null | undefined): IterationRecord | null => {
      const id = String(record?.id ?? "").trim();
      if (!id) return null;
      return {
        id,
        requirement: String(record?.requirement ?? ""),
        startedAt: Number(record?.startedAt ?? 0),
        finishedAt: record?.finishedAt === null || record?.finishedAt === undefined ? null : Number(record.finishedAt),
        outcome: record?.outcome === null || record?.outcome === undefined ? null : String(record.outcome),
        verified: Number(record?.verified ?? 0),
        total: Number(record?.total ?? 0),
        retries: Number(record?.retries ?? 0),
        tokens: Number(record?.tokens ?? 0),
        inheritance: (["full", "partial", "none"] as const).includes(record?.inheritance as InheritanceMode)
          ? (record?.inheritance as InheritanceMode)
          : "partial",
      };
    };
    return {
      version: 1,
      current: normalize(raw.current),
      history: Array.isArray(raw.history)
        ? raw.history.map(normalize).filter((item): item is IterationRecord => item !== null).slice(-MAX_ITERATION_HISTORY)
        : [],
    };
  } catch {
    return emptyLedger();
  }
}

export function writeIterations(cwd: string, ledger: IterationLedger): void {
  const file = iterationLedgerPath(cwd);
  mkdirSync(dirname(file), { recursive: true });
  const temp = file + ".tmp";
  writeFileSync(temp, JSON.stringify({ ...ledger, version: 1, history: ledger.history.slice(-MAX_ITERATION_HISTORY) }, null, 2) + "\n", "utf8");
  renameSync(temp, file);
}

export interface StartIterationInput {
  requirement: string;
  /** 默认 partial：继承知识，不继承任务。 */
  inheritance?: InheritanceMode;
  /** 覆盖 id（测试用）。默认 iter-<n>。 */
  id?: string;
  now?: number;
}

export type StartIterationResult =
  | { ok: true; record: IterationRecord; archived: string[]; inheritedKnowledge: number }
  | { ok: false; code: string; reason: string };

function nextIterationId(ledger: IterationLedger): string {
  const used = new Set<number>();
  for (const record of [ledger.current, ...ledger.history]) {
    const match = record ? /^iter-(\d+)$/.exec(record.id) : null;
    if (match) used.add(Number(match[1]));
  }
  let index = 1;
  while (used.has(index)) index += 1;
  return "iter-" + index;
}

/**
 * 开一轮新迭代。
 *
 * 三条规矩：
 *   1. 上一轮还开着就先 finish（或者显式调用），不允许多轮并行改一个计划；
 *   2. 归档成功之后才清掉当前计划 —— 顺序反了就是"删了但没存"；
 *   3. `inherit=none` 时也要留一条"上一轮做过什么"的知识，否则下一轮会从零开始猜。
 */
export function startIteration(cwd: string, input: StartIterationInput): StartIterationResult {
  const requirement = input.requirement.trim();
  if (!requirement) return { ok: false, code: "E_EMPTY_REQUIREMENT", reason: "新迭代必须有需求描述" };
  const ledger = readIterations(cwd);
  if (ledger.current && ledger.current.finishedAt === null) {
    return { ok: false, code: "E_ITERATION_OPEN", reason: "上一轮迭代还没结束：" + ledger.current.id };
  }

  // 归档前先记住这一轮到底承诺了什么：project.json 马上要被删掉。
  const previous = loadProjectPlan(cwd);
  const previousRequirement = previous?.ok ? previous.plan.requirement : ledger.current?.requirement ?? "";

  const inheritance: InheritanceMode = input.inheritance ?? "partial";
  const id = input.id ?? nextIterationId(ledger);
  const archive = iterationArchiveDir(cwd, id);
  const archived: string[] = [];

  try {
    if (existsSync(join(cwd, ".pi", "project.json"))) {
      mkdirSync(archive, { recursive: true });
      cpSync(join(cwd, ".pi", "project.json"), join(archive, "project.json"));
      archived.push("project.json");
    }
    if (existsSync(join(cwd, ".pi", "tasks"))) {
      cpSync(join(cwd, ".pi", "tasks"), join(archive, "tasks"), { recursive: true });
      archived.push("tasks/");
    }
  } catch (error) {
    return { ok: false, code: "E_ARCHIVE_FAILED", reason: "归档失败，未改动当前计划：" + (error instanceof Error ? error.message : String(error)) };
  }

  // 归档落盘之后才动当前状态。
  if (archived.length > 0) {
    rmSync(join(cwd, ".pi", "project.json"), { force: true });
    rmSync(join(cwd, ".pi", "tasks"), { recursive: true, force: true });
    // 审批与反馈属于上一轮的过程状态，带进下一轮只会让人再批一次同样的事。
    rmSync(join(cwd, ".pi", "approvals.json"), { force: true });
  }

  const record: IterationRecord = {
    id,
    requirement,
    startedAt: input.now ?? Date.now(),
    finishedAt: null,
    outcome: null,
    verified: 0,
    total: 0,
    retries: 0,
    tokens: 0,
    inheritance,
  };
  // 上一轮的了结：归档也算一种结论，别让它永远挂在 current 上。
  const closedCurrent = ledger.current
    ? { ...ledger.current, finishedAt: ledger.current.finishedAt ?? (input.now ?? Date.now()), outcome: ledger.current.outcome ?? "superseded" }
    : null;
  writeIterations(cwd, {
    version: 1,
    current: record,
    history: [...ledger.history, ...(closedCurrent ? [closedCurrent] : [])],
  });

  let inheritedKnowledge = 0;
  if (inheritance !== "none") {
    const summary = [
      "上一轮迭代 " + (ledger.current?.id ?? "（无）") + "：",
      previousRequirement || requirement,
      "已归档到 .pi/iterations/" + id + "/（project.json + 每任务契约）。",
      inheritance === "full" ? "本轮要求：在上一轮成果上继续，别推倒重来。" : "本轮只继承事实，任务由新计划重新拆。",
    ].join("\n");
    appendKnowledge(cwd, { taskId: id + ":prev", attempt: 1, summary, commands: [] });
    inheritedKnowledge = 1;
  }

  return { ok: true, record, archived, inheritedKnowledge };
}

/** 一轮结束时记结果。失败不抛：账本是观测面，不该反过来影响 loop 的结论。 */
/**
 * 直接 `loop_run` 开跑（没走 iteration_start）时补一条"开着"的轮次记录。
 *
 * 和 startIteration 的区别只有一条：**只写账本，不归档也不删计划**。归档是给
 * "真开新一轮"用的，这里只是让正在跑的这一轮在 .pi/iterations.json 里有 id ——
 * 标签栏的 Loop 指示灯与面板迭代条都读这本账，没它灯永远不亮。
 */
export function ensureOpenIteration(cwd: string, requirement: string): IterationRecord {
  const ledger = readIterations(cwd);
  if (ledger.current && ledger.current.finishedAt === null) return ledger.current;
  const record: IterationRecord = {
    id: nextIterationId(ledger),
    requirement: requirement.trim() || "loop_run",
    startedAt: Date.now(),
    finishedAt: null,
    outcome: null,
    verified: 0,
    total: 0,
    retries: 0,
    tokens: 0,
    inheritance: "partial",
  };
  const history = ledger.current
    ? [...ledger.history, ledger.current].slice(-MAX_ITERATION_HISTORY)
    : ledger.history;
  writeIterations(cwd, { version: 1, current: record, history });
  return record;
}

/**
 * 手动「停止 Loop」用：只关掉还开着的那一轮，已经结束的不改写。
 *
 * 会话 abort 只会停 agent，不会碰账本 —— 之前账本一直 finishedAt=null，Loop
 * 按钮就永远停在「停止 Loop」，点它也没任何变化。
 */
export function abortIteration(cwd: string): IterationRecord | null {
  const ledger = readIterations(cwd);
  if (!ledger.current || ledger.current.finishedAt !== null) return ledger.current;
  return finishIteration(cwd, {
    outcome: "aborted",
    verified: ledger.current.verified,
    total: ledger.current.total,
  });
}

export function finishIteration(
  cwd: string,
  input: { outcome: string; verified: number; total: number; retries?: number; tokens?: number; now?: number },
): IterationRecord | null {
  const ledger = readIterations(cwd);
  if (!ledger.current) return null;
  const record: IterationRecord = {
    ...ledger.current,
    finishedAt: input.now ?? Date.now(),
    outcome: input.outcome,
    verified: input.verified,
    total: input.total,
    retries: input.retries ?? ledger.current.retries ?? 0,
    tokens: input.tokens ?? ledger.current.tokens ?? 0,
  };
  writeIterations(cwd, { version: 1, current: record, history: ledger.history });
  return record;
}
