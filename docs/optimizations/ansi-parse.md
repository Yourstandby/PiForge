# ANSI 解析热路径：scan 数据、基线、以及"为什么最后没用 Rust"

> 复现：`node scripts/perf-hotpaths.mjs`（默认 3 轮；`HOT_ROUNDS`/`HOT_ANSI_KB` 可调）
> 或 `npm run measure:hotpaths`。

## 1. 排名（fast-anything scan，2026-11-29，Node 24.20 / Win11）

```
1  lib.ansi.parseAnsi       16.5%  ✓ port it
2  lib.ansi.stripAnsi        2.1%  ✓ port it
3  lib.diff-lines.diffLines  0.6%  · too small to matter
4  parseUnifiedDiff          0.5%  · too small
5  formatEntriesToMarkdown   0.4%  · too small
6+ 会话打开 / 导出其余环节     0.0–0.1% · too small
```

会话打开（`getSessionEntriesAsync`，27MB 真实 JSONL）实测 216–257 ms，但它在
**worker 线程**里 split + `JSON.parse`，scan 的 CPU profile 抓不到，而且那部分是
V8 内建 —— 任何"移植纯函数"的手段都动不了它。真正落在主线程、能吃满 CPU 的只有
`parseAnsi`。

## 2. 基线（改动前，4 MB 合成彩色日志）

| 函数 | 改动前 | 改动后 |
|---|---|---|
| `parseAnsi` | 250.3 / 272.0 / 252.3 ms | **130.4 / 136.5 / 118.5 ms** |
| `stripAnsi` | 58.7 / 57.9 / 54.2 ms | 54.7 / 49.6 / 52.2 ms |

`parseAnsi` 的瓶颈原来不是扫描，而是**每遇到一个 ESC 就 `text.slice(esc)` + 正则
`exec` 一次**，以及 `normalizeTerminalText` 里的 3 次正则 + `split/map/join`。
改成单次线性扫描后拿到约 1.9×。

`stripAnsi` 只涨了 ~8%：它的大头是 `normalizeTerminalText` 仍要物化一份完整字符串
（`parseAnsi` 也需要它，因为切片按索引走）。想再挤掉这 50 ms 得把 normalize 与
CSI 扫描合并成一次流式 pass，收益 <10%，暂不做。

## 3. Rust 移植做完了，但被数据否决

`fast-anything port lib.ansi.parseAnsi` + 移植 + `verify`：

- **等价性**：60/60 通过（2 条真实记录 + 8 个派生边界 + 50 个派生用例），
  另外与 JS 版本做了 3 万条随机输入 + 固定边界 + 4 MB 大输入的对拍，零差异。
  期间修掉两个真 bug：末尾 `\r` 的"保留 CR 之前内容"语义、以及
  `index = esc + 2` 在 UTF-16 与 UTF-8 索引之间的错位（ESC 后面跟多字节字符时）。
- **性能**：256 KB 输入下 JS 10.6 ms vs Rust 16.4 ms —— **Rust 更慢 1.6×**。
  原因是这个函数的产物是 2.3 万个 span 对象，跨语言构造 + `String` 分配的
  成本已经超过扫描本身（把 `serde_json::Value` 换成 `#[napi(object)]` 后从
  27.8 ms 降到 16.4 ms，仍慢于 JS）。

所以这个热点**不适合**用 Rust 加速：它是"对象工厂"而不是"计算"。要真变快，
只能减少 span 数量（改前端渲染契约），那是产品决策，不是语言选择。

`.fast/`（scan 档案、port crate、录制调用）已进 `.gitignore`。

## 4. 守门

- `lib/ansi.test.ts`：6 条语义测试 + 1 条"4 MB 日志 < 2000 ms"的控制性测试。
- 与旧实现的对拍脚本只在本地用（`tmp/` 不入库）；改动时如需重跑，见 commit
  `449572a` 的描述。
