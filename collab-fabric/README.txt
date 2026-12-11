SuperBrain Fabric 协同闭环 —— A 派活 / B 干活 / B 回写
========================================================
纯 std Rust，零第三方依赖，零 token 传输（数据不进 LLM 上下文）。

一、文件清单
------------
  src/shared_task.rs   协作层：36 字节指针、共享 RAM（mmap FFI）、KV + 事件、
                       状态机、帧协议、节点服务端/客户端、配置解析
  src/agent_a.rs       派活方：写输入 → pending → 等事件 → 取 result_ptr → 读结果
  src/agent_b.rs       干活方：订阅 → CAS 领 running → 读 input_ptr → 执行 → done
  Cargo.toml           独立 crate（空 [workspace]），release: LTO+strip+opt-level=z
  config.example       地址/上下文/间隔/阈值/心跳，按 [agent_a]/[agent_b] 分段
  README.txt           本文件

二、共享上下文结构（collab-session-001 / task_state）
-----------------------------------------------------
task_state 编码为定长 128 字节，只含短字段 + 两个指针：
  0xA1 | status(1) | assigned(4) | task_type(16) | input_ptr(36) |
  result_ptr(36) | err(10) | updated(8)
status: 0=pending 1=running 2=done 3=failed
err: 短错误标识（TIMEOUT / EXEC_ERR），不写堆栈

超出 16 字节的 task_type 会被截断（这就是“短标识”的物理上限）。

36 字节指针布局（Ptr36，LE）：
  node(8) region(4) off(8) len(4) crc(4) seq(4) tag(4)
  node = FNV1a64(节点名)，用于判断“这块数据在哪台机器上”

进 LLM 上下文的只有：status / assigned_to / task_type / result_ptr（72 个十六进制字符）。
正文与结果永远只在共享内存或 TCP 帧里。

三、构建
--------
  cd collab-fabric
  cargo build --release
产物（release + LTO + strip）：
  agent_a.exe 246272 B   agent_b.exe 245248 B        # 各约 240 KB
  Linux 下同源编译：cargo build --release --target x86_64-unknown-linux-musl
  （musl 静态，拷过去即可跑；不需要 vendor 任何 crate，因为没有依赖）

四、两台机器启动步骤
--------------------
先在 A 机：
  FABRIC_NODE=A FABRIC_IS_HUB=1 ./agent_a config.example
              # 会先等 B 的心跳（无心跳不派活），然后写 pending 并等事件

再在 B 机：
  ./agent_b config.example
              # 订阅 task_state，看到 pending&assigned_to=B 就 CAS 到 running

三种模式只是两个地址的差别（同一份代码，零体积差异）：

  (A) local —— 同机两进程
      mode = local
      [agent_a] bind=127.0.0.1:7788 peer=127.0.0.1:7799
      [agent_b] bind=127.0.0.1:7799 peer=127.0.0.1:7788

  (B) lan —— 同一局域网
      mode = lan
      [agent_a] bind=0.0.0.0:7788 peer=<B 的内网 IP>:7799
      [agent_b] bind=0.0.0.0:7799 peer=<A 的内网 IP>:7788
      Windows: netsh advfirewall firewall add rule name=sbf dir=in action=allow protocol=TCP localport=7788-7799
      Linux:   sudo ufw allow 7788:7799/tcp

  (C) wan —— 跨网 / Tailscale
      mode = wan
      [agent_b] peer=100.x.y.z:7788   # A 的 Tailscale IP
      [agent_a] peer=100.x.y.z:7799   # B 的 Tailscale IP
      延迟取决于是否直连打洞：直连 15~60ms，走 DERP 中继 100~500ms。

命令行与 env 覆盖（任何一项都不用改代码）：
  agent_a [config 路径] [--no-result]     # --no-result: 只要知道完成，连结果都不读
  agent_b [config 路径] [--no-claim]       # 只心跳不领取，用于演练超时兜底
  FABRIC_MODE / FABRIC_CTX / FABRIC_BIND / FABRIC_PEER / FABRIC_SUB_MS /
  FABRIC_POLL_MS / FABRIC_DEADLINE_S / FABRIC_HB_MS / FABRIC_OFFLINE_S /
  FABRIC_ARENA_MB / FABRIC_INPUT_FILE / FABRIC_RESULT_DUMP / FABRIC_LINGER_MS

注意：config 里 [agent_x] 段显式写了 bind/peer 时，mode 只作为默认值不生效。

