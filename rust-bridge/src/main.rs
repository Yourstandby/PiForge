//! pi-forge runtime bridge。
//!
//! 为什么不是纯 TS 就够：桥要同时做三件 JS 做起来难受的事 ——
//!   1) 双流背压：一边是 rpi 的 stdout（可能吐得比前端消费快），一边是 agent-host
//!      的命令流；Rust 侧用两个线程 + 有界语义把阻塞留在自己身上。
//!   2) 帧长硬上限：超长帧直接丢并记一条 warn，不让对端决定我吃多少内存。
//!   3) 事件落盘：每条上游帧同步写进会话日志（JSONL），崩溃后能 tail 恢复，
//!      而不用把日志塞进 JS 堆。
//!
//! 协议（双向 NDJSON，一行一条）：
//!   agent-host → bridge
//!     {"id":1,"op":"send","message":"…"}   prompt
//!     {"id":2,"op":"abort"} / {"op":"state"} / {"op":"compact"} / {"op":"ping"}
//!     {"op":"stop"}                        体面退出
//!   bridge → agent-host
//!     {"type":"ready","handshake":{…rpi ready 帧…}}
//!     {"type":"response","id":1,"ok":true,"command":"prompt","result":{…}}
//!     {"type":"event","frame":{…上游帧原样…}}
//!     {"type":"log","level":"warn","message":"…"} / {"type":"error","message":"…"}
//!     {"type":"exit","code":0}
//!
//! 桥不认识业务语义：命令名到上游 `type` 的映射是唯一的知识点，其余全部透传。
use std::fs::File;
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::PathBuf;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Sender};
use std::thread;

use serde_json::{json, Value};

/// 与上游 `MAX_FRAME_BYTES` 同源：4 MiB。
const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
const BRIDGE_VERSION: &str = env!("CARGO_PKG_VERSION");

/// 两个线程喂进同一条队列，主线程独占 rpi 的 stdin —— 写端只有一处，不用锁。
enum Incoming {
    Cmd(Value),
    RpiLine(String),
    RpiExited,
    StdinClosed,
}

#[derive(Clone)]
struct Options {
    rpi: String,
    /// 追加在脚本/可执行文件之后的参数（测试用 `node fake.cjs`）。
    extra_args: Vec<String>,
    cwd: Option<String>,
    journal: Option<PathBuf>,
    /// 转发给 rpi 的会话目录（不给的话 rpi 会写进 <cwd>/.rpi/sessions）。
    session_dir: Option<String>,
}

fn parse_args() -> Result<Options, String> {
    let mut rpi: Option<String> = None;
    let mut extra_args: Vec<String> = Vec::new();
    let mut cwd: Option<String> = None;
    let mut journal: Option<PathBuf> = None;
    let mut session_dir: Option<String> = None;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--rpi" => rpi = args.next(),
            "--rpi-arg" => {
                if let Some(value) = args.next() {
                    extra_args.push(value);
                }
            }
            "--cwd" => cwd = args.next(),
            "--journal" => journal = args.next().map(PathBuf::from),
            "--session-dir" => session_dir = args.next(),
            "--version" => {
                println!("runtime-bridge {BRIDGE_VERSION}");
                std::process::exit(0);
            }
            other => return Err(format!("未知参数：{other}")),
        }
    }
    let rpi = rpi.ok_or("缺少 --rpi <可执行文件>")?;
    Ok(Options {
        rpi,
        extra_args,
        cwd,
        journal,
        session_dir,
    })
}

fn main() {
    let options = match parse_args() {
        Ok(options) => options,
        Err(error) => {
            emit(&json!({ "type": "error", "message": error }));
            std::process::exit(2);
        }
    };
    if let Err(error) = run(options) {
        emit(&json!({ "type": "error", "message": error }));
        std::process::exit(1);
    }
}

