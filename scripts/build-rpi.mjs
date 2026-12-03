#!/usr/bin/env node
/**
 * 把外部的 pi-rust 编成 resources/rpi/rpi.exe，随安装包一起走。
 *
 * 与 rust-core / rust-bridge 的区别：那两个是本仓库里的 crate，源码在版本库里；
 * rpi 本体来自独立仓库（pi-rust，crates/rpi-cli），**不进本仓库**。所以这里靠
 * 环境变量指源码目录，默认按兄弟目录 ../pi-rust 找。
 *
 * 缺 cargo / 缺源码都只警告不中断：rpi 是可选底座，没有它 pi 照样跑；为了一个
 * 可选组件让整条打包链红掉不值得。但源码在、编不过，那是真问题，要红。
 *
 * 版本口径：agent-host/runtimes/rpi-protocol.ts 里的 RPI_PI_BASELINE（1.2.0）
 * 与 rpi 0.36.0 实测对齐。换了 rpi 版本先跑 npm run verify:rpi 再发版。
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

const source = resolve(process.env.PI_RPI_SOURCE?.trim() || join("..", "pi-rust"));
const outDir = join("build", "rpi");
const manifest = join(source, "crates", "rpi-cli", "Cargo.toml");

/**
 * extraResources 的 `from: build/rpi` 是硬指向：目录不存在 electron-builder 会
 * 报 "file source doesn't exist" 整包红掉。所以跳过分支也要把空目录留出来。
 */
const ensureOutDir = () => mkdirSync(outDir, { recursive: true });

if (!existsSync(manifest)) {
  ensureOutDir();
  console.warn(
    `[rpi] 找不到 pi-rust 源码：${manifest}\n` +
      "      设置 PI_RPI_SOURCE=<pi-rust 目录> 后重试；本次打包不含 rpi 底座。",
  );
  process.exit(0);
}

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
console.log(`[rpi] rpi ${version} → ${dest}`);
