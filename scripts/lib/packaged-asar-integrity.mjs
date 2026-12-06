/**
 * `resources/app.asar` 内容完整性（不需要 GUI，也不需要 Electron）。
 *
 * 为什么要有：asar 头里给每个文件记了 SHA256（`integrity.hash`）。只要归档在
 * **创建之后被改写/覆盖**（打包被打断、两个 electron-builder 同时写同一个
 * `release/win-unpacked`、磁盘层写坏），就会出现一种很阴的坏包：
 *
 *   - 文件长度全对、`asar list` 也能列出来；
 *   - 但内容整体错位（实测偏移量集体后移 22204 字节）；
 *   - Electron 读到的是垃圾 `package.json`，于是**在 main.js 跑第一行之前就退出**：
 *     双击没反应 / 闪退、`logs/main.log` 一个字都不写、Windows 事件日志也干净。
 *
 * 2026-12-01 就是这样丢了一个包：`release/win-unpacked` 里 68 个文件有 66 个
 * 哈希对不上，`smoke-packaged-layout` 只查目录布局所以全绿，用户拿到手是"打不开"。
 * 这个模块把那一步补上：布局对 + 内容对，才算包是好的。
 *
 * 复用点：`scripts/smoke-packaged-layout.mjs`（pack/dist 末尾，秒级）。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/** asar 归档文件名（electron-builder `asar: true` 的产物）。 */
export const APP_ASAR_FILENAME = "app.asar";

/**
 * 归档里的品牌图标必须是**真图像**，不能是端点加密后的密文。
 *
 * 本机端点保护会在写盘若干秒后把大 `.png` 原地加密（加 `%TSD-Header-###%` 头），
 * 这种文件如果整块进了归档，哈希是自洽的（写头的时候读到的已经是密文），
 * 长度校验也全过，但运行时 `nativeImage` 解不出来 —— 窗口图标静默变默认。
 * 所以这里额外看魔数。
 */
