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

**适用范围：只对 `.pi/skills/<name>` 生效。** 装在 `~/.agents/skills` 或 npm 包里的技能
由上游作者维护（那边还有 hash lock），拿「必须有 `## 验证` 段 / description ≤ 200」去要求
它们，只会让面板里每一行都挂一条既改不掉又不该管的红字。这类技能
`admission.applicable = false`：UI 不显示徽章，也不计入「需处理」。

## 四态

| 状态 | 判据 | 精度 |
| --- | --- | --- |
| stale | 正文引用的路径**全部**不存在 | 机械，100% |
| dormant | 从未被读过 / 距上次被读 > 30 天 | 机械 |
| suspect | 归因失败率 ≥30% 且用够 3 次 | 概率归因，会误伤 |
| ~~conflict~~ | 两条 skill 指令矛盾 | **不做**：语义矛盾检测成本高收益低。需要时人工改文件，不要留个假状态位 |
| active | 兜底 | — |

判定顺序即此表顺序：越靠前越确定。

`stale` 的路径存在性按 **skill 自己所在目录 → 项目根** 的顺序解析。外部技能正文里的
`references/motions.md` 只相对它自身存在，只拿项目根去判会把它们整片判成「过期」。

而且 **`stale` 只对项目级技能判**（`classifySkillHealth({ checkReferences: origin === "pi" })`）。
外部技能正文里混着「要求写出的产物路径」（`src/port.rs`、`docs/ui-workflow/00-need-summary.md`）、
兄弟技能链接（`pick-ui-library/SKILL.md`）、以及 `React/Next.js` 这种被误当路径的普通词 ——
实测 `~/.agents/skills` 里一半技能被判 stale，且一条都不是本机能修的。所以外部技能只走
`dormant` / `suspect` / `active` 三态。

## 忽略（人工覆盖机器判定）

`dormant` / `suspect` 是概率判定，会误伤，所以允许人工忽略。记录在项目级
`.pi/skill-dismissals.json`（随提交入库 —— 这是团队判断，不是本机偏好）。

- 只给 `.pi/skills` 里的技能出「忽略」按钮：忽略记录按项目 skill 目录取正文 hash，
  全局技能没有可写的位置（给了按钮只会点出 404）
- 记录形如 `{ name: { hash, at } }`，`hash` 是 SKILL.md 正文的 sha256 前 16 位
- **内容一变，忽略自动失效**：所以不需要额外的过期规则，也不会有「改了但没人知道」
- 用 content hash 而不是 mtime：mtime 在 clone / checkout 后必然变化，忽略会在每台
  新机器上立刻失效，对「团队共享判断」就等于不存在

**`stale` 与 admission 失败不可忽略。** 前者是「引用的路径全都不存在」的客观事实，
后者是 description 超长 / 没有 `## 验证` 的质量问题 —— 两者改文件就能修。允许忽略它们
会积累一批指向已删除路径、却不再被提醒的 skill，它们照常被召回，把模型引到不存在的文件上。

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
