"use client";

import { useMemo, useState } from "react";

import type { AgentMessage } from "@/lib/types";
import type { TranscriptTurnView } from "@/components/Transcript";
import { buildTranscriptTurns } from "@/components/Transcript";
import { T3Composer } from "@/components/t3/chat/T3Composer";
import { T3Timeline } from "@/components/t3/chat/T3Timeline";
import { T3SessionView } from "@/components/t3/session/T3SessionView";
import { T3Timeline as T3TimelineDemo } from "@/components/t3/chat/T3Timeline";
import { Badge } from "@/components/t3/ui/badge";
import { Button } from "@/components/t3/ui/button";
import { Checkbox } from "@/components/t3/ui/checkbox";
import { Input } from "@/components/t3/ui/input";
import { Kbd } from "@/components/t3/ui/kbd";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@/components/t3/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "@/components/t3/ui/popover";
import { Spinner } from "@/components/t3/ui/spinner";
import { toT3TimelineRows } from "@/lib/t3/adapter";

import type { LiveTranscriptData } from "./live-data";

/**
 * T3 移植层的验活页。四件事一条一条看：
 *   1. [data-t3] 令牌真的落地（颜色/圆角/字号不是 undefined）；
 *   2. @theme inline 把 T3 的类名接上了；
 *   3. 夜晚模式走 `:root[data-theme="dark"] [data-t3]`，不需要 T3 的 `.dark` 类；
 *   4. 有状态的基元（popover / menu / checkbox）在 @base-ui/react 1.9.0 下真能开合。
 * 最下面那段是**真实会话**：PiForge 的 messages → TranscriptTurnView → T3 的行 → 行组件。
 */
const VARIANTS = ["default", "secondary", "outline", "ghost", "destructive"] as const;

const SAMPLE_TURNS: TranscriptTurnView[] = [
  { role: "user", text: "把 t3 的时间线骨架搬过来", images: [], blocks: [], messageIndex: 0 },
  {
    role: "assistant",
    text: "",
    images: [],
    messageIndex: 1,
    blocks: [
      { kind: "thinking", text: "先看 T3 的 TimelineRow 有哪些 kind" },
      {
        kind: "tool",
        name: "read",
        input: { path: "apps/web/src/components/chat/MessagesTimeline.logic.ts" },
        toolCallId: "c1",
        result: { role: "toolResult", toolCallId: "c1", content: [], durationMs: 2400 },
      },
      {
        kind: "tool",
        name: "edit",
        input: { path: "components/t3/chat/T3Timeline.tsx" },
        toolCallId: "c2",
        result: { role: "toolResult", toolCallId: "c2", content: [], durationMs: 31_000 },
      },
      { kind: "tool", name: "bash", input: { command: "npx tsc --noEmit" }, toolCallId: "c3" },
      { kind: "text", text: "骨架是 **user / assistant / work** 三类行。" },
    ],
  },
];

