# 协作页 UI 提问 R3（UI 席位 · 2026-12-10）

前两轮：`ui-review-collab-page.md`、`ui-review-collab-page-r2.md`。本篇不复述已修完的项，
只提**今天按代码/数值仍成立、且需要人拍板**的问题。每条给「怎么复现 → 数字 → 我要的答复」。
基线 commit：`aed9fab`（工作树另有 4 个 collab 文件的在途改动，见文末「在途改动相关」）。

## Q1（P0 · 跨主题令牌分叉）暗色刚按对比度反解，亮色仍是 2.54:1

- 现状：`app/collab-patches.css:733` 这轮把暗色 `--ink-faint` 改成 `#8b94a1`（按对比度反解），
  同一文件 `:144` 也给协作域内亮色重挂 `--ink-faint:#6B7280`。
- 但全局令牌没动：`app/globals.css:19` `--color-ink-faint: #9ca3af`。实测对比度
  （W3C 相对亮度，node 现算）：

  ```
  #9ca3af on #FFFFFF → 2.54:1   on #F9FAFB → 2.43:1   on #F4F5F7 → 2.33:1
  #8b94a1 on #191c21 → 5.57:1   on #22262d → 4.95:1（新暗色，已达 AA）
  #6d7683 on #191c21 → 3.72:1（旧暗色）
  ```

- 结论：**协作面板内**亮色被 `:144` 救回来了，**面板外**（主对话、抽屉外框、任何吃全局
  `--color-ink-faint` 的地方）亮色仍是 2.54:1，而它们的暗色现在是达标的 —— 同一个语义
  在两个主题间差 2.2 倍，比原来「两边都偏淡」更不一致。
- 我要的答复：全局 `--color-ink-faint` 是否一并改成 `#6E7683`（白底 4.58:1 / `#F9FAFB`
  4.39:1 / `#F4F5F7` 4.20:1）？这行会波及主对话，**需要人放行我才动 `app/globals.css`**。

## Q2（P0 · 没人拥有代码块）`.code-body` 的换行被两处规则互相否决，实际按「强制折行」渲染

- `app/collab-design.css:185` `.code-body{overflow-x:auto}` + `:193` `.src{white-space:pre}`
  ←→ `app/collab-patches.css:238` `.code-body{white-space:pre-wrap; overflow-wrap:anywhere}`。
- 谁赢不用猜：`app/layout.tsx:9-10` 先 design 后 patches，且 patches 提权成
  `.pf-collab.pf-collab .code-body`（0,3,0）> design 的 `.pf-collab .code-body`（0,2,0）。
  **结果是 patches 赢**：代码块不横滚、路径被随时折断。
- 更隐蔽的一层：`app/collab-patches.css:184` 把 `overflow-wrap:anywhere; word-break:break-word`
  挂在 `.msg-body/.msg-text/.record-text/.node-log` 上 —— `overflow-wrap` 与 `word-break`
  **都是继承属性**，所以即使今天删掉 `:238`，`.code-body > .src` 仍会从祖先继承到 `anywhere`。
- 我要的答复：代码块归谁？我的提案（3 行，纯 patches 侧，不动设计稿）：
  `.code-body{white-space:pre; overflow-x:auto; overflow-wrap:normal; word-break:normal}`，
  `anywhere` 只留在正文。**请确认「代码块恢复横滚」是想要的行为**（而不是宁可折行）。

## Q3（P1 · 断点用错对象）行宽上限 `72ch` 挂在视口断点上，面板却是可变宽的

- `app/collab-patches.css:592-594`：

  ```css
  @media (min-width: 1440px) { .pf-collab.pf-collab .msg-text { max-width: 72ch; } }
  ```

- 行宽是**面板内**的排版量，视口 1521px 时协作面板可能只有 ~500px（与编辑器并排/抽屉半开），
  这时 `72ch`（13px 正文下是硬帽）会把正文压到比面板窄，右侧凭空多一条白；
  反过来面板拉宽到 900px 时，这道帽又把正文钉死、违背 `:582` 那条「正文宽度跟着栏走」。
- 文件里 `grep -c "@container" app/collab-patches.css` → **0**，全仓协作层没有任何容器查询。
- 我要的答复：是否改为容器查询（`.pf-collab` 或流容器 `container-type:inline-size;`
  + `@container (min-width: 78ch) { .msg-text { max-width: 72ch } }`）？
  这是唯一能让「宽到没必要才封顶」这句话真的成立的做法。

## Q4（P1 · 可达名与视觉不一致）破图降级态：title 带 token，aria-label 不带

- `components/collab/TaskThread.tsx:187-188`（在途改动）：

  ```tsx
  title={meter ? name + " · " + meter : name}
  aria-label={broken ? label + " · " + name : label}
  ```

- 两个问题：a) 正常态 `aria-label` 只有 `label`（=「预览附件」），把 `name` 与 `meter`
  **全丢掉** —— 读屏器听到一串「预览附件」，分不清是哪张；b) 破图态 `:193` 的 meter
  角标不渲染，但 `title` 仍拼上 meter → 悬停说有 token、眼睛看不到。
- 我要的答复：可达名统一成「label · name · meter」，并按是否 broken 决定要不要 meter？
  这是 2 行改动，但会重写 aria-label 文案，涉及 i18n key 用法，**要人确认后再动**。

## Q5（P1 · 信息用 title 藏着）Gate 卡把「0/0 无统计项」塞进 `title`

- `components/collab/CollabBoard.tsx:529-531`：`total === 0` 时印 `—`，解释写进 `title`。
- `—` 单独被读屏读成 "em dash"，而 `title` 在触屏和键盘上不可达；一条条件的「为什么是空的」
  只对悬停鼠标的人可见。而这一格恰恰是判断「这轮 Gate 到底算过没有」的位置。
- 我要的答复：改成 `aria-label`/sr-only 文案，或直接在卡上印「本轮无统计项」（11px 一行装得下）？
  我更倾向前者 —— 视觉密度不变，读屏也能听见。

## 在途改动相关（不是本席位的，别让我收口）

工作树现在有 4 个 collab 文件未提交（`git diff --stat`：collab-patches.css +199、
CapabilityPanel.tsx +62、TaskThread.tsx +78、CollabBoard.tsx +14）。**本篇 Q1/Q3 的基线是
「在途改动已落地」**（暗色令牌、命中区补丁、72ch 那道 media query 都来自在途改动）；
如果这批改动最终回滚，Q3 会自动消失、Q1 的暗色半边会回到 3.72:1。
请先告诉我这批改动归谁、什么时候进 HEAD，否则我的复核基线一直在动。

## 复现命令（本席实跑过）

```
node -e '<contrast 脚本：W3C 相对亮度，见 Q1 数字>'
grep -n "overflow-wrap\|white-space: pre" app/collab-patches.css app/collab-design.css
grep -c "@container" app/collab-patches.css          → 0
grep -n "collab-design.css\|collab-patches.css" app/layout.tsx  → :9 design 先、:10 patches 后
```
