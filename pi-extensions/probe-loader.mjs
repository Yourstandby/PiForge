const base = "file:///D:/Pi/PiForge/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/";
const { discoverAndLoadExtensions } = await import(base + "loader.js");
const res = await discoverAndLoadExtensions([], "D:/Pi/PiForge", "C:/Users/Luo Wei/.pi/agent", undefined);
console.log("keys:", Object.keys(res).join(","));
const exts = res.extensions ?? res.loaded ?? [];
console.log("count:", exts.length);
for (const e of exts) {
  console.log("-", e.path ?? e.id, "| name:", e.name ?? "?", "| tools:", (e.tools ? Object.keys(e.tools).join(",") : (e.registeredTools ? e.registeredTools.join(",") : "?")));
}
const errs = res.errors ?? [];
console.log("errors:", errs.length);
for (const e of errs) console.log("ERR", JSON.stringify(e).slice(0, 400));
