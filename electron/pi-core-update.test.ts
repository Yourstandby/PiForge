import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  PI_CORE_PACKAGE,
  PI_CORE_RELEASE_URL,
  buildNpmInstallArgs,
  extractPiCoreTarball,
  PI_CORE_HOST_API,
  deactivatePiCore,
  extractPiCoreAsset,
  installPiCoreAsset,
  installPiCoreVersion,
  installedPiCoreVersions,
  isDirectoryWritable,
  piCoreBuiltinBackupOf,
  readActivePiCoreVersion,
  readPiCoreAssetMeta,
  isValidPiCoreVersion,
  parseTar,
  piCoreAssetUrls,
  piCoreTarballUrls,
  readInstalledPiCoreVersion,
  resolvePiCoreTarget,
} from "./pi-core-update.ts";

// --- 构造真实 tar.gz，验证解包链路不靠 mock -------------------------------

function tarEntry(name: string, content: Buffer, typeflag = "0"): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8);
  header.write("0000000\0", 108, 8);
  header.write("0000000\0", 116, 8);
  header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, 12);
  header.write("00000000000\0", 136, 12);
  header.write("        ", 148, 8);
  header.write(typeflag, 156, 1);
  header.write("ustar\0", 257, 6);
  header.write("00", 263, 2);
  const checksum = [...header].reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  const pad = Buffer.alloc((512 - (content.length % 512)) % 512);
  return Buffer.concat([header, content, pad]);
}

function makeTarball(version: string): Buffer {
  const tar = Buffer.concat([
    tarEntry("package/package.json", Buffer.from(JSON.stringify({ name: PI_CORE_PACKAGE, version }))),
    tarEntry("package/dist/index.js", Buffer.from("export const v = 1;\n")),
    tarEntry("package/bin/pi", Buffer.from("#!/usr/bin/env node\n")),
    Buffer.alloc(1024),
  ]);
  return gzipSync(tar);
}

function fakeFetch(body: Buffer | null, status = 200): typeof fetch {
  return (async () => ({
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => body ?? new ArrayBuffer(0),
  })) as unknown as typeof fetch;
}

function makeTmpDir(): string {
  return mkdtempSync(path.join(tmpdir(), "piforge-picore-"));
}

// --- 基础逻辑 -------------------------------------------------------------

test("resolvePiCoreTarget：打包版装到 standalone，开发版装到仓库根", () => {
  assert.deepEqual(
    resolvePiCoreTarget({ isPackaged: true, appPath: "C:/app/repo", resourcesPath: "C:/app/out/resources" }),
    { dir: path.join("C:/app/out/resources", "standalone"), mode: "standalone" },
  );
  assert.deepEqual(
    resolvePiCoreTarget({ isPackaged: false, appPath: "C:/app/repo", resourcesPath: "ignored" }),
    { dir: "C:/app/repo", mode: "repo" },
  );
});

test("isValidPiCoreVersion 挡住 npm spec 注入", () => {
  for (const bad of ["1.4.0 && rm -rf /", "latest", "1.4", "", "1.4.0;sh", "^1.4.0"]) {
    assert.equal(isValidPiCoreVersion(bad), false);
  }
  assert.equal(isValidPiCoreVersion("1.4.0"), true);
  assert.equal(isValidPiCoreVersion("1.4.0-beta.2"), true);
});

test("buildNpmInstallArgs：repo 精确锁版本，packaged 不写 package.json", () => {
  assert.deepEqual(buildNpmInstallArgs("1.4.0", { dir: "/repo", mode: "repo" }), [
    "install",
    `${PI_CORE_PACKAGE}@1.4.0`,
    "--no-audit",
    "--no-fund",
    "--loglevel=error",
    "--save-exact",
  ]);
  assert.equal(buildNpmInstallArgs("1.1.0", { dir: "/out", mode: "standalone" }).at(-1), "--no-save");
});

