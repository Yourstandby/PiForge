/**
 * worker 任务文本的组装 —— 重派能不能收敛，全看这里。
 *
 * 现状问题：`fabric-runner.ts` 的续跑说明是**写死的常量**（"先看当前状态再动手，
 * 不要重做已完成的部分"），不带任何失败信息：不知道哪条 verify 红了、哪个断言炸了。
 * 那不是"重派"，那是"再抽一次卡"——而这是整个 loop 里最贵的失败模式。
 *
 * 三条硬规则：
 *   1. **失败原文必须原样出现**。摘要会丢掉最关键的那一行（哪个断言、什么期望）。
 *   2. **续跑和换脑的措辞必须不同**。说错一句，模型会把已完成的部分重做一遍
 *      或者以为自己是第一个接手的。
 *   3. **必须显式禁止改判据**。判据由机器执行（Q1），但模型能改测试、改断言、
 *      把边界条件说成"超出范围"——在 40 轮里这会一路绿灯跑到终点，
 *      交出一个"全部 verified"、人不认识的项目。
 */
import type { RetryMode } from "./project-plan.ts";

/** 每次失败最多带多少字符的原文尾部。够看断言就够了，不够就说明输出本来就没信息。 */
export const MAX_FAILURE_TAIL_CHARS = 3000;

/** 最多记住前几次失败。再多不是"信息更全"，是"上下文被旧噪声占满"。 */
export const MAX_REMEMBERED_FAILURES = 3;

export interface FailureNote {
  /** 第几次尝试失败的（1-based）。 */
  attempt: number;
  /** 机器生成的失败指纹。相同指纹连续两次 = 判据有问题，不在这里处理但要看得到。 */
  fingerprint: string;
  /** verify 的原始输出尾部，未被改写。 */
  outputTail: string;
}

export interface WorkerTaskTextInput {
  /** 契约切片 / 计划节点给出的自包含 brief。 */
  brief: string;
  taskId: string;
  /** 这次要跑第几次（1-based）。 */
  attempt: number;
  /** null = 首次派活。 */
  retryMode: RetryMode | null;
  failures?: readonly FailureNote[];
  /**
   * 账本里还没喂过的反馈（人打回 / critic 打回）。已经渲染成段落的行。
   * 与 failures 分开：失败是"机器说红"，反馈是"有人说要改什么"。
   */
  feedback?: readonly string[];
  /** 本项目已经完成的任务结论（只读事实）。别写成"要改什么"，那是 feedback 的活。 */
  knowledge?: readonly string[];
  /** 匹配到的仓库技能（名字 + 路径）。正文让 worker 自己 read。 */
  skills?: readonly string[];
  /** 机器验收用的命令。写进文本是为了让模型知道自己在跟谁对齐，不是让它改。 */
  verifyCommands?: readonly string[];
  /** 换脑时旧进度的取证分支：`wip/<taskId>/attempt-N`。 */
  wipBranch?: string | null;
  /** 拆出来的子任务，指回父任务 id。 */
  splitFrom?: string | null;
  maxTailChars?: number;
}

function clipTail(text: string, limit: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  return `…（前面省略）\n${trimmed.slice(-limit)}`;
}

const GUARD_RAIL = [
  "硬约束：",
  "1. 验收由机器执行，命令是上面列出的那些。**不许修改这些命令**，也不许靠改断言、删测试、",
  "   把边界条件说成\"超出范围\"来让它变绿。改不动就停下来，说清卡在哪一行。",
  "2. 只改这个任务声明的路径，越界改动会被 check-diff-scope 拦下。",
  "3. 结束时用不超过 8 行说明：做了什么、改了哪些文件、有没有风险。",
  "4. 回答的**第一行**写一行状态行，之后才是正文。可选值：",
  "   working: 在做什么 / needs-decision: 要人拍板的内容 [key=短标识] / blocked: 缺什么 / paused: 在等什么 until <UTC ISO> / done: 结论 / failed: 原因。",
  "   只写一行，写给 supervisor 看（要拍板、被挡住、完了），不要拿它记流水账。",
].join("\n");

