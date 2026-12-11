#!/usr/bin/env node
/**
 * vendor 改写器：把 dsh-superagent core 里的「参数属性」改成「显式字段 + 普通参数」。
 *
 * 为什么需要：PiForge 的 `node --test` 直接跑 `.ts`，Node 24 的类型擦除是 strip-only 模式，
 * 遇到 `constructor(private readonly x: T)` 会抛 ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX。
 * 上游 core 用了这种写法，必须机械改写才能在不引入编译步骤的情况下被测试与运行时加载。
 *
 * 改写规则（语义等价，是 vendor 副本唯一允许的差异，见 packages/superagent-core/UPSTREAM.md）：
 *   constructor(a: A, private readonly tickets: Tickets) { super(a) }
 *   →
 *   private readonly tickets: Tickets
 *   constructor(a: A, tickets: Tickets) { super(a); this.tickets = tickets }
 *
 * 参数照留（body 里可能还直接用到它，比如 `this.repo = options.repo` 之后又写 options.x），
 * 只去掉修饰符。幂等：没有参数属性时不改任何字节。
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MODIFIERS = /^(?:(?:private|public|protected|readonly)\s+)+/;

/** 按顶层分隔符切分（忽略 () [] {} <> 内部）。 */
function splitTopLevel(text, separator) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const char of text) {
    if ("([{<".includes(char)) depth += 1;
    if (")]}>".includes(char)) depth -= 1;
    if (char === separator && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push(current);
  return parts;
}

function matchDelimiter(source, open) {
  const pairs = { "(": ")", "{": "}" };
  const closer = pairs[source[open]];
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === source[open]) depth += 1;
    if (source[i] === closer) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 找下一个「带参数属性的构造函数」，从 `from` 开始。 */
function nextConstructor(source, from) {
  let index = source.indexOf("constructor(", from);
  while (index !== -1) {
    const openParen = index + "constructor".length;
    const closeParen = matchDelimiter(source, openParen);
    if (closeParen === -1) return undefined;
    const params = splitTopLevel(source.slice(openParen + 1, closeParen), ",");
    if (params.some((param) => MODIFIERS.test(param.trim()))) {
      return { start: index, openParen, closeParen, params };
    }
    index = source.indexOf("constructor(", closeParen);
  }
  return undefined;
}

export function rewriteParameterProperties(source) {
  let out = source;
  let rewrites = 0;
  for (;;) {
    const found = nextConstructor(out, 0);
    if (!found) break;
    const { start, openParen, closeParen, params } = found;
    const fields = [];
    const kept = [];
    const assignments = [];
    for (const raw of params) {
      const param = raw.trim();
      if (!MODIFIERS.test(param)) {
        kept.push(param);
        continue;
      }
      const rest = param.replace(MODIFIERS, "").trim();
      const match = /^(\w+)\s*:\s*([\s\S]+?)(\s*=\s*[\s\S]+)?$/.exec(rest);
      if (!match) {
        kept.push(param);
        continue;
      }
      const modifiers = param.slice(0, param.length - rest.length).trim();
      fields.push(`${modifiers} ${match[1]}: ${match[2].trim()}\n`);
      assignments.push(`this.${match[1]} = ${match[1]}`);
      kept.push(rest);
    }
    const bodyStart = out.indexOf("{", closeParen);
    const bodyEnd = bodyStart === -1 ? -1 : matchDelimiter(out, bodyStart);
    if (bodyStart === -1 || bodyEnd === -1) break;
    let body = out.slice(bodyStart + 1, bodyEnd);
    const call = `; ${assignments.join("; ")};`;
    const superCall = /\bsuper\(/.exec(body);
    if (superCall) {
      const superOpen = body.indexOf("(", superCall.index);
      const superClose = matchDelimiter(body, superOpen);
      body = `${body.slice(0, superClose + 1)}${call}${body.slice(superClose + 1)}`;
    } else {
      body = ` ${assignments.join("; ")};${body}`;
    }
    out = `${out.slice(0, start)}${fields.join("")}  constructor(${kept.join(", ")}) {${body}}${out.slice(bodyEnd + 1)}`;
    rewrites += fields.length;
  }
  return { source: out, rewrites };
}

if (process.argv[1]?.endsWith("vendor-rewrite.mjs")) {
  const root = join(import.meta.dirname, "..", "..", "packages", "superagent-core", "src", "core");
  let total = 0;
  for (const name of readdirSync(root).filter((entry) => entry.endsWith(".ts"))) {
    const file = join(root, name);
    const before = readFileSync(file, "utf8");
    const { source, rewrites } = rewriteParameterProperties(before);
    if (source !== before) writeFileSync(file, source);
    if (rewrites) console.log(`${name}: ${rewrites} 处参数属性 → 显式字段`);
    total += rewrites;
  }
  console.log(`done, ${total} 处`);
}
