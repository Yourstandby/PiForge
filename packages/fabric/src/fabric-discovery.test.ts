import test from "node:test";
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { FABRIC_PROTOCOL_VERSION } from "../../../contract/domains/fabric.ts";
import { broadcastAddresses, scanLan, startAnnouncer, startResponder } from "./discovery.ts";

/** 用裸 UDP 打一发探测包：用来验证「协议不合时对方不回应答」这条边界。 */
async function rawProbe(port: number, payload: string, waitMs = 400): Promise<string[]> {
  const socket = createSocket("udp4");
  const replies: string[] = [];
  socket.on("message", (data) => replies.push(data.toString("utf8")));
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", () => resolve()));
  socket.send(Buffer.from(payload, "utf8"), port, "127.0.0.1");
  await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return replies;
}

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
    assert.equal(self?.protocolVersion, FABRIC_PROTOCOL_VERSION);
  } finally {
    await announcer.close();
  }
});

test("协议版本不合的探测不被应答，但必须留下日志（拒绝不能静默）", async () => {
  const logs: string[] = [];
  // 显式钉一个远离真机端口的探测口：测试不该受本机正在跑的 PiForge / 其它实例影响。
  const responder = await startResponder({
    nodeName: "PC-GATE",
    tcpPort: 7788,
    ctx: "piforge",
    base: 8_500 + (process.pid % 100),
    span: 1,
    log: (message) => logs.push(message),
  });
  try {
    const replies = await rawProbe(responder.port, "SBF1|piforge|PC-GATE|99");
    assert.deepEqual(replies, [], "版本不合时不该回 SBF2");
    assert.ok(
      logs.some((line) => line.includes("协议")),
      `应记录拒绝原因，实际日志：${logs.join(" / ") || "(空)"}`,
    );
  } finally {
    await responder.close();
  }
});

test("扫描忽略协议版本不合的 SBF4 回包", async () => {
  const fake = createSocket("udp4");
  await new Promise<void>((resolve) => fake.bind(0, "127.0.0.1", () => resolve()));
  const port = (fake.address() as { port: number }).port;
  fake.on("message", (_data, from) => {
    fake.send(Buffer.from("SBF4|0123456789abcdef|7788|99|0.0.1", "utf8"), from.port, from.address);
  });
  try {
    const devices = await scanLan({ port, timeoutMs: 500 });
    assert.equal(
      devices.find((device) => device.nodeId === "0123456789abcdef"),
      undefined,
      "协议不合的机器不该出现在可配对列表里",
    );
  } finally {
    await new Promise<void>((resolve) => fake.close(() => resolve()));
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
