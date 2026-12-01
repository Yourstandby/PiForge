import test from "node:test";
import assert from "node:assert/strict";
import { broadcastAddresses, scanLan, startAnnouncer } from "./discovery.ts";

test("广播地址至少含全局广播与回环（同机双实例也要能发现）", () => {
  const targets = broadcastAddresses();
  assert.ok(targets.includes("255.255.255.255"));
  assert.ok(targets.includes("127.0.0.1"));
});

test("应答线程：扫得到自己，回包带 nodeId / 端口 / 版本", async () => {
  const announcer = await startAnnouncer({
    nodeId: "0123456789abcdef",
    tcpPort: 7788,
    appVersion: "0.12.1",
    port: 0,
  });
  try {
    const devices = await scanLan({ port: announcer.port, timeoutMs: 900 });
    const self = devices.find((device) => device.nodeId === "0123456789abcdef");
    assert.ok(self, "扫描结果里应该有自己");
    assert.equal(self?.tcpPort, 7788);
    assert.equal(self?.shortId, "0123");
    assert.equal(self?.appVersion, "0.12.1");
  } finally {
    await announcer.close();
  }
});

test("关掉「允许局域网发现」后不再应答，扫描为空数组", async () => {
  const announcer = await startAnnouncer({
    nodeId: "fedcba9876543210",
    tcpPort: 7788,
    enabled: () => false,
    port: 0,
  });
  try {
    const devices = await scanLan({ port: announcer.port, timeoutMs: 700 });
    assert.equal(devices.length, 0);
  } finally {
    await announcer.close();
  }
});
