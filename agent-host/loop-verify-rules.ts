/** 内置校验规则（cortex verify 的思路）：verify 命令之外的通用判据，白名单管不到的"做假"。 */
export interface RuleResult {
  ok: boolean;
  problems: string[];
}

function result(problems: string[]): RuleResult {
  return { ok: problems.length === 0, problems };
}

export function checkJsonArtifact(content: string): RuleResult {
  try {
    JSON.parse(content);
    return result([]);
  } catch (error) {
    return result(["JSON 解析失败：" + (error as Error).message]);
  }
}

export function checkPathsWithin(declared: readonly string[], changed: readonly string[]): RuleResult {
  const problems: string[] = [];
  for (const file of changed) {
    const inside = declared.some((p) => file === p || file.startsWith(p.endsWith("/") ? p : p + "/"));
    if (!inside) problems.push("越界改动：" + file);
  }
  return result(problems);
}

export function checkNoTestDeletion(before: number, after: number): RuleResult {
  return before > after ? result([`测试文件从 ${before} 个减少到 ${after} 个`]) : result([]);
}

export interface BuiltinRuleInput {
  jsonContent?: string;
  declaredPaths?: readonly string[];
  changedFiles?: readonly string[];
  testsBefore?: number;
  testsAfter?: number;
}

export function runBuiltinRules(input: BuiltinRuleInput): RuleResult {
  const problems: string[] = [];
  if (input.jsonContent !== undefined) problems.push(...checkJsonArtifact(input.jsonContent).problems);
  if (input.declaredPaths && input.changedFiles) {
    problems.push(...checkPathsWithin(input.declaredPaths, input.changedFiles).problems);
  }
  if (input.testsBefore !== undefined && input.testsAfter !== undefined) {
    problems.push(...checkNoTestDeletion(input.testsBefore, input.testsAfter).problems);
  }
  return result(problems);
}
