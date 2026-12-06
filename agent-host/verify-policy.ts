/**
 * verify 命令的白名单判定（纯函数，无 IO）。
 *
 * 为什么需要它：Q1 把 `done` 的签发权交给了机器，那**判据本身**就成了新的权力中心。
 * 如果 agent 能自由写 `verify[]`，它只要写一条"必定通过"的命令就能自己给自己发验收证书
 * —— 这比"我说我干完了"更糟，因为它看起来是机械校验。
 *
 * 白名单只收**仓库里已有的**验证入口。新测试文件允许（Q3 选的方案 2），但必须由
 * 另一个脑写、路径不归干活者所有 —— 靠路径所有权约束，不靠命令白名单。
 *
 * 另一条硬规则来自踩过的坑：会起服务 / 等输入的命令绝不能进自动链路。
 * `npm run dev` 一旦被当成 verify，子进程永远不退出，整个 tick 卡死在那儿，
 * 表现是"bash 一直不返回"而不是报错 —— 最难查的一类故障。
 */

/** 只认这些 npm script。 */
const ALLOWED_NPM_SCRIPTS = new Set(["verify", "lint", "task:check"]);

/** `npm run verify` 允许的档位；--full 只在 integration 阶段允许（Q2）。 */
const TASK_VERIFY_FLAGS = new Set(["--changed", "--fast", "--precommit"]);
const INTEGRATION_VERIFY_FLAGS = new Set(["--changed", "--fast", "--precommit", "--full"]);

/** 会起长驻服务或等输入的东西：见到就拒，不做白名单外的一切猜测。 */
const INTERACTIVE_PATTERNS: ReadonlyArray<{ pattern: RegExp; code: string; reason: string }> = [
  // `dev:electron` 之类带冒号的变体也要拦住，末尾用 lookahead 而不是 \s|$。
  { pattern: /(^|\s)(dev|serve|start|watch)(?=[:\s]|$)/i, code: "E_INTERACTIVE", reason: "会起长驻服务，自动链路里会永久挂住" },
  { pattern: /--watch\b/i, code: "E_INTERACTIVE", reason: "--watch 永不退出" },
  { pattern: /(^|\s)(-i|--interactive)\b/i, code: "E_INTERACTIVE", reason: "交互式命令没有 stdin" },
  { pattern: /\bnode\s+(-e|--eval|-p|--print)\b/, code: "E_INLINE_SCRIPT", reason: "内联脚本等于任意代码执行，不算判据" },
  { pattern: /(^|[\s;&|])(>|>>|<)\s*\S/, code: "E_REDIRECT", reason: "带重定向的命令无法稳定归因，也会污染工作区" },
];

export type VerifyScope = "task" | "integration";

export interface VerifyCommandVerdict {
  allowed: boolean;
  code: string | null;
  reason: string | null;
  /** 解析出的 argv（不经 shell 直接 spawn）。被拒时为 null。 */
  argv: string[] | null;
}

/** 按空白切分，支持单双引号包裹的整段参数。 */
export function splitCommand(input: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: string | null = null;
  let touched = false;

  for (const char of String(input ?? "")) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      touched = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (current || touched) {
        out.push(current);
        current = "";
        touched = false;
      }
      continue;
    }
    current += char;
  }
  if (current || touched) out.push(current);
  return out;
}

function deny(code: string, reason: string): VerifyCommandVerdict {
  return { allowed: false, code, reason, argv: null };
}

function allow(argv: string[]): VerifyCommandVerdict {
  return { allowed: true, code: null, reason: null, argv };
}

/**
 * 判定一条 verify 命令能不能由机器自动跑。
 *
 * 拒绝的优先级高于白名单：一条命令即使长得像 `npm run verify`，只要带了 `--watch`
 * 也先按"会挂住"拒掉，报出来的原因才对人有用。
 */
