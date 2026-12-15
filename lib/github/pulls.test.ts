import assert from "node:assert/strict";
import { test } from "node:test";

import { fetchPulls, normalizePull, parseGitHubRemote } from "./pulls.ts";

test("remote 三种写法都能认出 owner/repo", () => {
  const cases = [
    "git@github.com:Yourstandby/PiForge.git",
    "https://github.com/Yourstandby/PiForge.git",
    "https://github.com/Yourstandby/PiForge",
    "ssh://git@github.com/Yourstandby/PiForge.git",
  ];
  for (const remote of cases) {
    assert.deepEqual(parseGitHubRemote(remote), { owner: "Yourstandby", repo: "PiForge", fullName: "Yourstandby/PiForge" }, remote);
  }
});

test("不是 github 的 remote 返回 null", () => {
  assert.equal(parseGitHubRemote("git@gitlab.com:o/r.git"), null);
  assert.equal(parseGitHubRemote("/local/path"), null);
});

test("四态：merged 优先于 closed，draft 只在 open 上", () => {
  assert.equal(normalizePull({ number: 1, title: "t", html_url: "u", state: "closed", merged_at: "x" })!.state, "merged");
  assert.equal(normalizePull({ number: 1, title: "t", html_url: "u", state: "closed", merged_at: null })!.state, "closed");
  assert.equal(normalizePull({ number: 1, title: "t", html_url: "u", state: "open", draft: true })!.state, "draft");
  assert.equal(normalizePull({ number: 1, title: "t", html_url: "u", state: "open" })!.state, "open");
});

test("缺字段的条目被丢掉，不生成半截行", () => {
  assert.equal(normalizePull({ title: "没有 number" }), null);
  assert.equal(normalizePull({ number: 2 }), null);
});

test("branch 过滤带 owner:branch，冒号不编码、斜杠保留", async () => {
  let seen = "";
  const fetchImpl = async (input: unknown) => {
    seen = String(input);
    return new Response("[]", { status: 200 });
  };
  const result = await fetchPulls(
    { owner: "o", repo: "r", fullName: "o/r" },
    { fetchImpl: fetchImpl as unknown as typeof fetch, branch: "feat/x" },
  );
  assert.equal(result.ok, true);
  assert.match(seen, /[?&]head=o:feat\/x(&|$)/);
});

test("直连不通且没 token 时自动退到公共镜像", async () => {
  const seen: string[] = [];
  const fetchImpl = async (input: unknown) => {
    seen.push(String(input));
    if (seen.length === 1) throw new TypeError("fetch failed");
    return new Response("[]", { status: 200 });
  };
  const result = await fetchPulls(
    { owner: "o", repo: "r", fullName: "o/r" },
    { fetchImpl: fetchImpl as unknown as typeof fetch },
  );
  assert.equal(result.ok, true);
  assert.equal(seen.length, 2);
  assert.match(seen[1]!, /^https:\/\/gh-proxy\.com\/https:\/\/api\.github\.com\/repos\/o\/r\/pulls/);
});

test("带 token 时不自动走公共镜像", async () => {
  const seen: string[] = [];
  const fetchImpl = async (input: unknown) => {
    seen.push(String(input));
    throw new TypeError("fetch failed");
  };
  const result = await fetchPulls(
    { owner: "o", repo: "r", fullName: "o/r" },
    { fetchImpl: fetchImpl as unknown as typeof fetch, token: "t" },
  );
  assert.equal(result.ok, false);
  assert.equal(seen.length, 1);
  assert.match(result.reason ?? "", /PIFORGE_GITHUB_API/);
});

test("限流时给出人话原因，而不是抛错", async () => {
  const fetchImpl = async () =>
    new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } });
  const result = await fetchPulls(
    { owner: "o", repo: "r", fullName: "o/r" },
    { fetchImpl: fetchImpl as unknown as typeof fetch },
  );
  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", /限流/);
});

test("成功时按 GitHub 字段归一化", async () => {
  const fetchImpl = async () =>
    new Response(
      JSON.stringify([
        { number: 7, title: "加面板", html_url: "https://github.com/o/r/pull/7", state: "open", draft: false, head: { ref: "feat/x" }, user: { login: "luo" }, updated_at: "2026-01-01T00:00:00Z", comments: 3 },
      ]),
      { status: 200 },
    );
  const result = await fetchPulls(
    { owner: "o", repo: "r", fullName: "o/r" },
    { fetchImpl: fetchImpl as unknown as typeof fetch },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.pulls[0], {
    number: 7,
    title: "加面板",
    state: "open",
    author: "luo",
    branch: "feat/x",
    updatedAt: "2026-01-01T00:00:00Z",
    url: "https://github.com/o/r/pull/7",
    comments: 3,
  });
});
