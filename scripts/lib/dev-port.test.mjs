import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import {
  describeBlocker,
  isOwnRepoDevServer,
  isPortFree,
  parseLsofPidList,
  parseNetstatListeners,
  parseSsListeners,
  resolveDevPort,
} from "./dev-port.mjs";

const REPO_ROOT = "D:\\Pi\\PiForge";

test("netstat：只挑目标端口的 LISTENING 行，IPv4/IPv6 去重", () => {
  const output = [
    "活动连接",
    "",
    "  协议  本地地址          外部地址        状态           PID",
    "  TCP    0.0.0.0:30141         0.0.0.0:0              LISTENING       1234",
    "  TCP    [::]:30141            [::]:0                 LISTENING       1234",
    "  TCP    127.0.0.1:301410      127.0.0.1:0            LISTENING       999",
    "  TCP    0.0.0.0:30141         10.0.0.2:51000         ESTABLISHED     555",
    "  TCP    0.0.0.0:30142         0.0.0.0:0              LISTENING       777",
  ].join("\r\n");
  assert.deepEqual(parseNetstatListeners(output, 30141), [1234]);
  assert.deepEqual(parseNetstatListeners(output, 30142), [777]);
  assert.deepEqual(parseNetstatListeners("", 30141), []);
});

test("lsof / ss：两种 POSIX 输出都能取到 PID", () => {
  assert.deepEqual(parseLsofPidList("1234\n5678\n\n"), [1234, 5678]);
  assert.deepEqual(parseLsofPidList("lsof: not found"), []);

  const ss = [
    "State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
    'LISTEN 0      511        [::]:30141         [::]:*    users:(("next-server",pid=2345,fd=21))',
    'LISTEN 0      511    0.0.0.0:30141      0.0.0.0:*    users:(("node",pid=2345,fd=22),("node",pid=6789,fd=23))',
    'LISTEN 0      511    0.0.0.0:30142      0.0.0.0:*    users:(("node",pid=999,fd=24))',
  ].join("\n");
  assert.deepEqual(parseSsListeners(ss, 30141), [2345, 6789]);
});

test("归属判定：只认本仓库的 dev server，打包版 next start 不认", () => {
  const nextDev = { commandLine: `node ${REPO_ROOT}\\node_modules\\next\\dist\\bin\\next dev -p 30141`, repoRoot: REPO_ROOT };
  assert.equal(isOwnRepoDevServer(nextDev), true, "本仓库 next dev 应判定为可回收");

  const orchestrator = { commandLine: `"C:\\node.exe" ${REPO_ROOT}\\scripts\\dev.mjs`, repoRoot: REPO_ROOT };
  assert.equal(isOwnRepoDevServer(orchestrator), true, "编排器自身也算");

  const packaged = { commandLine: `node ${REPO_ROOT}\\.next\\standalone\\server.js`, repoRoot: REPO_ROOT };
  assert.equal(isOwnRepoDevServer(packaged), false, "打包版 server.js 不能被杀");

  const packagedStart = { commandLine: `node ${REPO_ROOT}\\node_modules\\next\\dist\\bin\\next start -p 30141`, repoRoot: REPO_ROOT };
  assert.equal(isOwnRepoDevServer(packagedStart), false, "next start 不能被杀");

  const devWorker = {
    commandLine: `"C:\\Program Files\\nodejs\\node.exe" ${REPO_ROOT}\\node_modules\\next\\dist\\server\\lib\\start-server.js`,
    repoRoot: REPO_ROOT,
  };
  assert.equal(isOwnRepoDevServer(devWorker), true, "next dev 的 start-server 子进程也算（命令行没有 dev 字样）");

  const siblingRepo = { commandLine: "node D:/Pi/PiForge2/node_modules/next/dist/bin/next dev", repoRoot: REPO_ROOT };
  assert.equal(isOwnRepoDevServer(siblingRepo), false, "同名前缀的隔壁仓库不算本仓库");

  assert.equal(isOwnRepoDevServer({ commandLine: null, repoRoot: REPO_ROOT }), false);
  assert.equal(isOwnRepoDevServer({ commandLine: "node next dev", repoRoot: "" }), false);
});

