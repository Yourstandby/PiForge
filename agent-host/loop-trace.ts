/** Thought Trail / metrics 导出（observe 的思路）：从 loop 事件流算指标，可按需落 JSONL。 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { LoopEvent } from "./loop-driver.ts";

export interface LoopMetrics {
  totalEvents: number;
  dispatches: number;
  verifies: number;
  verifyFailures: number;
  splits: number;
  stops: number;
}

export function loopMetrics(events: readonly LoopEvent[]): LoopMetrics {
  let dispatches = 0;
  let verifies = 0;
  let verifyFailures = 0;
  let splits = 0;
  let stops = 0;
  for (const event of events) {
    if (event.type === "dispatch") dispatches += 1;
    else if (event.type === "verify") {
      verifies += 1;
      if (!event.ok) verifyFailures += 1;
    } else if (event.type === "split") splits += 1;
    else if (event.type === "stop") stops += 1;
  }
  return { totalEvents: events.length, dispatches, verifies, verifyFailures, splits, stops };
}

export function loopTraceJsonl(events: readonly LoopEvent[]): string {
  return events.map((event) => JSON.stringify(event)).join("\n") + (events.length > 0 ? "\n" : "");
}

export function writeLoopTrace(cwd: string, events: readonly LoopEvent[]): string {
  const file = join(cwd, ".pi", "loop-trace.jsonl");
  appendFileSync(file, loopTraceJsonl(events), "utf8");
  return file;
}
