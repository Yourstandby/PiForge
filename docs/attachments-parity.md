# 附件与贴图：两条链的对账

主对话（`components/Composer.tsx` + `lib/attachments/`）与协作对话栏
（`components/collab/TaskThread.tsx` + `lib/collab/attachment.ts`）都吃粘贴、
拖入的图片与文件，但**存储语义不同**。公共零件只留一份，差异只许留在存储层。

## 对账表

| 能力 | 主对话 | 协作对话栏 |
|---|---|---|
| 贴图进模型 | base64 → `ImageContent`（Host 侧压缩） | 落盘 → `encodeImageForModel` → `ImageContent` |
| 贴非图文件 | `resolveFilePlan`：工作区内引用 / ≤12KB 文本内联 / 其余落盘 `.pi/attachments/` | 一律落盘 `.pi/attachments/`（与主对话同目录）+ 「用 read 工具读」 |
| 对话流里显示图片 | `contentImages(message.content)` 从 image block 抠，拼 data URL | 记录挂路径，`attachmentHref()` 走 `/api/files` |
| 点开大图 | `ImageLightbox` | 同一个组件 |
| 历史里文件附件可见 | ✗ 只有提示词里一段文字 | ✓ `▤ 文件名`，可点开 |
| 落盘时机 | 发送时（`commitFileAttachments`） | 发送时（`commitAttachments`） |
| 未关联项目 | 文本内联可用，其它降级 `@绝对路径` | 硬拒（无路径黑板就用不了） |

## 为什么图片两边存法不同

图片在主对话**不落盘**：base64 直接进会话 content，历史由 content block 重放，
删项目目录也不影响老会话。协作**必须落盘**：黑板条目有 4000 字上限，且条目是
纯文本记录，塞不下 base64；它只需要一个能被 `read` 的路径。

## DLP

某些机器上的 DLP 驱动会让**直接读文件**拿到密文（写盘正常、HTTP 读回也正常）。
所以落盘附件的提示词里固定带一句出口：

> 若 read 拿到的是乱码，说明本机 DLP 加密了磁盘文件：改用
> `GET /api/files/<绝对路径>` 取明文，不要据此断言文件损坏或无法阅读。

小文本文件因此优先**内联**而不是落盘——它同时绕开磁盘与一次 `read` 往返。

## 还没对齐的

1. 协作侧尚未切到共用的 `writeAttachmentFile()` 与 `assembleAttachmentPrompt()`
   （`buildDispatchMessage` 里那句附件描述仍是硬编码），下一轮收口。
2. 主对话历史里的文件附件还不是 chip（只有一行文字）。要做就做成
   「文本行 + 正则识别渲染」，不动会话数据层。
3. `boardImagesForModel()` 读盘失败时是 `catch { continue }`——静默丢图。
   应改成显式标注「本机不可读」，并优先用发送瞬间还在内存里的字节。
