//! pi-forge 的 Rust 重活侧件，以 **MCP server**（stdio JSON-RPC）形式暴露。
//!
//! 为什么是 MCP 而不是又一个私有协议：PiForge 已经是 MCP 客户端，注册一条配置
//! 就能用；rpi 那边也有 `rpi-mcp-adapter`，同一份侧件两边都能吃。
//!
//! 放进来的是"CPU 密集、且现在跑在 Node 里明显慢"的活：
//!   - `search_text`：gitignore 感知的递归搜索（替代 `grep -rn` 子进程）
//!   - `list_files`：同规则的路径枚举
//!   - `repo_stats`：文件数 / 字节数 / 按扩展名分布（做索引与预算的底）
//!
//! 不做的事：不读模型、不碰网络、不写文件。侧件只提供只读视图，权限问题留给 Host。
use std::io::{BufRead, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;

use ignore::WalkBuilder;
use regex::RegexBuilder;
use serde_json::{json, Value};

/** 单个文件超过这个大小就不看内容（二进制/数据文件对搜索没有价值）。 */
const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
/** 返回给模型的正则长度上限，避免一个恶意 pattern 把栈吃光。 */
const MAX_PATTERN_CHARS: usize = 512;
const DEFAULT_MAX_RESULTS: u64 = 200;
const MAX_MAX_RESULTS: u64 = 5_000;
/** 预览行的截断长度：行本身可能有几 MB。 */
const MAX_PREVIEW_CHARS: usize = 300;

const PROTOCOL_VERSION: &str = "2024-11-05";
const SERVER_NAME: &str = "piforge-core";

fn main() {
    let stdin = std::io::stdin();
    let mut stdout = BufWriter::new(std::io::stdout());
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(message) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        // 通知（没有 id）一律不回：MCP 里 notifications/initialized 是单向的。
        let Some(id) = message.get("id").cloned() else { continue };
        let method = message.get("method").and_then(Value::as_str).unwrap_or("");
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        let response = match method {
            "initialize" => Ok(json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
            })),
            "tools/list" => Ok(json!({ "tools": tool_definitions() })),
            "tools/call" => call_tool(&params),
            "ping" => Ok(json!({})),
            other => Err(format!("未知方法：{other}")),
        };
        let payload = match response {
            Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
            Err(error) => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32603, "message": error },
            }),
        };
        let _ = writeln!(stdout, "{payload}");
        let _ = stdout.flush();
    }
}

