# UI 需求：把 firstmate 那批「有判据没入口」的能力接上

这份清单是**给你补 UI 用的**。后端/纯函数都已落地并有单测，缺的只是展示与操作入口。
每条都标了：数据来自哪里、显示什么、交互是什么、不做会怎样。

---

## 1. 决策 key：提问可以「点名关闭」

- **数据**：`lib/collab/decision-key.ts` 的 `resolveDecisions(board)` → `{ open, resolvedKeys }`；
  `countOpenDecisions(board)` 已接进 `lib/collab/model.ts` 的 `openQuestions`。
- **显示**：提问卡片右上角显示 key 徽标（`[key=drop-col]` 里的那段）；已关闭的提问置灰并标注
  「已由 #12 关闭」。
- **交互**：回答这条提问时，answer 的 `refs` 自动带上 `resolve:<key>`。
  人自由输入的回答也带（人就是权威）；模型写的 answer 不自动带（它可能答非所问）。
- **不做会怎样**：带 key 的提问不会被顺手关掉，面板一直显示「N 个待回答」，实际早答完了。

## 2. worker 当前态徽标（状态行归并结果）

- **数据**：`lib/collab/crew-status.ts` 的 `parseStatusLog` + `reconcileCrewState`；
  状态日志约定位置 `<cwd>/.pi/crew.status`（也可来自 Host 内存）。
- **显示**：席位卡片（CapabilityPanel）上的状态点 + 一句话：
  `working`（蓝）/ `needs-decision`（黄，带 key 时显示 key）/ `blocked`（红）/
  `paused`（灰，显示剩余时间；到期后**不要再显示"等待中"**）/ `done` `failed` `resolved`（绿/灰）。
- **交互**：点徽标跳转到该 worker 的最后一轮输出。
- **不做会怎样**：「它到底在不在干活」只能靠人读长文猜，而这正是状态行要解决的问题。

## 3. 只读横幅（会话锁）

- **数据**：`agent-host/session-digest.ts` 的 `buildSessionDigest({cwd,pid}).readOnly` 与 `absent`。
- **显示**：工作区顶部一条横幅：`本会话只读：工作区锁在 pid 12345（3 分钟前）手里`；
  以及「缺失的源：.pi/project.json、.pi/supervision/last-beat」。
- **交互**：只读时把派活按钮、合并按钮置灰，hover 说明原因。
- **不做会怎样**：后端已经会拒派活，但人会以为是 bug（"按钮点了没反应"）。

## 4. 收尾守卫与心跳（低调，但要看得到）

- **数据**：`agent-host/turnend-guard.ts` 的 `maybeGuardTurnEnd` 返回值；心跳文件
  `<cwd>/.pi/supervision/last-beat`；总开关 `PIFORGE_TURNEND_GUARD=0`。
- **显示**：设置面板一个开关（默认开）+ 一行状态「监督心跳：12s 前 / 已关闭」。
- **交互**：开关写入上述环境变量。
- **不做会怎样**：用户遇到"它自己续了一轮"时找不到关的地方。

## 5. 控制面按钮：打断 / 重开

- **数据**：新增 Host 命令 `control_worker`（`{ type: "control_worker", action: "interrupt" | "restart" }`），
  实现走 `lib/collab/control-plane.ts` 的 `controlWorker`。
- **显示**：每个席位卡片两个按钮（打断 / 重开）；标题旁提示「重开 = 新建会话，不是让它自己重启」。
- **交互**：`interrupt` 直接发；`restart` 前端走会话重建流程（Host 侧明确返回 `ok: false`，
  不要把它当成功）。**不要**用一条文本消息让 worker"重启自己"。
- **不做会怎样**：控制面只有 API 没有操作者，等于没有。

## 6. 派活时的交付策略选择器

- **数据**：`lib/collab/task-brief.ts` 的 `deliveryPolicyOrDefault` / `describeDeliveryPolicy`；
  `BoardDispatchInput.deliveryMode` / `mergeAuthority`。
- **显示**：派活确认框两个下拉：
  交付形态（`canonical` 跑全量验收再开 PR / `direct-pr` 直接开 PR / `local-only` 只落分支）
  × 合并权限（`human` 每次都要点头 / `agent` 绿灯自行合并）。
  未选时显示灰字默认值并标注「未显式声明，按默认」。
- **交互**：两个都必须成对出现（只给一个后端会抛——半声明比不声明更危险）。
- **不做会怎样**：默认 `canonical + human` 会被静默套用，一次"先本地看看"可能变成开 PR。

## 7. 任务书审计结果（brief warnings）

- **数据**：`agent-host/task-contract-gate.ts` 的 `verdict.warnings`（含 `<切片> 的 brief：…`）。
- **显示**：派活确认框下方折叠区「任务书检查：3 条提示」，点击展开。
- **交互**：警告不阻断派活（设计如此），但要能一键「按四段模板重写 brief」
  （调用 `lib/collab/task-brief.ts` 的 `buildTaskBrief`）。
- **不做会怎样**：审计结果只躺在 Host 日志里，没人会去看。

---

## 优先级建议

1. **3 只读横幅** + **6 交付策略选择器** —— 缺了会真的做错事（静默默认、按钮无反应）。
2. **2 状态徽标** + **1 决策 key** —— 直接决定面板可读性。
3. **5 控制面按钮** —— 有 API 无入口，补上就完整。
4. **4 开关** + **7 warnings** —— 体验与可维护性。

## 接口约定（后端已就绪，不要改形状）

| 能力 | 入口 | 返回 |
| --- | --- | --- |
| 未决决策 | `countOpenDecisions(board)` | number |
| 决策明细 | `resolveDecisions(board)` | `{ open, resolvedKeys }` |
| worker 当前态 | `reconcileCrewState(events, now)` | `{ state, text, key, settled, expired }` |
| 冷启动摘要 | `buildSessionDigest({cwd, pid})` | `{ markdown, absent, readOnly }` |
| 打断 / 重开 | Host `control_worker` | `{ ok, action, reason? }` |
| 交付策略 | `deliveryPolicyOrDefault` | `{ policy, explicit }` |
