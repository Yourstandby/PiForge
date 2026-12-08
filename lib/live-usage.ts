/**
 * 流式期间的粗略 Token 估算工具。
 *
 * 这里**不再有实时用量广播**：底部用量条只显示真实 usage 累计（来自 messages
 * 里每条 assistant 的 usage.cost），流式估算曾被当作费用叠加，既有写死单价
 * （每 token 0.000004）的失真，也容易让人误以为是账单。费用一律等模型回报真实
 * usage 后再显示。
 *
 * 保留下来的 estimateTokens 只用于「生成速度 tokens/s」这类无金额的量。
 */

/**
 * 粗略 Token 估算：CJK 约 1 字/token，其它按 4 字符/token。
 *
 * 按 UTF-16 单元扫描，不用 `for..of` + 每字符一个正则：这条函数在「每敲一个字」
 * 和「每来一个流式 token」都会被调用（ChatSurface 的输入/输出速率）。旧写法对
 * 100 KB 文本 1.72 ms，新写法 0.23 ms（7.6×，主线程直接受益）。
 * 代理对仍按一个字符计数，与 `for..of` 的码点语义一致（30k 随机用例逐值一致）。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const length = text.length;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    if ((code >= 0x3000 && code <= 0x9fff) || (code >= 0xff00 && code <= 0xffef)) cjk += 1;
    else other += 1;
  }
  return Math.max(0, Math.round(cjk + other / 4));
}
