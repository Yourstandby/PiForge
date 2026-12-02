# 任务契约与合流（task contract）

一个需求 → 一个总工程师会话 → 3~4 个并行切片 → 合进 integration 分支 → 人 review。

本文件描述的是**机器可校验的那一半**。派活措辞、路径所有权红线见 [parallel-agents.md](parallel-agents.md)。

## 为什么要有它

并行会话最常见的损失不是写得慢，是**切分错了**：两片声明了相交的路径、两片互相引用、
切片依赖成环。这些错误在 spawn 之前就能查出来，一旦 spawn 就变成几个 worker 白跑。

所以规则只有一条：**spawn 之前，契约必须自洽。**

## 文件位置

    .pi/tasks/<task-id>/contract.json   # 唯一事实源，手写或由总工生成
    .pi/tasks/<task-id>/contract.md     # 由 JSON 单向生成，勿手改

Markdown 带生成标记，跑一次就覆盖。两边各写一份必然漂移，而闸门只信 JSON。

## spawn 闸门

`orchestrator_spawn` 有可选参数 `taskId`：

不传 `taskId` 时**自动归属**，靠契约自己声明的 `paths` 反查，不猜时间戳：

1. `.pi/tasks/active.json` 指定了 taskId → 只信它；指针指向不存在的契约 → 拒绝（E_CONTRACT_MISSING）
2. 否则从 spawn 的 task 文本里提取要改的路径，逐个归到覆盖它的 slice 上：
   - 唯一命中一个 slice → 用它的契约，继续按下面的子集判
   - 命中同一契约的多个 slice → E_CROSS_SLICE（切分错了，一次 spawn 只能对一片）
   - 命中多张契约 → E_CONTRACT_AMBIGUOUS（先合并契约，或显式传 taskId）
   - 有路径不属于任何 slice → E_CONTRACT_NO_MATCH（先补契约）
   - task 里提取不到路径 → E_NO_TASK_PATHS（brief 没写清范围就不放行）
3. 一个契约都没有 → 放行（不打断老用法）

显式传 `taskId` 时直接用它，但契约不存在 → 拒绝。契约在 → 按 fail-fast 子集判死：
结构完整 / 路径两两不相交 / 无致命假设 / 无跨片引用。

**为什么不用「最近修改的契约」**：那是拿 mtime 赌它就是当前任务，猜错时会静默按错的契约放行。
路径归属是契约里已经写死的事实，判定结果可复现。代价是 brief 必须写清要改的文件 —— 而这本来
就是自包含 brief 的要求。

关掉：设置 → 运行时 → 任务契约闸门（`taskContractGateEnabled`，默认开）。
环境变量 `PIFORGE_TASK_CONTRACT_GATE=off` 仍是逃生口，设置优先。注意闸门只拦「明显切错」，
完整判据仍在 `npm run task:check`：agent-host 是独立打包产物，运行时看不到 scripts/，
所以 `agent-host/task-contract-gate.ts` 里有一份同步子集，**改判据必须同时改两边**，
各有测试锁住。

## 命令

    npm run task:check                        # 校验 .pi/tasks/contract.json
    node scripts/task-contract.mjs validate <path> --write-md
    node scripts/task-contract.mjs --example   # 样例契约
    npm run task:merge                        # 按契约合流到 integration/<task-id>
    node scripts/task-merge.mjs <path> --dry-run
    node scripts/task-merge.mjs <path> --json

## 契约字段

| 字段 | 必需 | 说明 |
| --- | --- | --- |
| taskId | 是 | 字母数字与 -_，最长 32；决定 integration 分支名 |
| requirement | 否 | 需求原文。写验收标准，不写实现方案 |
| slices[] | 是 | 切片数组，见下 |
| assumptions[] | 否 | 假设清单，分级见下 |
| budget | 否 | tokenCap / usdCap，**绝对值**；0 = 不覆盖 .pi/project.json 的上限 |
| stop | 否 | workers / failed / tokensUsed / usdSpent |
| integrationBranch | 否 | 默认 integration/<taskId> |

每个切片：

