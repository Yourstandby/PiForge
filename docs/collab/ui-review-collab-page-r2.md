# 协作页 UI 复核 R2（UI 席位 · 2026-12-10）

对应第一轮：`docs/collab/ui-review-collab-page.md`（未提交）。本篇只写**今天还能复现的**结论，
每条附命令或行号；上一轮说对但已修完的不再重复（§1.3 缩略图、§1.4 破图降级）。

## 0. 先读这段：截图比代码旧，别只凭图下结论

```
ls -la --time-style=+%m-%d_%H:%M .pi/attachments/mxe7qwwk-image.webp   → 12-08 12:42
                                                  mxe7rurc-image.webp  → 12-08 12:43
                                                  mxe8ei9a-image.webp  → 12-08 13:01
                        app/collab-design.css                          → 12-08 19:31
                        app/collab-patches.css                         → 12-10 11:17
                        components/collab/TaskThread.tsx               → 12-09 22:58
```

三张截图都早于两个样式层最后一次改动。所以：**图能证明「哪里看着不对」，不能证明「现在还没修」。**
下面每条都补了今天的 grep/实测。要签收，需要一张 12-10 之后的同一视口（1521×755 / 1568×727）新图。

**两个 jpg 仍然是坏件（第二次）**：`mxe39tcc-image.jpg` / `mxe7jzdd-image.jpg` 首字节是
`25 54 53 44`＝`%TSD`（私有封装头），文件里没有 JPEG SOI，任何解码器都读不出 → 请重发。
三张 webp 可正常解码（RIFF/WEBP，132720 / 110904 / 96832 bytes）。

## P0 — 今天仍成立（改一行就有收益）

| # | 问题 | 今天的证据 | 修法 |
| --- | --- | --- | --- |
| 1 | **亮色主题次级文字不过 AA，暗色却过了** | `app/globals.css:19` `--color-ink-faint:#9ca3af` → 白底 **2.54:1** / `#F9FAFB` 2.43 / `#F4F5F7` 2.33；`:1287` 暗色 `#6d7683` → 4.60 / 4.40 / 4.21（已过） | `:19` 改 `#6E7683`（4.58 / 4.39 / 4.20）。同一语义两个主题差 1.8 倍，比原来只错一个更糟 |
| 2 | **代码块既能横向滚又强制折行，路径被切断** | `app/collab-design.css:185,193`：`.code-body{overflow-x:auto}` + `.src{white-space:pre}`；`app/collab-patches.css:238`：`.code-body{white-space:pre-wrap; overflow-wrap:anywhere}` —— 两条互斥，谁赢取决于选择器顺序 | 代码块只留一套：`.code-body{white-space:pre;overflow-x:auto}`；`overflow-wrap:anywhere` 只给 `.msg-text`，**不要给 pre**。截图 3 里 `components/collab/AgentMention.tsx （新）` 被折成三行就是这条 |
| 3 | **@ 候选浮层被父容器硬切，且行高只有 ~24px** | `app/collab-patches.css:514-519`：`max-height:208px` + `bottom:calc(100% + 4px)`；`:523-525` `.mention-row` `padding:4px 6px` + `line-height:1.6` ≈ 24px | 高度交给运行时：`max-height:min(208px, var(--mention-space,208px))`（JS 量可用高度）或 portal + flip；行高抬到 32px；底部加 8px 渐隐表示「还有」 |

## P1 — 视觉主次（截图 3 新增，上一轮没写）

1. **右栏 60% 是空。** Task Flow 的 5 个 node 之后到 `Gate` 之间、以及 `Gate` 卡下方到
   `1 tracks · N handoffs` 之间是大片留白。右栏不是画布，是清单 —— 空分组应该折叠掉，
   `Gate` 卡贴底（`position:sticky;bottom:0`），中间留给「正在拆解」。
2. **身份第三次重复。** 顶栏现在是 `PiForge / PiForge / Director / 是，一次一个 / 能力 /
   切回单 Agent`（截图 3 顶栏），比上一轮 §2.2 又多一层。只留 `工作区 / 会话名`，
   model/agent 归右栏 Core 卡与输入框 chip。
3. **「已归档」分区只是同一套行加了一条虚线标签。** 归档项在视觉上和可选项等权，
   人扫到的第一眼仍是「Coder」。归档组整体 `opacity:.6`、去 avatar、字号降一级，一眼分层。

## 已完成（今日核对，勿再重复提）

- 破图降级态：`components/collab/TaskThread.tsx:168-199`（`RecordAttachThumb` + `onError` → `broken`），
  样式 `app/collab-patches.css:1010-1018`。截图 2 里那个 `image.webp` 空框在当前代码下会画成
  dashed 边框 + 文件名。**若线上仍是破图图标，那是图真加载失败，不是 UI 缺态。**
- 缩略图不再 `object-fit:cover` 裁切（`app/collab-patches.css:990-998`）。
- `node scripts/audit-collab-css.mjs` → `patch: 13 add: 0 clash: 0 dup: 0`（exit 0）。

## 工程层：根因没动

`grep -c 'pf-collab\.pf-collab' app/collab-patches.css` → **577**（上轮 559）。
`grep -oh 'font-size:[^;}]*' app/collab-design.css | sort | uniq -c` → 仍有 11 档：
`7.5×1 9×6 9.5×2 10×10 10.5×5 10.8×1 11×5 11.5×4 12×1 12.5×4 12.6×1`，另有 `font:` 简写
`9px/1`（`:64,72,99`）、`9.5px/1`（`:58,102`）、`10.5px/1`（`:50`）。
patches 一侧已把 43 处统一到 11px，并在 `app/collab-patches.css:63` 的花名册注释里写明
「本文件字号下限 11px、18 处统一抬到 11px」—— 也就是说**设计层已经不再被读**，
所有尺寸都靠 patches 二次覆盖决定。字号标尺必须等归并完成后再做，否则又是一轮 +1px 打地鼠。

顺序：§P0-1（1 行）→ §P0-2（3 行）→ §P0-3（6 行）→ 归并 patches（577→0）→ 字号标尺。
前三条各自可独立 PR、可单独回滚。