export function classifyVerifyCommand(command: string, scope: VerifyScope = "task"): VerifyCommandVerdict {
  const raw = String(command ?? "").trim();
  if (!raw) return deny("E_VERIFY_EMPTY", "verify 命令为空");

  for (const rule of INTERACTIVE_PATTERNS) {
    if (rule.pattern.test(raw)) return deny(rule.code, rule.reason);
  }

  const argv = splitCommand(raw);
  const [head, ...rest] = argv;
  if (!head) return deny("E_VERIFY_EMPTY", "verify 命令为空");

  const executable = head.toLowerCase();

  if (executable === "node") {
    if (rest[0] === "--test") return allow(argv);
    if (rest[0] === "scripts/check-diff-scope.mjs" || rest[0] === "./scripts/check-diff-scope.mjs") return allow(argv);
    if (rest[0] === "scripts/task-contract.mjs" && rest[1] === "validate") return allow(argv);
    return deny("E_NOT_WHITELISTED", `node 只允许 --test / check-diff-scope / task-contract validate，收到 ${rest.join(" ") || "(无参数)"}`);
  }

  if (executable === "npx" || executable === "npx.cmd") {
    if (rest[0] === "tsc" && rest.includes("--noEmit")) return allow(argv);
    return deny("E_NOT_WHITELISTED", "npx 只允许 tsc --noEmit");
  }

  if (executable === "npm" || executable === "npm.cmd") {
    if (rest[0] === "test") {
      return deny("E_TOO_BROAD", "npm test 跑全量套件：并行切片会互相干扰且昂贵，改用 node --test <改动文件>");
    }
    if (rest[0] !== "run" || !rest[1]) return deny("E_NOT_WHITELISTED", "npm 只允许 npm run <script>");
    const script = rest[1];
    if (!ALLOWED_NPM_SCRIPTS.has(script)) {
      return deny("E_NOT_WHITELISTED", `npm run ${script} 不在白名单（允许：${[...ALLOWED_NPM_SCRIPTS].join(", ")}`);
    }
    if (script !== "verify") return allow(argv);

    const flags = rest.slice(2).filter((item) => item !== "--");
    for (const flag of flags) {
      if (flag === "--full" && scope !== "integration") {
        return deny("E_FULL_IN_TASK_SCOPE", "--full 只能在 integration 阶段跑（每轮合流后一次）");
      }
      const allowedFlags = scope === "integration" ? INTEGRATION_VERIFY_FLAGS : TASK_VERIFY_FLAGS;
      if (!allowedFlags.has(flag)) {
        return deny("E_NOT_WHITELISTED", `npm run verify 不认识档位 ${flag}`);
      }
    }
    if (flags.length === 0) {
      // 不带档位等于跑默认档；允许，但要让它显式，免得以为是裁剪过的。
      return deny("E_VERIFY_NO_SCOPE", "npm run verify 必须显式带档位（--changed / --fast / --precommit）");
    }
    return allow(argv);
  }

  return deny("E_NOT_WHITELISTED", `不在白名单的可执行文件：${head}`);
}

export interface VerifyPolicyReport {
  ok: boolean;
  rejections: Array<{ command: string; code: string; reason: string }>;
}

/** 批量判定：任一条不合格就整体不合格（fail-fast 语义，和 spawn 闸门一致）。 */
export function checkVerifyPolicy(
  commands: readonly string[],
  scope: VerifyScope = "task",
): VerifyPolicyReport {
  const rejections: VerifyPolicyReport["rejections"] = [];
  if (commands.length === 0) {
    rejections.push({ command: "", code: "E_VERIFY_EMPTY", reason: "切片没有验收命令，无法判断是否完成" });
  }
  for (const command of commands) {
    const verdict = classifyVerifyCommand(command, scope);
    if (!verdict.allowed) {
      rejections.push({ command, code: verdict.code ?? "E_NOT_WHITELISTED", reason: verdict.reason ?? "" });
    }
  }
  return { ok: rejections.length === 0, rejections };
}
