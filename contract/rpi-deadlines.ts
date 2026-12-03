/**
 * rpi 底座每一跳的时间预算：**宿主预算永远短于调用方超时**。
 *
 * 之前真实病灶：调用方（Next 路由 / 前端）等到 15s 或 30s 超时先放弃，宿主那
 * 一边还在等子进程 —— 用户看到「未送达」，其实 prompt 后来被受理了；下一次
 * 重发又撞上「会话忙」。所以把这几个数字放在共享契约里，两侧都读同一份，
 * 并且用测试钉死 create/send 的 `host < call` 关系。
 *
 * 语义边界：`send` 等的只是上游**受理**（`{accepted:true}`，实测毫秒级），
 * 不是跑完；跑多久由事件流负责，不进这个预算。
 */

/** 宿主内部预算：起 rpi 子进程 + 握手（RpiClient 的 ready 默认 20s）。 */
export const RPI_CREATE_HOST_DEADLINE_MS = 25_000;
/** 调用方上限：必须大于宿主预算，宿主才有机会先回一个可读的错误。 */
export const RPI_CREATE_CALL_TIMEOUT_MS = 45_000;

/** 宿主内部预算：等上游受理一条 prompt。 */
export const RPI_SEND_HOST_DEADLINE_MS = 60_000;
/** 调用方上限：受理应答不会跑满，给宿主留足余量。 */
export const RPI_SEND_CALL_TIMEOUT_MS = 90_000;

/** abort / close 这类控制命令：都是本地动作，不该慢。 */
export const RPI_CONTROL_HOST_DEADLINE_MS = 10_000;
export const RPI_CONTROL_CALL_TIMEOUT_MS = 20_000;
