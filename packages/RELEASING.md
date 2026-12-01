# 发布 @yourstandby/fabric 0.1.1

发布动作**只能由包的所有者本人执行**（要 npm 账号、2FA、`@yourstandby` scope 权限）。
下面是把它跑通的最小顺序，以及每一步失败时先看哪里。

## 0. 发之前必须绿的

```bash
npm run fabric:build          # 三个产物必须生成：dist/index.js / dist/daemon.js / mcp dist/index.js
node scripts/fabric-e2e.mjs   # 真两台 daemon：配对 -> 派活 -> 取回 patch -> panic（含 MCP）
node scripts/verify.mjs --full
```

`fabric:e2e` 是包对外唯一的承诺：`agent-host/fabric` 已经删掉了，PiForge 只是消费者。
它红了就别发——单测绿而它红，说明「真跑起来」的链路断了。

## 1. 顺序（不可颠倒）

```bash
cd packages/fabric      && npm publish --access public   # 核心库
cd ../fabric-cli        && npm publish --access public   # 依赖 ^0.1.1
cd ../fabric-mcp        && npm publish --access public   # 依赖 ^0.1.1
```

先 dry-run 各跑一次（不需要凭据，会执行 prepack 构建）：

```bash
npm publish --dry-run   # 看 total files / unpacked size 是否符合预期
```

三个包**版本必须同步**：cli / mcp 的 `dependencies` 是 `^0.1.1`，只升核心包会让另外两个装到旧核心。

## 2. 抢注同名变体（防冒充）

```bash
npm view agent-fabric   # E404 = 没人占
```

如果 `agent-fabric` 仍空闲，建议发一个只做 re-export 的空壳包（`export * from "@yourstandby/fabric"`），
防止别人用近名包冒充你的 daemon。**这一步是可选但便宜**（5 分钟），不做就有被别人抢注的风险。

## 3. 公开版的默认值（硬约束，改之前先吵）

- `grants`：公开版**默认不能带 bash**。现在 CLI 只在用户显式 `--grants workspace-rw+bash` 时授予，
  MCP 的 `fabric_dispatch` 也不提供 shell 直通——发布前再确认一遍这两处没有被"方便"改掉。
- `discoverable`：默认关，必须显式 `--discoverable`。已配对的点名探测不受影响。
- `panic`：必须有，且能一条命令把档位落盘降回 `read-only`。

## 4. 出问题怎么退

```bash
npm unpublish @yourstandby/fabric@0.1.1   # 24 小时内有效
npm deprecate "@yourstandby/fabric@0.1.1" "reason"
```

协议带版本（`FABRIC_PROTOCOL_VERSION=1`）：破坏性改动就 +1 并同时抬 `FABRIC_PROTOCOL_MIN`，
不要试图在同版本里做兼容分支——排查「扫不到」的成本远高于强制升级。
