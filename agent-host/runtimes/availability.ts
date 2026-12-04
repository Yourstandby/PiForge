/**
 * 找 rpi 二进制、探它的版本。
 *
 * 优先级：显式环境变量 > 打包后的 resources 目录 > 开发态 build/ 产物 > PATH。
 * 找不到不算错误 —— 装不装 rpi 是用户的自由，设置页只需要把选项置灰。
 *
 * 所有探测都是**有上限**的：`--version` 卡住的二进制不能把设置页一起挂住。
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { runtimeFeatures, type AgentRuntimeStatus } from "../../lib/agent-runtimes.ts";
import { RPI_PI_BASELINE } from "./rpi-protocol.ts";

/** 用户显式指定的路径优先级最高（开发时指向 cargo target 里的二进制）。 */
const ENV_KEYS = ["PI_RPI_BINARY", "RPI_BINARY_PATH"] as const;

/** 打包后随包附带的目录（electron-builder extraResources）。 */
const RESOURCE_SUBDIRS = ["rpi", join("bin", "rpi")];

/** 开发态从 cwd 往上找仓库根的最大层数（Host 的 cwd 可能是子目录）。 */
const DEV_WALK_DEPTH = 5;

/** 开发态产物目录（相对仓库根）：`npm run build:rpi` / `cargo build --release` 的输出。 */
const DEV_RPI_SUBDIRS = [join("build", "rpi")];
const DEV_BRIDGE_SUBDIRS = [join("build", "runtime-bridge"), join("rust-bridge", "target", "release")];

/** resources 根最多探这么多层，避免把整条盘符路径都拼一遍。 */
const MAX_ROOT_CANDIDATES = 4;

const VERSION_TIMEOUT_MS = 5_000;

export interface RpiResolveOptions {
  /** 只读 env 快照：不用 NodeJS.ProcessEnv，测试才敢传一个纯对象。 */
  env?: Record<string, string | undefined>;
  resourcesPath?: string | null;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  /** 开发态扫描的起点（默认 process.cwd()）；测试用。 */
  cwd?: string;
  /** 覆盖 `process.execPath`（测试用）：打包后它的同级 resources/ 就是 rpi 的家。 */
  execPath?: string;
}

function binaryNames(platform: NodeJS.Platform): string[] {
  return platform === "win32" ? ["rpi.exe", "rpi"] : ["rpi"];
}

/**
 * 开发态候选：从起点往上逐级找 `<repo>/<subdir>/<name>`。
 *
 * 为什么需要这条：`npm run dev:electron` 下 `process.resourcesPath` 是
 * `node_modules/electron/dist/resources`（里面只有 default_app.asar），
 * 又没有设 `PI_RPI_BINARY`，于是三条既有路径全断 —— 明明
 * `build/rpi/rpi.exe` 就在仓库里，设置页却显示「未安装」。
 */
export function devBinaryCandidates(
  names: readonly string[],
  subdirs: readonly string[],
  start: string,
  exists: (path: string) => boolean = existsSync,
): string[] {
  const found: string[] = [];
  let dir = start;
  for (let depth = 0; depth <= DEV_WALK_DEPTH; depth += 1) {
    for (const subdir of subdirs) {
      for (const name of names) {
        const candidate = join(dir, subdir, name);
        if (!found.includes(candidate) && exists(candidate)) found.push(candidate);
      }
    }
    const parent = dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }
  return found;
}

