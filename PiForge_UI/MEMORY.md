---
schemaVersion: 1
scope: workspace
updatedAt: "2026-12-05T07:40:18.244Z"
workspaceName: "PiForge_UI"
---

# Project Memory

## Project Overview
- 多 agent 协作面板（"Virtual Agent Office"），面向开发者工具。
- 左栏 IDE 风格聊天/系统日志流 + 右栏 agent 任务流板（单一纵向泳道）。
- 视觉：明亮、专业、高密度 SaaS/IDE，浅灰白底、细边框、轻阴影。
- 头像主体改为**位图全身立绘**（`touxiang/` 15 张）；程序化 SVG 小人仍整体废弃。

## Current State
- `App.jsx`（约 2483 行）可运行：preview 357 节点、0 console error、0 asset error、13 条布局告警（未逐条核实）。
- **已接**：`ILLUS` 层（15 张立绘 + 各自主色）、四源优先级改为 `custom > illus > preset > procedural > 首字母`、`CAST` 固定席位认领、立绘档圆角矩形竖幅 frame、`onError` 回落头肩。
- **两处可见回归**：①头像框全空——`<img>` 已替换渲染路径，但 `.av-photo` 的 `width/height/object-fit: contain` 那次编辑被锁，图片按内在尺寸挤在框里；文件本身加载成功。②Director 卡 `清单 0/0` 且清单空——`renderNode` 仍未传 `tasks` / `time`。
- 已落地 B（左栏清单压成一行）、C（`进度 91%` 加标签）、D（运行摘要移到板头第二行）、gate 数据模型（`TASKS` 三态 + `deriveGate` 四条件）。
- tweaks：`recruitPolicy: ask`、`avatarMotion: idle`、`avatarVitality: 1`。
- `--av-k = 40 / size`，抽屉头像 38px；白屏三处根因早已清完。
- `done` 仍报 `has_errors`，返回体截断且两次同字节（2865B），运行期零错误，判为固定静态提示，未盲改。

## Artifacts
- `App.jsx` — 唯一实现源：token、树模型、左右栏、`ILLUS`/`CAST`、gate 派生、抽屉、`AgentAvatar`。
- `touxiang/*.webp` — 15 张模型拟人全身立绘（claude/gpt/gemini/deepseek/qwen/kimi/glm/grok/llama/mistral/minimax/seed/wenxin/perplexity/jev）。
- `WORKPLAN.md` — G1–G12 目标、M1–M6 里程碑、裁决（G13–G18 作废）。
- `DESIGN.md` — 设计系统唯一权威来源，含新的全身立绘例外。
- `references/image*.webp` — 早期小人渲染问题截图，仅作历史。

## Design Direction
- 左右约 55/45，右栏单泳道，Director 顶端全宽，交接走 22px CSS 总线，DFS 序渲染不交叉。
- 视觉中心是任务流转与头像，密度对标 Cursor / VS Code。
- 头像：立绘档用**圆角矩形竖幅**（宽 = 高 × 0.8，圆角 = 尺寸 × 0.2），`contain` + 底部锚点，全身不切头不切脚；回落档仍是圆形头肩。
- 每人脚下有主色晕（约 22% 透明度），20px 下靠颜色认人。
- 泳道必须有显式终点（gate 终端节点），不留 200px+ 悬空留白。

## User Feedback
- 拒绝等距虚拟办公室、桌椅场景与 3D/全身卡通；坚持"不要上下，左右分栏"。
- 要 premium developer tool 观感，反对 bulky cards、playful 元素与表情包感。
- 头像替换 / 动效 / 几何改动必须先出方案、不写代码。
- 生命周期复用现有归档态，不新造机制。
- "小人方案去掉"——程序化小人彻底放弃，不再回头。
- 新：直接提供 `touxiang/` 立绘，要求替代任务头像并**保留立绘全身风格**。
- 要一眼认出"谁是哪个模型"。

