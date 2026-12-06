import test from "node:test";
import assert from "node:assert/strict";
import {
  broadcastAddresses,
  sanitizeDiscoveryTargets,
  scanLan,
  splitDiscoveryTarget,
  startAnnouncer,
} from "./discovery.ts";

test("跨网目标清洗：去重、丢非法、限量，host:port 拆分", () => {
  assert.deepEqual(sanitizeDiscoveryTargets(["192.168.1.27", "192.168.1.27", "bad host", ""]), [
    "192.168.1.27",
  ]);
  assert.deepEqual(sanitizeDiscoveryTargets("a.local, b.local;c:7800"), ["a.local", "b.local", "c:7800"]);
  const many = Array.from({ length: 40 }, (_unused, index) => `host${index}.lan`);
  assert.equal(sanitizeDiscoveryTargets(many).length, 16);
  assert.deepEqual(splitDiscoveryTarget("host.lan", 7799), { host: "host.lan", port: 7799 });
  assert.deepEqual(splitDiscoveryTarget("host.lan:7800", 7799), { host: "host.lan", port: 7800 });
  assert.equal(splitDiscoveryTarget("host.lan:99999", 7799), null);
});

test("单播目标：广播出不去时也能扫到指名机器", async () => {
  const announcer = await startAnnouncer({ nodeId: "feedbeefcafe1234", tcpPort: 7788, port: 0 });
  try {
    const devices = await scanLan({
      // 广播口指到一个不会有人应答的端口：扫到的只可能是单播那条路。
      port: announcer.port + 1,
      unicastTargets: [`127.0.0.1:${announcer.port}`],
      timeoutMs: 900,
    });
    const hit = devices.find((device) => device.nodeId === "feedbeefcafe1234");
    assert.ok(hit, "单播目标应该被扫到");
    assert.equal(hit?.tcpPort, 7788);
  } finally {
    await announcer.close();
  }
});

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