/** 在 PATH 里按顺序找；纯函数，测试不用碰真实文件系统。 */
export function findOnPath(
  command: string,
  pathValue: string | undefined,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string | null {
  if (!pathValue) return null;
  const separator = platform === "win32" ? ";" : ":";
  for (const dir of pathValue.split(separator)) {
    const trimmed = dir.trim().replace(/^"|"$/g, "");
    if (!trimmed) continue;
    const candidate = join(trimmed, command);
    if (exists(candidate)) return candidate;
  }
  return null;
}

/**
 * 列出可能的 resources 根目录（去重、按优先级）。
 *
 * 只认 `PIFORGE_RESOURCES_PATH` 太脆：那个变量只有 Electron 主进程 spawn 的子进程才有，
 * 一旦 Host 换了启动方式（utility / ELECTRON_RUN_AS_NODE / 单独跑 index.js 排障），
 * 变量就丢了，rpi 明明躺在 resources/rpi 里也会被判定「未安装」。
 * 所以这里补两条**不依赖注入**的推导：二进制自己所在的 resources 目录，
 * 以及显式传入的 resourcesPath（路由层会从 env 取）。
 */
export function resolveResourceRoots(options: RpiResolveOptions = {}): string[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const roots: string[] = [];
  const push = (root: string | null | undefined): void => {
    const trimmed = root?.trim();
    if (!trimmed) return;
    if (roots.includes(trimmed)) return;
    if (roots.length >= MAX_ROOT_CANDIDATES) return;
    roots.push(trimmed);
  };

  push(env.PIFORGE_RESOURCES_PATH);
  push(options.resourcesPath ?? null);
  const electronResources = (process as { resourcesPath?: unknown }).resourcesPath;
  if (typeof electronResources === "string") push(electronResources);
  if (execPath) {
    const dir = dirname(execPath);
    // Windows/Linux：<app>/PiForge.exe + resources/；macOS：<App>.app/Contents/MacOS + ../Resources。
    push(platform === "darwin" ? join(dir, "..", "Resources") : join(dir, "resources"));
  }
  return roots;
}

/** 按优先级列出候选路径（只列存在的）。 */
export function resolveRpiBinaryCandidates(options: RpiResolveOptions = {}): string[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const found: string[] = [];
  const push = (candidate: string | null | undefined): void => {
    if (!candidate) return;
    if (found.includes(candidate)) return;
    if (!exists(candidate)) return;
    found.push(candidate);
  };

  for (const key of ENV_KEYS) push(env[key]?.trim());
  for (const root of resolveResourceRoots(options)) {
    for (const subdir of RESOURCE_SUBDIRS) {
      for (const name of binaryNames(platform)) {
        push(join(root, subdir, name));
      }
    }
  }
  // 开发态：仓库里的 build/rpi 产物（不依赖任何环境变量注入）。
  for (const candidate of devBinaryCandidates(
    binaryNames(platform),
    DEV_RPI_SUBDIRS,
    options.cwd ?? process.cwd(),
    exists,
  )) {
    push(candidate);
  }
  for (const name of binaryNames(platform)) {
    push(findOnPath(name, env.PATH ?? env.Path, platform, exists));
  }
  return found;
}

export function resolveRpiBinary(options: RpiResolveOptions = {}): string | null {
  return resolveRpiBinaryCandidates(options)[0] ?? null;
}

/**
 * 找 rust-bridge 边件。和 rpi 本体一样按 环境变量 > resources > PATH 找，
 * 只是名字不同 —— 打包后它随 extraResources 落在 resources/runtime-bridge/。
 */
export function resolveBridgeBinaryCandidates(options: RpiResolveOptions = {}): string[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const names = platform === "win32" ? ["runtime-bridge.exe", "runtime-bridge"] : ["runtime-bridge"];
  const found: string[] = [];
  const push = (candidate: string | null | undefined): void => {
    if (!candidate || found.includes(candidate) || !exists(candidate)) return;
    found.push(candidate);
  };
  push(env.PI_RPI_BRIDGE?.trim());
  for (const root of resolveResourceRoots(options)) {
    for (const name of names) push(join(root, "runtime-bridge", name));
  }
  for (const candidate of devBinaryCandidates(
    names,
    DEV_BRIDGE_SUBDIRS,
    options.cwd ?? process.cwd(),
    exists,
  )) {
    push(candidate);
  }
  for (const name of names) push(findOnPath(name, env.PATH ?? env.Path, platform, exists));
  return found;
}

export function resolveRpiBridgeBinary(options: RpiResolveOptions = {}): string | null {
  return resolveBridgeBinaryCandidates(options)[0] ?? null;
}

/**
 * Host 进程里的默认查找：打包后靠 `PIFORGE_RESOURCES_PATH`（Electron 主进程注入），
 * 开发时靠 cargo 的 target/release 或 PATH。
 */
export function resolveRpiBridgeBinaryForHost(
  env: Record<string, string | undefined> = process.env,
  options: RpiResolveOptions = {},
): string | null {
  return resolveRpiBridgeBinary({
    ...options,
    env,
    resourcesPath: env.PIFORGE_RESOURCES_PATH?.trim() || null,
  });
}

/** 只用到 execFile 的一个子集：够窄，测试才能给个纯函数。 */
export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { timeout: number; windowsHide: boolean },
  callback: (error: Error | null, stdout: string) => void,
) => void;

export interface ProbeRpiOptions extends RpiResolveOptions {
  /** 测试注入点；缺省走 node:child_process 的 execFile。 */
  execFileImpl?: ExecFileLike;
}

const defaultExecFile: ExecFileLike = (file, args, options, callback) => {
  execFile(file, [...args], options, (error, stdout) => {
    callback(error, String(stdout ?? ""));
  });
};

function readVersion(stdout: string): string | null {
  const line = stdout.split(/\r?\n/).find((entry) => entry.trim());
  if (!line) return null;
  // 上游可能输出 "rpi 0.36.0" 或裸版本号，两个都认。
  const match = /v?(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/.exec(line);
  return match ? match[1] : line.trim();
}

/** 探测 rpi 是否可用；永不抛异常，失败就落在 `unavailableReason`。 */
export async function probeRpiRuntime(options: ProbeRpiOptions = {}): Promise<AgentRuntimeStatus> {
  const binaryPath = resolveRpiBinary(options);
  if (!binaryPath) {
    return {
      id: "rpi",
      available: false,
      version: null,
      binaryPath: null,
      unavailableReason: "未找到 rpi 可执行文件（设置 PI_RPI_BINARY 或安装 rpi）",
      piBaseline: RPI_PI_BASELINE,
      features: [...runtimeFeatures("rpi")],
    };
  }
  const run = options.execFileImpl ?? defaultExecFile;
  const version = await new Promise<string | null>((resolve) => {
    run(
      binaryPath,
      ["--version"],
      { timeout: VERSION_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => {
        resolve(error ? null : readVersion(stdout));
      },
    );
  });
  if (!version) {
    return {
      id: "rpi",
      available: false,
      version: null,
      binaryPath,
      unavailableReason: "rpi --version 没有返回版本号",
      piBaseline: RPI_PI_BASELINE,
      features: [...runtimeFeatures("rpi")],
    };
  }
  return {
    id: "rpi",
    available: true,
    version,
    binaryPath,
    piBaseline: RPI_PI_BASELINE,
    features: [...runtimeFeatures("rpi")],
  };
}
