# 第三方来源说明

本仓库的部分**设计判据**来自下列开源项目。按各自许可证要求在此说明。

## ag-ui-protocol/ag-ui

- 出处：https://github.com/ag-ui-protocol/ag-ui
- 许可证：MIT License
- 许可证全文：见该仓库 LICENSE

借用范围（**只借事件契约的形状，不逐行搬运代码**）：`contract/agent-events.schema.json` 的事件分层
（run 生命周期 / 文本与思考增量 / 工具调用 / 状态快照与补丁 / 人机中断与恢复）参考它的事件分类；
schema 与生成脚本均为本仓库自己写的。

## firstmate

- 出处：https://github.com/kunchenguid/firstmate
- 许可证：MIT License，Copyright (c) 2026 Kun Chen
- 许可证全文：见该仓库 LICENSE

借用范围（**只借设计判据与契约形状，不逐行搬运代码**）：

| 本仓库位置 | 借用的判据 | firstmate 对应实现 |
| --- | --- | --- |
| `agent-host/wake-classify.ts` | signal/stale/check/heartbeat 四类唤醒、"默认吸收良性唤醒"、正面执行证据 + wedge 升级、无正面证据一律上报 | `bin/fm-watch.sh`（bash 分类器） |
| `agent-host/turnend-guard.ts` | 收尾守卫谓词 = 有活 AND 无新鲜监督心跳；心跳由监督循环打点 | `bin/fm-turnend-guard.sh`、`docs/turnend-guard.md` |
| `lib/collab/decision-key.ts` | 提问带 key、回答点名关闭（keyed open/resolved） | `bin/fm-classify-lib.sh` 的 key 语义 |
| `lib/collab/control-plane.ts` | 数据面（文本）与控制面（生命周期）分离，不许用文本下发控制意图 | `bin/fm-send.sh` vs `bin/fm-control.sh` |
| `lib/collab/task-brief.ts` | brief 分「意图 / 规格 / 验收 / 边界」四段；交付形态 × 合并权限正交；spawn 拒绝猜值 | `bin/fm-brief.sh`、`AGENTS.md §11` |

实现语言与结构均不同（TypeScript 模块 + 纯函数 + 单测，对方是 bash + 散文契约）。
如后续确实需要逐行搬运其代码，必须在该文件头保留 MIT 版权与许可声明，并同步更新本文件。
