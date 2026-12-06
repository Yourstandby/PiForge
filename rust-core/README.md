# piforge-core（MCP 侧件）

pi-forge 的 Rust 重活侧件，以 **MCP server**（stdio JSON-RPC）形式暴露。
PiForge 本来就是 MCP 客户端，注册一条配置就能用；rpi 那边也有 `rpi-mcp-adapter`，
同一份侧件两边都能吃。

## 为什么存在

不是"用 Rust 重写一遍"的洁癖，而是这几件事在 Node 里真的慢：递归搜索要 fork
`grep`、按 .gitignore 过滤要自己写、大仓库一次全量扫描动辄十几秒。Rust 侧件做的是
同一件事，但走的是内存映射 + 单次遍历，且**默认就懂 .gitignore**。

## 工具

| 工具 | 作用 |
| --- | --- |
| `search_text` | 按 .gitignore 规则递归搜索（正则或字面量），返回 文件/行号/列/预览 |
| `list_files` | 同规则的路径枚举 |
| `repo_stats` | 文件数 / 字节数 / 按扩展名分布（索引与预算的底） |
| `dir_stats` | 按目录汇总体积与文件数（默认深度 2），找体积大头 / 判断扫描范围 |
| `session_search` | 跨会话搜索 pi 的 JSONL 记录，返回 会话id/项目/角色/预览 |

所有工具都是**只读**、不联网、不写盘；权限与授权留在 Host 侧。

`session_search` 默认根目录是 `~/.pi/agent/sessions`，认 `PI_CODING_AGENT_DIR`；
逐行用前缀过滤后再解析 JSON，实测 206 个会话 546 ms。

## codemode `only` 模式

SDK 只让脚本调 `codemode` / `deferred` 暴露的工具，加上当前 active 的 `direct` 工具；
而 `only` 模式恰好不声明任何工具。所以 Host 在 `only` 模式下会把这条 server 的
exposure 从 `direct` 换成 `codemode`（见 `agent-host/mcp-defaults.ts` 的
`applyCoreExposureForMode`），保证脚本里照样能 `search_text(...)`；
其它模式保持 `direct`。

## 注册到 PiForge

`~/.pi/agent/mcp.json`（全局）：

```json
{
  "mcpServers": {
    "piforge-core": {
      "command": "D:/Pi/PiForge/rust-core/target/release/piforge-core-mcp.exe",
      "args": [],
      "cwd": ".",
      "exposure": "direct"
    }
  }
}
```

## 构建与测试

```bash
cargo build --release --manifest-path rust-core/Cargo.toml
cargo test --manifest-path rust-core/Cargo.toml
```

> 本机的 `CARGO_TARGET_DIR` 被全局指到了别处，产物不一定在 `rust-core/target` 下；
> 需要固定路径时显式传 `CARGO_TARGET_DIR=rust-core/target`。

## 实测（本机，PiForge 仓库）

| 方式 | 覆盖 | 耗时 |
| --- | --- | --- |
| `grep -rn`（要手工排除 node_modules/release/.next） | 只看得到你排除对的那些 | 759 ms |
| `search_text`（默认就懂 .gitignore） | 785 个文件 | **197 ms** |
