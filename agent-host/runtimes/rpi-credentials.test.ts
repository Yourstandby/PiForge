import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildRpiConfigEnv,
  buildRpiCredentialEnv,
  describeRpiStartupFailure,
  readPiApiKeys,
} from "./rpi-credentials.ts";

function withAuthFile(content: string, run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "piforge-auth-"));
  const path = join(dir, "auth.json");
  writeFileSync(path, content, "utf8");
  try {
    run(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("readPiApiKeys: 只认 api_key 形状，OAuth 条目跳过", () => {
  withAuthFile(
    JSON.stringify({
      openai: { type: "api_key", key: "sk-1" },
      anthropic: { type: "api_key", apiKey: "ak-2" },
      google: { type: "oauth", accessToken: "should-not-leak" },
      broken: "not-an-object",
      empty: { type: "api_key", key: "   " },
    }),
    (path) => {
      assert.deepEqual(readPiApiKeys(path), { openai: "sk-1", anthropic: "ak-2" });
    },
  );
});

test("readPiApiKeys: 文件缺失或坏 JSON 都返回空，不抛异常", () => {
  assert.deepEqual(readPiApiKeys(join(tmpdir(), "definitely-missing-auth.json")), {});
  withAuthFile("{not json", (path) => {
    assert.deepEqual(readPiApiKeys(path), {});
  });
});

test("buildRpiCredentialEnv: 按 provider 映射到环境变量名", () => {
  withAuthFile(JSON.stringify({ openai: { type: "api_key", key: "sk-1" } }), (path) => {
    const result = buildRpiCredentialEnv({
      authPath: path,
      listEnvVars: (provider) => (provider === "openai" ? ["OPENAI_API_KEY"] : []),
    });
    assert.deepEqual(result.env, { OPENAI_API_KEY: "sk-1" });
    assert.deepEqual(result.providers, ["openai"]);
    assert.deepEqual(result.unmapped, []);
  });
});

test("buildRpiCredentialEnv: 没有环境变量名的 provider 记为 unmapped", () => {
  withAuthFile(JSON.stringify({ weird: { type: "api_key", key: "x" } }), (path) => {
    const result = buildRpiCredentialEnv({ authPath: path, listEnvVars: () => [] });
    assert.deepEqual(result.env, {});
    assert.deepEqual(result.unmapped, ["weird"]);
  });
});

test("buildRpiConfigEnv: 让 rpi 直接读 pi 的 agent 目录", () => {
  assert.deepEqual(buildRpiConfigEnv("D:/home/.pi/agent"), {
    RPI_CODING_AGENT_DIR: "D:/home/.pi/agent",
  });
});

test("describeRpiStartupFailure: 没凭据时给能照做的中文", () => {
  assert.match(
    describeRpiStartupFailure(
      "error: No API key. Set one of: models.json apiKey, OPENAI_API_KEY ...\nProvide credentials via ...",
    ),
    /登录一个 provider/,
  );
  assert.equal(describeRpiStartupFailure("boom"), "boom");
});
