/**
 * 生成「开源许可」用的第三方依赖声明（public/third-party-licenses.json）。
 * 数据源：package-lock.json 的生产依赖 + 各自 node_modules/<name>/package.json。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));

const packages = [];
for (const [key, meta] of Object.entries(lock.packages ?? {})) {
  const marker = "node_modules/";
  const at = key.lastIndexOf(marker);
  if (at === -1 || meta.dev) continue;
  const fallbackName = key.slice(at + marker.length);
  const pkgPath = join(root, key, "package.json");
  const info = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, "utf8")) : {};
  const rawLicense = info.license ?? meta.license;
  const license =
    typeof rawLicense === "string"
      ? rawLicense
      : typeof rawLicense?.type === "string"
        ? rawLicense.type
        : Array.isArray(info.licenses)
          ? info.licenses.map((entry) => entry.type).filter(Boolean).join(" OR ")
          : "";
  const repository =
    typeof info.repository === "string" ? info.repository : info.repository?.url ?? "";
  packages.push({
    name: info.name ?? meta.name ?? fallbackName,
    version: info.version ?? meta.version ?? "",
    license: license || "UNKNOWN",
    ...(repository ? { repository: repository.replace(/^git\+/, "").replace(/\.git$/, "") } : {}),
  });
}
packages.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
writeFileSync(
  join(root, "public", "third-party-licenses.json"),
  JSON.stringify({ generatedFrom: "package-lock.json", count: packages.length, packages }, null, 1) + "\n"
);
console.log("third-party-licenses.json:", packages.length, "packages");