test("isPortFree：真占住就 false，放开就 true", async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen({ port: 0, host: "0.0.0.0" }, resolve));
  const port = server.address().port;
  try {
    assert.equal(await isPortFree(port), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(await isPortFree(port), true);
});

function fakeDeps({ busyPorts = [], listeners = () => [], describe = (pid) => ({ pid, name: null, commandLine: null }) } = {}) {
  return {
    isPortFree: async (port) => !busyPorts.includes(port),
    listListeningPids: listeners,
    describeProcess: describe,
  };
}

test("resolveDevPort：端口空闲时原样返回", async () => {
  const result = await resolveDevPort({ port: 30141, repoRoot: REPO_ROOT, ...fakeDeps() });
  assert.deepEqual(result, { port: 30141, requestedPort: 30141, action: "free", blockers: [] });
});

test("resolveDevPort：被占就顺延，且不杀进程", async () => {
  let killed = 0;
  const result = await resolveDevPort({
    port: 30141,
    repoRoot: REPO_ROOT,
    allowKill: true,
    killProcessTree: () => {
      killed += 1;
      return true;
    },
    ...fakeDeps({
      busyPorts: [30141, 30142],
      listeners: () => [4321],
      describe: (pid) => ({ pid, name: "app.exe", commandLine: "C:\\Other\\app.exe" }),
    }),
  });
  assert.equal(result.port, 30143);
  assert.equal(result.action, "shifted");
  assert.deepEqual(result.blockers, [{ pid: 4321, name: "app.exe", commandLine: "C:\\Other\\app.exe" }]);
  assert.equal(killed, 0, "别人的进程绝不杀");
});

test("resolveDevPort：本仓库残留 dev server 在 allowKill 下被回收，端口不变", async () => {
  const busyPorts = [30141];
  const killedPids = [];
  const result = await resolveDevPort({
    port: 30141,
    repoRoot: REPO_ROOT,
    allowKill: true,
    retries: 2,
    delayMs: 0,
    killProcessTree: (pid) => {
      killedPids.push(pid);
      busyPorts.length = 0;
      return true;
    },
    ...fakeDeps({
      busyPorts,
      listeners: () => [4321],
      describe: (pid) => ({
        pid,
        name: "node.exe",
        commandLine: `node ${REPO_ROOT}\\node_modules\\next\\dist\\bin\\next dev -p 30141`,
      }),
    }),
  });
  assert.deepEqual(killedPids, [4321]);
  assert.equal(result.port, 30141);
  assert.equal(result.action, "reclaimed");
});

test("resolveDevPort：默认不回收（allowKill 未开），改端口并保留占用者信息", async () => {
  const result = await resolveDevPort({
    port: 30141,
    repoRoot: REPO_ROOT,
    maxAttempts: 3,
    ...fakeDeps({
      busyPorts: [30141],
      listeners: () => [4321],
      describe: (pid) => ({
        pid,
        name: "node.exe",
        commandLine: `node ${REPO_ROOT}\\node_modules\\next\\dist\\bin\\next dev -p 30141`,
      }),
    }),
  });
  assert.equal(result.port, 30142);
  assert.equal(result.action, "shifted");
  assert.match(describeBlocker(result.blockers[0]), /PID 4321 \(node\.exe\)/);
});

test("resolveDevPort：全占满时抛人话错误，且带上占用者", async () => {
  await assert.rejects(
    () =>
      resolveDevPort({
        port: 30141,
        repoRoot: REPO_ROOT,
        maxAttempts: 2,
        ...fakeDeps({
          busyPorts: [30141, 30142],
          listeners: () => [4321],
          describe: (pid) => ({ pid, name: "node.exe", commandLine: "next dev" }),
        }),
      }),
    /30141–30142 都被占用.*PID 4321/,
  );
});

test("resolveDevPort：端口非法直接抛错", async () => {
  await assert.rejects(() => resolveDevPort({ port: "abc", repoRoot: REPO_ROOT }), /端口非法/);
});
