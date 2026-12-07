"use client";

/**
 * 迭代条 —— 面板顶部唯一一块"这一轮跑到哪了"的读数。
 *
 * 数据来自 /api/loop/status（只读），15s 轮询一次：它是状态不是推送流，
 * 没必要为它开一条 SSE。没有迭代、也没有任何任务记录时**整块不渲染** ——
 * 空壳只会让人以为功能坏了。
 *
 * 版式沿用面板既有语汇：10px、圆角 6px、#E1E6EE 描边、数字走 font-mono。
 */
import { useEffect, useState } from "react";

interface LoopStatusPayload {
  iteration: {
    current: {
      id: string;
      requirement: string;
      startedAt: number;
      finishedAt: number | null;
      outcome: string | null;
      verified: number;
      total: number;
      inheritance: string;
    } | null;
    history: Array<{ id: string; requirement: string; outcome: string | null; verified: number; total: number }>;
  };
  tasks: Array<{
    taskId: string;
    rounds: number;
    lastEvent: string | null;
    lastOk: boolean | null;
    lastFingerprint: string | null;
    skills: string[];
  }>;
}

const CHIP =
  "h-5 rounded-[6px] border border-[#E1E6EE] px-1.5 text-[11px] leading-none text-[#4B5563] transition-colors hover:bg-[#F2F3F6]";

export function LoopIterationBar({ cwd }: { cwd: string | null }) {
  const [status, setStatus] = useState<LoopStatusPayload | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!cwd) return;
    let alive = true;
    const load = async () => {
      try {
        const response = await fetch("/api/loop/status?cwd=" + encodeURIComponent(cwd));
        if (!response.ok) return;
        const data = (await response.json()) as LoopStatusPayload;
        if (alive) setStatus(data);
      } catch {
        // 状态读数失败不该在 UI 上报警：下一轮轮询会自己恢复。
      }
    };
    void load();
    const timer = setInterval(load, 15_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [cwd]);

  if (!cwd || !status) return null;
  const current = status.iteration.current;
  const tasks = status.tasks;
  if (!current && tasks.length === 0) return null;

  const failed = tasks.filter((task) => task.lastOk === false).length;

  return (
    <span className="relative flex shrink-0 items-center gap-1">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className={CHIP + " font-mono"}
        title={current?.requirement ?? "还没有开过迭代"}
      >
        {current ? current.id + " · " + current.verified + "/" + current.total : "无迭代"}
      </button>
      {current?.outcome && (
        <span
          className={
            "h-5 rounded-[6px] px-1.5 text-[11px] leading-5 " +
            (current.outcome === "complete" ? "bg-[#F2FAF5] text-[#2F6B4F]" : "bg-[#FDF3E7] text-[#8A4008]")
          }
        >
          {current.outcome}
        </span>
      )}
      {failed > 0 && (
        <span className="h-5 rounded-[6px] bg-[#FDF3E7] px-1.5 font-mono text-[11px] leading-5 text-[#8A4008]">
          {failed} 未过
        </span>
      )}
      {open && (
        <span className="absolute right-0 top-6 z-20 block w-[24rem] rounded-[8px] border border-[#E1E6EE] bg-white p-2 shadow-[0_8px_24px_rgba(17,24,39,0.08)]">
          {current && (
            <span className="mb-1 block text-[11px] leading-4 text-[#4B5563]">
              <b className="font-medium text-[#1F2937]">{current.id}</b>：{current.requirement}
              <span className="ml-1 font-mono text-[10px] text-[#8A93A3]">继承 {current.inheritance}</span>
            </span>
          )}
          {status.iteration.history.length > 0 && (
            <span className="mb-1 block font-mono text-[10px] leading-4 text-[#8A93A3]">
              历史：
              {status.iteration.history
                .slice(-4)
                .map((item) => item.id + " " + (item.outcome ?? "未完成") + " " + item.verified + "/" + item.total)
                .join(" · ")}
            </span>
          )}
          {tasks.length === 0 ? (
            <span className="block text-[11px] leading-4 text-[#8A93A3]">还没有任务跑过</span>
          ) : (
            <span className="block max-h-48 overflow-auto">
              {tasks.map((task) => (
                <span key={task.taskId} className="flex items-baseline gap-1 py-[1px] font-mono text-[9px] leading-4">
                  <span className="text-[#1F2937]">{task.taskId}</span>
                  <span className="text-[#8A93A3]">第 {task.rounds} 轮</span>
                  <span className={task.lastOk === false ? "text-[#8A4008]" : "text-[#2F6B4F]"}>
                    {task.lastOk === true ? "已过" : task.lastOk === false ? "没过" : (task.lastEvent ?? "-")}
                  </span>
                  {task.lastFingerprint && (
                    <span className="truncate text-[#8A93A3]" title={task.lastFingerprint}>
                      {task.lastFingerprint.slice(0, 22)}
                    </span>
                  )}
                  {task.skills.length > 0 && <span className="text-[#4F46E5]">{task.skills.join(",")}</span>}
                </span>
              ))}
            </span>
          )}
        </span>
      )}
    </span>
  );
}
