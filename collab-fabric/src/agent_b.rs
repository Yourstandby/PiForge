// agent_b.rs — 干活方：订阅 task_state → CAS 领 running → 读 input_ptr → 执行 → 写 result_ptr → done
#[path = "shared_task.rs"]
mod shared_task;

use shared_task::*;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn run_file_aggregate(data: &[u8]) -> Vec<u8> {
    let text = String::from_utf8_lossy(data);
    let mut lines = 0u64;
    let mut nums = 0u64;
    let mut sum: i128 = 0;
    let mut max: Option<i64> = None;
    for line in text.lines() {
        lines += 1;
        for tok in line.split(|c: char| c == ',' || c == ';' || c == ' ' || c == '\t') {
            if let Ok(n) = tok.trim().parse::<i64>() {
                nums += 1;
                sum += n as i128;
                max = Some(max.map_or(n, |m| m.max(n)));
            }
        }
    }
    format!(
        "file_aggregate bytes={} lines={} nums={} sum={} max={} crc={:08x}",
        data.len(),
        lines,
        nums,
        sum,
        max.unwrap_or(0),
        crc32(data)
    )
    .into_bytes()
}

fn main() {
    raise_timer_resolution();
    let cfg_path = std::env::args()
        .skip(1)
        .find(|a| !a.starts_with("--"))
        .unwrap_or_else(|| "config.example".to_string());
    let no_claim = std::env::args().any(|a| a == "--no-claim");
    let mut cfg = match NodeCfg::load(&cfg_path, "agent_b") {
        Ok(c) => c,
        Err(e) => {
            eprintln!("agent_b: config error: {}", e);
            std::process::exit(2);
        }
    };
    log("B", &format!("mode={} ctx={} node={} bind={} peer={}", cfg.mode, cfg.ctx, cfg.node, cfg.bind, cfg.peer));

    start_responder(&cfg, "B");
    if !resolve_peer(&mut cfg, "B", 12000) {
        log("B", "peer discovery failed（检查 peer=auto / disc=1 / 防火墙）");
        std::process::exit(10);
    }
    log("B", &format!("peer addr={}", cfg.peer));

    let node = match Node::start(cfg.clone()) {
        Ok(n) => n,
        Err(e) => {
            eprintln!("agent_b: node start failed: {}", e);
            std::process::exit(3);
        }
    };
    let fab = Arc::new(Fabric::new(node.clone(), &cfg));

    {
        let f = fab.clone();
        let hb = cfg.hb_ms.max(100);
        std::thread::spawn(move || loop {
            f.heartbeat(hb);
            std::thread::sleep(Duration::from_millis(hb));
        });
    }

    // 等 hub 上线
    let boot = Instant::now();
    loop {
        match fab.kv_get(K_TASK) {
            Ok(_) => break,
            Err(e) => {
                if boot.elapsed() > Duration::from_secs(10) {
                    eprintln!("agent_b: hub unreachable: {}", e);
                    std::process::exit(4);
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }

    let sub = Duration::from_millis(cfg.sub_ms.max(1));
    let poll = Duration::from_millis(cfg.poll_ms.max(1));
    let mut ver = 0u64;
    let mut started = Instant::now();
    let mut claimed = false;
    let mut warned = false;

    loop {
        let mut cur: Option<TaskState> = None;
        match fab.kv_get(K_TASK) {
            Ok(Some((val, v))) => {
                ver = v;
                cur = TaskState::decode(&val);
            }
            _ => {}
        }

        if let Some(s) = cur {
            if !warned {
                if let Some(age) = fab.peer_hb_age() {
                    if age > cfg.offline_s * 1000 {
                        log("B", &format!("hub hb stale {}ms — 暂停领取", age));
                        warned = true;
                    }
                }
            }

            match s.status {
                ST_DONE | ST_FAILED => {
                    log("B", &format!("observed final state={}", status_name(s.status)));
                    // 留住 arena 一段时间：A 可能正映射本机共享 RAM 读 result_ptr
                    std::thread::sleep(Duration::from_millis(cfg.linger_ms));
                    return;
                }
                ST_PENDING if s.assigned_name() == cfg.node && !no_claim => {
                    // 抢锁：pending → running，写成功者获得执行权
                    let mut run = s;
                    run.status = ST_RUNNING;
                    run.updated = now_ms();
                    match fab.kv_set(K_TASK, run.encode(), Some(ver)) {
                        Ok(Ok(v)) => {
                            claimed = true;
                            started = Instant::now();
                            ver = v;
                            log("B", &format!("claimed running ver={}", v));
                            if let Err(e) = execute(&fab, &cfg, &s, &mut ver) {
                                log("B", &format!("exec error: {}", e));
                                fail(&fab, &s, &mut ver, b"EXEC_ERR\0\0");
                            }
                        }
                        Ok(Err(_)) => {}
                        Err(e) => log("B", &format!("claim transport: {}", e)),
                    }
                }
                _ => {}
            }
        }

        if claimed && started.elapsed() > Duration::from_secs(cfg.deadline_s) {
            log("B", "local deadline exceeded, giving up");
            return;
        }

        // 订阅式等待（短超时）；sub_ms=0 时退化为 poll_ms 纯轮询
        if cfg.sub_ms == 0 {
            std::thread::sleep(poll);
            let _ = fab.kv_get(K_TASK);
        } else {
            let _ = fab.kv_wait(K_TASK, ver, sub);
        }
    }
}

fn execute(fab: &Fabric, cfg: &NodeCfg, st: &TaskState, ver: &mut u64) -> std::io::Result<()> {
    let t0 = Instant::now();
    let (input, src) = fab.get_ex(&st.input)?;
    log("B", &format!("input via {:?} {}B", src, input.len()));

    let out = match st.task_type().as_str() {
        "file_aggregate" => run_file_aggregate(&input),
        other => return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, format!("unknown task_type {}", other))),
    };

    let result_ptr = fab.put(&out)?;
    let mut done = *st;
    done.status = ST_DONE;
    done.result = result_ptr;
    done.updated = now_ms();
    match fab.kv_set(K_TASK, done.encode(), Some(*ver)) {
        Ok(Ok(v)) => {
            *ver = v;
            log(
                "B",
                &format!(
                    "done result_ptr={} out={}B exec={:.2}ms",
                    result_ptr.to_hex(),
                    out.len(),
                    t0.elapsed().as_secs_f64() * 1000.0
                ),
            );
            let _ = cfg;
            Ok(())
        }
        Ok(Err(cur)) => {
            *ver = cur;
            Err(std::io::Error::new(std::io::ErrorKind::Other, "kv conflict on done"))
        }
        Err(e) => Err(e),
    }
}

fn fail(fab: &Fabric, st: &TaskState, ver: &mut u64, code: &[u8; 10]) {
    let mut f = *st;
    f.status = ST_FAILED;
    f.err = *code;
    f.updated = now_ms();
    if let Ok(Ok(v)) = fab.kv_set(K_TASK, f.encode(), Some(*ver)) {
        *ver = v;
        log("B", "state=failed");
    }
}
