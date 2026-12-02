/**
 * Windows 防火墙入站放行：Fabric 的 TCP 端口 + 发现应答的 UDP 端口。
 *
 * 为什么必须自动做：同一网段里「能发现」靠对方主动应答的 UDP，「能配对」是本机拨出去的
 * TCP——两个方向都不需要入站权限。配对之后才需要反向拨回来（常驻连接），这一步被 Windows
 * 默认拦掉，现象就是「配对成功、然后一直离线」。首次运行时系统会弹一次放行对话框；用户点
 * 「取消」，或者被组策略静默拦下，功能就永久不可用，而且从界面上完全看不出原因。
 *
 * 策略：规则名固定且带端口（便于审计与手动清理），先查后加；非管理员时用 UAC 提权跑一次，
 * 用户拒绝就落一个 marker，7 天内不再弹——反复弹 UAC 比功能不可用更惹人。
 */
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** 规则名前缀：固定前缀才能「先查后加」，也方便用户自己审计/清理。 */
export const FIREWALL_RULE_PREFIX = "PiForge Fabric";
/** 用户拒绝提权后多久内不再尝试：7 天。 */
export const FIREWALL_ELEVATION_BACKOFF_MS = 7 * 24 * 60 * 60 * 1000;
/** netsh 调用超时：防火墙服务异常时不该把 Host 启动拖住。 */
export const FIREWALL_EXEC_TIMEOUT_MS = 15_000;

export type FirewallProto = "TCP" | "UDP";

export interface FirewallExecResult {
  stdout: string;
  stderr: string;
}

/** 与 child_process.execFile 同形，但失败时抛出的 Error 带 stdout/stderr 文本。 */
export type FirewallExec = (file: string, args: string[]) => Promise<FirewallExecResult>;

export interface AllowInboundOptions {
  tcpPorts?: readonly number[];
  udpPorts?: readonly number[];
  /** 默认 process.platform；测试注入。 */
  platform?: NodeJS.Platform;
  exec?: FirewallExec;
  /** 提权被拒的记号文件；null / 省略 = 不记。 */
  markerPath?: string | null;
  /** false = 不弹 UAC（只报告需要管理员）。 */
  elevate?: boolean;
  now?: () => number;
  log?: (message: string) => void;
}

export interface AllowInboundResult {
  status: "skipped" | "ready" | "added" | "needs-admin" | "failed";
  /** 本次涉及（或已存在）的规则名，便于日志与排障。 */
  rules: string[];
  reason?: string;
}

export function firewallRuleName(proto: FirewallProto, port: number): string {
  return `${FIREWALL_RULE_PREFIX} ${proto} ${port}`;
}

interface RuleTarget {
  proto: FirewallProto;
  port: number;
  name: string;
}

function validPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** 中英文都要认：用户系统语言决定 netsh 的报错文案。 */
function isElevationError(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("requires elevation") ||
    lower.includes("elevation") ||
    lower.includes("access is denied") ||
    lower.includes("run as administrator") ||
    text.includes("需要提升") ||
    text.includes("拒绝访问") ||
    text.includes("管理员权限")
  );
}

const defaultExec: FirewallExec = async (file, args) => {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      timeout: FIREWALL_EXEC_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  } catch (error) {
    const detail = error as { stdout?: unknown; stderr?: unknown; message?: unknown };
    const text = [detail.stdout, detail.stderr, detail.message]
      .filter((value): value is string => typeof value === "string" && value.trim() !== "")
      .join(" ")
      .trim();
    throw new Error(text || "firewall command failed");
  }
};

function addArgs(rule: RuleTarget): string[] {
  return [
    "advfirewall",
    "firewall",
    "add",
    "rule",
    `name=${rule.name}`,
    "dir=in",
    "action=allow",
    `protocol=${rule.proto}`,
    `localport=${rule.port}`,
    // profile=any：别把人锁在「公用网络」之外——咖啡馆和公司网都算公用。
    "profile=any",
  ];
}

async function ruleExists(exec: FirewallExec, name: string): Promise<boolean> {
  try {
    const { stdout } = await exec("netsh", ["advfirewall", "firewall", "show", "rule", `name=${name}`]);
    return stdout.includes(name) || /rule name/i.test(stdout) || stdout.includes("规则名称");
  } catch {
    return false;
  }
}

/**
 * 提权加规则：把 netsh 命令写成临时 .bat，再让 powershell 用 RunAs 跑它。
 *
 * 不用「一条 powershell 命令拼所有参数」：规则名带空格，两层引号嵌套在这种场景下
 * 一旦出错就是静默失败，而这条路径用户只会看到一次系统授权提示。
 */
