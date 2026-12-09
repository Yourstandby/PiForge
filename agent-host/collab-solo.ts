/**
 * solo 泳道收尾的编排：把「以为改完了」变成一条可复核的记录。
 *
 * 顺序是刻意的，任何一步不合规就停在下游之前：
 *   1. 从 git 取改动集（不信自述）；
 *   2. 中立 runner 在 detached worktree 上跑 verify（不信 writer 的终端）；
 *   3. 三段回灌（缺段拒收）；
 *   4. 写板并留 solo:<sha> 出处。
 *
 * 全流程依赖注入 exec 与 writeBoard，Host 侧接真实子进程与黑板，
 * 测试里两者都能换成假的 —— 这条路径一旦需要真跑 verify 就没人愿意测了。
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCollabBoard } from "./collab-board.ts";
import { getAgentDir } from "./sdk-adapter.ts";
import { collectDiffStat, runNeutralVerify, type RunnerExec } from "./neutral-runner.ts";
import { buildSoloHandoff, type HandoffRejection, type SoloNarrative } from "./solo-handoff.ts";
import { assessRisk, reviewBriefing } from "../lib/collab/risk.ts";

export interface SoloFinishInput {
  sessionId: string;
  repo: string;
  sha: string;
  exec: RunnerExec;
  /** 默认 node scripts/verify.mjs --fast：与 CI 预检同一条命令。 */
  command?: string;
  args?: readonly string[];
  worktreePath?: string;
  narrative?: SoloNarrative;
  allowRedVerify?: boolean;
  now?: () => number;
  /** 测试注入：写板。缺省写真实黑板。 */
  writeBoard?: (text: string, refs: string[], summary: string) => void;
}

export interface SoloFinishOk {
  ok: true;
  ref: string;
  text: string;
  redVerify: boolean;
}

export type SoloFinishResult = SoloFinishOk | HandoffRejection;

export async function finishSoloLane(input: SoloFinishInput): Promise<SoloFinishResult> {
  const stat = await collectDiffStat(input.exec, input.repo, input.sha);
  const worktreePath = input.worktreePath ?? join(tmpdir(), "pi-verify-" + input.sessionId + "-" + input.sha.slice(0, 7));
  const verify = await runNeutralVerify({
    repo: input.repo,
    sha: input.sha,
    command: input.command ?? "node",
    args: input.args ?? ["scripts/verify.mjs", "--fast"],
    worktreePath,
    exec: input.exec,
    ...(input.now ? { now: input.now } : {}),
  });

  const handoff = buildSoloHandoff(
    {
      sha: input.sha,
      files: stat.files,
      insertions: stat.insertions,
      deletions: stat.deletions,
      verify: { command: verify.command, exitCode: verify.exitCode, durationMs: verify.durationMs },
    },
    input.narrative ?? {},
    input.allowRedVerify ? { allowRedVerify: true } : {},
  );

  const writeBoard =
    input.writeBoard ??
    ((text: string, refs: string[], summary: string) => {
      getCollabBoard(getAgentDir(), input.sessionId).post({
        author: { id: "agent:" + input.sessionId, name: "主 Agent", role: "parent" },
        kind: "note",
        text,
        summary,
        refs,
      });
    });

  if (!handoff.ok) {
    /* 拒收也要留痕：人下次进来要能看见这条泳道为什么没收。 */
    writeBoard("泳道收尾被拒：" + handoff.detail, ["solo-blocked", "reason:" + handoff.reason], "泳道收尾被拒");
    return handoff;
  }

  writeBoard(handoff.text, [handoff.ref, "mode:solo"], handoff.summary);

  /**
   * 高危 solo 自动补审：写一条带 assign:qa 的记录，board-dispatch 会照常拉起 QA。
   * 低危不欠审稿债 —— 否则人为了省事就不肯切到单 Agent 模式了。
   */
  const risk = assessRisk(stat.files);
  if (risk.tier === "high") {
    writeBoard(
      reviewBriefing({ sha: input.sha, assessment: risk }),
      ["assign:qa", "review-request", "solo:" + input.sha],
      "高危改动 · 已派 QA 补审",
    );
  }

  return { ok: true, ref: handoff.ref, text: handoff.text, redVerify: handoff.redVerify };
}