const IMAGE_MAGIC = {
  "build/icon.png": [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  "build/icon.ico": [Buffer.from([0x00, 0x00, 0x01, 0x00])],
  "build/icon.icns": [Buffer.from("icns", "latin1")],
};

function looksLikeImage(file, content) {
  const magics = IMAGE_MAGIC[file];
  if (!magics) return true;
  return magics.some((magic) => content.length >= magic.length && content.subarray(0, magic.length).equals(magic));
}

/** 目标平台之间只有这一处分叉：macOS 在 `Contents/Resources`，见 smoke-target.mjs。 */
export function appAsarPathFor(resourcesDir) {
  return path.join(resourcesDir, APP_ASAR_FILENAME);
}

/** 读 libuv/pickle 的 uint32。 */
function readUInt32(buffer, offset) {
  return buffer.readUInt32LE(offset);
}

/**
 * 解析 asar 头（pickle 格式，`@electron/asar` 的 disk.js 同款布局）。
 *
 *   [0..4)    uint32 = 4（pickle 头的固定值）
 *   [4..8)    uint32 = N（header pickle 的字节数）
 *   [8..8+N)  [uint32 payloadSize][uint32 jsonLen][json][padding]
 *   数据区    从 8 + N 开始，条目里的 `offset` 都相对它
 *
 * @returns {{ header: { files?: Record<string, unknown> }, dataStart: number, dataEnd: number }}
 */
export function parseAsarHeader(buffer) {
  if (buffer.length < 16) throw new Error("asar 太小，连头都不完整");
  const headerSize = readUInt32(buffer, 4);
  if (headerSize <= 0 || 8 + headerSize > buffer.length) {
    throw new Error(`asar 头长度越界（headerSize=${headerSize}，文件 ${buffer.length} 字节）`);
  }
  const jsonLen = readUInt32(buffer, 12);
  if (jsonLen <= 0 || 16 + jsonLen > 8 + headerSize) {
    throw new Error(`asar 头 JSON 长度越界（jsonLen=${jsonLen}，headerSize=${headerSize}）`);
  }
  const json = buffer.slice(16, 16 + jsonLen).toString("utf8");
  let header;
  try {
    header = JSON.parse(json);
  } catch (error) {
    throw new Error(`asar 头不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  return { header, dataStart: 8 + headerSize, dataEnd: buffer.length };
}

/** 把归档头递归摊平成 `[相对路径, 条目]`。 */
function flattenEntries(node, prefix = "") {
  const out = [];
  for (const [name, entry] of Object.entries(node.files ?? {})) {
    const file = prefix ? `${prefix}/${name}` : name;
    if (entry && typeof entry === "object" && "files" in entry) out.push(...flattenEntries(entry, file));
    else out.push([file, entry]);
  }
  return out;
}

/** 条目里的 offset 既有数字也有字符串（`@electron/asar` 3.x 写字符串）。 */
function entryNumber(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return Number.NaN;
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/**
 * 校验一个 asar：结构（偏移量在数据区内）+ 每个文件的 SHA256。
 *
 * 哈希对不上 = 归档被改写过。这里**不修**、只报警：坏包唯一可靠的处理是重打。
 *
 * @param {string} asarPath `resources/app.asar`
 * @returns {{
 *   ok: boolean,
 *   problems: string[],
 *   details: {
 *     asarPath: string,
 *     files: number,
 *     verified: number,
 *     skipped: string[],
 *     mismatched: string[],
 *     outOfBounds: string[],
 *     notImages: string[],
 *     unexpected: string[],
 *     packageJson: "ok" | "missing" | "broken",
 *     mainEntry: string | null,
 *   },
 * }}
 */
export function checkPackagedAsarIntegrity(asarPath) {
  const details = {
    asarPath,
    files: 0,
    verified: 0,
    skipped: [],
    mismatched: [],
    outOfBounds: [],
    notImages: [],
    unexpected: [],
    packageJson: "missing",
    mainEntry: null,
  };
  const problems = [];

  if (!existsSync(asarPath)) {
    problems.push(`缺少 app.asar：${asarPath}（electron-builder 的 asar 产物没进包）`);
    return { ok: false, problems, details };
  }

  let buffer;
  try {
    if (statSync(asarPath).size === 0) {
      problems.push(`app.asar 是 0 字节：${asarPath}（打包中途被打断）`);
      return { ok: false, problems, details };
    }
    buffer = readFileSync(asarPath);
  } catch (error) {
    problems.push(`读不了 app.asar：${asarPath}（${error instanceof Error ? error.message : String(error)}）`);
    return { ok: false, problems, details };
  }

  let header;
  let dataStart;
  let dataEnd;
  try {
    ({ header, dataStart, dataEnd } = parseAsarHeader(buffer));
  } catch (error) {
    problems.push(`app.asar 头解析失败：${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, problems, details };
  }

  const entries = flattenEntries(header);
  const byPath = new Map(entries);
  details.files = entries.length;
  if (entries.length === 0) {
    problems.push(`app.asar 里一个文件都没有：${asarPath}（打包中途被打断）`);
    return { ok: false, problems, details };
  }

  const contents = new Map();
  for (const [file, entry] of entries) {
    const offset = entryNumber(entry?.offset);
    const size = entryNumber(entry?.size);
    if (!Number.isFinite(offset) || !Number.isFinite(size) || offset < 0 || size < 0) {
      details.outOfBounds.push(file);
      continue;
    }
    if (dataStart + offset + size > dataEnd) {
      details.outOfBounds.push(file);
      continue;
    }
    const content = buffer.subarray(dataStart + offset, dataStart + offset + size);
    contents.set(file, content);

    const expected = entry?.integrity?.hash;
    if (typeof expected !== "string" || expected === "") {
      // 老 archiver 不写 integrity：只能查结构，查不了内容。
      details.skipped.push(file);
      continue;
    }
    if (sha256(content) === expected) details.verified += 1;
    else details.mismatched.push(file);
  }

  // package.json 是 Electron 的启动入口清单：它坏了就是"双击没反应"。
  // 这一条不依赖 integrity，老归档也能查出来。
  const pkg = contents.get("package.json");
  if (!pkg) {
    details.packageJson = "missing";
    problems.push("app.asar 里没有 package.json：Electron 无从知道 main 入口");
  } else {
    try {
      const parsed = JSON.parse(pkg.toString("utf8"));
      const main = typeof parsed?.main === "string" ? parsed.main : null;
      details.mainEntry = main;
      if (!main) {
        details.packageJson = "broken";
        problems.push("app.asar 的 package.json 没有 main 字段：Electron 不会加载主进程");
      } else if (!byPath.has(main.replace(/^[./]+/, ""))) {
        details.packageJson = "broken";
        problems.push(`app.asar 的 main 指向 ${main}，但归档里没有这个文件`);
      } else {
        details.packageJson = "ok";
      }
    } catch {
      details.packageJson = "broken";
      const head = pkg.subarray(0, 40).toString("utf8").replace(/s+/g, " ");
      problems.push(`app.asar 的 package.json 不是合法 JSON（开头是 "${head}…"）：Electron 会在 main.js 之前退出`);
    }
  }

  // 归档里只应该有 package.json + 图标 + 编译后的 electron/。
  // 快照校验：electron-builder 的平台 `files` 只写否定项时会 prepend `**/*`，
  // 整个仓库（.next / tmp / node_modules …）都被塞进 asar（实测 2.4 GB）。
  // 那一步长度/哈希都自洽，只有“哪些路径进去了”能看出来。
  for (const [file] of entries) {
    if (file === "package.json" || file.startsWith("build/") || file.startsWith("electron/")) continue;
    details.unexpected.push(file);
  }
  if (details.unexpected.length > 0) {
    problems.push(
      `app.asar 里混进了不该进包的路径（例如 ${details.unexpected[0]}，共 ${details.unexpected.length} 个）` +
        "：检查 electron-builder.yml 的 files / 平台 files（只有否定项会 prepend **/*）",
    );
  }

  if (details.outOfBounds.length > 0) {
    problems.push(
      `app.asar 有 ${details.outOfBounds.length} 个条目的偏移量越出数据区（例如 ${details.outOfBounds[0]}）` +
        "：归档头和内容对不上",
    );
  }
  if (details.mismatched.length > 0) {
    const checked = details.mismatched.length + details.verified;
    problems.push(
      `app.asar 有 ${details.mismatched.length}/${checked} 个文件的 SHA256 与归档头不一致（例如 ${details.mismatched[0]}）` +
        "：内容被改写过，表现为双击没反应/闪退且不写 logs/main.log",
    );
  }
  // 图标是唯一"哈希自洽也不等于可用"的条目：端点加密后的密文长度稳定，
  // 但 nativeImage 解不出来（窗口图标静默回落默认图标）。
  for (const [file, content] of contents) {
    if (looksLikeImage(file, content)) continue;
    details.notImages.push(file);
    problems.push(
      `app.asar 的 ${file} 不是有效图像（开头是 "${content.subarray(0, 16).toString("latin1").replace(/[\x00-\x1f\x7f-\uffff]/g, ".")}"）` +
        "：多半是端点加密把它改成了密文，重跑 npm run icons 后重打；Windows/macOS 的 asar 不该带 build/icon.png",
    );
  }

  return { ok: problems.length === 0, problems, details };
}
