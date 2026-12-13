/**
 * 极小的代码着色器（工具调用展开体用）。
 *
 * 为什么自己做：PiForge 明确没搬 T3 的 shiki 内核（见 `lib/markdown/t3/code/toggle.ts`），
 * 而工具展开体里全是命令和脚本 —— 一片纯灰字读起来比没有高亮还累。
 *
 * 目标是**接近 T3 那套 shiki 的观感**（不是语法树）：类别按 GitHub 主题的 scope 分，
 * 一个词的颜色由「它是什么」和「它旁边是什么」决定：
 *   关键字 / 内建命令 / 字符串 / 转义 / 注释 / 数字 / 常量 / 函数调用 / 属性 /
 *   变量 / 类型 / flag / 运算符 / 路径
 * 颜色只在 CSS 里（`--t3-code-*` 那组 `[data-code-token]` 规则），明暗两档一起变。
 */
export type CodeTokenKind =
  | "plain"
  | "keyword"
  | "builtin"
  | "string"
  | "escape"
  | "comment"
  | "number"
  | "constant"
  | "function"
  | "property"
  | "variable"
  | "type"
  | "flag"
  | "operator"
  | "path";

export interface CodeToken {
  readonly text: string;
  readonly kind: CodeTokenKind;
}

/** 语言关键字（控制流 / 声明 / shell 保留字）。 */
const KEYWORDS = new Set([
  "if", "then", "else", "elif", "fi", "for", "do", "done", "while", "case", "esac", "function",
  "return", "exit", "set", "unset", "local", "readonly", "export", "source", "import", "from",
  "const", "let", "var", "class", "extends", "new", "await", "async", "def", "lambda", "with",
  "as", "in", "try", "except", "finally", "raise", "yield", "pass", "not", "and", "or", "is",
  "this", "typeof", "interface", "type", "package", "struct", "func", "go", "defer", "range",
]);

/** 常量（布尔 / 空值），和关键字分开上色。 */
const CONSTANTS = new Set([
  "true", "false", "null", "undefined", "none", "None", "True", "False", "nil", "NaN", "Infinity",
]);

/** 命令名（T3 里这类走 function 色）。出现在行首或 `&&` `|` `;` 之后。 */
const COMMANDS = new Set([
  "cd", "ls", "cat", "echo", "grep", "rg", "sed", "awk", "find", "curl", "wget", "mkdir", "rm",
  "cp", "mv", "touch", "chmod", "chown", "ps", "kill", "git", "npm", "npx", "pnpm", "yarn",
  "node", "python", "python3", "pip", "pip3", "uv", "cargo", "rustc", "go", "deno", "bun",
  "docker", "kubectl", "make", "cmake", "tsc", "eslint", "vitest", "pytest", "source", "sudo",
  "apt", "brew", "winget", "powershell", "pwsh", "bash", "sh", "zsh",
]);

/** 内建函数 / 常见库对象。 */
const BUILTINS = new Set([
  "print", "len", "str", "int", "float", "list", "dict", "set", "range", "open", "enumerate",
  "zip", "map", "filter", "sorted", "sum", "min", "max", "abs", "round", "type", "isinstance",
  "console", "process", "require", "module", "exports", "JSON", "Object", "Array", "String",
  "Number", "Boolean", "Promise", "Math", "Date", "io", "os", "sys", "re", "json", "subprocess",
]);

/** 单 token 正则（位置分组，因为项目 tsc target 比 ES2018 低）：
 *  1 注释 2 字符串 3 数字 4 flag 5 变量 6 词 7 运算符 8 其他 */
const TOKEN_RE =
  /(#[^\n]*|\/\/[^\n]*|\/\*[\s\S]*?\*\/)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)|((?:[A-Za-z]:)?(?:[.~]?[/\\])[\w.-]+(?:[/\\][\w.-]+)*|\b[\w.-]+(?:[/\\][\w.-]+)+)|(\b\d+(?:\.\d+)?\b)|(\s--?[A-Za-z][\w-]*)|(\$\{?[A-Za-z_][\w]*\}?|\$[0-9@*#?])|([A-Za-z_$][\w$]*)|(&&|\|\||[|;=<>!+*/-]+)|([\s\S])/gu;

/** 命令位：行首，或紧跟这些分隔符之后。 */
const COMMAND_POSITION = /(^|\n|[|;&]\s*)\s*$/u;

/** 看起来像路径：带分隔符或 ./ 开头。 */
function looksLikePath(text: string): boolean {
  return text.includes("/") || text.includes("\\") || /^\.\.?\//u.test(text);
}

export function tokenizeCode(source: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let consumed = 0;

  const push = (text: string, kind: CodeTokenKind) => {
    if (text.length === 0) return;
    const last = tokens[tokens.length - 1];
    // 连续同类合并，否则 `&&` 这种每个字符一段，DOM 节点翻倍。
    if (last && last.kind === kind) {
      tokens[tokens.length - 1] = { text: last.text + text, kind };
      return;
    }
    tokens.push({ text, kind });
  };

  for (const match of source.matchAll(TOKEN_RE)) {
    const [whole, comment, string, pathToken, number, flag, variable, word, operator] = match;
    const before = source.slice(0, consumed);
    consumed += whole.length;

    if (comment !== undefined) {
      push(comment, "comment");
      continue;
    }
    if (string !== undefined) {
      push(string, "string");
      continue;
    }
    if (pathToken !== undefined && pathToken.length > 1) {
      push(pathToken, "path");
      continue;
    }
    if (number !== undefined) {
      push(number, "number");
      continue;
    }
    if (flag !== undefined) {
      push(" ", "plain");
      push(flag.trimStart(), "flag");
      continue;
    }
    if (variable !== undefined) {
      push(variable, "variable");
      continue;
    }
    if (operator !== undefined) {
      push(operator, "operator");
      continue;
    }
    if (word !== undefined) {
      const lower = word.toLowerCase();
      const after = source.slice(consumed, consumed + 1);
      if (CONSTANTS.has(word)) push(word, "constant");
      else if (KEYWORDS.has(word)) push(word, "keyword");
      else if (looksLikePath(before.slice(-1) + word)) push(word, "path");
      else if (COMMANDS.has(lower) && COMMAND_POSITION.test(before)) push(word, "function");
      else if (BUILTINS.has(lower)) push(word, "builtin");
      // `foo(` = 函数调用；`foo.bar` = 属性；`Foo` = 类型。
      else if (after === "(") push(word, "function");
      else if (/[.]$/u.test(before)) push(word, "property");
      else if (/^[A-Z][a-z]/u.test(word)) push(word, "type");
      else push(word, "plain");
      continue;
    }
    push(whole, "plain");
  }

  return tokens;
}

/** 字符串里的转义单独一段（`\n` `\t` `\"` 之类），拿 escape 色。 */
export function splitEscapes(token: CodeToken): CodeToken[] {
  if (token.kind !== "string") return [token];
  const parts: CodeToken[] = [];
  const re = /\\./gu;
  let last = 0;
  for (const match of token.text.matchAll(re)) {
    const at = match.index ?? 0;
    if (at > last) parts.push({ text: token.text.slice(last, at), kind: "string" });
    parts.push({ text: match[0], kind: "escape" });
    last = at + match[0].length;
  }
  if (last < token.text.length) parts.push({ text: token.text.slice(last), kind: "string" });
  return parts;
}
