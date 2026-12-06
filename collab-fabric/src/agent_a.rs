// agent_a.rs — 派活方：写输入 → 写 pending → 等事件 → 取 result_ptr → 读结果
#[path = "shared_task.rs"]
mod shared_task;

use shared_task::*;
use std::env;
use std::fs;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn main() {
    raise_timer_resolution();
    let args: Vec<String> = env::args().collect();
    let cfg_path = args
        .iter()
        .skip(1)
        .find(|a| !a.starts_with("--"))
        .cloned()
        .unwrap_or_else(|| "config.example".to_string());
    let no_result = args.iter().any(|a| a == "--no-result");

    let mut cfg = match NodeCfg::load(&cfg_path, "agent_a") {
        Ok(c) => c,
        Err(e) => {
            eprintln!("agent_a: config error: {}", e);
            std::process::exit(2);
        }
    };
    log("A", &format!("mode={} ctx={} node={} bind={} peer={}", cfg.mode, cfg.ctx, cfg.node, cfg.bind, cfg.peer));

    // 一键检索匹配：先开应答，再按节点名探测对端（peer=auto 时）
    start_responder(&cfg, "A");
    if !resolve_peer(&mut cfg, "A", 8000) {
        log("A", "peer discovery failed（检查 peer=auto / disc=1 / 防火墙）");
        std::process::exit(10);
    }
    log("A", &format!("peer addr={}", cfg.peer));

    let node = match Node::start(cfg.clone()) {
        Ok(n) => n,
        Err(e) => {
            eprintln!("agent_a: node start failed: {}", e);
            std::process::exit(3);
        }
    };
    log("A", &format!("arena={} size={}MB", node.arena.name(), cfg.arena_mb));
    let fab = Arc::new(Fabric::new(node.clone(), &cfg));

    // 心跳线程
    {
        let f = fab.clone();
        let hb = cfg.hb_ms.max(100);
        std::thread::spawn(move || loop {
            f.heartbeat(hb);
            std::thread::sleep(Duration::from_millis(hb));
        });
    }

    // 0) 等对端心跳：无心跳 = 离线，暂停派新任务
    let t_peer = Instant::now();
    let peer_wait = Duration::from_secs(cfg.deadline_s.min(10));
    loop {
        if let Some(age) = fab.peer_hb_age() {
            if age < cfg.offline_s * 1000 {
                log("A", &format!("peer online hb_age={}ms after {}ms", age, t_peer.elapsed().as_millis()));
                break;
            }
        }
        if t_peer.elapsed() > peer_wait {
            log("A", &format!("peer offline >{}s, 暂停派活", peer_wait.as_secs()));
            std::process::exit(9);
        }
        std::thread::sleep(Duration::from_millis(20));
    }

    // 1) 输入数据写入共享 RAM
    let data = match fs::read(&cfg.input_file) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("agent_a: read {} failed: {}", cfg.input_file, e);
            std::process::exit(4);
        }
    };
    let input_ptr = fab.put(&data).expect("put input");
    log(
        "A",
        &format!("put {}B input_ptr={} len={} crc={:08x}", data.len(), input_ptr.to_hex(), input_ptr.len, input_ptr.crc),
    );

    // 2) 写 task_state = pending（只含短字段 + 指针）
    let st = TaskState::pending(&cfg.peer_node, &cfg.task_type, input_ptr);
    let mut ver = match fab.kv_set(K_TASK, st.encode(), None) {
        Ok(Ok(v)) => v,
        Ok(Err(cur)) => {
            eprintln!("agent_a: kv_set conflict ver={}", cur);
            std::process::exit(5);
        }
        Err(e) => {
            eprintln!("agent_a: kv_set transport: {}", e);
            std::process::exit(6);
        }
    };
    log("A", &format!("state=pending assigned={} task_type={} ver={}", st.assigned_name(), st.task_type(), ver));

    // 3) 等事件（hub 本地 Condvar；客户端走短超时订阅）
    let t0 = Instant::now();
    let deadline = Duration::from_secs(cfg.deadline_s);
    let sub = Duration::from_millis(cfg.sub_ms.max(1));
    let mut warn_offline = false;
    let mut last_state = ST_PENDING;

    loop {
        // 订阅路径：服务端阻塞等待（事件驱动）；sub_ms=0 时降级为 poll_ms 纯轮询
        let ev = if cfg.sub_ms == 0 {
            std::thread::sleep(Duration::from_millis(cfg.poll_ms));
            fab.kv_get(K_TASK).map(|o| o.and_then(|(v, vr)| if vr > ver { Some((v, vr)) } else { None }))
        } else {
            fab.kv_wait(K_TASK, ver, sub)
        };
        match ev {
            Ok(Some((val, v))) => {
                ver = v;
                if let Some(s) = TaskState::decode(&val) {
                    if s.status != last_state {
                        log(
                            "A",
                            &format!("state={} @{}ms ver={}", status_name(s.status), t0.elapsed().as_millis(), v),
                        );
                        last_state = s.status;
                    }
                    match s.status {
                        ST_DONE => {
                            let dt = t0.elapsed();
                            log("A", &format!("done in {:.2}ms result_ptr={}", dt.as_secs_f64() * 1000.0, s.result.to_hex()));
                            if !no_result {
                                match fab.get_ex(&s.result) {
                                    Ok((d, src)) => {
                                        let txt = String::from_utf8_lossy(&d).to_string();
                                        log("A", &format!("result via {:?} ({}B): {}", src, d.len(), txt));
                                        let _ = fs::write(&cfg.result_dump, &txt);
                                    }
                                    Err(e) => log("A", &format!("result fetch failed: {}", e)),
                                }
                            }
                            return;
                        }
                        ST_FAILED => {
                            log("A", &format!("failed err={} after {}ms", s.err_name(), t0.elapsed().as_millis()));
                            std::process::exit(7);
                        }
                        _ => {}
                    }
                }
            }
            Ok(None) => {}
            Err(e) => log("A", &format!("kv_wait transport: {}", e)),
        }

        if !warn_offline {
            if let Some(age) = fab.peer_hb_age() {
                if age > cfg.offline_s * 1000 {
                    log("A", &format!("peer hb stale {}ms (>{}s) — 暂停派新任务", age, cfg.offline_s));
                    warn_offline = true;
                }
            }
        }

        if t0.elapsed() >= deadline {
            let mut f = TaskState::pending(&cfg.peer_node, &cfg.task_type, input_ptr);
            f.status = ST_FAILED;
            f.err = *b"TIMEOUT\0\0\0";
            f.updated = now_ms();
            let _ = fab.kv_set(K_TASK, f.encode(), Some(ver));
            log("A", &format!("timeout {}s → state=failed err=TIMEOUT", cfg.deadline_s));
            std::process::exit(8);
        }
    }
}
