# 安装包体积：现状、上限与已做的裁剪

## 现状（Electron 43 / win-unpacked，2026-12）

基线 **460 MB**（`release/win-unpacked`）。构成：

| 项 | 体积 | 说明 |
| --- | --- | --- |
| `PiForge.exe` | 239 MB | 原版 Electron 43 的 `electron.exe`（dev 依赖里同样是 239 MB） |
| `dxcompiler.dll` + `dxil.dll` + `d3dcompiler_47.dll` | 32 MB | D3D/DirectML 编译库，WebGPU/DirectML 路径才用 |
| `LICENSES.chromium.html` | 20 MB | Chromium 许可证正文（合规必须随包） |
| `icudtl.dat` / `resources.pak` / `libGLESv2` / `vk_swiftshader` / `vulkan-1` / `ffmpeg` / locales | ~38 MB | 运行时本体；locales 已裁到 zh-CN + en-US |
| `resources/standalone/node_modules` | 109 MB | **已裁到约 3 MB**（见下） |
| `agent-host/host.mjs` + 自有代码 + wasm | 36 MB | esbuild 单文件 bundle |

## 关键结论：1/3 不可达

Electron 本体（exe 239 MB + 运行时 DLL/数据 ~60 MB）就已经 ≈ 300 MB，**任何裁剪都进不了 153 MB**。要真的到 1/3，只能换壳（WebView2/Tauri），那是重写 `electron/main.ts` 的量级，不是瘦身。

## 已做的裁剪

1. **standalone/node_modules 白名单化**（`scripts/prune-standalone-modules.mjs`，接在 `pack`/`dist` 里）：109 MB → 约 3 MB。
   - 保留：`quickjs-wasi/quickjs.wasm`（codemode 沙箱）、`@earendil-works/pi-tui/native`（终端渲染）、`sharp` / `@img/sharp-win32-x64`（图片缩放）。
   - 依据：`host.mjs` 是 `packages:"bundle"` 产物，纯 JS 依赖全部内联；只有"按路径读文件"的依赖必须留在磁盘上。
   - ⚠️ 曾经试过整棵删除：结果 Host 起得来、RPC 全通，一跑 codemode 就 `Cannot find module 'quickjs-wasi/quickjs.wasm'`。`smoke-packaged-layout.mjs` 现在断言这三项必须存在，并反向断言 `next` 必须缺席。
2. **locales 裁剪**：`electronLanguages: [en-US, zh-CN]`（55 个语言包 → 2 个）。
3. **可选 GPU 裁剪**：`PIFORGE_SLIM_GPU=1 npm run pack`（`scripts/after-pack-slim.mjs`）去掉上面那 32 MB，代价是 WebGPU/DirectML 不可用。默认**不删**——打包产物要和开发一致。

## 预期效果

| 配置 | unpacked | 相对基线 |
| --- | --- | --- |
| 现状 | 460 MB | — |
| 白名单裁剪（默认） | ≈ 354 MB | −23% |
| 再加 `PIFORGE_SLIM_GPU=1` | ≈ 322 MB | −30% |

NSIS 安装包按 `compression: maximum` 约再压一半左右；具体数字以 `npm run pack` 后的产物为准。

## 未做（需要单独决策）

- `LICENSES.chromium.html` 20 MB：合规要求随包，未压缩未裁剪。
- `icudtl.dat` 11 MB / `vk_swiftshader` 5.5 MB / `vulkan-1` 0.9 MB / `ffmpeg` 3 MB：都是运行时兜底路径，删了会掉功能。
- 换壳 WebView2/Tauri：唯一能到 1/3 的路，工程量为重写 Electron 主进程。
