/**
 * Every session cwd on disk — without loading the Pi SDK.
 *
 * `SessionManager.listAll()` walks `<agentDir>/sessions/<slug>/*.jsonl` and reads
 * each file's header (first line) to learn its `cwd`. `allowed-roots` only needs
 * that set of cwds, so we read the same headers with plain fs calls and skip the
 * SDK import entirely (~1.3 s on first use).
 *
 * Live sessions that have not been flushed to disk are covered by
 * `addAllowedRoot()` — the host calls it when a session starts.
 */
import { open, readdir } from "node:fs/promises";
import path from "node:path";
import { getSessionsDir } from "./agent-dir.ts";

/** The session header is a single small JSON line; 8 KB is far more than enough. */
const HEADER_BYTES = 8 * 1024;
const CONCURRENCY = 64;

async function readHeaderCwd(file: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, "r");
    const buffer = Buffer.allocUnsafe(HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEADER_BYTES, 0);
    if (bytesRead === 0) return null;
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const newline = text.indexOf("\n");
    const header = JSON.parse(newline === -1 ? text : text.slice(0, newline)) as {
      cwd?: unknown;
      type?: unknown;
    };
    return typeof header.cwd === "string" && header.cwd.length > 0 ? header.cwd : null;
  } catch {
    // Unreadable or malformed header: skip it, exactly like the SDK does.
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function listSessionFiles(): Promise<string[]> {
  let dirNames: string[];
  try {
    const entries = await readdir(getSessionsDir(), { withFileTypes: true });
    dirNames = entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const root = getSessionsDir();
  const perDir = await Promise.all(
    dirNames.map(async (name) => {
      const dir = path.join(root, name);
      try {
        const files = await readdir(dir);
        return files.filter((file) => file.endsWith(".jsonl")).map((file) => path.join(dir, file));
      } catch {
        return [];
      }
    }),
  );
  return perDir.flat();
}

/** Distinct cwds of every session on disk (order is not meaningful). */
export async function listSessionCwds(): Promise<string[]> {
  const files = await listSessionFiles();
  if (files.length === 0) return [];
  const cwds = new Set<string>();
  let cursor = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, files.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= files.length) return;
      const cwd = await readHeaderCwd(files[index]);
      if (cwd) cwds.add(cwd);
    }
  });
  await Promise.all(workers);
  return [...cwds];
}
