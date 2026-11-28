import assert from "node:assert/strict";
import test from "node:test";
import {
  collectGrants,
  diffGrants,
  grantsToManifest,
  summarizeGrants,
} from "./authorization-ledger.ts";

test("默认什么都不授予", () => {
  const grants = collectGrants([{}]);
  assert.deepEqual(grants, {
    network: false,
    paths: [],
    hosts: [],
    cidrs: [],
    credentials: [],
    desktop: [],
    allowPrivate: false,
  });
  assert.deepEqual(summarizeGrants(grants), ["network: off", "nothing granted beyond the workspace default"]);
});

test("多个来源合并、去重、排序；路径含 mount", () => {
  const grants = collectGrants([
    { network: true, allowedRoots: ["D:/Pi/PiForge"], allowHosts: ["api.github.com"] },
    { allowedRoots: ["D:/Pi/PiForge", "D:/tmp"], mounts: ["s3://bucket:/data"], allowHostPatterns: ["*.npmjs.org"] },
    { credentials: ["notion", "notion", "github"] },
  ]);
  assert.equal(grants.network, true);
  assert.deepEqual(grants.paths, ["D:/Pi/PiForge", "D:/tmp", "s3://bucket:/data"]);
  assert.deepEqual(grants.hosts, ["*.npmjs.org", "api.github.com"]);
  assert.deepEqual(grants.credentials, ["github", "notion"]);
});

test("summarizeGrants 说明每一项的来源类型", () => {
  const lines = summarizeGrants(
    collectGrants([
      { network: true, allowPrivate: true, allowHosts: ["api.github.com"], credentials: ["notion"], desktopActions: ["click"] },
    ]),
  );
  assert.equal(lines[0], "network: on (private ranges allowed)");
  assert.ok(lines.includes("hosts: api.github.com"));
  assert.ok(lines.includes("credentials: notion (placeholder only)"));
  assert.ok(lines.includes("desktop: click"));
});

test("diffGrants 只报新增/移除", () => {
  const before = collectGrants([{ network: true, allowHosts: ["a.example.com"] }]);
  const after = collectGrants([{ network: true, allowHosts: ["b.example.com"], credentials: ["gh"] }]);
  const { added, removed } = diffGrants(before, after);
  assert.deepEqual(added, ["credential:gh", "host:b.example.com"]);
  assert.deepEqual(removed, ["host:a.example.com"]);
});

test("grantsToManifest 去掉空数组，只保留非空项", () => {
  const manifest = grantsToManifest(collectGrants([{ network: true, allowHosts: ["a.example.com"] }]));
  assert.deepEqual(manifest, { network: true, hosts: ["a.example.com"] });
});
