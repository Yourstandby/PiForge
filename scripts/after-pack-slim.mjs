#!/usr/bin/env node
/**
 * electron-builder afterPack 钩子：可选的体积裁剪。
 *
 * 默认**什么都不删** —— 打包出来的东西要和开发时跑的一致，不能因为某次构建
 * 忘了设环境变量就少了能力。只有显式开关才动：
 *
 *   PIFORGE_SLIM_GPU=1   删 dxcompiler.dll / dxil.dll / d3dcompiler_47.dll（约 32 MB）。
 *                        WebGPU / DirectML 相关路径会失效；普通渲禁用不到。
 *
 * LICENSES.chromium.html（20 MB）**不删**：它是 Electron/Chromium 的许可证正文，
 * 删掉是合规问题，不是体积问题。要省这 20 MB 得先决定"压缩后随包 + 文档说明"
 * 这类方案，不该由构建脚本偷偷决定。
 */
import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

/** 只在显式开启时删除的 GPU 编译相关 DLL。 */
const SLIM_GPU_FILES = ["dxcompiler.dll", "dxil.dll", "d3dcompiler_47.dll"];

function fileSize(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

export default async function afterPack(context) {
  if (process.env.PIFORGE_SLIM_GPU !== "1") return;
  const outDir = context.appOutDir;
  let saved = 0;
  for (const name of SLIM_GPU_FILES) {
    const path = join(outDir, name);
    if (!existsSync(path)) continue;
    saved += fileSize(path);
    rmSync(path, { force: true });
  }
  if (saved > 0) {
    console.log(`[slim] 已移除 GPU 编译库 ${SLIM_GPU_FILES.join(", ")}（节省 ${Math.round(saved / 1024 / 1024)} MB）`);
  }
}
