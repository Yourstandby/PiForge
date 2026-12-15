/**
 * 点标签栏「Loop」按钮时投进会话的那条固定指令 —— **搜索循环**，不是任务调度。
 *
 * 契约（autoresearch 形态）：一个可自动计算的分数决定留还是回滚，不让 planner 拆任务。
 * 项目里写一次 `.pi/search.json`（metric 命令 / target / editable / frozen / timeBoxSec），
 * 之后每一轮都按同一份契约跑。长度克制：它会占掉会话的第一轮上下文。
 */
export const LOOP_PROMPT = [
  "开搜索循环：一直试到目标达成为止，不要停。",
  "开跑前先调 iteration_start 把这一轮记进 .pi/iterations.json —— 标签栏的 Loop 指示灯只认这本账。",
  "",
  "契约在 .pi/search.json：",
  '{ "metric": "跑评测的命令", "target": 0.92, "editable": ["可改的路径"], "frozen": ["禁止改的路径，含评测脚本与数据"], "timeBoxSec": 120 }',
  "没有这份文件就按上面的目标自己写一份（metric 必须能独立跑出单个分数的命令）并立刻开跑，别等我确认；实在定不出 metric 才用 ask_user 问我。",
  "不确定的地方（用哪条评测命令、阈值多少、能改哪些路径）用 ask_user 给我 2–6 个选项、把推荐项填进 recommended，别自己猜。",
  "",
  "每轮：",
  "1) 读 results.tsv 与 git log -5（上次做到哪）",
  "2) 只改 editable 里的文件",
  "3) git commit",
  "4) 跑 metric，输出重定向到 .pi/run.log 2>&1；只读关键行（如 metric:），别让整篇日志进上下文",
  "5) 比 results.tsv 里最好值更好 → 留着；否则 git reset --hard",
  "6) 往 results.tsv 追加一行（commit / metric / keep|discard|crash / 一句话）",
  "7) 立刻下一轮",
  "",
  "边界：不改 frozen 里的路径与评测脚本；不装新依赖；不 force push；一轮只碰一个方向；单轮超过 timeBoxSec 就杀并记成失败。",
  "崩溃：小问题修了重跑，同一个 bug 修 3 次不好就记 crash 换思路。",
  "不要问我该不该继续，不要停下来汇报进度，直到 metric >= target 或我手动打断。",
].join("\n");

/**
 * 点 Loop 时把用户这次给的目标拼在规则前面。
 *
 * 没有目标的 loop 指令会让 agent 自己挑目标跑（白烧 token 且必然跑偏），
 * 所以目标是必填项：调用方拿不到目标就不该发。
 */
export function buildLoopPrompt(goal: string): string {
  return [
    "目标（用户本次给的，不得替换或扩大）：",
    goal.trim(),
    "",
    "动手前先写三行：目标 / 验证命令 / 判据；写不出来就停下来问我，不要自己挑目标跑。",
    "",
    LOOP_PROMPT,
  ].join("\n");
}
