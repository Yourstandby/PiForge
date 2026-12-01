#!/usr/bin/env node
/**
 * 把 packages/fabric 与 packages/fabric-mcp 的 TS 源码打成可发布的 ESM。
 *
 * 为什么不用 tsup/rollup：fabric 有一条硬约束——**零第三方运行时依赖**（有测试守着）。
 * 打包工具属于构建期依赖，用仓库已装的 esbuild 就够，不引入新工具链。
 *
 * 产物：
 *   packages/fabric/dist/index.js    库入口（bundle 全部内部模块，node:* 保持 external）
 *   packages/fabric/dist/daemon.js   daemon 入口（CLI 与 MCP 都用它）
 *   packages/fabric-mcp/dist/index.js MCP server（fabric 代码内联，单文件可 npx 直接跑）
 *
 * 类型：0.1.0 直接以 src/*.ts 作为 types（TS 消费者可用）。等 API 稳定后再接
 * `tsc --emitDeclarationOnly`——现在做会产生指向仓库外的相对路径，反而更脆。
 */
import { build } from "esbuild";
import { chmodSync, existsSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// 不能用 process.cwd()：npm 的 prepack 是在包目录里跑的，cwd 会变成 packages/<pkg>。
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const targets = [
  { entry: "packages/fabric/src/index.ts", outfile: "packages/fabric/dist/index.js" },
  { entry: "packages/fabric/src/daemon.ts", outfile: "packages/fabric/dist/daemon.js" },
  { entry: "packages/fabric-mcp/src/index.ts", outfile: "packages/fabric-mcp/dist/index.js" },
];

for (const target of targets) {
  const outfile = path.join(repoRoot, target.outfile);
  const result = await build({
    entryPoints: [path.join(repoRoot, target.entry)],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    // node 内置一律 external：包里不许有第三方依赖，内置也不能被打进去。
    packages: "external",
    external: ["node:*"],
    sourcemap: false,
    logLevel: "warning",
    // MCP 的 dist 直接当 bin 跑：没有 shebang 的话 npm publish 会把 bin 条目整条丢掉
    // （"script name dist/index.js was invalid and removed"）。daemon 是被 import 的，不需要。
    banner: target.outfile.includes("fabric-mcp") ? { js: "#!/usr/bin/env node" } : undefined,
  });
  if (result.errors.length > 0) {
    process.stderr.write(`build-fabric-packages: ${target.entry} 失败\n`);
    process.exit(1);
  }
  if (target.outfile.endsWith("index.js") && target.outfile.includes("fabric-mcp")) {
    chmodSync(outfile, 0o755);
  }
  const { size } = statSync(outfile);
  process.stdout.write(`build-fabric-packages: ${target.outfile} -> ${(size / 1024).toFixed(1)} KB\n`);
}

if (!existsSync(path.join(repoRoot, "packages/fabric/dist/index.js"))) {
  process.stderr.write("build-fabric-packages: 产物缺失\n");
  process.exit(1);
}
