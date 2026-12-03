/**
 * 「重活优先用 Rust 侧件」的提示词。
 *
 * 为什么需要这段：search_text 已经在工具表里（MCP 直接声明），但模型看到 bash
 * 时仍会本能地写 grep -rn —— 那条路要 fork、要手工排除 node_modules，而且默认
 * 不认 .gitignore。这段把「仓库级搜索优先用哪个工具」变成默认动作。
 *
 * 内容全是常量：保持 prompt 前缀稳定，不吃缓存命中率。
 */
export const RUST_CORE_GUIDELINES: string[] = [
  "仓库级搜索/文件枚举/体积统计优先用 search_text、list_files、repo_stats（MCP 工具）：单次遍历、默认遵守 .gitignore，比 grep -rn 快一个量级，也不需要手工 --exclude-dir。",
  "只有当需要管道、上下文行、二进制内容或复杂 shell 组合时，才回退到 bash 里的 grep/rg。",
  "统计仓库规模或判断扫描范围时用 repo_stats / dir_stats，别用 du -sh 遍历整棵树；dir_stats 能直接告诉你体积大头在哪个目录。",
  "查找历史会话里的内容用 session_search（跨会话搜 JSONL），不要用 grep 去遍历 sessions 目录。",
];
