/** Constitution 硬规则（cortex 的思路）：模型改不了、不可绕过的项目级约束，写在 .pi/constitution.json。 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface Constitution {
  version: 1;
  /** 每个任务的 verify 命令里必须至少包含其中一条（按子串匹配）；空 = 不限制。 */
  requireVerifyContains: string[];
  /** 命令里出现这些子串就直接拒绝（按子串匹配）。 */
  forbidCommands: string[];
  /** 禁止的任务 id 前缀。 */
  forbidTaskIdPrefixes: string[];
}

export function emptyConstitution(): Constitution {
  return { version: 1, requireVerifyContains: [], forbidCommands: [], forbidTaskIdPrefixes: [] };
}

export function loadConstitution(cwd: string): Constitution {
  const file = join(cwd, ".pi", "constitution.json");
  if (!existsSync(file)) return emptyConstitution();
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Constitution>;
    const strings = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
    return {
      version: 1,
      requireVerifyContains: strings(raw.requireVerifyContains),
      forbidCommands: strings(raw.forbidCommands),
      forbidTaskIdPrefixes: strings(raw.forbidTaskIdPrefixes),
    };
  } catch {
    return emptyConstitution();
  }
}

export interface ConstitutionVerdict {
  ok: boolean;
  violations: string[];
}

export function checkConstitution(
  constitution: Constitution,
  input: { taskId: string; commands: readonly string[] },
): ConstitutionVerdict {
  const violations: string[] = [];
  const prefix = constitution.forbidTaskIdPrefixes.find((item) => input.taskId.startsWith(item));
  if (prefix) violations.push(`任务 id ${input.taskId} 命中宪法禁止前缀 ${prefix}`);
  for (const command of input.commands) {
    if (constitution.forbidCommands.some((sub) => command.includes(sub))) {
      violations.push("宪法禁止的命令：" + command);
    }
  }
  if (
    constitution.requireVerifyContains.length > 0 &&
    !constitution.requireVerifyContains.some((sub) => input.commands.some((command) => command.includes(sub)))
  ) {
    violations.push("verify 命令必须包含宪法要求之一：" + constitution.requireVerifyContains.join(" / "));
  }
  return { ok: violations.length === 0, violations };
}
