# Skill 健康度与准入

成员干完漂亮活自己固化 skill（A 方案），但**只增不减的 skill 库会自杀**：注入列表变长 →
token 上升 + 模型选错率上升。所以每个 skill 都要能被淘汰。

## 三条硬准入（写之前）

| 判据 | 能不能机械判定 | 谁来判 |
| --- | --- | --- |
| 复用概率 ≥2 | 否 | 写的人：git log 里找同类任务历史 |
| 非常识 | 否 | 写的人：不写这条，下次会不会自然写对 |
| 可判定（含 \`## 验证\` 段） | 是 | \`checkSkillAdmission\` |
| description ≤200 字符 | 是 | \`checkSkillAdmission\` |

分界线：**常驻规则进 AGENTS.md，条件触发的流程进 skill。** skill 是按需召回的，
把必须始终生效的规则放进 skill 就是赌它被读到。

## 四态

| 状态 | 判据 | 精度 |
| --- | --- | --- |
| stale | 正文引用的路径**全部**不存在 | 机械，100% |
| dormant | 从未被读过 / 距上次被读 > 30 天 | 机械 |
| suspect | 归因失败率 ≥30% 且用够 3 次 | 概率归因，会误伤 |
| conflict | 两条 skill 指令矛盾 | 需人工仲裁，暂未自动判定 |
| active | 兜底 | — |

判定顺序即此表顺序：越靠前越确定。误伤靠「一键恢复」兜底。

## 数据从哪来

一个 append-only 日志：`<agentDir>/skill-reads.jsonl`（**用户级**，不是项目内 —— worker 在
worktree 里跑，写项目内会随 worktree 一起被清掉）。两种事件：

    {"kind":"read","name":"w1-audit","task":"<worker id>","cwd":"<repo>","at":...}
    {"kind":"outcome","task":"<worker id>","cwd":"<repo>","ok":true,"at":...}

- read：`desktop-skill-stats-extension.ts` 监听 `tool_execution_start`，只认 `read` 且路径
  匹配 `.pi/skills/<name>/SKILL.md`。task / cwd 来自 orchestrator 注入的
  `PIFORGE_TASK_ID` / `PIFORGE_TASK_CWD`，worker 在 worktree 里读的 skill 也能归到主仓库。
- outcome：worker 收尾时由 `orchestrator.ts` 的 `finish()` 追加，`ok = 任务成功 && 验证通过`。
- 两条都只追加、不做读-改-写：worker 与 Host 是两个进程，读改写会互相覆盖。

归因规则（`aggregateUsage`）：同一 task 里被读过的 skill，在该 task 的 outcome 上各记一次
使用；`ok:false` 记一次失败。同一任务把同一个 skill 读三遍只算一次使用 —— 读三遍不说明
它有用，只说明它难读。没有 outcome 的读取只累计 reads。

面板读日志时取尾部 5000 行，并按主仓库 cwd 过滤。

## 在哪里看

\`GET /api/skills?cwd=<path>\` 的每个 skill 多了 \`health\`：

    { state, reasons[], usage: "3/7", admission: { ok, errors[] } }

UI 面板（`components/SkillsConfig.tsx`）：

- 列表项描述下方显示状态徽章（过期/存疑/闲置）、`准入未过`、以及 `用成/读`（`0/0` 不显示），hover 看原因
- 左栏顶部两个筛选：`全部` / `需处理 N`
- **默认仍是「全部」**：新装的项目里所有 skill 都是 active，默认只看异常会显示空面板，
  让人以为功能坏了。异常入口用计数徽章保证显眼。

## 存储位置

- 项目级 skill：\`.pi/skills/<name>/SKILL.md\`（不进 \`~/.agents/skills\`，那儿有 hash lock）
- worker 只许写 \`.pi/skills/<owner>-*\`，与 \`docs/parallel-agents.md\` 的所有权规则同一套
- 读日志 \`.pi/skill-reads.jsonl\` 是本机状态，被 \`.gitignore\` 的 \`/.pi/*\` 覆盖，不入库