fn run(options: Options) -> Result<(), String> {
    let mut command = Command::new(&options.rpi);
    command.args(&options.extra_args);
    // snapshot 模式：message_update 帧带完整 message（实测 rpi 0.36.0 默认是
    // compact-deltas，只有 delta）。前端 reducer 吃的是完整消息，让 TS 侧
    // 自己累加等于重写一遍上游拼装，丢一帧就永久错位。
    command.args(["--rpc-message-updates", "snapshot", "--mode", "rpc"]);
    if let Some(session_dir) = &options.session_dir {
        command.arg("--session-dir").arg(session_dir);
    }
    if let Some(cwd) = &options.cwd {
        command.current_dir(cwd);
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|error| format!("启动 rpi 失败：{error}"))?;
    let stdout = child.stdout.take().ok_or("rpi 没有 stdout")?;
    let stderr = child.stderr.take().ok_or("rpi 没有 stderr")?;
    let mut stdin = child.stdin.take().ok_or("rpi 没有 stdin")?;

    let (tx, rx) = mpsc::channel::<Incoming>();

    spawn_stdout_reader(stdout, tx.clone());
    spawn_stderr_reader(stderr, tx.clone());
    spawn_command_reader(tx);

    let mut journal = open_journal(&options);

    loop {
        let incoming = match rx.recv() {
            Ok(incoming) => incoming,
            Err(_) => break,
        };
        match incoming {
            Incoming::Cmd(command) => {
                let op = command.get("op").and_then(Value::as_str).unwrap_or("");
                if let Err(error) = forward_command(&mut stdin, &command) {
                    let id = command.get("id").cloned().unwrap_or(Value::Null);
                    emit(&json!({ "type": "response", "id": id, "ok": false, "error": error }));
                }
                if op == "stop" {
                    break;
                }
            }
            Incoming::RpiLine(line) => {
                if let Some(writer) = journal.as_mut() {
                    // 每条帧都落盘并 flush：崩溃恢复靠的是磁盘上有什么，不是内存里有什么。
                    if writeln!(writer, "{line}").is_ok() {
                        let _ = writer.flush();
                    }
                }
                forward_frame(&line);
            }
            Incoming::RpiExited => {
                emit(&json!({ "type": "exit" }));
                break;
            }
            Incoming::StdinClosed => break,
        }
    }

    // 父进程一走 rpi 不能变成孤儿：这里统一收尸。
    let _ = child.kill();
    let _ = child.wait();
    Ok(())
}

fn spawn_stdout_reader(stdout: impl std::io::Read + Send + 'static, tx: Sender<Incoming>) {
    thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            match line {
                Ok(line) => {
                    if tx.send(Incoming::RpiLine(line)).is_err() {
                        return;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = tx.send(Incoming::RpiExited);
    });
}

fn spawn_stderr_reader(stderr: impl std::io::Read + Send + 'static, tx: Sender<Incoming>) {
    thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines() {
            let Ok(line) = line else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            // stderr 只当日志尾巴，不参与协议。
            emit(&json!({ "type": "log", "level": "stderr", "message": trimmed }));
        }
        drop(tx);
    });
}

fn spawn_command_reader(tx: Sender<Incoming>) {
    thread::spawn(move || {
        let stdin = std::io::stdin();
        let mut line = String::new();
        loop {
            line.clear();
            match stdin.lock().read_line(&mut line) {
                Ok(0) => {
                    let _ = tx.send(Incoming::StdinClosed);
                    return;
                }
                Ok(_) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    match serde_json::from_str::<Value>(trimmed) {
                        Ok(command) => {
                            if tx.send(Incoming::Cmd(command)).is_err() {
                                return;
                            }
                        }
                        Err(error) => {
                            emit(&json!({ "type": "error", "message": format!("坏命令：{error}") }));
                        }
                    }
                }
                Err(_) => {
                    let _ = tx.send(Incoming::StdinClosed);
                    return;
                }
            }
        }
    });
}

