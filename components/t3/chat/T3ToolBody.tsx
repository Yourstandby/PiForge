"use client";

import { useEffect, useRef } from "react";

import { DiffRows } from "@/components/DiffRows";
import { diffLines } from "@/lib/diff-lines";
import { splitEscapes, tokenizeCode } from "@/lib/t3/highlight";
import type { T3WorkEntry } from "@/lib/t3/adapter";

/**
 * 展开体：工具/思考行的详细内容。
 *
 * 为什么不是统一一个 `<pre>`：命令输出、文件读、diff 三种东西的可读性要求完全不同
 * （命令要等宽 + 跟滚，文件读要看得到路径，diff 要看得到增删）。这里按工具名分流，
 * 每类只做最必要的差异，不引入 T3 那套 `@pierre/diffs` 渲染器。
 *
 * `live` 是运行中的实时输出（`chat.liveToolOutput[toolCallId]`）：有它就显示它并粘底，
 * 没有就显示结果里的正文快照。这也是「点开是空的」那个问题的解法。
 */
const PRETTY =
  "max-h-72 overflow-auto rounded-md bg-muted/60 p-2 text-2xs leading-relaxed whitespace-pre-wrap text-secondary-label";

function useFollowLive(scrollerRef: React.RefObject<HTMLPreElement | null>, live: string | undefined) {
  useEffect(() => {
    const node = scrollerRef.current;
    if (!node || live === undefined) return;
    // 只在用户没手动往上翻的时候粘底：粘住了就没法回看中间的输出。
    const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 8;
    if (atBottom) node.scrollTop = node.scrollHeight;
  }, [live, scrollerRef]);
}

/**
 * 着色后的代码块。
 *
 * 工具展开体里一眼要看的是「跑了什么命令、哪段是字符串」，纯灰字读起来全靠猜。
 * 颜色只在 CSS（`--t3-code-*`）里定义，明暗两套一起变。
 */
function Highlighted({ code }: { code: string }) {
  return (
    <>
      {tokenizeCode(code)
        // 字符串里的 `\n`、`\"` 单独一段，拿转义色（T3 的 shiki 也这么分）。
        .flatMap((token) => (token.kind === "string" ? splitEscapes(token) : [token]))
        .map((token, index) =>
          token.kind === "plain" ? (
            token.text
          ) : (
            <span key={index} data-code-token={token.kind}>
              {token.text}
            </span>
          ),
        )}
    </>
  );
}

export function T3ToolBody({ entry, live }: { entry: T3WorkEntry; live?: string }) {
  const ref = useRef<HTMLPreElement>(null);
  useFollowLive(ref, live);

  // 思考段：全文。
  if (entry.kind === "thought") {
    return entry.text ? <pre className={PRETTY}>{entry.text}</pre> : null;
  }

  const output = live ?? entry.output;
  // 编辑类工具画成 diff：把 oldString/newString 原样扔出来，用户得自己肉眼比。
  // 不做 useMemo：这行在「思考段」的早退之后，加 hook 会破坏调用顺序；
  // 而一次 diff 的行数就是一处编辑，重算成本可以忽略。
  const editRows = entry.edit ? diffLines(entry.edit.oldText, entry.edit.newText) : null;

  return (
    <div className="mt-1 mb-2 ms-7 flex flex-col gap-1">
      {editRows ? (
        <div className="max-h-72 overflow-auto rounded-md border border-border bg-card text-2xs">
          <DiffRows rows={editRows} />
        </div>
      ) : null}
      {entry.command ? (
        <pre className={PRETTY}>
          <Highlighted code={`$ ${entry.command}`} />
        </pre>
      ) : null}
      {!entry.command && !editRows && entry.input ? (
        <pre className={PRETTY}>{entry.input}</pre>
      ) : null}
      {output ? (
        <pre className={PRETTY} ref={ref}>
          <Highlighted code={output} />
        </pre>
      ) : null}
      {!entry.command && !entry.input && !editRows && !output ? (
        <p className="px-1 text-2xs text-muted-foreground">（没有输出）</p>
      ) : null}
    </div>
  );
}
