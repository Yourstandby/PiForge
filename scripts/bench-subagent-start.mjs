/* 子 Agent 启动成本探针：loader 构建 / reload / 会话创建各占多少。 */
import { performance } from "node:perf_hooks";

const { DefaultResourceLoader, SessionManager, createHostAgentSession, getAgentDir } = await import(
  "../agent-host/sdk-adapter.ts"
);

const agentDir = getAgentDir();
const cwd = process.cwd();
const rounds = 5;

async function once(withReload) {
  const t0 = performance.now();
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "child system prompt",
  });
  const t1 = performance.now();
  if (withReload) await loader.reload();
  const t2 = performance.now();
  const sessionManager = SessionManager.inMemory(cwd);
  const t3 = performance.now();
  const { session } = await createHostAgentSession({
    cwd,
    agentDir,
    sessionManager,
    resourceLoader: loader,
    tools: ["bash", "read", "write", "edit"],
  });
  const t4 = performance.now();
  await session.destroy?.().catch?.(() => undefined);
  return { build: t1 - t0, reload: t2 - t1, inMemory: t3 - t2, create: t4 - t3, total: t4 - t0 };
}

const rows = [];
for (let i = 0; i < rounds; i += 1) rows.push(await once(true));
const pick = (key) => rows.map((row) => Math.round(row[key]));
console.log("with reload   ", JSON.stringify({ build: pick("build"), reload: pick("reload"), inMemory: pick("inMemory"), create: pick("create"), total: pick("total") }));
const rows2 = [];
for (let i = 0; i < rounds; i += 1) rows2.push(await once(false));
const pick2 = (key) => rows2.map((row) => Math.round(row[key]));
console.log("without reload", JSON.stringify({ build: pick2("build"), inMemory: pick2("inMemory"), create: pick2("create"), total: pick2("total") }));
process.exit(0);
