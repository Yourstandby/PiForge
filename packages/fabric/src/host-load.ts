/**
 * 本机负载：只报能报的，报不出来的宁可留空。
 *
 * loadavg 在 Windows 上恒为 0，所以这里返回 null 而不是 0——
 * 报 0 会让「这台最闲」变成一句谎话，选机就会持续押在 Windows 机器上。
 */
import { cpus, freemem, loadavg } from "node:os";

export function cpuLoad(): number | null {
  const cores = cpus().length || 1;
  const average = loadavg()[0] ?? 0;
  if (!(average > 0)) return null;
  return Math.min(1, average / cores);
}

export function memAvailableMb(): number {
  return Math.round(freemem() / (1024 * 1024));
}
