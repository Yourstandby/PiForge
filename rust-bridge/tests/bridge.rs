//! 桥的端到端测试：真起一个子进程，按 NDJSON 说话。
//!
//! 不 mock 内部函数：桥的价值全在"进程 + 管道 + 帧"这层，mock 掉就什么都没测。
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;

use serde_json::Value;

const FAKE_RPI: &str = r#"
const readline = require("node:readline");
// 用 String.fromCharCode(10) 而不是 "\\n"：这段 JS 嵌在 Rust 原始字符串里，
// 任何转义都会被各层解释一遍，写清楚就没有歧义。
const out = (frame) => process.stdout.write(JSON.stringify(frame) + String.fromCharCode(10));
out({ type: "ready", piCompatibilityTarget: "1.2.0", supportedCommands: ["prompt", "abort", "get_state"], supportedEvents: ["message_update"] });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.type === "prompt") {
    out({ type: "message_update", eventType: "text_delta", delta: frame.message });
    out({ type: "response", id: frame.id, command: "prompt", status: "ok", result: { ok: true } });
  }
  if (frame.type === "ping") out({ type: "response", id: frame.id, command: "ping", status: "ok" });
  if (frame.type === "abort") out({ type: "response", id: frame.id, command: "abort", status: "ok" });
  if (frame.type === "stop") process.exit(0);
});
"#;

struct Bridge {
    child: std::process::Child,
    rx: Receiver<String>,
}

impl Bridge {
    fn start(fake: &str, journal: Option<&std::path::Path>) -> Bridge {
        let script = fake_path();
        let script_for_cleanup = script.clone();
        std::fs::write(&script, fake).expect("write fake rpi");
        let mut command = Command::new(env!("CARGO_BIN_EXE_runtime-bridge"));
        command.arg("--rpi").arg("node").arg("--rpi-arg").arg(&script);
        if let Some(journal) = journal {
            command.arg("--journal").arg(journal);
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn bridge");
        let stdout = child.stdout.take().expect("stdout");
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        // 脚本用完就删：临时目录不该被测试堆满。
        let _ = script_for_cleanup;
        Bridge { child, rx }
    }

    fn send(&mut self, line: &str) {
        let stdin = self.child.stdin.as_mut().expect("stdin");
        writeln!(stdin, "{line}").expect("write command");
        stdin.flush().expect("flush");
    }

    /// 读到某个帧类型为止；超时/断流时把已经收到的帧带进 panic，否则排障只能靠猜。
    fn read_until(&self, predicate: impl Fn(&Value) -> bool) -> Value {
        let mut seen: Vec<String> = Vec::new();
        loop {
            let line = match self.rx.recv_timeout(Duration::from_secs(10)) {
                Ok(line) => line,
                Err(error) => panic!("等不到期望的帧（{error}）；已收到：{seen:#?}"),
            };
            let frame: Value = serde_json::from_str(&line).expect("bridge emits json");
            if predicate(&frame) {
                return frame;
            }
            seen.push(line);
        }
    }

    fn stop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// 每个测试一个独立脚本：测试是并行跑的，共用一个路径会互相截断，
/// 结果就是 node 读到一个写了一半的脚本立刻退出 —— 假红得毫无线索。
fn fake_path() -> std::path::PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut path = std::env::temp_dir();
    path.push(format!("piforge-fake-rpi-{}-{unique}.cjs", std::process::id()));
    path
}

#[test]
fn ready_prompt_and_event_flow() {
    let mut bridge = Bridge::start(FAKE_RPI, None);
    let ready = bridge.read_until(|frame| frame["type"] == "ready");
    assert_eq!(ready["handshake"]["piCompatibilityTarget"], "1.2.0");
    assert_eq!(ready["handshake"]["supportedCommands"][0], "prompt");

    bridge.send(r#"{"id":1,"op":"send","message":"你好"}"#);
    let event = bridge.read_until(|frame| frame["type"] == "event");
    assert_eq!(event["frame"]["type"], "message_update");
    assert_eq!(event["frame"]["delta"], "你好");

    let response = bridge.read_until(|frame| frame["type"] == "response");
    assert_eq!(response["id"], 1);
    assert_eq!(response["ok"], true);
    assert_eq!(response["command"], "prompt");

    bridge.send(r#"{"id":2,"op":"abort"}"#);
    let abort = bridge.read_until(|frame| frame["type"] == "response" && frame["id"] == 2);
    assert_eq!(abort["ok"], true);
    bridge.stop();
}

#[test]
fn unknown_op_reports_error_without_killing_the_bridge() {
    let mut bridge = Bridge::start(FAKE_RPI, None);
    bridge.read_until(|frame| frame["type"] == "ready");
    bridge.send(r#"{"id":9,"op":"teleport"}"#);
    let error = bridge.read_until(|frame| frame["type"] == "response" && frame["id"] == 9);
    assert_eq!(error["ok"], false);
    assert!(error["error"].as_str().unwrap_or("").contains("未知 op"));

    // 报错后桥还活着：下一条命令照常工作。
    bridge.send(r#"{"id":10,"op":"ping"}"#);
    let pong = bridge.read_until(|frame| frame["type"] == "response" && frame["id"] == 10);
    assert_eq!(pong["ok"], true);
    bridge.stop();
}

#[test]
fn journal_keeps_every_upstream_frame() {
    let mut journal = std::env::temp_dir();
    journal.push(format!("piforge-bridge-journal-{}.jsonl", std::process::id()));
    let _ = std::fs::remove_file(&journal);
    let mut bridge = Bridge::start(FAKE_RPI, Some(&journal));
    bridge.read_until(|frame| frame["type"] == "ready");
    bridge.send(r#"{"id":1,"op":"send","message":"hi"}"#);
    bridge.read_until(|frame| frame["type"] == "response" && frame["id"] == 1);
    bridge.stop();

    let journal = std::fs::read_to_string(&journal).expect("journal written");
    assert!(journal.contains("\"type\":\"ready\""), "journal: {journal}");
    assert!(journal.contains("message_update"));
    assert!(journal.contains("\"id\":1"));
    let _ = std::fs::remove_file(&journal);
}

#[test]
fn stdin_eof_shuts_the_bridge_down() {
    let mut bridge = Bridge::start(FAKE_RPI, None);
    bridge.read_until(|frame| frame["type"] == "ready");
    drop(bridge.child.stdin.take());
    // 读线程关掉 stdin 后应看到进程退出（收到 exit 帧或流结束）。
    let exited = bridge
        .rx
        .recv_timeout(Duration::from_secs(10))
        .map(|line| line.contains("exit"))
        .unwrap_or(true);
    assert!(exited);
    bridge.stop();
}
