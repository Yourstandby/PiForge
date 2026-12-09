/**
 * 主进程日志轮转（纯文件操作，便于单测）。
 *
 * 原来的 `main.log` 是一条纯 append 流，从不清：实测跑几周就是 193MB。
 * 代价不只是占盘 ——
 *   1. 排查时先卡在"把它打开"这一步（编辑器直接卡死）；
 *   2. 真出问题去读时，最想看的启动/崩溃段早就被刷到不知道第几 MB 去了。
 *
 * 策略保守：按大小切，保 `main.log` + `main.log.1` + `main.log.2`，
 * 不引入时间窗口（时钟回拨、跨天调试都会让按天的方案行为难预测）。
 */
import { existsSync, renameSync, rmSync, statSync } from "fs";

/** 单文件上限：8MB 足够装十几次冷启动的完整日志。 */
export const LOG_MAX_BYTES = 8 * 1024 * 1024;
/** 保留的归档份数（不含当前文件）。 */
export const LOG_MAX_BACKUPS = 2;

/** 文件大小；不存在或读不到按 0 处理（日志本身不该让调用方抛异常）。 */
export function sizeOf(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

/**
 * 就地轮转：`main.log` → `.1`，`.1` → `.2`，最老的丢弃。
 * 返回是否真的动过文件。
 */
export function rotateLog(filePath: string, backups: number = LOG_MAX_BACKUPS): boolean {
  try {
    if (!existsSync(filePath)) return false;
    const keep = Math.max(1, Math.floor(backups));
    rmSync(filePath + "." + keep, { force: true });
    for (let index = keep - 1; index >= 1; index -= 1) {
      const from = filePath + "." + index;
      if (existsSync(from)) renameSync(from, filePath + "." + (index + 1));
    }
    renameSync(filePath, filePath + ".1");
    return true;
  } catch {
    // 轮转失败就继续往原文件写：丢一份归档也比丢日志强。
    return false;
  }
}

/**
 * 写入前的字节账本（跨调用持有）。
 * `bytes < 0` 表示还没 stat 过 —— 首次写入时才去问文件系统，省掉一次启动期 IO。
 */
export interface LogRotationState {
  bytes: number;
}

export function createLogRotationState(): LogRotationState {
  return { bytes: -1 };
}

/**
 * 给即将写入的 `lineBytes` 字节腾地方：超上限就先轮转，并把账本归零。
 * 只记账不 stat，避免每行日志都打一次文件系统。
 */
export function reserveLogSpace(
  state: LogRotationState,
  filePath: string,
  lineBytes: number,
  options: { maxBytes?: number; backups?: number } = {},
): boolean {
  const maxBytes = options.maxBytes ?? LOG_MAX_BYTES;
  if (state.bytes < 0) state.bytes = sizeOf(filePath);
  /** 单行比上限还大（异常栈爆炸）：仍然写，但不能让它撑破文件后永远轮转。 */
  if (state.bytes > 0 && state.bytes + lineBytes > maxBytes) {
    const rotated = rotateLog(filePath, options.backups ?? LOG_MAX_BACKUPS);
    state.bytes = rotated ? 0 : state.bytes;
    return rotated;
  }
  return false;
}

/** 写成功之后记账。 */
export function commitLogWrite(state: LogRotationState, lineBytes: number): void {
  state.bytes = Math.max(0, state.bytes) + lineBytes;
}
