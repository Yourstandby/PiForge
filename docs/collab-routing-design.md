# 协作路由：谁有权决定「谁去干活」

回答一个具体故障：协作页面开了之后，活仍然全是主 Agent 干的，四张席位卡永远
`等待分配任务`。根因不是提示词不够强硬，而是三处结构性奖励：

1. 派活靠**点名**（`@Coder` / `assign:<seat>`），没人点名 Host 什么都不做
   （`agent-host/board-dispatch.ts` 的 `planSeatDispatch`）。
2. 默认分支**禁止协作**：`lib/collab/dispatch.ts` 的 `isQuickAsk` 把 `question`
   与 ≤80 字正文一律派成"不要拆解任务、不要 spawn_agent"。
3. 门禁不要求**出处**：`artifact-gate` 只看产物在不在，主 Agent 一个人写完同样过闸。

## 定稿

- **Director 只路由与验收**，写工具集按角色在会话创建时裁剪（SDK 的
  `tools` / `excludeTools`，见 `dist/core/sdk.d.ts:49`）。Director 不做 writer。
- **Host 是唯一路由权威**：按 `assign[].files` 经真实文件索引展开后算交集，
  模型声明只当 hint。判不了就**硬拒**并给候选路径，不静默降级。
- **模式是 lane**：协作 = 派席位；单 Agent = 从主线 fork 一条 solo lane
  （`rpc-manager.ts` 的 `case "fork"` 已在用 `createBranchedSession`）。
  切换只在空闲轮次 + 工作区干净（或 Host 打 stash tag）时发生。
- **出处分两种**：`seat:<id>` 与 `solo:<sha>`。solo 回灌三段
  （Host 机械段 / 模型自述段 / 交叉校验），缺段主线可拒收。
- **风险分级只决定「是否补审」**，不决定「是否允许 solo」。
- **verify 由中立 runner 在 `git worktree add --detach <sha>` 里跑**，
  writer 自报的退出码只记录、不采信。

## 实现顺序（每步独立可回滚）

1. `agent-host/change-scope.ts`：范围解析 + 机械路由 + 无效即拒。
2. 会话创建按角色传工具 allowlist → 验收：Director 写工具调用数为 0。
3. 常驻 Coder 队列（`serial-change` 串行消费）。
4. solo lane：fork + 切换闸门 + 三段回灌。
5. `artifact-gate` 并入风险分级 + 高危 solo 自动起 QA 审 commit。
6. 指标：墙钟中位数 / 缺陷逃逸率看结果，`seatShare` 只用来发现"退化成单 Agent"。

## 三个已识别的坏点

1. 中立 runner 与「同 checkout 多 lane」冲突 → 必须 commit 后建 worktree 跑，不能就地跑。
2. 队列等 lease 会僵死 → 需要超时让位 + 写板，否则协作比单 Agent 还慢。
3. `seatShare` 一旦当 KPI 就会为了派活而派活 → 只看结果指标。
