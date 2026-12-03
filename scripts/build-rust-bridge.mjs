#!/usr/bin/env node
/**
 * 编译 Rust 边件（rust-bridge），产物随安装包进 resources/runtime-bridge。
 *
 * 为什么**缺 cargo 时不算失败**：
 *   边件只是 rpi 底座的增强路径（背压、帧上限、事件落盘）。没有它，rpi 仍然能
 *   直连跑起来；而 pi 底座完全不受影响。为了一个可选组件让整条打包链在没装
 *   Rust 的机器上红掉，代价远大于收益 —— 所以这里只警告，不中断。
 *
 * 但**编译失败要红**：那是我们自己的代码坏了，不能悄悄出一个没有边件的包。
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

const manifest = join("rust-bridge", "Cargo.toml");
const releaseDir = join("rust-bridge", "target", "release");
const binaries = ["runtime-bridge.exe", "runtime-bridge"];

const probe = spawnSync("cargo", ["--version"], { encoding: "utf8", shell: process.platform === "win32" });
if (probe.error || probe.status !== 0) {
  console.warn("[rust-bridge] 未找到 cargo，跳过边件编译（rpi 底座仍可直连，安装包不含 runtime-bridge）");
  process.exit(0);
}

/**
 * 显式 --target-dir：本机的 CARGO_TARGET_DIR 可能被全局改到别处（实测就指到了
 * AppData 下），而 extraResources 是按 rust-bridge/target/release 取的 —— 不钉死
 * 路径的后果是"编译成功了，但打包拿到空目录"。
 */
const build = spawnSync(
  "cargo",
  ["build", "--release", "--offline", "--target-dir", "rust-bridge/target", "--manifest-path", manifest],
  { stdio: "inherit", shell: process.platform === "win32" },
);
if (build.status !== 0) {
  console.error("[rust-bridge] 编译失败 —— 这是代码问题，不是环境问题");
  process.exit(build.status ?? 1);
}

const built = binaries.map((name) => join(releaseDir, name)).find((path) => existsSync(path));
if (!built) {
  console.error(`[rust-bridge] 编译过了但没找到产物：${binaries.join(" / ")} in ${releaseDir}`);
  process.exit(1);
}
console.log(`[rust-bridge] 产物就绪：${built}`);
