//! 侧件的端到端测试：真起二进制，按 MCP 的 stdio JSON-RPC 说话。
//!
//! 不 mock：这个侧件的全部价值就是"进程 + 帧 + 走盘"，mock 掉什么都测不到。
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;

use serde_json::{json, Value};

struct Server {
    child: Child,
    stdin: ChildStdin,
    rx: Receiver<Value>,
    next_id: u64,
}

impl Server {
    fn start() -> Server {
        let mut child = Command::new(env!("CARGO_BIN_EXE_piforge-core-mcp"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn server");
        let stdin = child.stdin.take().expect("stdin");
        let stdout = child.stdout.take().expect("stdout");
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if let Ok(value) = serde_json::from_str::<Value>(&line) {
                    if tx.send(value).is_err() {
                        break;
                    }
                }
            }
        });
        Server { child, stdin, rx, next_id: 1 }
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        let frame = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        writeln!(self.stdin, "{frame}").expect("write request");
        self.stdin.flush().expect("flush");
        loop {
            let value = self.rx.recv_timeout(Duration::from_secs(20)).expect("response");
            if value["id"] == json!(id) {
                return value;
            }
        }
    }

    fn call_tool(&mut self, name: &str, arguments: Value) -> Value {
        let response = self.call("tools/call", json!({ "name": name, "arguments": arguments }));
        let text = response["result"]["content"][0]["text"].as_str().expect("text content");
        serde_json::from_str(text).expect("tool result is json")
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn fixture_repo() -> PathBuf {
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let root = std::env::temp_dir().join(format!("piforge-core-test-{unique}"));
    std::fs::create_dir_all(root.join("src")).expect("mkdir");
    std::fs::create_dir_all(root.join("vendor")).expect("mkdir");
    std::fs::write(root.join("src/app.ts"), "const runtimeId = \"pi\";\nconst other = 1;\n").expect("write");
    std::fs::write(root.join("src/notes.md"), "runtimeId 出现在 markdown 里\n").expect("write");
    std::fs::write(root.join("vendor/lib.ts"), "const runtimeId = \"vendor\";\n").expect("write");
    // .gitignore 里的目录必须被跳过，这是与 grep 的关键差异。
    std::fs::write(root.join(".gitignore"), "vendor/\n").expect("write");
    root
}

#[test]
fn initialize_and_list_tools() {
    let mut server = Server::start();
    let init = server.call("initialize", json!({ "protocolVersion": "2024-11-05" }));
    assert_eq!(init["result"]["serverInfo"]["name"], "piforge-core");
    assert_eq!(init["result"]["protocolVersion"], "2024-11-05");

    let listed = server.call("tools/list", json!({}));
    let names: Vec<&str> = listed["result"]["tools"]
        .as_array()
        .expect("tools array")
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    assert_eq!(
        names,
        ["search_text", "list_files", "repo_stats", "dir_stats", "artifact_audit", "diff_digest", "session_search"],
    );
}

#[test]
fn search_respects_gitignore_and_globs() {
    let root = fixture_repo();
    let mut server = Server::start();
    server.call("initialize", json!({}));

    let all = server.call_tool("search_text", json!({ "pattern": "runtimeId", "root": root }));
    let paths: Vec<String> = all["matches"]
        .as_array()
        .expect("matches")
        .iter()
        .map(|entry| entry["path"].as_str().unwrap_or("").replace('\\', "/"))
        .collect();
    assert!(paths.iter().any(|path| path.ends_with("src/app.ts")), "{paths:?}");
    assert!(paths.iter().any(|path| path.ends_with("src/notes.md")), "{paths:?}");
    // vendor/ 在 .gitignore 里：grep 会搜到，这里不该搜到。
    assert!(!paths.iter().any(|path| path.contains("vendor")), "{paths:?}");

    let only_ts = server.call_tool(
        "search_text",
        json!({ "pattern": "runtimeId", "root": root, "globs": ["*.ts"] }),
    );
    let ts_paths: Vec<String> = only_ts["matches"]
        .as_array()
        .expect("matches")
        .iter()
        .map(|entry| entry["path"].as_str().unwrap_or("").replace('\\', "/"))
        .collect();
    assert_eq!(ts_paths, vec!["src/app.ts".to_string()]);

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn literal_mode_and_invalid_regex() {
    let root = fixture_repo();
    let mut server = Server::start();
    server.call("initialize", json!({}));

    // 字面量模式下 "runtimeId =" 里的 . 不该当通配。
    let literal = server.call_tool(
        "search_text",
        json!({ "pattern": "runtimeId.", "root": root, "regex": false }),
    );
    assert_eq!(literal["matches"].as_array().map(|m| m.len()), Some(0));

    let broken = server.call(
        "tools/call",
        json!({ "name": "search_text", "arguments": { "pattern": "(", "root": root } }),
    );
    assert!(broken["error"]["message"].as_str().unwrap_or("").contains("正则无效"));

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn list_files_and_repo_stats_agree() {
    let root = fixture_repo();
    let mut server = Server::start();
    server.call("initialize", json!({}));

    let listed = server.call_tool("list_files", json!({ "root": root }));
    let files: Vec<String> = listed["files"]
        .as_array()
        .expect("files")
        .iter()
        .map(|entry| entry.as_str().unwrap_or("").replace('\\', "/"))
        .collect();
    // 隐藏文件（含 .gitignore）按 ripgrep 的默认被跳过；这里只断言 vendor/ 不在内。
    assert!(!files.iter().any(|path| path.contains("vendor")));
    assert!(files.iter().any(|path| path.ends_with("src/app.ts")));

    let stats = server.call_tool("repo_stats", json!({ "root": root }));
    assert_eq!(stats["files"].as_u64(), Some(files.len() as u64));
    assert!(stats["bytes"].as_u64().unwrap_or(0) > 0);
    assert!(stats["byExtension"].as_array().is_some());

    let _ = std::fs::remove_dir_all(&root);
}

fn write_session(path: &std::path::Path, cwd: &str, messages: &[(&str, &str)]) {
    let mut lines: Vec<String> = vec![json!({
        "type": "session",
        "version": 3,
        "id": "sess-1",
        "timestamp": "2026-01-01T00:00:00.000Z",
        "cwd": cwd,
    })
    .to_string()];
    for (role, text) in messages {
        lines.push(
            json!({
                "type": "message",
                "id": "m",
                "timestamp": "2026-01-01T00:00:01.000Z",
                "message": { "role": role, "content": text },
            })
            .to_string(),
        );
    }
    std::fs::write(path, lines.join("\n")).expect("write session");
}

fn fixture_sessions() -> PathBuf {
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let root = std::env::temp_dir().join(format!("piforge-sessions-{unique}"));
    let project = root.join("--D--demo--");
    std::fs::create_dir_all(&project).expect("mkdir");
    write_session(
        &project.join("a.jsonl"),
        "D:\\demo",
        &[
            ("user", "帮我看一下 rpi 的握手"),
            ("assistant", "rpi 的 ready 帧带 supportedCommands"),
            ("user", "无关内容"),
        ],
    );
    write_session(&project.join("b.jsonl"), "D:\\other", &[("user", "nothing here")]);
    root
}

#[test]
fn session_search_matches_messages_with_role_filter() {
    let root = fixture_sessions();
    let mut server = Server::start();
    server.call("initialize", json!({}));

    let all = server.call_tool("session_search", json!({ "pattern": "rpi", "root": root }));
    let matches = all["matches"].as_array().expect("matches");
    assert_eq!(matches.len(), 2);
    assert_eq!(all["sessionsScanned"].as_u64(), Some(2));
    let roles: Vec<&str> = matches.iter().filter_map(|entry| entry["role"].as_str()).collect();
    assert_eq!(roles, vec!["user", "assistant"]);
    assert_eq!(matches[0]["sessionId"], "sess-1");
    assert!(matches[0]["cwd"].as_str().unwrap_or("").contains("demo"));

    let only_user = server.call_tool(
        "session_search",
        json!({ "pattern": "rpi", "root": root, "role": "user" }),
    );
    assert_eq!(only_user["matches"].as_array().map(|m| m.len()), Some(1));

    // 字面量模式："rpi." 不该因为 . 是通配而命中 "rpi 的"。
    let literal = server.call_tool(
        "session_search",
        json!({ "pattern": "rpi.", "root": root, "regex": false }),
    );
    assert_eq!(literal["matches"].as_array().map(|m| m.len()), Some(0));

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn dir_stats_aggregates_by_depth() {
    let root = fixture_repo();
    std::fs::create_dir_all(root.join("deep/nested")).expect("mkdir");
    std::fs::write(root.join("deep/nested/big.ts"), "x".repeat(2048)).expect("write");
    let mut server = Server::start();
    server.call("initialize", json!({}));

    let depth1 = server.call_tool("dir_stats", json!({ "root": root, "depth": 1 }));
    let names: Vec<&str> = depth1["dirs"]
        .as_array()
        .expect("dirs")
        .iter()
        .filter_map(|entry| entry["dir"].as_str())
        .collect();
    assert!(names.contains(&"src"), "{names:?}");
    // vendor/ 被 .gitignore 排除，deep 在 depth=1 下应该独立成项。
    assert!(!names.iter().any(|name| name.starts_with("vendor")), "{names:?}");
    assert!(names.contains(&"deep"), "{names:?}");
    assert!(depth1["totalBytes"].as_u64().unwrap_or(0) >= 2048);

    let depth2 = server.call_tool("dir_stats", json!({ "root": root, "depth": 2 }));
    let nested: Vec<&str> = depth2["dirs"]
        .as_array()
        .expect("dirs")
        .iter()
        .filter_map(|entry| entry["dir"].as_str())
        .collect();
    assert!(nested.contains(&"deep/nested"), "{nested:?}");

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn unknown_tool_reports_error_not_crash() {
    let root = fixture_repo();
    let mut server = Server::start();
    server.call("initialize", json!({}));
    let bad = server.call("tools/call", json!({ "name": "teleport", "arguments": {} }));
    assert!(bad["error"]["message"].as_str().unwrap_or("").contains("未知工具"));
    // 报错后还能继续服务。
    let ok = server.call_tool("repo_stats", json!({ "root": root }));
    assert!(ok["files"].as_u64().unwrap_or(0) > 0);
    let _ = std::fs::remove_dir_all(&root);
}
