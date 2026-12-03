/**
 * 把 Pi 已经登录的凭据喂给 rpi 子进程。
 *
 * 实测结论：rpi 在**没有 key 时直接退出**（exit 2，"No API key"），连 RPC 握手
 * 都不给 —— 所以「能不能跑」在起进程那一刻就定了，不能指望发 prompt 时才失败。
 *
 * rpi 认的是 `~/.rpi/agent/models.json` 与一堆 provider 环境变量；桌面这边已经
 * 有 pi 的 `~/.pi/agent/auth.json`。这里做最省事的一条桥：读 auth.json 里
 * provider → key，按 pi 自己的环境变量命名（lib/provider-env-vars）注入子进程。
 * 不复制、不落盘第二份凭据。
 *
 * 只认 api_key 形状的凭据：OAuth 的 token 生命周期与刷新语义和 rpi 不同，
 * 硬塞过去只会得到一堆难查的 401。
 */
import { existsSync, readFileSync } from "node:fs";
import { listProviderEnvVars } from "../../lib/provider-env-vars.ts";

export interface RpiCredentialEnvResult {
  /** 需要合并进子进程的环境变量（只含凭据）。 */
  env: Record<string, string>;
  /** 成功映射的 provider id，便于日志与排障。 */
  providers: string[];
  /** 认出了 provider 但没有环境变量名可映射时列在这里。 */
  unmapped: string[];
}

/** auth.json 里一个 provider 的最小形状；其余字段一律忽略。 */
function extractApiKey(entry: unknown): string | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const record = entry as Record<string, unknown>;
  const type = typeof record.type === "string" ? record.type : "";
  if (type && type !== "api_key") return null;
  for (const key of ["key", "apiKey", "api_key", "token"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

export function readPiApiKeys(authPath: string): Record<string, string> {
  if (!existsSync(authPath)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(authPath, "utf-8"));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const keys: Record<string, string> = {};
  for (const [provider, entry] of Object.entries(parsed as Record<string, unknown>)) {
    const key = extractApiKey(entry);
    if (key) keys[provider] = key;
  }
  return keys;
}

export interface BuildRpiCredentialEnvOptions {
  authPath: string;
  /** 测试注入点：默认用 pi-ai 的 provider → env 名映射。 */
  listEnvVars?: (providerId: string) => string[];
}

export function buildRpiCredentialEnv(options: BuildRpiCredentialEnvOptions): RpiCredentialEnvResult {
  const listEnvVars = options.listEnvVars ?? listProviderEnvVars;
  const keys = readPiApiKeys(options.authPath);
  const env: Record<string, string> = {};
  const providers: string[] = [];
  const unmapped: string[] = [];
  for (const [provider, key] of Object.entries(keys)) {
    const names = listEnvVars(provider);
    const name = names.find((candidate) => candidate.trim())?.trim();
    if (!name) {
      unmapped.push(provider);
      continue;
    }
    // 同一个变量名被两个 provider 争用时不覆盖先到的：先到的那个才是用户
    // 实际配过的那份，猜错比缺一个 provider 更难查。
    if (env[name]) {
      unmapped.push(provider);
      continue;
    }
    env[name] = key;
    providers.push(provider);
  }
  return { env, providers, unmapped };
}

/**
 * rpi 与 pi 共用同一份配置：`RPI_CODING_AGENT_DIR` 指向 pi 的 agent 目录，
 * rpi 就读到那里面同样的 `auth.json` / `models.json` / `settings.json`。
 *
 * 实测（rpi 0.36.0）：只放一个 `{"openai":{"type":"api_key","key":"…"}}` 的
 * auth.json，rpi 就能进 RPC 模式 —— schema 与 pi 完全一致，不需要转换格式。
 *
 * 下面那个按环境变量注入的桥仍然留着：有些用户只在 shell 里 export key，
 * 没登录过 pi，这种情况 auth.json 是空的。
 */
export function buildRpiConfigEnv(piAgentDir: string): Record<string, string> {
  return { RPI_CODING_AGENT_DIR: piAgentDir };
}

/** rpi 的常见"没凭据"退出信息 → 一句能照做的中文。 */
export function describeRpiStartupFailure(message: string): string {
  if (/No API key|Provide credentials/i.test(message)) {
    return "rpi 没有可用凭据：先在桌面设置里登录一个 provider（pi 的凭据会自动传给 rpi），或设置 OPENAI_API_KEY / ANTHROPIC_API_KEY 后重启";
  }
  if (/models?\.json/i.test(message) && /not found|missing/i.test(message)) {
    return "rpi 找不到 models.json 里的 provider 配置：检查 ~/.rpi/agent/models.json";
  }
  return message;
}
