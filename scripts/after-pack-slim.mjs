#!/usr/bin/env node
/**
 * electron-builder afterPack 钩子：可选的体积裁剪。
 *
 * 默认**什么都不删** —— 打包出来的东西要和开发时跑的一致，不能因为某次构建
 * 忘了设环境变量就少了能力。只有显式开关才动：
 *
 *   PIFORGE_SLIM_GPU=1   删 dxcompiler.dll / dxil.dll（约 27 MB）。WebGPU / DirectML
 *                        相关路径会失效；普通渲染不受影响。d3dcompiler_47.dll 特意保留
 *                        （ANGLE 的 D3D11 着色器编译要用它）。
 *
 * LICENSES.chromium.html（20 MB）**不删**：它是 Electron/Chromium 的许可证正文，
 * 删掉是合规问题，不是体积问题。要省这 20 MB 得先决定"压缩后随包 + 文档说明"
 * 这类方案，不该由构建脚本偷偷决定。
 */
import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * 只在显式开启时删除的 DLL：D3D12 / DirectML 的着色器编译链。
 *
 * **不动 d3dcompiler_47.dll**：那是 ANGLE 走 D3D11 时编译着色器要用的，删了
 * 可能在没预编译着色器的机器上直接渲染失败 —— 为 4.6 MB 冒这个险不值。
 */
const SLIM_GPU_FILES = ["dxcompiler.dll", "dxil.dll"];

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