export function T3PreviewClient({ live }: { live: LiveTranscriptData | null }) {
  const [checked, setChecked] = useState(true);
  const [draft, setDraft] = useState("");
  const [clickedFile, setClickedFile] = useState<string | null>(null);

  /* 真会话的转换放在客户端：buildTranscriptTurns 在 "use client" 模块里，
     服务端只能把 messages 当纯 JSON 递过来（见 live-data.ts）。 */
  const liveRows = useMemo(
    () => (live ? toT3TimelineRows(buildTranscriptTurns(live.messages as AgentMessage[])) : []),
    [live],
  );

  return (
    <div data-t3 className="min-h-dvh bg-background p-8 text-foreground">
      <h1 className="text-lg font-semibold">T3 Code UI 移植层</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        配色、圆角、字号全部来自 [data-t3] 令牌，与 PiForge 现有主题互不影响。
      </p>

      <div className="mt-6 flex flex-wrap items-center gap-3">
        {VARIANTS.map((variant) => (
          <Button key={variant} variant={variant}>
            {variant}
          </Button>
        ))}
        <Button size="icon" aria-label="icon">
          ⌘
        </Button>
        <Button disabled>disabled</Button>
      </div>

      <div className="mt-6 flex flex-wrap items-center gap-3">
        <Input placeholder="input" className="w-48" />
        <Checkbox checked={checked} onCheckedChange={(value) => setChecked(Boolean(value))} />
        <Spinner />
        <Kbd>⌘K</Kbd>
        <Badge>badge</Badge>
      </div>

      <div className="mt-6 flex flex-wrap items-center gap-3">
        <Popover>
          <PopoverTrigger render={<Button variant="outline" />}>popover</PopoverTrigger>
          <PopoverPopup className="p-4">
            <p className="text-sm">T3 的 popover 在这里。</p>
          </PopoverPopup>
        </Popover>

        <Menu>
          <MenuTrigger render={<Button variant="outline" />}>menu</MenuTrigger>
          <MenuPopup>
            <MenuItem>第一项</MenuItem>
            <MenuItem>第二项</MenuItem>
          </MenuPopup>
        </Menu>
      </div>

      {/* 真会话：最近一次会话的尾部 40 条消息，走完整链路渲染 */}
      <section className="mt-10 flex max-w-[46rem] flex-col gap-3">
        <h2 className="flex items-baseline gap-2 text-sm font-semibold text-muted-foreground">
          真实会话
          {live ? (
            <span className="text-2xs font-normal">
              {live.title} · {live.messages.length} 条消息 · {liveRows.length} 行
            </span>
          ) : null}
        </h2>
        {live ? (
          <>
            {/* 走内核真正用的那个组件（含 composer 接线），不是预览专用拼装 */}
            <div className="flex h-[28rem] min-h-0 overflow-hidden rounded-xl border border-border bg-background">
              <T3SessionView
                messages={live.messages as AgentMessage[]}
                streaming={null}
                agentRunning={false}
                draft={draft}
                onDraftChange={setDraft}
                onSend={() => setDraft("")}
                cwd={live.cwd}
                onStop={() => {}}
              />
            </div>
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer">只渲染行（T3Timeline）</summary>
              <T3Timeline rows={liveRows} />
            </details>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">还没读到任何会话（本机没有会话文件）。</p>
        )}
      </section>

      {/* 文件引用 chip：点一下看 onOpenFile 有没有被调对（路径/行号）。 */}
      <section className="mt-10 flex max-w-[46rem] flex-col gap-2">
        <h2 className="text-sm font-semibold text-muted-foreground">文件引用 chip</h2>
        <T3TimelineDemo
          rows={[
            {
              kind: "work",
              id: "demo-tool",
              messageIndex: 0,
              entries: [
                {
                  id: "demo-tool-1",
                  kind: "tool",
                  label: "bash",
                  status: "done",
                  durationMs: 2_400,
                  command: "cd /d/Pi/PiForge && python - <<'PY'\nimport io\n# 着色演示\nprint('ok', 42)\nPY",
                  output: "ok 42",
                },
              ],
            },
            {
              kind: "assistant",
              id: "demo-file-ref",
              text: "改这两个文件：`app/t3.css` 和 `components/t3/chat/T3Timeline.tsx:120`；\n`useState` 这种词不该变成文件。",
              images: [],
              messageIndex: 0,
            },
          ]}
          cwd="D:/Pi/PiForge"
          onOpenFile={(filePath, fileName, line) =>
            setClickedFile(`${fileName} ← ${filePath}${line ? `:${line}` : ""}`)
          }
        />
        <p className="text-2xs text-muted-foreground">
          {clickedFile ? `点开了：${clickedFile}` : "点一下上面的 chip"}
        </p>
      </section>

      {/* 示例数据 + composer：不依赖磁盘，随时能验证行组件的手感 */}
      <section className="mt-10 flex max-w-[46rem] flex-col gap-3">
        <h2 className="text-sm font-semibold text-muted-foreground">示例数据 + T3Composer</h2>
        <T3Timeline rows={toT3TimelineRows(SAMPLE_TURNS)} />
        <T3Composer
          value={draft}
          onChange={setDraft}
          onSubmit={() => setDraft("")}
          footer={
            <Button size="sm" variant="ghost-muted">
              V4.1 Flash High
            </Button>
          }
        />
      </section>
    </div>
  );
}
