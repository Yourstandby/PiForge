#!/usr/bin/env node
/**
 * piforge-fabric —— 跨机派活 CLI。
 *
 * 阶段 b 过渡期：包还没编译，直接跑仓库里的 daemon 源码（Node 24 原生剖类型）。
 * 搬迁完成后这里换成 `import("@yourstandby/fabric/daemon")`，bin 本身不用再改。
 */
let main;
try {
  // 发布态：走包的 dist（node >= 20 直接吃 ESM）。
  ({ main } = await import("@yourstandby/fabric/daemon"));
} catch {
  // monorepo 态：包还没 build，直接跑 TS 源码（Node 24 原生剖类型）。
  ({ main } = await import("../../fabric/src/daemon.ts"));
}
await main(process.argv.slice(2));