fn open_journal(options: &Options) -> Option<BufWriter<File>> {
    let path = options.journal.as_ref()?;
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    match File::create(path) {
        Ok(file) => Some(BufWriter::new(file)),
        Err(error) => {
            emit(&json!({ "type": "log", "level": "warn", "message": format!("会话日志不可写：{error}") }));
            None
        }
    }
}

/// 命令名 → 上游 `type`。这是桥唯一认识的业务语义，加新命令只改这里。
fn upstream_type(op: &str) -> Option<&'static str> {
    match op {
        "send" => Some("prompt"),
        "abort" => Some("abort"),
        "state" => Some("get_state"),
        // 这几条以前没映射：打包版走边件时 get_messages 直接回「未知 op」，
        // 于是重开 rpi 会话只剩空转录，set_model 也无从落地。
        "get_messages" => Some("get_messages"),
        "set_model" => Some("set_model"),
        "set_thinking_level" => Some("set_thinking_level"),
        "get_available_models" => Some("get_available_models"),
        "compact" => Some("compact"),
        "ping" => Some("ping"),
        "stop" => Some("stop"),
        _ => None,
    }
}

fn forward_command(stdin: &mut ChildStdin, command: &Value) -> Result<(), String> {
    let op = command
        .get("op")
        .and_then(Value::as_str)
        .ok_or("命令缺 op")?;
    let upstream = upstream_type(op).ok_or_else(|| format!("未知 op：{op}"))?;
    let mut frame = serde_json::Map::new();
    // id 原样带给上游，响应回来时再原样带回去 —— 桥不维护待办表，少一处状态。
    if let Some(id) = command.get("id") {
        if !id.is_null() {
            frame.insert("id".to_string(), id.clone());
        }
    }
    frame.insert("type".to_string(), json!(upstream));
    if upstream == "prompt" {
        let message = command.get("message").and_then(Value::as_str).unwrap_or("");
        frame.insert("message".to_string(), json!(message));
    }
    // 参数名与上游帧字段一一对应的命令：原样透传，桥不去逐条理解语义。
    for key in [
        "provider",
        "modelId",
        "model",
        "limit",
        "level",
        "thinkingLevel",
        "tools",
    ] {
        if let Some(value) = command.get(key) {
            if !value.is_null() {
                frame.insert(key.to_string(), value.clone());
            }
        }
    }
    let line = serde_json::to_string(&Value::Object(frame)).map_err(|error| error.to_string())?;
    writeln!(stdin, "{line}").map_err(|error| format!("写 rpi stdin 失败：{error}"))?;
    stdin
        .flush()
        .map_err(|error| format!("flush 失败：{error}"))
}

fn forward_frame(line: &str) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return;
    }
    if trimmed.len() > MAX_FRAME_BYTES {
        emit(&json!({ "type": "log", "level": "warn", "message": "丢弃超长帧" }));
        return;
    }
    let frame: Value = match serde_json::from_str(trimmed) {
        Ok(frame) => frame,
        // 上游可能往 stdout 打日志：杂音直接丢，不打断会话。
        Err(_) => return,
    };
    let Some(kind) = frame.get("type").and_then(Value::as_str) else {
        return;
    };
    match kind {
        "ready" => emit(&json!({ "type": "ready", "handshake": frame })),
        "response" => {
            let ok = frame.get("status").and_then(Value::as_str) != Some("error");
            emit(&json!({
                "type": "response",
                "id": frame.get("id").cloned().unwrap_or(Value::Null),
                "ok": ok,
                "command": frame.get("command").cloned().unwrap_or(Value::Null),
                "result": frame.get("result").cloned().unwrap_or(Value::Null),
                "error": frame.get("error").cloned().unwrap_or(Value::Null),
            }));
        }
        _ => emit(&json!({ "type": "event", "frame": frame })),
    }
}

fn emit(value: &Value) {
    let mut stdout = std::io::stdout().lock();
    let _ = writeln!(stdout, "{value}");
    let _ = stdout.flush();
}