function renderFailures(
  failures: readonly FailureNote[],
  maxTailChars: number,
): string[] {
  if (failures.length === 0) return [];
  const recent = failures.slice(-MAX_REMEMBERED_FAILURES);
  const lines = ["前几次的失败（按时间顺序，最后一次在最下面）："];
  for (const failure of recent) {
    lines.push("");
    lines.push(`--- 第 ${failure.attempt} 次失败（指纹 ${failure.fingerprint}）---`);
    const tail = clipTail(failure.outputTail, maxTailChars);
    lines.push(tail || "（这条一次输出都没有，可能是没跑起来）");
  }
  return lines;
}

/**
 * 组装一次派活的完整任务文本。
 *
 * 首次 / 续跑 / 换脑三种措辞分开写，是因为它们对模型提出的要求本来就不同：
 * 续跑要"别重做"，换脑要"别相信上一轮的结论"。
 */
export function buildWorkerTaskText(input: WorkerTaskTextInput): string {
  const maxTailChars = input.maxTailChars ?? MAX_FAILURE_TAIL_CHARS;
  const failures = input.failures ?? [];
  const lines: string[] = [input.brief.trim()];

  // 稳定前缀（同任务重试时字节不变，便于 prompt cache 命中）：brief → 验收命令 → 技能 → 事实 → 硬约束
  const commands = (input.verifyCommands ?? []).filter((command) => command.trim().length > 0);
  if (commands.length > 0) {
    lines.push("");
    lines.push("机器会按顺序跑这些命令，全绿才算完成：");
    for (const command of commands) lines.push(`  ${command}`);
  }

  const skills = (input.skills ?? []).filter((line) => line.trim().length > 0);
  if (skills.length > 0) {
    lines.push("");
    lines.push(...skills);
  }

  const knowledge = (input.knowledge ?? []).filter((line) => line.trim().length > 0);
  if (knowledge.length > 0) {
    lines.push("");
    lines.push(...knowledge);
  }

  lines.push("");
  lines.push(GUARD_RAIL);

  // 动态尾部（每次重试都会变）：拆分说明 → 重派说明 → 失败原文 → 反馈
  if (input.splitFrom) {
    lines.push("");
    lines.push(
      `（本任务是从更大的任务 ${input.splitFrom} 拆出来的：原来那条一直验收不过，` +
        "现在范围缩小了。如果还是过不去，停下来报告，不要自己再往下拆。）",
    );
  }

  if (input.retryMode === "fresh-session") {
    lines.push("");
    lines.push(
      `接管说明（这是任务 ${input.taskId} 的第 ${input.attempt} 次尝试）：` +
        "前几轮由别的会话在做，都没通过验收。它们的工作树还在，但**不要相信它们的结论**——" +
        "只相信你在文件里实际看到的东西。",
    );
    if (input.wipBranch) {
      lines.push(
        `旧进度已保存到分支 ${input.wipBranch}（只为取证，不要合进来）。` +
          "如果你要推翻重来，直接重写；如果你认为原方向是对的，就在它上面继续改。",
      );
    }
    lines.push(...renderFailures(failures, maxTailChars));
  } else if (input.retryMode !== null || failures.length > 0) {
    lines.push("");
    lines.push(
      `续跑说明（这是同一任务的第 ${input.attempt} 轮）：前面几轮已经在这个工作区里改过文件，` +
        "先看当前状态再动手，**不要重做已经改好的部分**。",
    );
    lines.push(...renderFailures(failures, maxTailChars));
  }

  const feedback = (input.feedback ?? []).filter((line) => line.trim().length > 0);
  if (feedback.length > 0) {
    lines.push("");
    lines.push(...feedback);
  }

  return lines.filter((line) => line !== undefined).join("\n");
}