fn tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "search_text",
            "description": "按 .gitignore 规则递归搜索文本，返回 文件/行号/列/预览。适合替代 grep -rn。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "正则（regex=true，默认）或字面量" },
                    "root": { "type": "string", "description": "搜索根目录，默认当前工作目录" },
                    "regex": { "type": "boolean" },
                    "caseSensitive": { "type": "boolean" },
                    "maxResults": { "type": "integer" },
                    "globs": { "type": "array", "items": { "type": "string" }, "description": "只搜匹配的文件，如 [\"*.ts\"]" }
                },
                "required": ["pattern"]
            }
        }),
        json!({
            "name": "list_files",
            "description": "按 .gitignore 规则枚举文件路径（不含目录）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string" },
                    "maxResults": { "type": "integer" },
                    "globs": { "type": "array", "items": { "type": "string" } }
                }
            }
        }),
        json!({
            "name": "repo_stats",
            "description": "统计文件数、总字节数与按扩展名分布。",
            "inputSchema": {
                "type": "object",
                "properties": { "root": { "type": "string" } }
            }
        }),
        json!({
            "name": "dir_stats",
            "description": "按目录汇总体积与文件数（默认深度 2），用来判断扫描范围/找体积大头。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string" },
                    "depth": { "type": "integer", "description": "目录深度，默认 2" },
                    "maxEntries": { "type": "integer", "description": "最多返回多少个目录，默认 40" }
                }
            }
        }),
        json!({
            "name": "artifact_audit",
            "description": "收工前自检：按声明检查产物是否存在、大小够不够、内容里有没有必须出现的片段。判据由 loop 的产物闸门权威执行，这里只是让 worker 先说清自己缺什么。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string", "description": "仓库根目录，默认当前工作目录" },
                    "artifacts": {
                        "type": "array",
                        "description": "产物声明：字符串路径，或 { path, minBytes, mustContain }",
                        "items": { "type": ["string", "object"] }
                    }
                },
                "required": ["artifacts"]
            }
        }),
        json!({
            "name": "diff_digest",
            "description": "把一段 git 改动压成有上限的摘要（每文件增删行数 + 少量新增行样本），用来给评审/审计看 diff，而不是把整个 patch 塞进上下文。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string", "description": "仓库根目录，默认当前工作目录" },
                    "rev": { "type": "string", "description": "对比基线，默认 HEAD" },
                    "maxFiles": { "type": "integer", "description": "最多返回多少个文件，默认 30（上限 200）" },
                    "sampleLines": { "type": "integer", "description": "每个文件最多给几行新增内容，默认 8（上限 40）" }
                }
            }
        }),
        json!({
            "name": "session_search",
            "description": "在 pi 的会话记录（JSONL）里跨会话搜索文本，返回 会话id/项目/角色/预览。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pattern": { "type": "string" },
                    "root": { "type": "string", "description": "会话根目录，默认 ~/.pi/agent/sessions" },
                    "regex": { "type": "boolean" },
                    "caseSensitive": { "type": "boolean" },
                    "role": { "type": "string", "description": "只看某个角色（user/assistant）" },
                    "maxResults": { "type": "integer" },
                    "maxSessions": { "type": "integer", "description": "最多扫多少个会话文件，默认 400" }
                },
                "required": ["pattern"]
            }
        }),
    ]
}

fn call_tool(params: &Value) -> Result<Value, String> {
    let name = params.get("name").and_then(Value::as_str).ok_or("缺少 tool name")?;
    let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
    let started = Instant::now();
    let body = match name {
        "search_text" => search_text(&args)?,
        "list_files" => list_files(&args)?,
        "repo_stats" => repo_stats(&args)?,
        "dir_stats" => dir_stats(&args)?,
        "session_search" => session_search(&args)?,
        "diff_digest" => diff_digest(&args)?,
        "artifact_audit" => artifact_audit(&args)?,
        other => return Err(format!("未知工具：{other}")),
    };
    let mut result = body;
    if let Some(object) = result.as_object_mut() {
        object.insert("elapsedMs".to_string(), json!(started.elapsed().as_millis() as u64));
    }
    Ok(json!({
        "content": [{ "type": "text", "text": serde_json::to_string(&result).map_err(|e| e.to_string())? }],
        "isError": false,
    }))
}

/// diff 摘要的默认与上限：评审要的是"改在哪儿、改了多少"，不是整个 patch。
const DEFAULT_DIGEST_FILES: usize = 30;
const MAX_DIGEST_FILES: usize = 200;
const DEFAULT_SAMPLE_LINES: usize = 8;
const MAX_SAMPLE_LINE_CHARS: usize = 160;

