import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderAgentEvents } from "./generate-agent-events.mjs";

const root = process.cwd();
const schema = JSON.parse(readFileSync(join(root, "contract", "agent-events.schema.json"), "utf8"));

/** 本文件只用到这几个关键字的迷你校验器；够验证 examples，不引依赖。 */
function validate(defs, node, value, path = "<event>") {
  if (node.$ref) return validate(defs, defs[node.$ref.split("/").pop()], value, path);
  if ("const" in node && value !== node.const) return `${path}: 应为 ${JSON.stringify(node.const)}`;
  if (node.enum && !node.enum.includes(value)) return `${path}: 不在枚举 ${node.enum.join("/")}`;
  if (node.type === "string" && typeof value !== "string") return `${path}: 应为 string`;
  if (node.type === "number" && typeof value !== "number") return `${path}: 应为 number`;
  if (node.type === "boolean" && typeof value !== "boolean") return `${path}: 应为 boolean`;
  if (node.type === "array") {
    if (!Array.isArray(value)) return `${path}: 应为 array`;
    for (const [i, item] of value.entries()) {
      const err = validate(defs, node.items ?? true, item, `${path}[${i}]`);
      if (err) return err;
    }
    return null;
  }
  if (node.type === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return `${path}: 应为 object`;
    const props = node.properties ?? {};
    for (const key of node.required ?? []) {
      if (!(key in value)) return `${path}: 缺少必填字段 ${key}`;
    }
    for (const [key, child] of Object.entries(value)) {
      if (!(key in props)) {
        if (node.additionalProperties === false) return `${path}: 出现未声明字段 ${key}`;
        continue;
      }
      const err = validate(defs, props[key], child, `${path}.${key}`);
      if (err) return err;
    }
  }
  return null;
}

test("生成物与 schema 一致", () => {
  const onDisk = readFileSync(join(root, "contract", "agent-events.generated.ts"), "utf8");
  assert.equal(onDisk, renderAgentEvents(schema));
});

test("每个事件定义都有 type 常量与可校验的 examples", () => {
  for (const name of schema.oneOf.map((entry) => entry.$ref.split("/").pop())) {
    const def = schema.$defs[name];
    assert.equal(typeof def.properties.type.const, "string", `${name} 缺 type 常量`);
    assert.ok(Array.isArray(def.examples) && def.examples.length > 0, `${name} 缺 examples`);
    for (const example of def.examples) {
      assert.equal(validate(schema.$defs, def, example), null, `${name} 的 example 不合法`);
    }
  }
});

test("校验器真的会拒绝：缺必填字段 / 多出未声明字段", () => {
  const def = schema.$defs.RunStartedEvent;
  assert.match(validate(schema.$defs, def, { type: "run.started" }) ?? "", /缺少必填字段/);
  assert.match(
    validate(schema.$defs, def, { type: "run.started", runId: "r1", sessionId: "s1", bogus: 1 }) ?? "",
    /未声明字段/
  );
});
