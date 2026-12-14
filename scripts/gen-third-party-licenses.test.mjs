import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const data = JSON.parse(
  readFileSync(new URL("../public/third-party-licenses.json", import.meta.url), "utf8")
);

test("third-party license list covers production deps and names a license", () => {
  assert.ok(data.packages.length > 50, "expected the production dependency tree");
  const byName = new Map(data.packages.map((item) => [item.name, item]));
  assert.equal(byName.get("react")?.license, "MIT");
  const unknown = data.packages.filter((item) => !item.license || item.license === "UNKNOWN");
  assert.deepEqual(unknown.map((item) => item.name), []);
  assert.equal(data.count, data.packages.length);
});

test("third-party license list carries the bundled license text", () => {
  const withText = data.packages.filter((item) => item.licenseText && item.licenseText.length > 20);
  assert.ok(withText.length > data.packages.length * 0.95, "expected bundled license texts");
  assert.match(new Map(data.packages.map((item) => [item.name, item])).get("react").licenseText, /MIT/);
});
