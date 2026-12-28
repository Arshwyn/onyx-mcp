import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));

function isAtLeast(version, floor) {
  const a = version.split(".").map(Number);
  const b = floor.split(".").map(Number);
  const i = a.findIndex((n, k) => n !== b[k]);
  return i === -1 || a[i] > b[i];
}

test("every locked cross-spawn is a patched release", () => {
  const old = Object.entries(lock.packages)
    .filter(([path]) => path.endsWith("node_modules/cross-spawn"))
    .filter(([, pkg]) => !isAtLeast(pkg.version, "7.1.1"));
  assert.deepEqual(old, []);
});

test("every locked hono is a patched 4.x release", () => {
  const entries = Object.entries(lock.packages).filter(([path]) => path.endsWith("node_modules/hono"));
  assert.ok(entries.length > 0);
  const bad = entries.filter(([, pkg]) => !pkg.version.startsWith("4.") || !isAtLeast(pkg.version, "4.13.26"));
  assert.deepEqual(bad, []);
});