test("piCoreTarballUrls 指向 registry tarball（npmjs + npmmirror）", () => {
  const urls = piCoreTarballUrls("1.4.0");
  assert.equal(urls.length, 2);
  assert.match(urls[0], /^https:\/\/registry\.npmjs\.org\/@earendil-works%2Fpi-coding-agent\/-\/pi-coding-agent-1\.4\.0\.tgz$/);
  assert.match(urls[1], /^https:\/\/registry\.npmmirror\.com\//);
});

test("piCoreAssetUrls 镜像在前 + GitHub 直连兜底，env 覆盖时只给一条", () => {
  const urls = piCoreAssetUrls("1.10.0");
  assert.equal(urls.length, 8);
  const github = "https://github.com/Yourstandby/PiForge/releases/download/pi-core-v1.10.0/pi-core-1.10.0.tgz";
  assert.equal(urls.at(-1), github);
  for (const mirror of urls.slice(0, -1)) {
    assert.ok(mirror.endsWith(`/${github}`), `镜像应拼完整 GitHub URL：${mirror}`);
    assert.ok(!mirror.startsWith("https://github.com/"));
  }
  assert.match(urls[0]!, /^https:\/\/gh-proxy\.com\//);
  assert.deepEqual(
    piCoreAssetUrls("1.10.0", { PIFORGE_PI_CORE_URL_BASE: "https://cdn.example/core/" } as unknown as NodeJS.ProcessEnv),
    ["https://cdn.example/core/pi-core-1.10.0.tgz"],
  );
});

test("installPiCoreAsset 首个镜像失败时按顺序换下一个", async () => {
  const { root, targets } = makeAssetTargets();
  const tarball = makeCoreAsset("1.10.0", PI_CORE_HOST_API);
  const tried: string[] = [];
  const fetchImpl = (async (url: string | URL) => {
    tried.push(String(url));
    if (tried.length === 1) throw new TypeError("fetch failed");
    return { ok: true, status: 200, arrayBuffer: async () => tarball };
  }) as unknown as typeof fetch;
  try {
    const result = await installPiCoreAsset({ version: "1.10.0", targets, fetchImpl, env: { NODE_ENV: "test" } });
    assert.equal(result.ok, true);
    assert.equal(tried.length, 2);
    assert.match(tried[0]!, /gh-proxy\.com/);
    assert.match(tried[1]!, /ghproxy\.imciel\.com/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseTar 认得 ustar 头与字节尺寸", () => {
  const entries = parseTar(gunzipSync(makeTarball("9.9.9")));
  assert.deepEqual(
    entries.map((entry) => entry.name),
    ["package/package.json", "package/dist/index.js", "package/bin/pi"],
  );
  assert.equal(entries[2].body.toString().trim(), "#!/usr/bin/env node");
});

test("isDirectoryWritable：普通目录 true，路径被文件占位时 false", () => {
  const dir = makeTmpDir();
  try {
    assert.equal(isDirectoryWritable(dir), true);
    const file = path.join(dir, "occupied");
    writeFileSync(file, "x");
    assert.equal(isDirectoryWritable(path.join(file, "child")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extractPiCoreTarball：剥掉 package/ 前缀并原子替换旧版本", () => {
  const dir = makeTmpDir();
  try {
    mkdirSync(path.join(dir, "node_modules", "@earendil-works", "pi-coding-agent"), { recursive: true });
    writeFileSync(
      path.join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "stale.txt"),
      "old",
    );
    extractPiCoreTarball(makeTarball("1.4.0"), dir, "1.4.0");
    assert.equal(readInstalledPiCoreVersion(dir), "1.4.0");
    const pkgDir = path.join(dir, "node_modules", "@earendil-works", "pi-coding-agent");
    assert.equal(readFileSync(path.join(pkgDir, "dist", "index.js"), "utf8").trim(), "export const v = 1;");
    assert.throws(() => readFileSync(path.join(pkgDir, "stale.txt"), "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extractPiCoreTarball 拒绝版本不符的包", () => {
  const dir = makeTmpDir();
  try {
    assert.throws(() => extractPiCoreTarball(makeTarball("1.1.0"), dir, "1.4.0"), /版本不符/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- 安装主流程 -----------------------------------------------------------

test("installPiCoreVersion：无 npm 也能装（tarball 通道）", async () => {
  const dir = makeTmpDir();
  try {
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ dependencies: { [PI_CORE_PACKAGE]: "1.1.0" } }, null, 2),
    );
    let spawned = 0;
    const result = await installPiCoreVersion({
      version: "1.4.0",
      target: { dir, mode: "repo" },
      fetchImpl: fakeFetch(makeTarball("1.4.0")),
      spawnImpl: (() => {
        spawned += 1;
        throw new Error("不该调用 npm");
      }) as never,
    });
    assert.equal(result.ok, true);
    assert.equal(result.via, "tarball");
    assert.equal(result.installed, "1.4.0");
    assert.equal(spawned, 0);
    assert.match(readFileSync(path.join(dir, "package.json"), "utf8"), /"1\.4\.0"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installPiCoreVersion：网络全挂且禁用 npm 兜底 → failure=network + 安装包链接", async () => {
  const dir = makeTmpDir();
  try {
    const result = await installPiCoreVersion({
      version: "1.4.0",
      target: { dir, mode: "repo" },
      fetchImpl: fakeFetch(null, 503),
      allowNpmFallback: false,
    });
    assert.equal(result.ok, false);
    assert.equal(result.failure, "network");
    assert.equal(result.releaseUrl, PI_CORE_RELEASE_URL);
    assert.match(result.error ?? "", /下载失败/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installPiCoreVersion：网络挂 + npm 也缺 → failure=npm-missing（不崩）", async () => {
  const dir = makeTmpDir();
  try {
    const fakeSpawn = (() => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      setTimeout(() => {
        const error = Object.assign(new Error("spawn npm.cmd ENOENT"), { code: "ENOENT" });
        child.emit("error", error);
      }, 5);
      return child;
    }) as never;

    const result = await installPiCoreVersion({
      version: "1.4.0",
      target: { dir, mode: "repo" },
      fetchImpl: fakeFetch(null, 500),
      spawnImpl: fakeSpawn,
      env: { NODE_ENV: "test" },
    });
    assert.equal(result.ok, false);
    assert.equal(result.failure, "npm-missing");
    assert.match(result.error ?? "", /没有 npm/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installPiCoreVersion：Windows shell 下 npm 缺失（非零退出 + 中文报错）也归到 npm-missing", async () => {
  const dir = makeTmpDir();
  try {
    const fakeSpawn = (() => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      setTimeout(() => {
        child.stderr.emit("data", Buffer.from("'npm' 不是内部或外部命令，也不是可运行的程序\r\n"));
        child.emit("close", 1);
      }, 5);
      return child;
    }) as never;

    const result = await installPiCoreVersion({
      version: "1.4.0",
      target: { dir, mode: "repo" },
      fetchImpl: fakeFetch(null, 500),
      spawnImpl: fakeSpawn,
      env: { NODE_ENV: "test" },
    });
    assert.equal(result.failure, "npm-missing");
    assert.equal(result.releaseUrl, PI_CORE_RELEASE_URL);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installPiCoreVersion：tarball 挂了但 npm 成功 → via=npm", async () => {
  const dir = makeTmpDir();
  try {
    const fakeSpawn = ((_cmd: string, _args: string[], opts: { cwd: string }) => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      setTimeout(() => {
        const pkgDir = path.join(opts.cwd, "node_modules", "@earendil-works", "pi-coding-agent");
        mkdirSync(pkgDir, { recursive: true });
        writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: PI_CORE_PACKAGE, version: "1.4.0" }));
        child.emit("close", 0);
      }, 5);
      return child;
    }) as never;

    const result = await installPiCoreVersion({
      version: "1.4.0",
      target: { dir, mode: "repo" },
      fetchImpl: fakeFetch(null, 500),
      spawnImpl: fakeSpawn,
      env: { NODE_ENV: "test" },
    });
    assert.equal(result.ok, true);
    assert.equal(result.via, "npm");
    assert.equal(result.installed, "1.4.0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installPiCoreVersion：安装目录不可写 → failure=readonly，不发起下载", async () => {
  const dir = makeTmpDir();
  try {
    const blocker = path.join(dir, "file");
    writeFileSync(blocker, "x");
    let fetched = 0;
    const result = await installPiCoreVersion({
      version: "1.4.0",
      target: { dir: path.join(blocker, "standalone"), mode: "repo" },
      fetchImpl: (async () => {
        fetched += 1;
        return { ok: false, status: 500, arrayBuffer: async () => new ArrayBuffer(0) };
      }) as unknown as typeof fetch,
    });
    assert.equal(result.failure, "readonly");
    assert.equal(fetched, 0);
    assert.match(result.error ?? "", /不可写/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installPiCoreVersion：打包版拒绝换核心，不下载也不写盘", async () => {
  let fetched = 0;
  const result = await installPiCoreVersion({
    version: "1.10.0",
    target: { dir: tmpdir(), mode: "standalone" },
    allowNpmFallback: false,
    fetchImpl: (async () => {
      fetched += 1;
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) };
    }) as unknown as typeof fetch,
  });
  // 核心被编进 host bundle：装进 standalone/node_modules 也不参与运行，
  // 以前这里返回 ok 并提示"重启生效"，用户重启后看到的还是旧版本。
  assert.equal(result.ok, false);
  assert.equal(result.failure, "packaged");
  assert.equal(result.restartRequired, false);
  assert.equal(fetched, 0);
  assert.match(result.error ?? "", /应用版本/);
});

// ---------------------------------------------------------------------------
// 打包版核心资产：解包 / 校验 / 激活 / 回退
// ---------------------------------------------------------------------------

/** 最小 ustar 打包器（与 scripts/pack-pi-core-tarball.mjs 同格式，但测试不跨目录 import）。 */
function makeTar(entries: Array<{ name: string; body: Buffer }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100, "utf8");
    header.write("0000644\u0000", 100, 8);
    header.write("0000000\u0000", 108, 8);
    header.write("0000000\u0000", 116, 8);
    header.write(`${entry.body.length.toString(8).padStart(11, "0")}\u0000`, 124, 12);
    header.write("00000000000\u0000", 136, 12);
    header.write("        ", 148, 8);
    header.write("0", 156, 1);
    header.write("ustar\u000000", 257, 8);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\u0000 `, 148, 8);
    blocks.push(header, entry.body);
    const pad = (512 - (entry.body.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

function makeCoreAsset(version: string, hostApi: number): Buffer {
  return gzipSync(
    makeTar([
      { name: "pi-core/core.mjs", body: Buffer.from("export const core = 1;\n") },
      { name: "pi-core/meta.json", body: Buffer.from(JSON.stringify({ core: version, hostApi })) },
    ]),
  );
}

function makeAssetTargets() {
  const root = mkdtempSync(path.join(tmpdir(), "piforge-pi-core-asset-"));
  const standaloneDir = path.join(root, "standalone");
  const userDataDir = path.join(root, "user");
  const builtinDir = path.join(standaloneDir, "agent-host", "pi-core");
  mkdirSync(builtinDir, { recursive: true });
  writeFileSync(
    path.join(builtinDir, "meta.json"),
    JSON.stringify({ core: "1.8.0", hostApi: PI_CORE_HOST_API }),
  );
  return { root, targets: { standaloneDir, userDataDir } };
}

test("installPiCoreAsset：解包 → 校验 → 换链接，可回退到内置", async () => {
  const { root, targets } = makeAssetTargets();
  try {
    const result = await installPiCoreAsset({
      version: "1.10.0",
      targets,
      fetchImpl: (async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => makeCoreAsset("1.10.0", PI_CORE_HOST_API),
      })) as unknown as typeof fetch,
    });
    assert.equal(result.ok, true);
    assert.equal(result.via, "asset");
    assert.equal(readActivePiCoreVersion(targets), "1.10.0");
    // 内置那份被备份，回退才有的换回来
    assert.equal(readPiCoreAssetMeta(piCoreBuiltinBackupOf(targets))?.core, "1.8.0");
    assert.deepEqual(installedPiCoreVersions(targets), ["1.10.0"]);
    assert.equal(deactivatePiCore(targets).ok, true);
    assert.equal(readActivePiCoreVersion(targets), "1.8.0");
  } finally {
    deactivatePiCore(targets);
    rmSync(root, { recursive: true, force: true });
  }
});

test("installPiCoreAsset：hostApi 不配套直接拒装（新核心配旧 host 会静默出错）", async () => {
  const { root, targets } = makeAssetTargets();
  try {
    const result = await installPiCoreAsset({
      version: "1.10.0",
      targets,
      fetchImpl: (async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => makeCoreAsset("1.10.0", PI_CORE_HOST_API + 1),
      })) as unknown as typeof fetch,
    });
    assert.equal(result.ok, false);
    assert.equal(result.failure, "verify");
    assert.equal(readActivePiCoreVersion(targets), "1.8.0");
    assert.deepEqual(installedPiCoreVersions(targets), []);
  } finally {
    deactivatePiCore(targets);
    rmSync(root, { recursive: true, force: true });
  }
});

test("installPiCoreAsset：force 时同版本也重新下载（同版本资产被重发的唯一出口）", async () => {
  const { root, targets } = makeAssetTargets();
  let fetches = 0;
  const fetchImpl = (async () => {
    fetches += 1;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => makeCoreAsset("1.10.0", PI_CORE_HOST_API),
    };
  }) as unknown as typeof fetch;
  try {
    assert.equal((await installPiCoreAsset({ version: "1.10.0", targets, fetchImpl })).ok, true);
    assert.equal(fetches, 1);
    // 同版本再点一次：默认幂等，不再下载（否则每次点都白拉 14MB）
    assert.equal((await installPiCoreAsset({ version: "1.10.0", targets, fetchImpl })).ok, true);
    assert.equal(fetches, 1);
    // force：同名资产被重发时，这是唯一能拿到新包的路径
    assert.equal((await installPiCoreAsset({ version: "1.10.0", targets, fetchImpl, force: true })).ok, true);
    assert.equal(fetches, 2);
  } finally {
    deactivatePiCore(targets);
    rmSync(root, { recursive: true, force: true });
  }
});

test("extractPiCoreAsset：路径穿越与版本不符都拒绝", () => {
  assert.throws(
    () => extractPiCoreAsset(gzipSync(makeTar([{ name: "pi-core/../../evil.mjs", body: Buffer.from("x") }])), path.join(tmpdir(), "piforge-evil"), "1.0.0"),
    /非法路径/u,
  );
  assert.throws(
    () => extractPiCoreAsset(makeCoreAsset("1.9.9", PI_CORE_HOST_API), path.join(tmpdir(), "piforge-mismatch"), "1.10.0"),
    /版本不符/u,
  );
});


test("installPiCoreVersion：版本号非法直接拒绝", async () => {
  const result = await installPiCoreVersion({
    version: "1.4.0; rm -rf /",
    target: { dir: tmpdir(), mode: "repo" },
    allowNpmFallback: false,
  });
  assert.equal(result.ok, false);
  assert.equal(result.failure, "version");
});
