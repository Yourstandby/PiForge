# 上游与改动记录

| 项 | 值 |
| --- | --- |
| 上游 | https://github.com/deepseek-ai/dsh-superagent-prototype |
| commit | `8c32a9dc5d72c033816c6a8110b37f40cf94fba4` |
| commit 日期 | 2026-10-31 20:06:31 +0800 |
| 许可证 | MIT，见同目录 LICENSE。版权行 `Copyright (c) 2026 DeepSeek Harness Team` 必须原样保留 |
| vendor 范围 | 上游 `src/core/`（15 个文件，2088 行）逐字节复制 |
| vendor 日期 | 2026-12-10 |

## 唯一的改动：参数属性 → 显式字段

PiForge 的 `node --test` 直接跑 `.ts`，Node 24 的类型擦除是 **strip-only** 模式，遇到参数属性
（`constructor(private readonly x: T)`）会抛 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`。上游 core 有 9 处这种写法，必须机械改写。

改写由 `scripts/superagent/vendor-rewrite.mjs` 完成，语义等价：

```ts
// 上游
constructor(options: EngineOptions, private readonly tickets: Tickets) { super(options) }
// vendor 副本
private readonly tickets: Tickets
constructor(options: EngineOptions, tickets: Tickets) { super(options); this.tickets = tickets }
```

涉及 7 个文件共 9 处：`engine.ts` `errors.ts`×2 `part.ts` `intake.ts` `evals.ts` `tickets.ts` `assignments.ts`×2。
其余一行未改。

## 更新方式

只允许「重新 vendor + 全量 diff」：

```bash
rm -rf packages/superagent-core/src/core
cp -r <upstream>/src/core packages/superagent-core/src/core
node scripts/superagent/vendor-rewrite.mjs
node --test --test-force-exit agent-host/superagent/engine.smoke.test.ts
```

然后改本文件的 commit 行。**禁止**在本目录内直接改逻辑：要给 PiForge 加行为，写在 `agent-host/superagent/` 的适配层。
