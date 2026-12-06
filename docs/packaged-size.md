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
3. **可选 GPU 裁剪**：`PIFORGE_SLIM_GPU=1 npm run pack`（`scripts/after-pack-slim.mjs`）去掉 `dxcompiler.dll` + `dxil.dll`（约 27 MB），代价是 WebGPU/DirectML 不可用；`d3dcompiler_47.dll` **特意保留**（ANGLE 的 D3D11 着色器编译要用）。默认**不删**——打包产物要和开发一致。
   PowerShell：`$env:PIFORGE_SLIM_GPU=1; npm run pack`；bash：`PIFORGE_SLIM_GPU=1 npm run pack`。

## 实测效果（在**副本**上验证，不动正在运行的安装目录）

做法：把 `release/win-unpacked` 整份拷到 `D:/Pi/tools/pack-check`，在副本上跑
`prune-standalone-modules.mjs`，再跑 `smoke-packaged-layout.mjs --exe <副本>` 并启动 Host。

| 配置 | unpacked | 相对基线 |
| --- | --- | --- |
| 基线 | 460 MB | — |
| 白名单裁剪（默认，已接进 pack/dist） | **354–357 MB**（实测，含 Rust 侧件与边件） | −23% |
| 再加 `PIFORGE_SLIM_GPU=1` | ≈ 330 MB（−27 MB 的 D3D12/DirectML 编译链） | −28% |

### 完整打包实测（输出目录指向 D:/Pi/tools/pack-out）

| 产物 | 体积 |
| --- | --- |
| `win-unpacked` | **357 MB** |
| `PiForge-0.12.5-win-x64.zip` | **140.5 MB** |
| **`PiForge-Setup-0.12.5.exe`（NSIS 安装包）** | **101.4 MB** |

基线没留安装包产物，按 357→140.5 MB（39%）的压缩比估算：未裁剪时约 165 MB，
即这次裁掉的是安装包体积的约 **39%**；要精确基线得再完整构建一次未裁剪版本。

验证结果：`smoke-packaged-layout: PASS`（app.asar 67 个文件 SHA256 全过、静态直出资源齐全、
`quickjs-wasi/quickjs.wasm` 在、`next` 已缺席）；副本里的 Host 能启动到 listen，
说明裁剪没有砍到运行期需要的东西。

> 文件数从 68 变 67：`build/icon.png` 不再进 Windows/macOS 的 asar（构建机的端点加密会在
> asar crawl/读取之间把它原地加密，见 `electron-builder.yml` 的 `files` 注释）。

`@earendil-works/pi-tui/native` 里其它平台的 prebuild 只有 260 KB，不值得为它写平台分支。

NSIS 安装包按 `compression: maximum` 通常再压一半左右；安装包自身的数字要以
完整 `npm run dist` 的产物为准（本表只量到 unpacked）。

## 未做（需要单独决策）

- `LICENSES.chromium.html` 20 MB：合规要求随包，未压缩未裁剪。
- `icudtl.dat` 11 MB / `vk_swiftshader` 5.5 MB / `vulkan-1` 0.9 MB / `ffmpeg` 3 MB：都是运行时兜底路径，删了会掉功能。
- 换壳 WebView2/Tauri：唯一能到 1/3 的路，工程量为重写 Electron 主进程。
