/**
 * 点标签栏「Loop」按钮时投进会话的那条固定指令 —— **搜索循环**，不是任务调度。
 *
 * 契约（autoresearch 形态）：一个可自动计算的分数决定留还是回滚，不让 planner 拆任务。
 * 项目里写一次 `.pi/search.json`（metric 命令 / target / editable / frozen / timeBoxSec），
 * 之后每一轮都按同一份契约跑。长度克制：它会占掉会话的第一轮上下文。
 */
import { getLoopTier, loopTierDirective, type LoopTier } from "./loop-tier.ts";

export const LOOP_PROMPT = [
  "契约：.pi/search.json（metric / target / editable / frozen / timeBoxSec），",
  "没有就按目标自己写一份（metric 必须能独立跑出单个分数）立刻开跑；实在定不出 metric 再用 ask_user 问我。",
  "开跑前调 iteration_start 把这一轮记进 .pi/iterations.json。",
  "",
  "每轮：",
  "1) 读 results.tsv 与 git log -5",
  "2) 只改 editable",
  "3) commit → 跑 metric，输出重定向到 .pi/run.log 2>&1，只读关键行（如 metric:）",
  "4) 比 results.tsv 里最好值好 → 留；否则 git reset --hard",
  "5) results.tsv 追加 commit / metric / keep|discard|crash / 一句话",
  "6) 立刻下一轮",
  "",
  "边界：不改 frozen 里的路径与评测脚本；不装新依赖；不 force push；一轮只碰一个方向；",
  "单轮超过 timeBoxSec 就杀并记失败；同一 bug 修 3 次不好就记 crash 换思路。",
  "不要停下来汇报，直到 metric >= target 或我手动打断。",
].join("\n");

/**
 * 点 Loop 时把用户这次给的目标拼在规则前面。
 *
 * 没有目标的 loop 指令会让 agent 自己挑目标跑（白烧 token 且必然跑偏），
 * 所以目标是必填项：调用方拿不到目标就不该发。
 */
export function buildLoopPrompt(goal: string, tier: LoopTier = getLoopTier()): string {
  const directive = loopTierDirective(tier);
  return [
    "目标（用户本次给的，不得替换或扩大）：",
    goal.trim(),
    "",
    LOOP_PROMPT,
    ...(directive ? ["", directive] : []),
  ].join("\n");
}
