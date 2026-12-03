# runtime-bridge

pi-forge 的 rpi 底座边件：把 `rpi --mode rpc` 的 JSONL 子进程包成一条更稳的边。

## 为什么是 Rust

三件事 JS 做起来难受，而且在桌面常驻进程里代价明显：

1. **背压**：rpi 的 stdout 可能吐得比前端消费快。桥用两个读线程 + 单写端，
   阻塞留在自己身上，不把事件堆进 JS 堆。
2. **帧长硬上限**：4 MiB 以上直接丢并记 warn，不让对端决定我吃多少内存。
3. **事件落盘**：每条上游帧同步写 JSONL 并 flush，崩溃后 tail 恢复靠磁盘，
   不靠内存。

## 协议（双向 NDJSON）

agent-host → bridge：

```json
{"id":1,"op":"send","message":"…"}
{"id":2,"op":"abort"}
{"op":"state"}
{"op":"compact"}
{"op":"ping"}
{"op":"stop"}
```

bridge → agent-host：

```json
{"type":"ready","handshake":{ …上游 ready 帧… }}
{"type":"response","id":1,"ok":true,"command":"prompt","result":{…}}
{"type":"event","frame":{ …上游帧原样… }}
{"type":"log","level":"warn","message":"…"}
{"type":"error","message":"…"}
{"type":"exit"}
```

桥只认识「命令名 → 上游 `type`」这一层映射，其余全部透传；上游协议长新命令时，
加一行 `upstream_type` 即可。

## 用法

```bash
cargo build --release --manifest-path rust-bridge/Cargo.toml
runtime-bridge --rpi /path/to/rpi --cwd /path/to/project --journal ~/.pi/agent/rpi-sessions/<id>.jsonl
```

`--rpi-arg` 可重复，追加在 `--mode rpc` 之前（测试用 `--rpi node --rpi-arg fake.cjs`）。

## 打包

`npm run pack` / `npm run dist` 会先跑 `node scripts/build-rust-bridge.mjs`：
机器上没有 cargo 时**只警告不失败**（边件是可选增强，rpi 仍可直连），编译失败才红。
产物经 `electron-builder.yml` 的 extraResources 落到 `resources/runtime-bridge/`，
Host 侧由 `PIFORGE_RESOURCES_PATH`（Electron 主进程注入）找到它。

## 测试

```bash
cargo test --manifest-path rust-bridge/Cargo.toml --offline
```

测试真起子进程（用 node 当假 rpi），不 mock 内部函数 —— 桥的价值全在进程、管道、
帧这三层，mock 掉就什么都没测。
