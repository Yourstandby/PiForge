#!/usr/bin/env node
/**
 * 把外部的 pi-rust 编成 resources/rpi/rpi.exe，随安装包一起走。
 *
 * 与 rust-core / rust-bridge 的区别：那两个是本仓库里的 crate，源码在版本库里；
 * rpi 本体来自独立仓库（pi-rust，crates/rpi-cli），**不进本仓库**。所以源码目录
 * 靠「环境变量 > 约定路径 > 兄弟目录扫描」找，找不到就只警告不中断：
 * rpi 是可选底座，没有它 pi 照样跑。
 *
 * 探测顺序（`PI_RPI_SOURCE` 永远最高优先）：
 *   1. `$PI_RPI_SOURCE`；
 *   2. `<repo>/../pi-rust`（默认约定）；
 *   3. 兄弟目录扫描：`<repo>` 的同级目录，以及这些同级目录各自的一层子目录，
 *      任何含 `crates/rpi-cli/Cargo.toml` 的目录都算。
 *
 * 第 3 条是踩坑加上的：本机镜像/解包后的源码落在 `../pi-rust-mirror/pi-rust-main`，
 * 只认约定路径时每次打包都打印「找不到源码 → 本次不含 rpi」，而 `build/rpi/rpi.exe`
 * 还是上一版留下的旧文件被顺手打进包 —— 警告和实际产物对不上，版本口径也就失控了。
 *
 * 缺 cargo / 缺源码都只警告不中断。但源码在、编不过，那是真问题，要红。
 *
 * 版本口径：agent-host/runtimes/rpi-protocol.ts 里的 RPI_PI_BASELINE（1.2.0）
 * 与 rpi 0.36.0 实测对齐。换了 rpi 版本先跑 npm run verify:rpi 再发版。
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

const SOURCE_ENV = "PI_RPI_SOURCE";
const outDir = join("build", "rpi");
const manifestRel = join("crates", "rpi-cli", "Cargo.toml");

/** 扫描兄弟目录时跳过的目录名：这些要么巨大、要么根本不可能有 Rust workspace。 */
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", ".next-static", "target", "release", "dist", "out"]);

function hasManifest(dir) {
  return existsSync(join(dir, manifestRel));
}

function listDirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith("."))
      .map((entry) => join(dir, entry.name))
      .sort();
  } catch {
    return [];
  }
}

/**
 * 找 pi-rust 源码目录。
 *
 * @returns {{ dir: string | null, tried: string[] }} `tried` 用于警告里列出探过的路径，
 *   免得用户只能靠猜。
 */
function findSource() {
  const fromEnv = process.env[SOURCE_ENV]?.trim();
  if (fromEnv) {
    const dir = resolve(fromEnv);
    return { dir: hasManifest(dir) ? dir : null, tried: [`${SOURCE_ENV}=${dir}`] };
  }

  const parent = resolve("..");
  const tried = [];
  const probe = (dir) => {
    tried.push(dir);
    return hasManifest(dir) ? dir : null;
  };

  // 1. 约定路径：兄弟目录 `pi-rust`。
  const conventional = probe(join(parent, "pi-rust"));
  if (conventional) return { dir: conventional, tried };

  // 2. 兄弟目录及其下一层：镜像 / 解包布局（`pi-rust-mirror/pi-rust-main`）。
  for (const sibling of listDirs(parent)) {
    const direct = probe(sibling);
    if (direct) return { dir: direct, tried };
    for (const nested of listDirs(sibling)) {
      const found = probe(nested);
      if (found) return { dir: found, tried };
    }
  }
  return { dir: null, tried };
}

/**
 * extraResources 的 `from: build/rpi` 是硬指向：目录不存在 electron-builder 会
 * 报 "file source doesn't exist" 整包红掉。所以跳过分支也要把空目录留出来。
 */
const ensureOutDir = () => mkdirSync(outDir, { recursive: true });

const { dir: source, tried } = findSource();

if (!source) {
  ensureOutDir();
  // 上一版留下的 exe 不会因为这次跳过而消失，它照样会被 electron-builder 打包 ——
  // 警告里必须说清楚，否则「本次打包不含 rpi」是假话。
  const stale = ["rpi.exe", "rpi"].map((name) => join(outDir, name)).find((path) => existsSync(path));
  const where = tried.length > 3 ? [...tried.slice(0, 3), `…（共 ${tried.length} 处）`] : tried;
  console.warn(
    `[rpi] 找不到 pi-rust 源码（缺 ${manifestRel}），探过：\n` +
      where.map((path) => `      - ${path}`).join("\n") +
      `\n      设置 ${SOURCE_ENV}=<pi-rust 目录> 后重试；` +
      (stale
        ? `本次打包会复用已有 ${stale}（${statSync(stale).mtime.toISOString()}，版本未知）。`
        : "本次打包不含 rpi 底座。"),
  );
  process.exit(0);
}

const manifest = join(source, manifestRel);

const probe = spawnSync("cargo", ["--version"], { encoding: "utf8", shell: process.platform === "win32" });
if (probe.error || probe.status !== 0) {
  ensureOutDir();
  console.warn("[rpi] 未找到 cargo，跳过 rpi 编译（安装包不含 rpi 底座，设置页该项置灰）");
  process.exit(0);
}

/** 根 Cargo.toml 是 TOML：只捞 [workspace.package] 段里的 version，不为读一个号去引 toml 依赖。 */
function readWorkspaceVersion(manifestPath) {
  const text = readFileSync(manifestPath, "utf-8");
  const section = text.split(/^\[workspace\.package\]$/m)[1]?.split(/^\[/m)[0] ?? "";
  return /^version\s*=\s*"([^"]+)"/m.exec(section)?.[1] ?? "unknown";
}

const version = readWorkspaceVersion(join(source, "Cargo.toml"));

// 显式 --target-dir：本机 CARGO_TARGET_DIR 可能被全局指到别处，不钉死就会
// "编译成功但打包拿到空目录"。
const targetDir = join(source, "target");
const build = spawnSync(
  "cargo",
  ["build", "--release", "-p", "rpi-cli", "--target-dir", targetDir, "--manifest-path", manifest],
  { stdio: "inherit", shell: process.platform === "win32" },
);
if (build.status !== 0) {
  console.error("[rpi] 编译失败 —— 上游代码或工具链问题，本次打包应视为失败");
  process.exit(build.status ?? 1);
}

const candidate = ["rpi.exe", "rpi"].map((name) => join(targetDir, "release", name)).find((path) => existsSync(path));
if (!candidate) {
  console.error(`[rpi] 编译过了但没找到产物 in ${join(targetDir, "release")}`);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
const dest = join(outDir, candidate.endsWith(".exe") ? "rpi.exe" : "rpi");
copyFileSync(candidate, dest);
console.log(`[rpi] rpi ${version} → ${dest}（源码 ${source}）`);
