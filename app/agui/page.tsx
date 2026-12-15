"use client";

import { useEffect, useRef, useState } from "react";

/**
 * 协议探针页（/agui?session=<id>）。
 *
 * 订阅某个会话的回合流，只显示按 contract/agent-events.schema.json 翻译出来的事件
 * （SSE 的 `agui` 命名事件）。它存在的意义是给「第三方客户端」一条可对照的参照：
 * 事件长什么样、什么时候来，这里和外部客户端看到的是同一份。
 *
 * 原始 pi 事件（同名 SSE 的默认 message）只计数不渲染——探针看的是对外承诺的那层。
 */

type AguiEvent = { type: string } & Record<string, unknown>;

const MAX_EVENTS = 200;

export default function AguiProbePage() {
  const [sessionId, setSessionId] = useState("");
  const [status, setStatus] = useState("未连接");
  const [rawCount, setRawCount] = useState(0);
  const [events, setEvents] = useState<AguiEvent[]>([]);
  const sourceRef = useRef<EventSource | null>(null);

  useEffect(() => {
    const fromQuery = new URLSearchParams(window.location.search).get("session");
    if (fromQuery) setSessionId(fromQuery);
    return () => sourceRef.current?.close();
  }, []);

  function connect() {
    sourceRef.current?.close();
    setRawCount(0);
    setEvents([]);
    const id = sessionId.trim();
    if (!id) {
      setStatus("未连接（先填 session id）");
      return;
    }
    const source = new EventSource(`/api/agent/${encodeURIComponent(id)}/events`);
    sourceRef.current = source;
    setStatus("连接中");
    source.onopen = () => setStatus("已连接");
    source.onerror = () => setStatus(source.readyState === EventSource.CLOSED ? "已断开" : "重连中");
    source.onmessage = () => setRawCount((count) => count + 1);
    source.addEventListener("agui", (message) => {
      const batch = JSON.parse((message as MessageEvent<string>).data) as AguiEvent[];
      setEvents((previous) => [...previous, ...batch].slice(-MAX_EVENTS));
    });
  }

  function disconnect() {
    sourceRef.current?.close();
    sourceRef.current = null;
    setStatus("未连接");
  }

  return (
    <main className="mx-auto flex h-dvh max-w-3xl flex-col gap-3 p-6 font-mono text-sm">
      <h1 className="text-base font-semibold">AG-UI 事件探针</h1>
      <p className="text-xs opacity-70">
        订阅一个会话的回合流，只看按 <code>contract/agent-events.schema.json</code> 翻译出来的事件。外部客户端走同一个
        SSE 端点、听同一个 <code>agui</code> 命名事件。
      </p>
      <div className="flex gap-2">
        <input
          value={sessionId}
          onChange={(event) => setSessionId(event.target.value)}
          placeholder="session id"
          className="flex-1 rounded border px-2 py-1"
        />
        <button type="button" onClick={connect} className="rounded border px-3 py-1">
          连接
        </button>
        <button type="button" onClick={disconnect} className="rounded border px-3 py-1">
          断开
        </button>
      </div>
      <div className="text-xs opacity-70">
        状态：{status} · 原始事件 {rawCount} · 协议事件 {events.length}
      </div>
      <ol className="flex-1 overflow-auto rounded border p-2" data-testid="agui-events">
        {events.map((event, index) => (
          <li key={index} className="border-b py-1 last:border-0">
            <span className="font-semibold">{event.type}</span>
            <pre className="whitespace-pre-wrap break-all text-xs opacity-80">{JSON.stringify(event)}</pre>
          </li>
        ))}
      </ol>
      <details className="text-xs opacity-80">
        <summary>外部客户端怎么接</summary>
        <pre className="overflow-auto pt-1">
{`curl -N http://127.0.0.1:<port>/api/agent/<sessionId>/events

# 帧格式（SSE）
#   data: {...}          → pi 的原始事件
#   event: agui
#   data: [{...}]        → 本协议的事件（可能一批多条）
# 带上查询参数 ?fromSeq=<n> 可以从指定位点续传。`}
        </pre>
      </details>
    </main>
  );
}
