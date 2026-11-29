# 文件树第一次展开：2365 ms → 11 ms

> 测量方式：`electron-builder --win --dir` 出包 → 带 `--remote-debugging-port` 启动 →
> CDP 连 renderer，在页面里直接 `fetch('/api/files/<path>?type=list')` 计时。
> 复现需要的脚本在 `tmp/`（不入库），命令见本文末尾。

## 1. 现象与实测

用户点开侧边栏第一个文件夹（`agent-host`、`app`、`bench`、`bin` 任意一个），
第一次要等 2–3 秒；之后所有目录都是几毫秒。

| 请求 | 改动前 | 第一轮 | 最终 |
|---|---|---|---|
| `/api/health`（对照） | 2 ms | 3 ms | 9 ms |
| `/api/files/…/bin`（146 B，1 个文件） | **2365 ms** | 164 ms | **11 ms** |
| `/api/files/…/bin`（第二次） | 2 ms | 5 ms | 10 ms |
| `/api/files/…/agent-host`（183 项） | 2365 ms（同一次冷启动） | 16 ms | 11 ms |
| `/api/files/…/node_modules`（984 项） | — | 63 ms | 16 ms |
| `/api/files/…/.fast`（几千个编译产物） | — | 632 ms | 17 ms |

两个反直觉的事实，先用它们排除掉错误方向：

- `/api/health` 首次只要 2 ms → **不是**"第一个 API 请求都要付的冷启动"。
- `bin` 只有 146 字节却也烧 2365 ms，而 984 项的 `node_modules` 只要 63 ms →
  **与目录条目数无关**，也和 `stat` 次数无关（183 项逐条 stat 实测 5.8 ms）。

## 2. 真正的 2365 ms

`/api/files` 是懒加载路由（`agent-host/api-routes.generated.ts` 里
`load: () => import(...)`），首次调用要 import 整条依赖链。逐模块冷启动计时
（每个模块一个独立 node 进程）：

```
import  1285 ms  agent-host/allowed-roots.js   ← 当时它顶层 import sdk-adapter
import  5108 ms  agent-host/sdk-adapter.js     （单独冷启动，本机实测）
import    84 ms  lib/host-files.js
import     3 ms  app/api/files/[...path]/route.js
```

`sdk-adapter.ts` 顶层 `export * from "@earendil-works/pi-coding-agent"` —— 第一次
被 import 就要把整个 Pi SDK 装进内存。而 `allowed-roots` 只需要「各会话的 cwd」，
为此拉进整个 SDK 是纯浪费。**改完后 `allowed-roots.js` 冷启动 1285 ms → 14 ms。**

## 3. 改动

1. **切断顶层 SDK 依赖**：`allowed-roots.ts` 改 `SessionManager.listAll()` 为
   `listSessionCwds()`（新增 `agent-host/session-cwds.ts` 直接读 session header），
   `getAgentDir` 移到新增的 `agent-host/agent-dir.ts`（无 SDK 依赖）。
2. **host 预热**：`server.ts` 在 client connected 之后 import `allowed-roots` +
   `lib/host-files`，并算一次 `getAllowedRoots()`（要扫会话目录，先算热）。
3. **前端缓存 + 预取 + 骨架**：`components/FileExplorer.tsx`
   - `dirCache`（5 s TTL）：展开/收起/再展开不再发请求；
   - 首屏渲染后 `requestIdleCallback` 串行预取一级子目录（热请求 5–20 ms）；
   - 展开但数据未到时渲染 `…` 占位行，不再是空区域。
4. **`next.config.ts` 排除 `tmp/**`**：tracing 会扫到 `tmp/` 里的 CDP profile
   `LOCK`，直接让 `next build` 挂掉（`TurbopackInternalError: Failed to write app
   endpoint /page`）。临时目录不该被 tracing 扫描。

## 4. 第二轮：164 ms → 11 ms

用项目自带的 `PIFORGE_DEBUG_API=1`（`[api]` 打 host handler 耗时，`[api-load]` 打首载
耗时）测出两个事实：

```
[api-load] /api/files/[...path] 1ms          ← import 已经不是瓶颈（预热生效）
[api] GET /api/files/…/bin 194ms             ← 194ms 全在 handler 里面
[api] GET /api/files/D:/Pi/PiForge/.fast 632ms
```

194 ms 与目录内容无关，是 `authorizeHostPath` → `getAllowedRoots()` 的**重算**：

- `ALLOWED_ROOTS_TTL_MS` 只有 5 s。应用起来 20 s 后用户才点第一个文件夹，
  缓存早过期 → 重新扫 671 个 session header；
- 更要命的是 canonicalize 是**串行**的：`for (const root of rawRoots) await realpath(root)`，
  几十个 root 各等一次 I/O。

两处都改掉：TTL 5 s → 30 s（失效主要靠 `addAllowedRoot` 的显式清空，TTL 只是兜底），
canonicalize 改 `Promise.all`。

632 ms 那个是另一件事：`.fast` 里有几千个条目，而 list 分支对**每个条目**做 `stat`
（为了 size / mtime）。实测唯一消费者 `FileExplorer` 只用 `name` 和 `isDir`，
size/modified 从未被读取。改成一次 `readdir(withFileTypes)`，只对符号链接补一次 stat。

## 5. 复现

```bash
npm run build:static && npm run build:standalone
npx electron-builder --win --dir -c.directories.output=tmp/cdp-build
# 注意：Electron 启动前要清掉 ELECTRON_RUN_AS_NODE（否则 exe 会以 node 模式跑，
# --remote-debugging-port 报 bad option）
env -u ELECTRON_RUN_AS_NODE ./tmp/cdp-build/win-unpacked/PiForge.exe \
  --remote-debugging-port=9225 --user-data-dir="$TEMP/piforge-cdp-1"
CDP_PORT=9225 node tmp/cdp-probe.mjs tmp/cdp-expr-order.js
```
