/**
 * 范围被拦下之后，那条催办要重发成什么。
 *
 * 刻意不另造一个"确认后派发"的字段或通道：黑板上认的范围只有两处 —— 结构化
 * `assign[].files` 和正文里「改动范围：」那一行（见 agent-host/change-scope.ts 的
 * collectSpecs）。范围卡上点出来的记录必须和人在输入框里手打的一模一样，否则面板
 * 又能造出第二条真相，而 gate 只校验它认识的那一条。
 */

export interface ScopeRepostRow {
  /** 席位名，原样保留：findSeat 认名字也认 id。 */
  seat: string;
  task: string;
  files?: readonly string[] | undefined;
}

/** 候选范围：跨席位去重、保留出场顺序（Host 给的是按相关度排过的，别重排）。 */
export function scopeRepostFiles(rows: readonly ScopeRepostRow[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of rows) {
    for (const file of row.files ?? []) {
      const value = file.trim();
      if (value.length === 0 || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

/**
 * 一条可重发的派活正文：`@席位 任务` + `改动范围：a、b`。
 *
 * 任务正文先压成一行：范围行必须独占一行（SCOPE_LINE 是行锚定的正则），
 * 任务里带换行会让它被当成任务的一部分吞掉。没有候选文件时只发第一行 ——
 * 人补范围比机器猜一个范围更安全。
 */
export function scopeRepostText(row: ScopeRepostRow, files: readonly string[] = row.files ?? []): string {
  const task = row.task.replace(/\s+/g, " ").trim();
  const head = ["@" + row.seat.trim(), task].filter(Boolean).join(" ");
  const scope = [...new Set(files.map((file) => file.trim()).filter(Boolean))];
  return scope.length > 0 ? head + "\n改动范围：" + scope.join("、") : head;
}
