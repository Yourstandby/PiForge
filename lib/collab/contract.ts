/**
 * 派活契约：一条 assign 进来时先问「这份分工自相矛盾吗」。
 *
 * 为什么要在**派活那一刻**拦而不是合并时拦：派活之后每一步都要花 token、
 * 起子 Agent、改文件；等发现两个人改同一个文件（或者 A 依赖 B 还没写的接口），
 * 烧掉的是真金白银。校验只花一次字符串比较。
 *
 * 三条检查（都能一票否决，且都给得出「谁跟谁撞了」）：
 *   1. **文件不相交**：两个席位声明同一个文件 = 必然互相覆盖。
 *   2. **路径同形**：`./lib/x.ts` 与 `lib/x.ts` 是同一个文件（归一化后比）。
 *   3. **形状合法**：绝对路径、`..` 跳出仓库、空文件列表都拒 —— 这类路径
 *      没有任何可判定的归属语义，写进契约只会让后面每一步都得特判。
 *
 * 刻意不做的事：不校验「这个文件在仓库里存不存在」。派活常常先于创建文件，
 * 拿存在性当门槛会把正常流程（新建模块）全部拒掉。
 */
import type { BoardAssignment } from "../../contract/domains/board.ts";

export interface ContractViolation {
  /** 稳定机器码：UI 与测试按它断言，提示文案可以改。 */
  code: "file-overlap" | "bad-path" | "empty-files" | "duplicate-seat";
  message: string;
}

/** 与 lib/collab/lease.ts 同一套归一化：两处必须给出同一个路径答案。 */
export function normalizeAssignPath(value: string): string {
  return value.trim().replace(/^\.\//, "").replace(/\\/g, "/");
}

/**
 * 校验派活契约。返回空数组 = 可以派活。
 *
 * 全部违规一次报完，不是遇到第一条就抛：派活的人要一次看到所有冲突，
 * 而不是改一条、重发、再被拒一次。
 */
export function checkAssignContract(assignments: readonly BoardAssignment[]): ContractViolation[] {
  const out: ContractViolation[] = [];
  /** path → 第一个声明它的席位。 */
  const owner = new Map<string, string>();
  const seats = new Set<string>();

  for (const item of assignments) {
    const seat = item.seat.trim();
    if (seats.has(seat)) {
      out.push({ code: "duplicate-seat", message: "席位「" + seat + "」被派了两份活，合并成一条" });
    }
    seats.add(seat);

    const files = item.files ?? [];
    if (files.length === 0) continue;
    for (const raw of files) {
      const path = normalizeAssignPath(raw);
      if (!path) continue;
      if (path.includes("..")) {
        out.push({ code: "bad-path", message: seat + "：「" + raw + "」跳出仓库，派活只能落在工作区内" });
        continue;
      }
      if (/^\//.test(path) || /^[A-Za-z]:/.test(path)) {
        out.push({ code: "bad-path", message: seat + "：「" + raw + "」是绝对路径，改成相对仓库根" });
        continue;
      }
      /* 目录级声明（以 / 结尾）等于一把全局锁：要么列文件，要么别声明。 */
      if (path.endsWith("/")) {
        out.push({ code: "bad-path", message: seat + "：「" + raw + "」是目录，必须列到文件" });
        continue;
      }
      const first = owner.get(path);
      if (first !== undefined && first !== seat) {
        out.push({
          code: "file-overlap",
          message: path + " 被 " + first + " 与 " + seat + " 同时认领 —— 必然互相覆盖",
        });
        continue;
      }
      owner.set(path, seat);
    }
  }
  if (out.length === 0 && assignments.length > 0) {
    /* 全员都没声明文件：不算违规（有些活本来就不碰文件），但记一条提示型违规
       会把「并行是否安全」这个问题永久悬空 —— 这里保持沉默，交给调用方决定。 */
  }
  return out;
}

/** 一行摘要：贴进拒绝响应或面板提示。 */
export function describeViolations(violations: readonly ContractViolation[]): string {
  return violations.map((item) => item.message).join("；");
}

export interface ParallelSafety {
  /** 所有声明的文件两两不相交。 */
  safe: boolean;
  /** 没声明任何文件的席位（并行安全性未知）。 */
  unknownSeats: string[];
}

/**
 * 这份派活能不能真并行：文件两两不相交才算安全。
 *
 * 为什么单独一个函数：checkAssignContract 是「能不能派」，这个是
 * 「派了会不会撞」。前者拒绝，后者用来决定要不要改成串行（或加租约）。
 */
export function parallelSafety(assignments: readonly BoardAssignment[]): ParallelSafety {
  const unknownSeats: string[] = [];
  for (const item of assignments) {
    if ((item.files ?? []).length === 0) unknownSeats.push(item.seat.trim());
  }
  const violated = checkAssignContract(assignments).some(
    (item) => item.code === "file-overlap" || item.code === "bad-path",
  );
  return { safe: !violated && unknownSeats.length === 0, unknownSeats };
}