| 字段 | 必需 | 说明 |
| --- | --- | --- |
| id | 是 | 短标识，建议 w1..w4；brief 里会用它做跨片引用检测 |
| paths[] | 是 | 声明的路径所有权，与 check-diff-scope 同一套语义 |
| verify[] | 是 | 验收命令，必须能单独跑 |
| dependsOn[] | 否 | 串行依赖；声明后允许在 brief 里引用被依赖的切片 |
| brief | 否 | 自包含的派活说明，worker 看不到总工会话 |
| diffLines | 否 | diff 预算，默认 400 |
| branchName | 否 | 默认 `worker/<taskId>/<id>`。`orchestrator_spawn` 传了 `taskId` 时按契约解析（见 `agent-host/branch-name.ts`），运行时与离线合流认**同一套命名** |

## 三条切分硬检查

1. **路径不相交**：任意两片之间不许有相等或父子目录关系（E_PATHS_OVERLAP）。
   相交就是切错了 —— 先合并任务，或重切，不要靠合流时解冲突来补救。
2. **验收可单跑**：每片必须有 verify；用了 --full 只告警，因为并行切片跑全量会互相干扰且昂贵，
   应该用 npm run verify -- --changed 按改动裁剪。
3. **禁跨片引用**：某片的 brief/验收里出现另一片的 id，就是并行切分错误的可靠征兆
   （E_CROSS_REF）。要么去掉引用，要么写进 dependsOn 改成串行两轮。

## 假设分级

| 类型 | 判据 | 阈值 |
| --- | --- | --- |
| verifiable | 1~2 条命令能确认 | 不限，但必须填 verifiedBy |
| local | 只影响这片内部实现细节 | ≤4 |
| fatal | 影响接口 / 契约 / 数据模型 | 0，出现即停 |

能自己验证的假设不许问人（E_ASSUMPTION_UNVERIFIED）。先查，查不到再问 —— 否则总工会把
「我不想查」伪装成「需要你决定」。

## 停手阈值

| 条件 | 阈值 | 动作 |
| --- | --- | --- |
| 失败比例 failed/workers | ≥50% | 停，问题在切分或环境 |
| token | tokenCap 的 80% / 100% | 软警告 / 硬熔断 |
| 费用 usdSpent | ≥usdCap | 停 |
| 相同失败指纹连续 2 次 | ≥2 | 停，判据或契约有问题 |

**没有"返工 N 次"这一条**：它数的是次数，区分不了"agent 不够努力"和"契约本身写错了"，
而后者重派一百次也是同一个错。真正的判据是**相同失败指纹连续出现**——
指纹由失败用例名 + 规范化输出机器生成（见 `agent-host/verify-runner.ts`），禁 LLM 摘要：
让模型总结失败原因的话，两次相同的失败会得到两段不同的文字，这条刹车永远触发不了。

熔断后**停在 integration 分支上，不回滚**：已花掉的 token 是沉没成本，留一个八成的分支让人
接手远便宜于从零重来。

## 合流

顺序：依赖拓扑序；同层按 diff 行数升序（先合小的，早暴露冲突）。只合到 integration，
不碰主干。工作区必须干净。

冲突处理是**判定规划失败**，不是解决技术问题：

- 冲突说明路径所有权声明与实际改动不符
- abort，把该片标 needs-replan，重新切分
- 总工不许自己解冲突（解冲突会破坏所有权记录，并把规划失误掩盖成技术问题）
- 冲突率是规划质量的直接指标；它上升说明要改切分策略，不是加并发

## 总工流程

1. 读需求，列假设（分级）。fatal ≥1 或 local >4 → 先问人
2. 写 contract.json，跑 task:check 直到自洽
3. 在 10 步内 spawn，不许先改代码修环境
4. 只轮询状态与报告，**不读源码**（读源码会让后面每一轮规划都重复付上下文）
5. 合流：task:merge，看 --stat 与闸门输出，不看全量 diff
6. 冲突/失败 → needs-replan，按阈值决定是否停手
7. 收尾：总工自己改小事的 commit 排在合流之后，单独一个 commit

## 尚未做成机器的部分

- 切片是否「不需要全局上下文就能正确完成」：只能靠返工率反推
- 淘汰与召回计数、Skills 面板：v2
- 设置里的协作开关门控：v3
