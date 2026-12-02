import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowInboundPorts, firewallRuleName, type FirewallExec } from "./firewall.ts";

interface FakeState {
  rules: Set<string>;
  /** netsh add 报「需要提升权限」。 */
  denyElevation: boolean;
  /** 提权后那条 bat 是否真的加上了规则。 */
  elevatedWorks: boolean;
}

function fakeExec(state: FakeState) {
  const calls: string[][] = [];
  const attempted = new Set<string>();
  const exec: FirewallExec = async (file, args) => {
    calls.push([file, ...args]);
    if (file === "netsh") {
      const name = (args.find((arg) => arg.startsWith("name=")) ?? "").slice("name=".length);
      if (args[2] === "show") {
        if (state.rules.has(name)) return { stdout: `Rule Name: ${name}\n`, stderr: "" };
        throw new Error("No rules match the specified criteria.");
      }
      if (args[2] === "add") {
        attempted.add(name);
        if (state.denyElevation) throw new Error("The requested operation requires elevation.");
        state.rules.add(name);
        return { stdout: "Ok.", stderr: "" };
      }
      throw new Error(`unexpected netsh call: ${args.join(" ")}`);
    }
    if (file === "powershell") {
      if (!state.elevatedWorks) throw new Error("The operation was canceled by the user.");
      for (const name of attempted) state.rules.add(name);
      return { stdout: "", stderr: "" };
    }
    throw new Error(`unexpected exec: ${file}`);
  };
  return { exec, calls, attempted };
}

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "pi-firewall-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("非 Windows 不动手：macOS / Linux 上静默跳过", async () => {
  const fake = fakeExec({ rules: new Set(), denyElevation: false, elevatedWorks: false });
  const result = await allowInboundPorts({ tcpPorts: [7788], udpPorts: [7799], platform: "darwin", exec: fake.exec });
  assert.equal(result.status, "skipped");
  assert.deepEqual(fake.calls, []);
});

test("规则已在就只报告 ready，不重复添加", async () => {
  const rules = new Set([firewallRuleName("TCP", 7788), firewallRuleName("UDP", 7799)]);
  const fake = fakeExec({ rules, denyElevation: false, elevatedWorks: false });
  const result = await allowInboundPorts({ tcpPorts: [7788], udpPorts: [7799], platform: "win32", exec: fake.exec });
  assert.equal(result.status, "ready");
  assert.equal(fake.calls.filter((call) => call[2] === "add").length, 0);
});

test("规则缺失且本进程有权限：直接加成功", async () => {
  const fake = fakeExec({ rules: new Set(), denyElevation: false, elevatedWorks: false });
  const result = await allowInboundPorts({
    tcpPorts: [7788],
    udpPorts: [7799],
    platform: "win32",
    exec: fake.exec,
    markerPath: null,
  });
  assert.equal(result.status, "added");
  assert.deepEqual(result.rules, ["PiForge Fabric TCP 7788", "PiForge Fabric UDP 7799"]);
  assert.equal(fake.calls.some((call) => call[0] === "powershell"), false);
});

test("需要管理员：提权成功后算 added，只弹一次 UAC", async () => {
  const fake = fakeExec({ rules: new Set(), denyElevation: true, elevatedWorks: true });
  const result = await allowInboundPorts({ tcpPorts: [7788], platform: "win32", exec: fake.exec, markerPath: null });
  assert.equal(result.status, "added");
  assert.equal(fake.calls.filter((call) => call[0] === "powershell").length, 1);
});

test("用户拒绝提权：needs-admin 并落 marker，下次不再弹", async () => {
  const dir = tempDir();
  const marker = join(dir.dir, "fabric", "firewall-elevated.json");
  const fake = fakeExec({ rules: new Set(), denyElevation: true, elevatedWorks: false });
  try {
    const first = await allowInboundPorts({
      tcpPorts: [7788],
      platform: "win32",
      exec: fake.exec,
      markerPath: marker,
      now: () => 1_000,
    });
    assert.equal(first.status, "needs-admin");
    assert.equal(first.reason, "UAC elevation was declined");
    assert.equal(existsSync(marker), true);
    assert.equal(JSON.parse(readFileSync(marker, "utf8")).refusedAt, 1_000);

    const powershellCalls = fake.calls.filter((call) => call[0] === "powershell").length;
    const second = await allowInboundPorts({
      tcpPorts: [7788],
      platform: "win32",
      exec: fake.exec,
      markerPath: marker,
      now: () => 2_000,
    });
    assert.equal(second.status, "needs-admin");
    assert.equal(second.reason, "elevation was declined recently");
    assert.equal(fake.calls.filter((call) => call[0] === "powershell").length, powershellCalls);
  } finally {
    dir.cleanup();
  }
});

test("非法端口忽略，不会拿 0 / 70000 去建规则", async () => {
  const fake = fakeExec({ rules: new Set(), denyElevation: false, elevatedWorks: false });
  const result = await allowInboundPorts({
    tcpPorts: [0, 70_000, 7788],
    platform: "win32",
    exec: fake.exec,
    markerPath: null,
  });
  assert.deepEqual(result.rules, ["PiForge Fabric TCP 7788"]);
});
