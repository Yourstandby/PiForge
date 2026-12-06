/**
 * 交付后的意图分类 —— 一轮 loop 跑完，人下一句说的话属于哪一类。
 *
 * cowork-forge 用 LLM 分类（IterationIntent）。这里**故意**不调模型：
 *   1. 这是个二分类问题（继续修 / 开新轮），用规则就能覆盖绝大部分说法；
 *   2. 分类本身要是可复现的：同样的输入永远得到同样的动作，才能写单测；
 *   3. 判错的代价很低 —— 建议会回给主 agent，它自己会再判断一次。
 *
 * 规则不猜语气，只认动词与对象：说"回到登录"就是回到任务，说"加个导出"就是新迭代。
 */
export type LoopIntent = "continue" | "new-iteration" | "question" | "unclear";

export type IntentAction = "reopen-task" | "start-iteration" | "answer" | "clarify";

export interface IntentResult {
  intent: LoopIntent;
  action: IntentAction;
  confidence: number;
  reason: string;
  /** 文本里提到的任务 id（形如 t1 / TASK-3），没有就 null。 */
  taskIdHint: string | null;
}

const TASK_ID = /\b([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*\d+)\b/;

const NEW_ITERATION = [
  /(新功能|新需求|新的需求|下一?迭代|下一轮|再做一版|再做一个|加个?新|新增(一个)?(功能|模块|页面)|重构一下整体)/,
  /(重新开始|换一个项目|另起)/,
];

const CONTINUE = [
  /(继续|接着|还差|没通过|没过|重跑|再改|改一下|修一下|回到|退回|重做|补一下|漏了)/,
  /(verify|测试|断言).{0,6}(红了|失败|没过)/i,
];

const QUESTION = [
  /(为什么|怎么|如何|是不是|能否|可以吗|什么(意思|区别))/,
  /[?？]\s*$/,
];

export function classifyLoopIntent(text: string): IntentResult {
  const input = (text ?? "").trim();
  const taskIdHint = TASK_ID.exec(input)?.[1] ?? null;
  if (!input) {
    return { intent: "unclear", action: "clarify", confidence: 0, reason: "空输入", taskIdHint: null };
  }

  // 先判"新"，再判"继续"：'再来一版' 里也有 '再'，粒度不同不能混。
  for (const pattern of NEW_ITERATION) {
    if (pattern.test(input)) {
      return {
        intent: "new-iteration",
        action: "start-iteration",
        confidence: 0.8,
        reason: "提到新需求/下一轮：" + pattern.source.slice(0, 24),
        taskIdHint,
      };
    }
  }
  for (const pattern of CONTINUE) {
    if (pattern.test(input)) {
      return {
        intent: "continue",
        action: "reopen-task",
        confidence: taskIdHint ? 0.85 : 0.65,
        reason: "要求回到已有工作上继续：" + pattern.source.slice(0, 24),
        taskIdHint,
      };
    }
  }
  for (const pattern of QUESTION) {
    if (pattern.test(input)) {
      return { intent: "question", action: "answer", confidence: 0.6, reason: "提问", taskIdHint };
    }
  }
  return {
    intent: "unclear",
    action: "clarify",
    confidence: 0.3,
    reason: "看不出是继续修还是开新轮：直接问一句比猜便宜",
    taskIdHint,
  };
}

/** 把分类结果翻成给人看的一句话（工具输出用）。 */
export function renderIntent(result: IntentResult): string {
  const action: Record<IntentAction, string> = {
    "reopen-task": "回到已有任务重做",
    "start-iteration": "开一轮新迭代",
    answer: "直接答疑",
    clarify: "先问清楚",
  };
  const target = result.taskIdHint ? "（提到任务 " + result.taskIdHint + "）" : "";
  return "判断：" + result.intent + " → " + action[result.action] + target + "｜" + result.reason;
}
