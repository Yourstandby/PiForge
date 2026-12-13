/**
 * 代码块外壳的开关。
 *
 * `components/Transcript.tsx` 里原来那套 `CodeBlock` 一行没动 —— 这个开关只是决定要不要
 * 改用移植来的 t3 外壳（`components/markdown/t3/T3CodeBlock.tsx`）。默认关闭，
 * 想看新外壳就设 `NEXT_PUBLIC_T3_CODE_BLOCK=1` 重启 dev；出问题删掉这个变量即可回到原样。
 *
 * 只搬了外壳与交互（语言标签、复制、自动换行开关、可选的「在终端运行」），
 * 没有搬 t3 的高亮内核：它绑 shiki + @pierre/diffs，换内核会波及 diff 面板。
 * PiForge 的代码块本来就是纯文本 `<pre><code>`，这里保持一致。
 */
export const T3_CODE_BLOCK_ENABLED = process.env.NEXT_PUBLIC_T3_CODE_BLOCK === "1";