fn run_git(root: &std::path::Path, args: &[&str]) -> Result<String, String> {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .output()
        .map_err(|error| format!("跑 git 失败：{error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(format!("git {} 退出码 {:?}：{}", args.first().copied().unwrap_or(""), output.status.code(), stderr));
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

/// 解析 `git diff --numstat`：增、删、路径。二进制文件的增删是 "-"，按 0 计入。
fn parse_numstat(text: &str) -> Vec<(String, u64, u64)> {
    let mut out = Vec::new();
    for line in text.lines() {
        let mut parts = line.splitn(3, '\t');
        let added = parts.next().unwrap_or("");
        let removed = parts.next().unwrap_or("");
        let path = parts.next().unwrap_or("").trim();
        if path.is_empty() {
            continue;
        }
        let parse = |value: &str| value.trim().parse::<u64>().unwrap_or(0);
        out.push((path.to_string(), parse(added), parse(removed)));
    }
    out
}

/// 从 `-U0` 的 patch 里抠出新增行样本。只看 '+" 开头且不是文件头的那几行。
fn added_samples(patch: &str, limit: usize) -> Vec<String> {
    let mut out = Vec::new();
    for line in patch.lines() {
        if out.len() >= limit {
            break;
        }
        if !line.starts_with('+') || line.starts_with("+++") {
            continue;
        }
        let body: String = line.chars().skip(1).take(MAX_SAMPLE_LINE_CHARS).collect();
        let trimmed = body.trim_end();
        if trimmed.trim().is_empty() {
            continue;
        }
        out.push(trimmed.to_string());
    }
    out
}

fn diff_digest(args: &Value) -> Result<Value, String> {
    let root = root_of(args);
    let rev = args
        .get("rev")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("HEAD");
    let max_files = args
        .get("maxFiles")
        .and_then(Value::as_u64)
        .map(|value| (value as usize).clamp(1, MAX_DIGEST_FILES))
        .unwrap_or(DEFAULT_DIGEST_FILES);
    let sample_lines = args
        .get("sampleLines")
        .and_then(Value::as_u64)
        .map(|value| (value as usize).clamp(1, 40))
        .unwrap_or(DEFAULT_SAMPLE_LINES);

    let mut files = parse_numstat(&run_git(&root, &["diff", "--numstat", rev])?);
    // 改动最大的排前面：被截断的时候，先看到的一定是最该看的那几个文件。
    files.sort_by(|left, right| (right.1 + right.2).cmp(&(left.1 + left.2)));

    let total_added: u64 = files.iter().map(|(_, added, _)| *added).sum();
    let total_removed: u64 = files.iter().map(|(_, _, removed)| *removed).sum();
    let file_count = files.len();

    let mut digests = Vec::new();
    for (path, added, removed) in files.iter().take(max_files) {
        let patch = run_git(&root, &["diff", "-U0", rev, "--", path]).unwrap_or_default();
        digests.push(json!({
            "path": path,
            "added": added,
            "removed": removed,
            "sample": added_samples(&patch, sample_lines),
        }));
    }

    Ok(json!({
        "rev": rev,
        "fileCount": file_count,
        "returnedFiles": digests.len(),
        "truncated": file_count > digests.len(),
        "totalAdded": total_added,
        "totalRemoved": total_removed,
        "files": digests,
    }))
}

/// 单次最多扫这么多字节：产物内容检查只需要看开头，读全文件会把审计变成一次 IO 事故。
const MAX_ARTIFACT_SCAN_BYTES: usize = 512 * 1024;

fn artifact_audit(args: &Value) -> Result<Value, String> {
    let root = root_of(args);
    let specs = args
        .get("artifacts")
        .and_then(Value::as_array)
        .ok_or("artifacts 必须是数组")?;
    let mut problems: Vec<String> = Vec::new();
    for spec in specs {
        let (path, min_bytes, needles) = match spec {
            Value::String(value) => (value.trim().to_string(), None, Vec::new()),
            Value::Object(object) => {
                let path = object.get("path").and_then(Value::as_str).unwrap_or("").trim().to_string();
                let min_bytes = object.get("minBytes").and_then(Value::as_u64);
                let needles = object
                    .get("mustContain")
                    .map(|value| match value {
                        Value::String(text) => vec![text.clone()],
                        Value::Array(items) => items.iter().filter_map(|item| item.as_str().map(str::to_string)).collect(),
                        _ => Vec::new(),
                    })
                    .unwrap_or_default();
                (path, min_bytes, needles)
            }
            _ => return Err("artifacts 的每一项必须是字符串或对象".into()),
        };
        if path.is_empty() || path.starts_with('/') || path.contains("..") || path.contains(':') {
            return Err(format!("产物路径不合法：{path}"));
        }
        let file = root.join(&path);
        if !file.exists() {
            problems.push(format!("缺失 {path}"));
            continue;
        }
        let size = std::fs::metadata(&file).map(|meta| meta.len()).unwrap_or(0);
        if file.is_dir() {
            problems.push(format!("是目录 {path}"));
            continue;
        }
        if let Some(min) = min_bytes {
            if size < min {
                problems.push(format!("太小 {path}（{size} < {min} 字节）"));
                continue;
            }
        }
        if needles.is_empty() {
            continue;
        }
        let content = std::fs::read(&file)
            .map(|bytes| String::from_utf8_lossy(&bytes[..bytes.len().min(MAX_ARTIFACT_SCAN_BYTES)]).to_string())
            .unwrap_or_default();
        for needle in needles {
            if !content.contains(&needle) {
                problems.push(format!("内容缺 \"{needle}\" 于 {path}"));
            }
        }
    }
    let mut kinds: Vec<String> = problems
        .iter()
        .map(|problem| problem.split_whitespace().take(2).collect::<Vec<_>>().join(" "))
        .collect();
    kinds.sort();
    Ok(json!({
        "ok": problems.is_empty(),
        "problems": problems,
        "fingerprint": if problems.is_empty() { "artifact:ok".to_string() } else { format!("artifact:{}", kinds.join("|")) },
    }))
}

fn root_of(args: &Value) -> PathBuf {
    match args.get("root").and_then(Value::as_str) {
        Some(root) if !root.trim().is_empty() => PathBuf::from(root),
        _ => std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
    }
}

fn max_results_of(args: &Value) -> u64 {
    args.get("maxResults")
        .and_then(Value::as_u64)
        .map(|value| value.min(MAX_MAX_RESULTS))
        .filter(|value| *value > 0)
        .unwrap_or(DEFAULT_MAX_RESULTS)
}

fn glob_set_of(args: &Value) -> Result<Option<Vec<String>>, String> {
    let Some(globs) = args.get("globs") else { return Ok(None) };
    let Some(array) = globs.as_array() else { return Err("globs 必须是字符串数组".into()) };
    let mut out = Vec::new();
    for entry in array {
        let Some(glob) = entry.as_str() else { return Err("globs 只能是字符串".into()) };
        out.push(glob.to_string());
    }
    if out.is_empty() {
        return Ok(None);
    }
    Ok(Some(out))
}

/** 编译好的 glob：只支持 * ? **，够用于 include 过滤，不引额外依赖。 */
struct Glob {
    regex: regex::Regex,
    /** 不含 '/' 的 glob（如 *.ts）只比文件名，否则比相对路径。 */
    match_path: bool,
}

fn compile_globs(globs: &[String]) -> Result<Vec<Glob>, String> {
    let mut compiled = Vec::with_capacity(globs.len());
    for glob in globs {
        let mut pattern = String::from("^");
        let chars: Vec<char> = glob.chars().collect();
        let mut index = 0;
        while index < chars.len() {
            match chars[index] {
                '*' => {
                    if index + 1 < chars.len() && chars[index + 1] == '*' {
                        pattern.push_str(".*");
                        index += 1;
                    } else {
                        pattern.push_str("[^/]*");
                    }
                }
                '?' => pattern.push_str("[^/]"),
                // 正则元字符一律转义，glob 里出现它们是字面量。
                other @ ('.' | '+' | '(' | ')' | '|' | '[' | ']' | '{' | '}' | '^' | '$' | '\\') => {
                    pattern.push('\\');
                    pattern.push(other);
                }
                other => pattern.push(other),
            }
            index += 1;
        }
        pattern.push('$');
        let regex = RegexBuilder::new(&pattern)
            .case_insensitive(true)
            .build()
            .map_err(|error| format!("glob 无效 {glob}: {error}"))?;
        compiled.push(Glob { regex, match_path: glob.contains('/') });
    }
    Ok(compiled)
}

fn globs_match(globs: &[Glob], relative: &str) -> bool {
    let normalized = relative.replace('\\', "/");
    let file_name = normalized.rsplit('/').next().unwrap_or(&normalized);
    globs.iter().any(|glob| {
        let target = if glob.match_path { normalized.as_str() } else { file_name };
        glob.regex.is_match(target)
    })
}

fn build_walker(root: &Path) -> WalkBuilder {
    let mut builder = WalkBuilder::new(root);
    builder
        // 走 .gitignore / .ignore / git exclude，与开发者的直觉一致。
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .hidden(true)
        .follow_links(false)
        // require_git 默认是 true：那样只有"在 git 仓库里"才认 .gitignore。
        // 我们的场景常常是裸目录 / 拷贝出来的构建树，必须关掉，否则规则静默失效。
        .require_git(false)
        .parents(true);
    builder
}

fn search_text(args: &Value) -> Result<Value, String> {
    let pattern = args.get("pattern").and_then(Value::as_str).ok_or("缺少 pattern")?;
    if pattern.chars().count() > MAX_PATTERN_CHARS {
        return Err(format!("pattern 超过 {MAX_PATTERN_CHARS} 字符"));
    }
    let literal = args.get("regex").and_then(Value::as_bool) == Some(false);
    let case_sensitive = args.get("caseSensitive").and_then(Value::as_bool).unwrap_or(false);
    let max_results = max_results_of(args);
    let globs = glob_set_of(args)?.map(|globs| compile_globs(&globs)).transpose()?;
    let root = root_of(args);

    let escaped = regex::escape(pattern);
    let source = if literal { escaped } else { pattern.to_string() };
    let regex = RegexBuilder::new(&source)
        .case_insensitive(!case_sensitive)
        .build()
        .map_err(|error| format!("正则无效：{error}"))?;

    let mut matches = Vec::new();
    let mut files_scanned = 0u64;
    let mut truncated = false;
    for entry in build_walker(&root).build().flatten() {
        if matches.len() as u64 >= max_results {
            truncated = true;
            break;
        }
        let path = entry.path();
        if !entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) {
            continue;
        }
        let relative = path.strip_prefix(&root).unwrap_or(path).to_string_lossy().to_string();
        if let Some(globs) = &globs {
            if !globs_match(globs, &relative) {
                continue;
            }
        }
        let Ok(metadata) = entry.metadata() else { continue };
        if metadata.len() > MAX_FILE_BYTES {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(path) else { continue };
        files_scanned += 1;
        for (index, line) in content.lines().enumerate() {
            if matches.len() as u64 >= max_results {
                truncated = true;
                break;
            }
            if let Some(found) = regex.find(line) {
                let preview: String = line.chars().take(MAX_PREVIEW_CHARS).collect();
                matches.push(json!({
                    "path": relative,
                    "line": index + 1,
                    "column": found.start() + 1,
                    "text": preview,
                }));
            }
        }
    }

    Ok(json!({
        "matches": matches,
        "filesScanned": files_scanned,
        "truncated": truncated,
        "root": root.to_string_lossy(),
    }))
}

fn list_files(args: &Value) -> Result<Value, String> {
    let max_results = max_results_of(args);
    let globs = glob_set_of(args)?.map(|globs| compile_globs(&globs)).transpose()?;
    let root = root_of(args);
    let mut files = Vec::new();
    let mut truncated = false;
    for entry in build_walker(&root).build().flatten() {
        if files.len() as u64 >= max_results {
            truncated = true;
            break;
        }
        if !entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) {
            continue;
        }
        let relative = entry.path().strip_prefix(&root).unwrap_or(entry.path()).to_string_lossy().to_string();
        if let Some(globs) = &globs {
            if !globs_match(globs, &relative) {
                continue;
            }
        }
        files.push(relative);
    }
    Ok(json!({ "files": files, "truncated": truncated, "root": root.to_string_lossy() }))
}

/** 按目录汇总（默认深度 2）：回答"体积大头在哪"，避免盲目遍历整棵树。 */
fn dir_stats(args: &Value) -> Result<Value, String> {
    use std::collections::BTreeMap;
    let root = root_of(args);
    let depth = args.get("depth").and_then(Value::as_u64).map(|value| value.clamp(1, 8) as usize).unwrap_or(2);
    let max_entries = args
        .get("maxEntries")
        .and_then(Value::as_u64)
        .map(|value| value.clamp(1, 500) as usize)
        .unwrap_or(40);

    let mut by_dir: BTreeMap<String, (u64, u64)> = BTreeMap::new();
    for entry in build_walker(&root).build().flatten() {
        if !entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) {
            continue;
        }
        let Ok(metadata) = entry.metadata() else { continue };
        let relative = entry.path().strip_prefix(&root).unwrap_or(entry.path());
        let mut parts: Vec<String> = relative
            .parent()
            .map(|parent| {
                parent
                    .components()
                    .map(|component| component.as_os_str().to_string_lossy().to_string())
                    .collect()
            })
            .unwrap_or_default();
        parts.truncate(depth);
        let key = if parts.is_empty() { ".".to_string() } else { parts.join("/") };
        let slot = by_dir.entry(key).or_insert((0, 0));
        slot.0 += 1;
        slot.1 += metadata.len();
    }

    let mut rows: Vec<(String, (u64, u64))> = by_dir.into_iter().collect();
    rows.sort_by(|a, b| b.1 .1.cmp(&a.1 .1));
    let total: u64 = rows.iter().map(|(_, (_, size))| size).sum();
    let dirs: Vec<Value> = rows
        .into_iter()
        .take(max_entries)
        .map(|(dir, (files, bytes))| json!({ "dir": dir, "files": files, "bytes": bytes }))
        .collect();
    Ok(json!({ "dirs": dirs, "totalBytes": total, "depth": depth, "root": root.to_string_lossy() }))
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

/** 会话根目录：显式 root > ~/.pi/agent/sessions。 */
fn sessions_root(args: &Value) -> Result<PathBuf, String> {
    if let Some(root) = args.get("root").and_then(Value::as_str) {
        if !root.trim().is_empty() {
            return Ok(PathBuf::from(root));
        }
    }
    // 和 TS 侧的 getAgentDir() 对齐：允许 PI_CODING_AGENT_DIR 改写 agent home。
    if let Some(agent_dir) = std::env::var_os("PI_CODING_AGENT_DIR") {
        let path = PathBuf::from(agent_dir);
        if !path.as_os_str().is_empty() {
            return Ok(path.join("sessions"));
        }
    }
    let home = home_dir().ok_or("拿不到用户目录，请显式传 root")?;
    Ok(home.join(".pi").join("agent").join("sessions"))
}

/** 把一条 message 的 content 摊成纯文本（字符串或 text 块数组）。 */
fn message_text(message: &Value) -> Option<(&str, String)> {
    let role = message.get("role").and_then(Value::as_str).unwrap_or("");
    let content = message.get("content")?;
    if let Some(text) = content.as_str() {
        return Some((role, text.to_string()));
    }
    let blocks = content.as_array()?;
    let mut text = String::new();
    for block in blocks {
        if block.get("type").and_then(Value::as_str) == Some("text") {
            if let Some(piece) = block.get("text").and_then(Value::as_str) {
                text.push_str(piece);
                text.push('\n');
            }
        }
    }
    Some((role, text))
}

/**
 * 跨会话搜索：pi 的会话是 JSONL，一行一条。逐行解析太慢，先用前缀过滤
 * （只有 type=message 的行才进 serde_json），大目录也能保持毫秒级。
 */
fn session_search(args: &Value) -> Result<Value, String> {
    let pattern = args.get("pattern").and_then(Value::as_str).ok_or("缺少 pattern")?;
    if pattern.chars().count() > MAX_PATTERN_CHARS {
        return Err(format!("pattern 超过 {MAX_PATTERN_CHARS} 字符"));
    }
    let literal = args.get("regex").and_then(Value::as_bool) == Some(false);
    let case_sensitive = args.get("caseSensitive").and_then(Value::as_bool).unwrap_or(false);
    let role_filter = args.get("role").and_then(Value::as_str).map(|value| value.to_lowercase());
    let max_results = max_results_of(args);
    let max_sessions = args
        .get("maxSessions")
        .and_then(Value::as_u64)
        .map(|value| value.clamp(1, 5_000) as usize)
        .unwrap_or(400);
    let root = sessions_root(args)?;

    let source = if literal { regex::escape(pattern) } else { pattern.to_string() };
    let regex = RegexBuilder::new(&source)
        .case_insensitive(!case_sensitive)
        .build()
        .map_err(|error| format!("正则无效：{error}"))?;

    let mut results = Vec::new();
    let mut sessions_scanned = 0u64;
    let mut truncated = false;

    // 会话文件是两层：sessions/<项目目录>/<时间戳>_<id>.jsonl，用 walker 一次遍历。
    for entry in build_walker(&root).build().flatten() {
        if sessions_scanned as usize >= max_sessions {
            truncated = true;
            break;
        }
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("jsonl") {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(path) else { continue };
        sessions_scanned += 1;
        let mut session_id: Option<String> = None;
        let mut cwd: Option<String> = None;
        for line in content.lines() {
            if results.len() as u64 >= max_results {
                truncated = true;
                break;
            }
            let trimmed = line.trim_start();
            // 用"包含"而不是"以…开头"判类型：上游是紧凑 JSON 且 type 在前，但
            // serde_json::json! 生成的键是排序过的（cwd 在 type 前面），
            // 依赖顺序的判据会把别人的合法会话文件整份漏掉。
            if trimmed.contains("\"type\":\"session\"") {
                // 会话头：只为拿 id / cwd 展示用。
                if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
                    session_id = value.get("id").and_then(Value::as_str).map(str::to_string);
                    cwd = value.get("cwd").and_then(Value::as_str).map(str::to_string);
                }
                continue;
            }
            if !trimmed.contains("\"type\":\"message\"") {
                continue;
            }
            let Ok(value) = serde_json::from_str::<Value>(trimmed) else { continue };
            let Some(message) = value.get("message") else { continue };
            let Some((role, text)) = message_text(message) else { continue };
            if let Some(filter) = &role_filter {
                if role.to_lowercase() != *filter {
                    continue;
                }
            }
            if let Some(found) = regex.find(&text) {
                let start = text[..found.start()].rfind('\n').map(|index| index + 1).unwrap_or(0);
                let preview: String = text[start..].chars().take(MAX_PREVIEW_CHARS).collect();
                results.push(json!({
                    "sessionId": session_id,
                    "cwd": cwd,
                    "role": role,
                    "timestamp": value.get("timestamp"),
                    "column": found.start() - start + 1,
                    "text": preview,
                    "path": path.to_string_lossy(),
                }));
            }
        }
        if truncated {
            break;
        }
    }

    Ok(json!({
        "matches": results,
        "sessionsScanned": sessions_scanned,
        "truncated": truncated,
        "root": root.to_string_lossy(),
    }))
}

fn repo_stats(args: &Value) -> Result<Value, String> {
    use std::collections::BTreeMap;
    let root = root_of(args);
    let mut by_extension: BTreeMap<String, (u64, u64)> = BTreeMap::new();
    let mut files = 0u64;
    let mut bytes = 0u64;
    for entry in build_walker(&root).build().flatten() {
        if !entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) {
            continue;
        }
        let Ok(metadata) = entry.metadata() else { continue };
        files += 1;
        bytes += metadata.len();
        let extension = entry
            .path()
            .extension()
            .map(|value| value.to_string_lossy().to_lowercase())
            .unwrap_or_else(|| "(none)".to_string());
        let slot = by_extension.entry(extension).or_insert((0, 0));
        slot.0 += 1;
        slot.1 += metadata.len();
    }
    let mut top: Vec<(String, (u64, u64))> = by_extension.into_iter().collect();
    top.sort_by(|a, b| b.1 .1.cmp(&a.1 .1));
    let by_ext: Vec<Value> = top
        .into_iter()
        .take(20)
        .map(|(ext, (count, size))| json!({ "ext": ext, "files": count, "bytes": size }))
        .collect();
    Ok(json!({
        "files": files,
        "bytes": bytes,
        "byExtension": by_ext,
        "root": root.to_string_lossy(),
    }))
}

#[cfg(test)]
mod digest_tests {
    use super::*;

    #[test]
    fn numstat_跳过空路径且二进制按0计() {
        let text = "12\t3\tsrc/main.rs\n-\t-\tassets/logo.png\n\n5\t0\tdocs/readme.md\n";
        let files = parse_numstat(text);
        assert_eq!(files.len(), 3);
        assert_eq!(files[0], ("src/main.rs".to_string(), 12, 3));
        assert_eq!(files[1], ("assets/logo.png".to_string(), 0, 0));
        assert_eq!(files[2], ("docs/readme.md".to_string(), 5, 0));
    }

    #[test]
    fn 新增样本只取加号行且不取文件头() {
        let patch = "+++ b/src/main.rs\n@@ -1 +1 @@\n-old\n+new line\n+\n+second";
        let samples = added_samples(patch, 8);
        assert_eq!(samples, vec!["new line".to_string(), "second".to_string()]);
    }

    #[test]
    fn 新增样本有上限且单行截断() {
        let long = "x".repeat(MAX_SAMPLE_LINE_CHARS + 50);
        let patch = format!("+{long}\n+two\n+three");
        let samples = added_samples(&patch, 2);
        assert_eq!(samples.len(), 2);
        assert_eq!(samples[0].chars().count(), MAX_SAMPLE_LINE_CHARS);
    }

    #[test]
    fn 产物自检分别报缺失_太小_内容不符() {
        let dir = std::env::temp_dir().join(format!("piforge-audit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("docs")).expect("mkdir");
        std::fs::write(dir.join("docs/readme.md"), "npm run dev\n").expect("write");

        let report = artifact_audit(&json!({
            "root": dir.to_string_lossy(),
            "artifacts": ["docs/none.md", { "path": "docs/readme.md", "minBytes": 999 }, { "path": "docs/readme.md", "mustContain": ["启动说明"] }]
        }))
        .expect("audit");
        assert_eq!(report["ok"], false);
        let problems = report["problems"].as_array().expect("problems");
        assert_eq!(problems.len(), 3);
        assert!(report["fingerprint"].as_str().unwrap().starts_with("artifact:"));

        let good = artifact_audit(&json!({
            "root": dir.to_string_lossy(),
            "artifacts": [{ "path": "docs/readme.md", "minBytes": 3, "mustContain": ["npm run dev"] }]
        }))
        .expect("audit");
        assert_eq!(good["ok"], true);
        assert_eq!(good["fingerprint"], "artifact:ok");

        let traversal = artifact_audit(&json!({ "root": dir.to_string_lossy(), "artifacts": ["../escape"] }));
        assert!(traversal.is_err(), "越界路径必须拒绝");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn 真仓库上能出摘要且按改动量排序() {
        let dir = std::env::temp_dir().join(format!("piforge-digest-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        let git = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .arg("-C")
                .arg(&dir)
                .args(args)
                .output()
                .expect("git");
            assert!(status.status.success(), "git {:?} 失败", args);
        };
        git(&["init", "-q"]);
        git(&["config", "user.email", "t@example.com"]);
        git(&["config", "user.name", "t"]);
        std::fs::write(dir.join("a.txt"), "one\n").expect("write a");
        std::fs::write(dir.join("b.txt"), "one\n").expect("write b");
        git(&["add", "."]);
        git(&["commit", "-qm", "init"]);
        std::fs::write(dir.join("a.txt"), "one\ntwo\nthree\n").expect("write a2");
        std::fs::write(dir.join("b.txt"), "one\ntwo\n").expect("write b2");
        git(&["add", "."]);

        let digest = diff_digest(&json!({ "root": dir.to_string_lossy() })).expect("digest");
        assert_eq!(digest["fileCount"], 2);
        assert_eq!(digest["totalAdded"], 3);
        assert_eq!(digest["files"][0]["path"], "a.txt", "改动最大的排最前");
        assert_eq!(digest["files"][0]["added"], 2);
        assert!(digest["files"][0]["sample"].as_array().is_some());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
