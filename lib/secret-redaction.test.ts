import assert from "node:assert/strict";
import test from "node:test";
import {
  MIN_SECRET_LENGTH,
  collectSecrets,
  describeSecrets,
  maskSecret,
  redactDeep,
  redactText,
} from "./secret-redaction.ts";

test("collectSecrets 只收名字像密钥、且长度够的变量", () => {
  const found = collectSecrets({
    OPENAI_API_KEY: "sk-abcdefghijklmnop",
    GH_TOKEN: "ghp_1234567890",
    DB_PASSWORD: "short",
    HOME: "/home/x",
    UNRELATED: "aaaaaaaaaaaaaaaa",
  });
  assert.deepEqual(found.map((s) => s.name), ["OPENAI_API_KEY", "GH_TOKEN"]);
});

test("collectSecrets 长的排前面（一个密钥是另一个前缀时不留残片）", () => {
  const found = collectSecrets({ A_TOKEN: "sk-abcdefghij", B_TOKEN: "sk-abcdefghijklmnop" });
  assert.deepEqual(found.map((s) => s.value), ["sk-abcdefghijklmnop", "sk-abcdefghij"]);
});

test("maskSecret 留前缀后缀，短值整体星号化", () => {
  assert.equal(maskSecret("sk-abcdef123456"), "sk-…56");
  assert.equal(maskSecret("short"), "***");
  assert.ok(!maskSecret("sk-abcdef123456").includes("abcdef"));
});

test("redactText 替换所有出现处，正常文本不动", () => {
  const secrets = [{ name: "OPENAI_API_KEY", value: "sk-abcdef123456" }];
  const text = "key=sk-abcdef123456 and again sk-abcdef123456 end";
  const out = redactText(text, secrets);
  assert.equal(out, "key=sk-…56 and again sk-…56 end");
  assert.equal(redactText("nothing secret", secrets), "nothing secret");
});

test("redactDeep 走遍嵌套结构，非字符串原样", () => {
  const secrets = [{ name: "GH_TOKEN", value: "ghp_1234567890" }];
  const input = { a: "x ghp_1234567890 y", b: ["ghp_1234567890", 42, true], c: { d: "ghp_1234567890" } };
  const out = redactDeep(input, secrets);
  assert.equal(out.a, "x ghp…90 y");
  assert.equal(out.b[0], "ghp…90");
  assert.equal(out.b[1], 42);
  assert.equal(out.c.d, "ghp…90");
});

test("redactDeep 幂等；describeSecrets 不泄露真值", () => {
  const secrets = [{ name: "NOTION_TOKEN", value: "secret_abcdefghijkl" }];
  const once = redactDeep({ text: "secret_abcdefghijkl" }, secrets);
  assert.deepEqual(redactDeep(once, secrets), once);
  const lines = describeSecrets(secrets);
  assert.deepEqual(lines, ["NOTION_TOKEN = sec…kl"]);
  assert.ok(!lines.join().includes("abcdefghijkl"));
});

test("阈值常量自洽", () => {
  assert.equal(MIN_SECRET_LENGTH, 8);
});
