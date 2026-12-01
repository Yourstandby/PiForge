#!/usr/bin/env node
/**
 * piforge-fabric —— 跨机派活 CLI。
 *
 * 阶段 b 过渡期：包还没编译，直接跑仓库里的 daemon 源码（Node 24 原生剖类型）。
 * 搬迁完成后这里换成 `import("@piforge/fabric/daemon")`，bin 本身不用再改。
 */
const entry = new URL("../../../agent-host/fabric/daemon.ts", import.meta.url);
const { main } = await import(entry.href);
await main(process.argv.slice(2));