## Decisions
- **头像基线改判**：位图立绘允许全身、圆角矩形框；"只有圆形头肩"仅约束程序化/回落档。
- `AgentAvatar` 五源优先级 `custom > illus > preset > procedural > 首字母`；不新开头像逻辑。
- `CAST` 固定认领：director→claude、coder→deepseek、ui→gemini、qa→glm、ops→grok、perf→seed、test→kimi、docs→qwen、token→minimax。
- 选择器从 12 个程序化头换成 15 张立绘 + 模型名小标签，标「非官方拟人」。
- 卡片头像 34/30 → 40/36，给身高留余量。
- 状态语义绿 Working / 黄 Blocked / 蓝 Thinking；交接边颜色由所属 agent 状态派生。
- `state`（生命周期）与 `status`（实时状态）正交，不可合并。
- 子级缩进 +22px 与 busAxis 同源。
- 招募：每人 2、深度 2、全局 9；`ask/auto/off`；pending 虚线卡 + 左栏批准/拒绝。
- 三终态 `archived`/`released`/`dismissed`；已工作节点不硬删除；归档收成一行置泳道尾。
- 抽屉为覆盖式 overlay（scrim、`role="dialog"`、Tab 收束、Esc、焦点回归）。
- 动效三档 `off/idle/scripted`，`prefers-reduced-motion` 自动静止，只用 `transform`/`opacity`；gate 卡不加动效。
- 横线分工：左栏讲意图（一行引用），右栏讲事实（清单只在 Director 卡与抽屉）。
- 教训：删一个状态时，所有 `xxx={state}` 的传递处也要清。
- 编辑坑：文件实际缩进 = preview 显示值 − 2；自定义属性必须先定义，否则整条 animation 静默失效。

## Open Questions
- 全身立绘在小尺寸（20–30px）是否降饱和/裁到腰以上？目前方案是保留全身 + 主色晕。
- 13 条布局告警性质未判（多为 `label.sr-only` 文本裁切，4 处对比度因背景/渐变未检）——先诊断再动字号。
- `↑ ↓` 仍未实测；<1000px 是否单列降级。
- 招募人选固定 roster 还是自由填；头像本地上传是否保留；`released` 是否需独立标记。

## Next Steps
1. **补 `.av-photo` 尺寸与 `contain`——15 张立绘立刻显形**（最高优先）。
2. App 加 `tasks` 状态 + `times` memo，`renderNode` 传 `tasks`/`time`，修 `清单 0/0`。
3. CSS：`.av-fig`、`.pk-name`、`.pk-item` 竖排、`.pk-grid` 5 列、`.av-photo` 起伏动效（显式定义 `--av-body-dur`）。
4. 尺寸升级：抽屉 38→56、消息 26→30、头像栈 20→22。
5. 插入 `GateCard` 终端节点 + `gate-slot` 肘线；`bus-end` 去掉「等待 gate」。
6. 抽屉「交付清单」区：真 checkbox，`gated` 项禁用并说明理由。
7. 键盘 `A`/`R`/`N`；footer 键位与实现对齐。
8. 三档视口 + 抽屉/选择器/回落验证，同步 `DESIGN.md` / `WORKPLAN.md`。

## Promotion Candidates For DESIGN.md
- 分栏比例、单泳道、总线式 handoff（禁交叉）；状态色语义与交接边派生。
- 头像双档：位图全身立绘走圆角矩形竖幅（0.8 宽高比、`contain`、底部锚点、主色晕）；回落档圆形头肩，`--av-k = 40 / size`。
- 五源优先级与 `CAST` 席位绑定；立绘标注「非官方拟人」。
- gate 作为显式终端节点：条件列表、派生状态（open/blocked/hold）、`blockedBy` 归属、无动效。
- 清单归属：左栏只留引用行，交付清单在 Director 卡与抽屉；`done/active/gated` 三态。
- 进度百分比必须带「进度」前缀；板头第二行承载运行摘要。
- 待补录：`recruitIndent` 22px、`pendingBorder` 虚线、三终态与归档收起、`state`/`status` 正交、动效可感知阈值。

## Recent History
- 2026-12：等距虚拟办公室 → 分屏 IDE → 任务流板 → 左右栏单泳道。
- 2026-12：整体重写 `App.jsx`，落地 M1–M6。
- 2026-12：Q 版全身小人被判"棒棒糖/不倒翁" → 用户定"小人方案去掉"，白屏三处根因修完。
- 2026-12：八条提案 A–H → 落地 B/C/D + gate 模型，剩 7 项。
- 2026-12：用户问模型拟人头像是否可行，答"需位图，先给图或出设定表"。
- 2026-12：用户提供 `touxiang/` 15 张立绘 → 注册 `ILLUS`/`CAST`、改圆角矩形全身框；编辑锁截断，`.av-photo` 未上尺寸致头像框空白，`清单 0/0` 未修。