async function elevateAddRules(
  rules: readonly RuleTarget[],
  exec: FirewallExec,
  log: (message: string) => void,
): Promise<boolean> {
  const file = join(tmpdir(), `piforge-fabric-fw-${process.pid}-${Date.now()}.bat`);
  const lines = rules.map(
    (rule) =>
      `netsh advfirewall firewall add rule name="${rule.name}" dir=in action=allow protocol=${rule.proto} localport=${rule.port} profile=any`,
  );
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, ["@echo off", ...lines, "exit /b 0", ""].join("\r\n"), "utf8");
    await exec("powershell", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Start-Process -FilePath '${file}' -Verb RunAs -Wait -WindowStyle Hidden`,
    ]);
    return true;
  } catch (error) {
    log(`fabric firewall: elevation failed (${error instanceof Error ? error.message : String(error)})`);
    return false;
  } finally {
    try {
      rmSync(file, { force: true });
    } catch {
      // 临时文件删不掉不影响结论。
    }
  }
}

function elevationRecentlyRefused(markerPath: string | null, now: number): boolean {
  if (!markerPath) return false;
  try {
    const raw = JSON.parse(readFileSync(markerPath, "utf8")) as { refusedAt?: unknown };
    const at = typeof raw.refusedAt === "number" ? raw.refusedAt : 0;
    return at > 0 && now - at < FIREWALL_ELEVATION_BACKOFF_MS;
  } catch {
    return false;
  }
}

function rememberRefusal(markerPath: string | null, now: number): void {
  if (!markerPath) return;
  try {
    mkdirSync(dirname(markerPath), { recursive: true });
    writeFileSync(markerPath, `${JSON.stringify({ refusedAt: now })}\n`, "utf8");
  } catch {
    // 记不下来最坏结果只是多弹一次 UAC，不该影响 Fabric 启动。
  }
}

/**
 * 放行入站端口。整个过程不抛异常：防火墙是「加不上也能用，只是要人手动配」的能力，
 * 不能因为它让 Fabric 起不来。
 */
export async function allowInboundPorts(options: AllowInboundOptions = {}): Promise<AllowInboundResult> {
  const platform = options.platform ?? process.platform;
  const exec = options.exec ?? defaultExec;
  const log = options.log ?? (() => {});
  const now = (options.now ?? Date.now)();
  const markerPath = options.markerPath ?? null;

  const rules: string[] = [];
  const targets: RuleTarget[] = [
    ...(options.tcpPorts ?? []).filter(validPort).map((port) => ({ proto: "TCP" as const, port, name: firewallRuleName("TCP", port) })),
    ...(options.udpPorts ?? []).filter(validPort).map((port) => ({ proto: "UDP" as const, port, name: firewallRuleName("UDP", port) })),
  ];
  for (const target of targets) rules.push(target.name);
  if (targets.length === 0) return { status: "skipped", rules, reason: "no ports to allow" };
  // 只处理 Windows：macOS 的 ALF 不允许脚本放行，Linux 的 ufw/firewalld 都要 root，
  // 在这里不带 sudo 地试一遍只会得到「以为放行了其实没有」。
  if (platform !== "win32") {
    return { status: "skipped", rules, reason: `inbound rules are only managed on Windows (platform=${platform})` };
  }

  const missing: RuleTarget[] = [];
  for (const target of targets) {
    if (await ruleExists(exec, target.name)) continue;
    missing.push(target);
  }
  if (missing.length === 0) {
    log(`fabric firewall: inbound already allowed (${rules.join(", ")})`);
    return { status: "ready", rules };
  }

  let needsElevation = false;
  let failure = "";
  for (const rule of missing) {
    try {
      await exec("netsh", addArgs(rule));
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      failure = text;
      if (isElevationError(text)) needsElevation = true;
    }
  }

  if (!needsElevation) {
    const stillMissing: string[] = [];
    for (const rule of missing) {
      if (!(await ruleExists(exec, rule.name))) stillMissing.push(rule.name);
    }
    if (stillMissing.length === 0) {
      log(`fabric firewall: allowed inbound ${missing.map((rule) => rule.name).join(", ")}`);
      return { status: "added", rules };
    }
    log(`fabric firewall: netsh did not create ${stillMissing.join(", ")} (${failure})`);
    return { status: "failed", rules, reason: failure || "netsh did not create the rules" };
  }

  if (options.elevate === false) {
    return { status: "needs-admin", rules, reason: "elevation required but disabled" };
  }
  if (elevationRecentlyRefused(markerPath, now)) {
    return { status: "needs-admin", rules, reason: "elevation was declined recently" };
  }
  log(`fabric firewall: adding inbound rules requires administrator approval (${missing.length} rule(s))`);
  const elevated = await elevateAddRules(missing, exec, log);
  const created: string[] = [];
  for (const rule of missing) {
    if (await ruleExists(exec, rule.name)) created.push(rule.name);
  }
  if (created.length === missing.length) {
    log(`fabric firewall: allowed inbound after elevation ${created.join(", ")}`);
    return { status: "added", rules };
  }
  rememberRefusal(markerPath, now);
  return {
    status: "needs-admin",
    rules,
    reason: elevated ? "elevated run did not create the rules" : "UAC elevation was declined",
  };
}
