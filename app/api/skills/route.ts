import { NextResponse } from "../../../lib/next-server-shim.ts";
import { homedir } from "os";
import { existsSync, readFileSync, statSync } from "fs";
import { dirname, join } from "path";
import { DefaultResourceLoader, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { errorMessage, getRequestId, jsonError, logApiError } from "../../../lib/api-error.ts";
import { writeFileAtomic } from "../../../lib/atomic-write.ts";
import {
  contentHashOf,
  isDismissable,
  isDismissed,
  readDismissals,
  withDismissal,
  withoutDismissal,
  writeDismissals,
} from "../../../lib/skill-dismissals.ts";
import {
  admissionAppliesTo,
  aggregateUsage,
  checkSkillAdmission,
  classifySkillHealth,
  formatUsage,
  parseSkillLog,
  referencedPathExists,
  type SkillStat,
} from "../../../lib/skill-health.ts";

export const dynamic = "force-dynamic";

interface SkillSourceInfo {
  source?: string;
  scope?: string;
  path?: string;
  baseDir?: string;
}

interface RawSkill {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
  disableModelInvocation: boolean;
  sourceInfo?: SkillSourceInfo;
}

interface SkillHealthDto {
  state: "active" | "dormant" | "suspect" | "stale";
  reasons: string[];
  /** 人工忽略且 skill 内容未变。只对 dormant / suspect 生效。 */
  dismissed: boolean;
  /** 状态允许被忽略（dormant / suspect）；stale 与准入失败永远不可忽略。 */
  dismissable: boolean;
  /** 用成/读，例如 3/7。 */
  usage: string;
  /** 上次被读的时间戳；0 = 从没读过。前端按它排「当前生效」。 */
  lastReadAt: number;
  /** 三条硬准入里能机械判定的部分。applicable=false 表示这条标准不该拿它来判。 */
  admission: { ok: boolean; errors: string[]; applicable: boolean };
}

interface SkillDto extends RawSkill {
  scope: "global" | "project";
  origin: "agents" | "pi" | "package" | "other";
  health: SkillHealthDto;
}

/**
 * pi 用 `process.env.HOME` 拼「用户级技能」路径。Git Bash / msys2 启动时 HOME 是
 * `/c/Users/x` 这种 POSIX 形式，Windows 上拼出来的目录根本不存在，于是
 * `~/.agents/skills` 全丢（面板显示「未找到技能」）。调用期间对齐到真实家目录。
 */
let homeLock: Promise<unknown> = Promise.resolve();

function withRealHome<T>(run: () => Promise<T>): Promise<T> {
  const task = homeLock.then(async () => {
    const previous = process.env.HOME;
    const real = homedir();
    try {
      if (previous !== real) process.env.HOME = real;
      return await run();
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
    }
  });
  homeLock = task.catch(() => {});
  return task;
}

function describeSource(skill: RawSkill): { scope: "global" | "project"; origin: SkillDto["origin"] } {
  const info = skill.sourceInfo ?? {};
  const scope = info.scope === "project" ? "project" : "global";
  const baseDir = (info.baseDir ?? skill.baseDir ?? "").toLowerCase();
  if (/[\\/]\.agents([\\/]|$)/.test(baseDir)) return { scope, origin: "agents" };
  if (/[\\/]\.pi([\\/]|$)/.test(baseDir)) return { scope, origin: "pi" };
  if (info.source === "package" || info.source === "npm") return { scope, origin: "package" };
  return { scope, origin: "other" };
}

/** 读日志只取尾部，避免一个跑了一年的仓库把面板拖慢。 */
const READ_LOG_TAIL_LINES = 5000;

function loadSkillStats(cwd: string): Record<string, SkillStat> {
  const raw = (() => {
    try {
      // 用户级日志：worker 在 worktree 里跑，写项目内会随 worktree 一起消失。
      return readFileSync(join(getAgentDir(), "skill-reads.jsonl"), "utf8");
    } catch {
      return "";
    }
  })();
  const tail = raw.split("\n").slice(-READ_LOG_TAIL_LINES).join("\n");
  return aggregateUsage(parseSkillLog(tail), { cwd }).skills;
}

function buildSkillHealth(
  skill: RawSkill,
  cwd: string,
  stats: Record<string, SkillStat>,
  dismissals: ReturnType<typeof readDismissals>,
  origin: SkillDto["origin"],
): SkillHealthDto {
  const body = (() => {
    try {
      return readFileSync(skill.filePath, "utf8");
    } catch {
      return "";
    }
  })();
  const modifiedAt = (() => {
    try {
      return statSync(skill.filePath).mtimeMs;
    } catch {
      return 0;
    }
  })();
  const stat = stats[skill.name];
  // skill 自己的目录在前、项目根在后：外部技能的 references/*.md 相对自身存在，
  // 项目级技能的正文则多半引用仓库内路径，两种都要能判对。
  const skillDir = dirname(skill.filePath);
  const health = classifySkillHealth(
    { name: skill.name, description: skill.description, body, modifiedAt },
    stat,
    {
      exists: (target: string) => referencedPathExists(target, [skillDir, cwd], existsSync),
      // 路径存在性只对项目级技能成立；外部技能按它判 stale 全是假阳性。
      checkReferences: admissionAppliesTo(origin),
    },
  );
  const applicable = admissionAppliesTo(origin);
  const admission = checkSkillAdmission({ name: skill.name, description: skill.description, body });
  // 忽略记录落在项目的 .pi/skill-dismissals.json 并按项目 skill 目录取正文 hash，
  // 所以非 .pi/skills 的技能压根没有可写的位置 —— 别给一个点了就 404 的按钮。
  const dismissable = applicable && isDismissable(health.state);
  return {
    state: health.state,
    reasons: health.reasons,
    dismissed: dismissable && isDismissed(dismissals, skill.name, contentHashOf(body)),
    dismissable,
    usage: formatUsage(stat),
    lastReadAt: stat?.lastReadAt ?? 0,
    admission: { ok: admission.ok, errors: admission.errors, applicable },
  };
}

/**
 * 忽略 / 恢复：只对项目级 skill（.pi/skills/<name>/SKILL.md）生效。
 * hash 由服务端自己算，不信任客户端传上来的值 —— 否则可以把新内容挂到旧 hash 下。
 */
async function handleDismissAction(
  req: Request,
  action: "dismiss" | "undismiss",
  cwd: string | undefined,
  name: string | undefined,
): Promise<Response> {
  if (!cwd) return jsonError(req, 400, "cwd required");
  if (!name) return jsonError(req, 400, "name required");
  const filePath = join(cwd, ".pi", "skills", name, "SKILL.md");
  if (!existsSync(filePath)) return jsonError(req, 404, "project skill not found: " + name);

  const body = readFileSync(filePath, "utf8");
  const current = readDismissals(cwd);
  writeDismissals(
    cwd,
    action === "dismiss" ? withDismissal(current, name, contentHashOf(body), Date.now()) : withoutDismissal(current, name),
  );
  cache.delete(cwd);
  return NextResponse.json({ success: true });
}

/** 面板每次打开都会触发一次扫描（含 package resolve）；5s 内复用结果避免卡顿。 */
const CACHE_TTL_MS = 5_000;
const cache = new Map<string, { at: number; skills: SkillDto[]; diagnostics: unknown[] }>();

// GET /api/skills?cwd=<path>
// Uses DefaultResourceLoader (same logic as AgentSession startup) so settings.json
// skill paths, package skills, and .agents/skills directories are all included.
export async function GET(req: Request) {
  const requestId = getRequestId(req);
  const { searchParams } = new URL(req.url);
  const cwd = searchParams.get("cwd");
  if (!cwd) return jsonError(req, 400, "cwd required");
  // 安装/删除技能后前端带 refresh=1 跳过缓存，保证立即看到新技能。
  const refresh = searchParams.get("refresh") === "1";

  const cached = cache.get(cwd);
  if (!refresh && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return NextResponse.json({ skills: cached.skills, diagnostics: cached.diagnostics });
  }

  try {
    const payload = await withRealHome(async () => {
      const loader = new DefaultResourceLoader({ cwd, agentDir: getAgentDir() });
      await loader.reload();
      const { skills, diagnostics } = loader.getSkills();
      const stats = loadSkillStats(cwd);
      const dismissals = readDismissals(cwd);
      const mapped: SkillDto[] = (skills as RawSkill[]).map((skill) => {
        const source = describeSource(skill);
        return {
          ...skill,
          ...source,
          health: buildSkillHealth(skill, cwd, stats, dismissals, source.origin),
        };
      });
      return { skills: mapped, diagnostics: diagnostics as unknown[] };
    });
    cache.set(cwd, { at: Date.now(), ...payload });
    return NextResponse.json(payload);
  } catch (error) {
    logApiError({ route: "/api/skills", method: "GET", requestId, error, params: { cwd } });
    return jsonError(req, 500, errorMessage(error));
  }
}

// PATCH /api/skills — toggle disable-model-invocation on a SKILL.md file
export async function PATCH(req: Request) {
  const requestId = getRequestId(req);
  try {
    const body = await req.json() as {
      filePath?: string;
      disableModelInvocation?: boolean;
      action?: "dismiss" | "undismiss";
      cwd?: string;
      name?: string;
    };
    if (body.action === "dismiss" || body.action === "undismiss") {
      return handleDismissAction(req, body.action, body.cwd, body.name);
    }
    const filePath = body.filePath;
    const disableModelInvocation = body.disableModelInvocation === true;
    if (!filePath) return jsonError(req, 400, "filePath required");
    if (!existsSync(filePath)) return jsonError(req, 404, "file not found");

    const content = readFileSync(filePath, "utf8");
    const key = "disable-model-invocation";

    // Use parseFrontmatter to check current value, then do a surgical line edit
    // to preserve the original YAML formatting of all other fields.
    const { frontmatter } = parseFrontmatter<Record<string, unknown>>(content);
    const alreadySet = Boolean(frontmatter[key]);

    let updated = content;
    if (disableModelInvocation && !alreadySet) {
      // Add key after the opening --- line
      updated = content.replace(/^---\r?\n/, `---\n${key}: true\n`);
      // If no frontmatter exists, create one
      if (updated === content) updated = `---\n${key}: true\n---\n${content}`;
    } else if (!disableModelInvocation && alreadySet) {
      // Remove the key line entirely
      updated = content.replace(new RegExp(`^${key}\\s*:.*\\r?\\n`, "m"), "");
    }

    // 不能直接 writeFileSync：它用 "w" 打开，遇到带隐藏属性的 SKILL.md 会被
    // Windows 拒成 EPERM。临时文件 + rename 的路径不受隐藏属性影响。
    writeFileAtomic(filePath, updated);
    cache.clear();
    return NextResponse.json({ success: true });
  } catch (error) {
    logApiError({ route: "/api/skills", method: "PATCH", requestId, error });
    return jsonError(req, 500, errorMessage(error));
  }
}
