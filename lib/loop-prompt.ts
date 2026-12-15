/**
 * 点标签栏「Loop」按钮时投进会话的那条固定指令。
 *
 * 只写边界与判据，不写具体任务：目标由用户自己那句需求给。长度克制，
 * 因为它会占掉会话的第一轮上下文。
 */
export const LOOP_PROMPT = [
  "启动自动 loop（用 loop_run），并一直跑到下面的边界达成为止。",
  "开跑前先调 iteration_start 把这一轮记进 .pi/iterations.json —— 标签栏的 Loop 指示灯只认这本账。",
  "",
  "边界：",
  "- 只改必要的文件；不装新依赖；不改评测/测试脚本；不 force push。",
  "- 调 loop_run 时显式传 tokenCap（默认 50 万太小，会先触发 budget-exhausted 把 loop 停掉）；按需求规模给足，例：tokenCap: 20000000，usdCap 按需。",
  "- 状态写在仓库里（git 提交 + 追加到 results.tsv 的一行），不靠会话记忆。",
  "",
  "每轮：改 → git commit → 跑验证命令并把输出重定向到文件，只读关键行 → 变好就留 commit，变差就 git reset --hard → 往 results.tsv 追加一行。",
  "崩溃：小问题修了重跑，同一个 bug 修 3 次不好就记 crash 换下一个想法。",
  "",
  "不要问我该不该继续，不要停下来汇报进度，直到边界达成或我手动打断。",
].join("\n");

/**
 * 点 Loop 时把用户这次给的目标拼在规则前面。
 *
 * 没有目标的 loop 指令会让 agent 自己挑目标跑 loop_run（白烧 token 且必然跑偏），
 * 所以目标是必填项：调用方拿不到目标就不该发。
 */
export function buildLoopPrompt(goal: string): string {
  return [
    "目标（用户本次给的，不得替换或扩大）：",
    goal.trim(),
    "",
    "动手前先写三行：目标 / 验证命令 / 判据；写不出来就停下来问我，不要自己挑目标跑 loop_run。",
    "",
    LOOP_PROMPT,
  ].join("\n");
}
