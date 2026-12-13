/**
 * 代码块「在终端运行」的落地方式。
 *
 * PiForge 的终端面板是受管进程的输出日志（`/api/terminal/events` 的 SSE，只读），
 * 真正能起进程的入口是 `POST /api/processes`（`action: "start"` → Host 的
 * `processes.start`）。所以这里的「运行」= 起一个受管进程，它的 stdout/stderr
 * 会出现在终端 / 进程面板里，和 agent 自己跑 bash 的命令排在一起。
 *
 * 注意这里是 **用户显式点击** 才发生的一次进程启动，不是把 markdown 里的代码
 * 静默执行 —— 按钮只在 shell 类语言、非流式、命令已收尾且不含控制字符时出现
 * （判定在 `T3CodeBlock` 里，照 t3 的 canRun 搬的）。
 */
export interface RunShellCommandResult {
  readonly ok: boolean;
  /** 失败原因，直接给人看。 */
  readonly error?: string;
}

export async function runShellCommand({
  cwd,
  command,
}: {
  cwd: string;
  command: string;
}): Promise<RunShellCommandResult> {
  try {
    const response = await fetch("/api/processes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "start",
        cwd,
        command,
        // 进程列表里能一眼看出这条是从代码块点的，而不是 agent 自己跑的。
        name: `markdown: ${command.split("\n")[0].slice(0, 40)}`,
      }),
    });
    if (response.ok) return { ok: true };
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    return { ok: false, error: body?.error ?? `HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
