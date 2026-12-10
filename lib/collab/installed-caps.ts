/**
 * 这块机器上**真的装了**哪些 MCP / skill —— 协作面板的能力清单只认这份实际清单。
 *
 * 为什么要有它：CAP_POOL 原来是一张手写的"想象能力池"（ts-refactor、github、sentry…），
 * 面板据此渲染"可以接入"的按钮，但点下去只是黑板上多一条 grant 记录，模型那边
 * 既没有那个 skill 也没有那个 MCP server。人看到的是一张会说谎的清单。
 *
 * 现在改成：池子 = 实际装了的东西。判据与真实加载同源，不另立一套：
 *   - MCP：lib/mcp-config.ts 的 getMcpServers（就是 App 的 MCP 设置页读的那份配置）；
 *   - skill：pi 的 DefaultResourceLoader（就是 App 的 skill 页读的那份）。
 *
 * 读不到就返回空：宁可少显示，也不编一个装不了的东西让人去点。
 */

export interface InstalledCap {
  /** 稳定 id：MCP 用 server 名，skill 用 skill 名。 */
  id: string;
  kind: "mcp" | "skill";
  /** 给人看的名字（MCP 的 server 名 / skill 的简述）。 */
  label: string;
  /** MCP 的连接状态；skill 恒为 undefined。 */
  status?: "connected" | "disconnected" | "error" | "disabled";
}

export interface InstalledCapsQuery {
  /** 工作目录：项目级 MCP 与项目 skill 只有给了 cwd 才看得见。 */
  cwd?: string;
  /** 测试注入；缺省走真实配置（getMcpServers / DefaultResourceLoader）。 */
  loadMcp?: (cwd?: string) => Promise<{ id: string; status?: InstalledCap["status"] }[]>;
  loadSkills?: (cwd?: string) => Promise<{ name: string; description?: string }[]>;
}

async function realMcp(cwd?: string): Promise<{ id: string; status?: InstalledCap["status"] }[]> {
  const { getMcpServers } = await import("../mcp-config.ts");
  return getMcpServers(cwd).map((server) => ({ id: server.id, status: server.status }));
}

async function realSkills(cwd?: string): Promise<{ name: string; description?: string }[]> {
  const { DefaultResourceLoader, getAgentDir } = await import("@earendil-works/pi-coding-agent");
  const loader = new DefaultResourceLoader({
    cwd: cwd ?? process.cwd(),
    agentDir: getAgentDir(),
  } as never);
  await (loader as unknown as { reload: () => Promise<void> }).reload();
  /**
   * getSkills() 返回的是 { skills, diagnostics }，不是数组 ——
   * 以前直接把返回值当数组用，于是技能永远读成空：面板里只看得见 MCP，
   * 人以为“技能没有可选”。类型是 any 的 as 断言把这个错兜住了，测不出来。
   */
  const loaded = (loader as unknown as { getSkills?: () => { skills?: { name?: string; description?: string }[] } }).getSkills?.();
  const skills = loaded?.skills ?? [];
  return skills
    .map((skill) => ({ name: String(skill.name ?? "").trim(), description: skill.description }))
    .filter((skill) => skill.name.length > 0);
}

export async function listInstalledCaps(query: InstalledCapsQuery = {}): Promise<InstalledCap[]> {
  const mcp = await (query.loadMcp ?? realMcp)(query.cwd).catch(() => []);
  const skills = await (query.loadSkills ?? realSkills)(query.cwd).catch(() => []);
  const out: InstalledCap[] = [];
  const seen = new Set<string>();
  for (const server of mcp) {
    const id = String(server.id ?? "").trim();
    if (id.length === 0 || seen.has("mcp:" + id)) continue;
    seen.add("mcp:" + id);
    out.push({ id, kind: "mcp", label: id, ...(server.status ? { status: server.status } : {}) });
  }
  for (const skill of skills) {
    if (seen.has("skill:" + skill.name)) continue;
    seen.add("skill:" + skill.name);
    out.push({ id: skill.name, kind: "skill", label: skill.name });
  }
  return out;
}