五、验证方法（file_aggregate）
------------------------------
  printf '1,2,3\n40 -5\n7\n' > input.txt
  ./agent_b config.example &          # B 先订阅
  ./agent_a config.example            # A 派活

A 端预期输出（实测样本）：
  A  peer online hb_age=716ms after 285ms
  A  put 14B input_ptr=ec22...1cfa7181 len=14 crc=8171fa1c
  A  state=pending assigned=B task_type=file_aggregate ver=1
  A  state=running @1ms ver=2
  A  state=done @1ms ver=3
  A  done in 0.54ms result_ptr=0528...80de1a60
  shm attached peer arena sbf.collab-session-001.B
  A  result via Shm (65B): file_aggregate bytes=14 lines=3 nums=6 sum=48 max=40 crc=8171fa1c

校验：sum=48 max=40 crc=8171fa1c（与 python zlib.crc32 独立算出来的一致）。

实测端到端（pending→done，含 B 执行 0.13~0.21ms）：
  同机共享内存   0.54 / 0.55 / 0.56 / 0.86 / 3.50 / 8.25 / 11.44 ms（多数 <2ms）
  跨机等价(TCP)  4.28 / 4.78 / 6.32 / 6.66 / 8.86 ms
                 （模拟方式：B 用不同 ctx，无法映射对端 arena → 强制走 TCP）
  纯轮询降级     100.28 / 100.26 ms（sub_ms=0）

超时兜底验证：
  ./agent_b config.example --no-claim &     # 只心跳，不领取
  FABRIC_DEADLINE_S=3 ./agent_a config.example
  → A  timeout 3s → state=failed err=TIMEOUT   （exit=8）

六、Pub/Sub 与降级
------------------
没有第三方 SDK 的 Pub/Sub 可用，所以“订阅”用两种自己实现的方式：
  1) hub 进程内 Condvar + 版本号：写者 notify_all，等待者只在 version 变化时醒；
  2) 对端订阅：客户端发 OP_KV_WAIT(key, since_ver, timeout_ms)，服务端在自己的
     Condvar 上最多阻塞 timeout_ms，一有变化立刻回帧 —— 效果等同长轮询/事件推送。
     sub_ms 默认 10ms（Windows 已用 timeBeginPeriod(1) 把定时器粒度提到 1ms）。
  3) 降级：当 sub_ms=0（或你需要“绝对只轮询”的形态）时，客户端改为
     sleep(poll_ms) + kv_get，实测端到端 ~100ms，与 poll_ms=100 的预期一致。
     降级路径在日志里以正常状态字段体现，不额外打横幅。

状态机：只允许 pending→running→done/failed（含 pending→done/failed 的兜底）。
回退（failed→done 之类）在 TaskState::transition_ok 里被拒绝，写端 CAS 失败即放弃。

并发与容错：
  · 只有 assigned_to 命中的节点能领取；先 CAS pending→running，写成功者拿到执行权。
  · 心跳键 hb_A / hb_B 每 hb_ms 刷新；对端心跳超过 offline_s 视为离线，
    A 在派活前会等心跳（无心跳直接 exit=9 不派活），B 会暂停领取并打日志。
  · done 之后 B 会 linger_ms（默认 1000ms）保持 arena 存活，避免 A 正好在映射
    共享 RAM 时对端已退出。

七、约束与已知限制（务必看）
----------------------------
1. 跨机器时 36 字节指针是“远程对象句柄”，不是 CPU 指针直达：解引用 = 一次 TCP 取件。
   真·指针直达要么同机（本实现走 mmap，零拷贝），要么 RDMA（非 std，未做）。
2. KV 权威副本在 hub（A）进程内；A 挂了 = 事务中断，B 只能等到心跳超时后暂停。
   没有做多副本/共识——那会引入依赖，也超出“两台机器”的规模。
3. arena 是单写者 bump 分配，不回收；重启会复用已有对象（bump 用掉一半才重置），
   所以旧指针在重置前仍可读。跨节点各写各的 arena，互不覆盖。
4. Windows 命名共享内存是页文件后端：数据在 RAM，但可能被换页；不落用户可见文件。
5. 本机存在会加密 .txt 的安全软件（写入后会带上 %TSD-Header-###% 头），
   所以 result_dump 默认写 result.txt，但建议用 .dat/.log 后缀验证结果内容；
   要更稳可开 FABRIC_RESULT_DUMP=result.dat。
6. panic=abort：单进程崩溃不产生 unwind，A/B 都不会自动重启，需要外部守护（nssm/systemd）。
7. tag/region/seq 字段已占用但当前未用于多区域路由，留给后续扩展。
