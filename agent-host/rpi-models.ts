/**
 * rpi 的模型目录：把 `rpi --list-models` 的输出解析成结构化列表。
 *
 * 为什么必须有这一条：pi 与 rpi 的模型目录是**两份**。
 * `/api/models` 列的是 pi.dev 云目录（deepseek-flash …），而 rpi 只认它自己内置
 * 的条目加上 models.json 里的 provider —— 两边 id 对不上，用户在 rpi 会话里点模型
 * 就只有一个结局：`unknown model: deepseek-flash`。
 * 选择器必须先知道 rpi 有什么，而不是「先选再报错」。
 *
 * 解析的是 `--list-models` 的定宽表格（provider / model / context / max-out /
 * thinking / images）。不猜列宽：按空白切并校验最后两列是 yes/no，切不出就跳过该行。
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { resolveRpiBinary } from "./runtimes/availability.ts";
import { getAgentDir } from "./agent-dir.ts";
import { buildRpiConfigEnv, buildRpiCredentialEnv } from "./runtimes/rpi-credentials.ts";

export interface RpiModelOption {
  provider: string;
  id: string;
  /** 上游没有单独的显示名，用 id 顶替：不编造。 */
  name: string;
  contextWindow: number | null;
  maxTokens: number | null;
  thinking: boolean;
  images: boolean;
}

export interface RpiModelCatalog {
  models: RpiModelOption[];
  fetchedAt: number;
}

/** `--list-models` 是一次子进程启动（实测 ~200ms）；60s 内没必要再问一遍。 */
const CACHE_TTL_MS = 60_000;
const LIST_TIMEOUT_MS = 15_000;

let cached: RpiModelCatalog | null = null;
let inflight: Promise<RpiModelCatalog> | null = null;

/** "200K" / "1M" / "8.2K" → 字节数；认不出就是 null（不猜）。 */
export function parseSizeToken(token: string): number | null {
  const match = /^(\d+(?:\.\d+)?)([KMG])?$/i.exec(token.trim());
  if (!match) return null;
  const value = Number.parseFloat(match[1]!);
  if (!Number.isFinite(value)) return null;
  const scale = match[2]?.toUpperCase();
  const factor = scale === "K" ? 1024 : scale === "M" ? 1024 * 1024 : scale === "G" ? 1024 ** 3 : 1;
  return Math.round(value * factor);
}

/**
 * 解析 `--list-models` 的纯文本输出。
 * 第一行是表头（以 provider 开头），其余每行六个字段；认不全的行丢掉。
 */
export function parseRpiModelList(output: string): RpiModelOption[] {
  const models: RpiModelOption[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^provider\s/i.test(line)) continue;
    const fields = line.split(/\s+/);
    if (fields.length < 6) continue;
    const [provider, id, contextToken, maxTokensToken, thinkingToken, imagesToken] = fields as [
      string, string, string, string, string, string,
    ];
    if (!provider || !id || !/^(yes|no)$/i.test(thinkingToken) || !/^(yes|no)$/i.test(imagesToken)) {
      continue;
    }
    models.push({
      provider,
      id,
      name: id,
      contextWindow: parseSizeToken(contextToken),
      maxTokens: parseSizeToken(maxTokensToken),
      thinking: thinkingToken.toLowerCase() === "yes",
      images: imagesToken.toLowerCase() === "yes",
    });
  }
  return models;
}

/**
 * 跑一次 `rpi --list-models`。
 *
 * env 必须与建会话时一致（同一份 agent 目录 / credentials），否则这里列出的
 * 目录和真正跑起来能用的目录又是两份 —— 那就白做了。
 */
export function readRpiModelCatalog(
  run: (args: string[], env: Record<string, string>) => Promise<string> = runRpiListModels,
): Promise<RpiModelCatalog> {
  return run(["--list-models"], {})
    .then((output) => ({ models: parseRpiModelList(output), fetchedAt: Date.now() }));
}

function runRpiListModels(args: string[]): Promise<string> {
  const binary = resolveRpiBinary();
  if (!binary) return Promise.reject(new Error("未找到 rpi 可执行文件"));
  const agentDir = getAgentDir();
  const credentials = buildRpiCredentialEnv({ authPath: join(agentDir, "auth.json") });
  const env = { ...process.env, ...buildRpiConfigEnv(agentDir), ...credentials.env };
  return new Promise<string>((resolve, reject) => {
    execFile(
      binary,
      args,
      { env, timeout: LIST_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || "").trim() || error.message;
          reject(new Error(detail));
          return;
        }
        resolve(String(stdout));
      },
    );
  });
}

/** 带缓存 + 在途去重的目录读取；`refresh` 只有用户显式要求时才用。 */
export async function listRpiModels(options: { refresh?: boolean } = {}): Promise<RpiModelCatalog> {
  if (!options.refresh && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached;
  if (!inflight) {
    inflight = readRpiModelCatalog()
      .then((catalog) => {
        cached = catalog;
        return catalog;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/** 测试/热重载用：清掉缓存，下一次重新问。 */
export function invalidateRpiModelCatalog(): void {
  cached = null;
}
