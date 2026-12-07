# Host RSS 基线口径（多会话）

> 背景：出现过「3 会话 + 1 个 codemode 脚本在跑，host ≤ 250MB」这个目标，但它是**拍出来的**，
> 没有实测支撑。本文把它降级为「待量」，并写清怎么量 —— 量完再由基线反过来定目标。

## 1. 已实测（可直接引用的数）

| 场景 | host RSS | 来源 |
|---|---|---|
| 默认 V8 堆参数 | 289–357 MB | `docs/optimizations/host-memory-review.md` §2 |
| L1 收紧后（utility 8/256、node 4/192） | 173–195 MB（打包测） | 同上 |
| L1 落地后 30 轮 soak（node 4/192） | 中位 216.9 MB / 峰值 252.9 MB，0 OOM | `soak-host-heap-node-tight.md` |
| git-status worker 常驻的代价 | +14 MB（329 → 343/344） | `host-memory-review.md` §1 L2 |

## 2. 本次变更：git-status worker 空闲回收（L2）

`lib/git-status-worker.ts` 从「一次扫描后永久常驻」改为「最后一个请求落定后 60s 无人用则退出」：

- 阈值 `PIFORGE_GIT_WORKER_IDLE_MS`（默认 60000，`0` = 立刻回收）；
- 连续轮询（15–20s 间隔）期间永不重建，代价只在真正离开 Git 面板后的下一次扫描（100–150ms）；
- 有请求排队时（`pending` 非空）到点也不收，避免中途把 worker 收走。

预期收益 −14 MB（按评审实测口径）。

## 3. 待量：多会话 + codemode

**不需要新脚本**：`scripts/measure-app-processes.mjs` 已经按角色采样运行中的 app（进程数、RSS 求和、CPU%），
所以口径就是「手动摆出场景 → 跑采样器」：

```bash
# 1. 打包版启动，开 3 个会话（其中 1 个跑过至少一次 codemode 脚本）
# 2. 等 60s 让空闲回收生效，再采样 10 秒
node scripts/measure-app-processes.mjs --seconds 10 --json
```

要回答的两个问题：

1. 3 会话空闲时 host RSS 是多少？（线性项：非活动会话 transcript 驻留，评审 L4 估 10–30 MB/会话，未测）
2. codemode 跑一次脚本后，RSS 峰值多少、跑完回落多少？（每个 worker 有
   `CODEMODE_MEMORY_LIMIT_BYTES = 256MB` 上限、并发 2 —— 这是 SDK 写死常量，**峰值没超之前不碰**）

## 4. 明确不做的

- 调小 `tool-output-budget`：省 token 但逼出「截断 → 续读」，更贵且更容易让模型判断出错。
- L3 SDK 子系统懒加载：会改工具注册时机，与「不降智」直接冲突。
- codemode 并发降到 1：排队 60s（`CODEMODE_WORKER_WAIT_MS`）超时会让模型误判失败并重试。
