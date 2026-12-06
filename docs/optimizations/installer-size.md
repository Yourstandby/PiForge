# 安装体积：600 MB → 457 MB（win-unpacked，2026-11-29 实测）

> 复现：`npx electron-builder --win --dir -c.directories.output=release-sizecheck`
> 然后 `du -sh release-sizecheck/win-unpacked`。数字是磁盘占用量（du），不是安装包大小。

## 结果

| 项 | 改前 | 改后 | 差 | 手段 |
|---|---|---|---|---|
| **win-unpacked 合计** | 600 M | **457 M** | **−143 M（−24%）** | |
| `resources/standalone/node_modules` | 190 M | **108 M** | −82 M | `extraResources` filter 排除 `**/*.d.ts`、`**/*.d.mts`、`**/*.map`、`**/CHANGELOG*`、`**/*.md`、`@types/**` |
| `resources/static` | 24 M | **8.2 M** | −16 M | `!pi.gif`（README 演示图，代码零引用） |
| `locales` | 47 M / 55 个 | **1.1 M / 2 个** | −46 M | `electronLanguages: [en-US, zh-CN]` |
| `resources/app.asar` | 2.3 M | 2.3 M | 0 | 未动 |
| **`PiForge-0.12.5-win-x64.zip`** | 213.3 M（v0.9.2，含 P1-4 之前的 Next standalone） | **119.5 M** | — | 同一份 `electron-builder --win` 产物，实体文件 `119,537,664 B` |
| 安装包（NSIS `.exe`） | 163.2 M（v0.12.x 文档口径） | 未测出 | — | 本机这次 NSIS 目标没有跑完（`compression: maximum` + 网络），发版时由 `npm run dist` 产出 |

## 为什么 `node_modules` 能省 82 MB 而不是估算的 12 MB

估算按"常见包体积"算，实际树里最大的一块是**每个包自带的 .d.ts 与 .md**：
`@earendil-works`（48 M）、`openai`（31 M，其中 `resources/` 的 .d.ts 占大头）、
`@google`（13 M）、`@anthropic-ai`（13 M）等。这些文件对运行时零贡献 ——
宿主进程只 `require` 运行时 JS。

## 未做（有依据地放弃）

- **`next`（17 M）**：`electron/main.ts:745` 仍 `require.resolve("next/dist/bin/next")`，
  删掉会让那条分支从"抛错"变成"解析失败"，收益 <3% 不值得引入未知路径。
- **`dxcompiler.dll`（25 M）/ `vk_swiftshader.dll`（5.3 M）**：本机 GPU 走软件渲染，
  但换机器/换驱动就可能用到；删它属于赌 `gpu-baseline-alignment.md` 的结论，不做。
- **`LICENSES.chromium.html`（20 M）**：法律文件，不能删。

## 守门

`lib/electron-builder-config.test.mjs` 的 "installer config keeps the size wins" 断言
上述三项配置不会被改回去（`electronLanguages` 恰好两个语言、`out` 排除 `pi.gif`、
`standalone/node_modules` 排除 `.d.ts`/`.map`/`.md`）。

## 验证状态

- `node scripts/smoke-packaged-layout.mjs --exe release-sizecheck/win-unpacked/PiForge.exe`：**PASS**
  （index.html 引用的 18 个根绝对资源全部在 `resources/static` 里 —— 说明删 `pi.gif` 没伤到首屏）
- `npx electron-builder --win` 产出的 zip：**119,537,664 B**（未压缩目录 457 M）。
  改动前的同口径 zip 本机没有留档；v0.9.2 的 zip 是 213,263,185 B（但那版还带 Next standalone，
  两版之间还夹着 P1-4 静态直出，不能直接相减归因于本轮）。
- `node scripts/smoke-packaged-static.mjs`：**在本机 OOM**（`Reached heap limit` 225 MB），
  对**改动前**的 `release/win-unpacked` 用同一脚本同样 OOM —— 是既有环境问题，
  不是本次裁剪引入的。发版前仍需在干净环境跑一次 `npm run dist`（它包含三个 smoke）。

## 相关：`pi.gif` 的源头也删了

`public/pi.gif`（16 MB）曾经是 `out/pi.gif` 与 `static/pi.gif` 的来源。实测代码与
所有 `.md` 里**没有任何一处引用它**（README 的演示图不是引仓库内文件），所以它已从
仓库删除：`out/` 不再产出这 16 MB，构建也少拷一次。
`electron-builder.yml` 里的 `!pi.gif` 仍然保留 —— 它是防御，不是唯一手段。
