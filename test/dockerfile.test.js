import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Static imports, dynamic imports and require calls (including one made by
// createRequire) of a relative path.
function localImports(src, file) {
  const re = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'`](\.{1,2}\/[^"'`]+)["'`]/g;
  return [...src.matchAll(re)].map((m) => normalize(join(dirname(file), m[1])));
}

function reachableFrom(entry) {
  const seen = new Set();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    queue.push(...localImports(readFileSync(join(root, file), "utf8"), file));
  }
  return seen;
}

// Sources copied from the build context by the final stage.
function copiedSources(dockerfile) {
  // Drop comment lines, then join continued lines.
  const text = `\n${dockerfile}`.replace(/^\s*#.*$/gm, "").replace(/\\[ \t]*\r?\n/g, " ");
  const stage = text.slice(text.lastIndexOf("\nFROM "));
  const sources = new Set();
  for (const line of stage.split("\n")) {
    const m = line.match(/^\s*COPY\s+(.*)$/i);
    if (!m) continue;
    let rest = m[1].trim();
    const flags = [];
    while (rest.startsWith("--")) {
      const [flag] = rest.split(/\s+/, 1);
      flags.push(flag);
      rest = rest.slice(flag.length).trim();
    }
    if (flags.some((f) => f.startsWith("--from"))) continue;
    const parts = rest.startsWith("[")
      ? JSON.parse(rest)
      : [...rest.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((x) => x[1] ?? x[2] ?? x[3]);
    for (const p of parts.slice(0, -1)) sources.add(normalize(p));
  }
  return sources;
}

const readDockerfile = () => readFileSync(join(root, "Dockerfile"), "utf8");
const copiedFiles = () => copiedSources(readDockerfile());

test("the COPY parser handles continuations, quotes, JSON form and stages", () => {
  const sample = [
    "FROM a AS deps",
    "COPY early.js ./",
    "FROM b",
    "# COPY commented.js ./",
    "COPY one.js \\",
    "     \"two words.js\" ./",
    'COPY --chown=node ["three.js", "./"]',
    "COPY --from=deps /app/node_modules ./node_modules",
  ].join("\n");
  assert.deepEqual([...copiedSources(sample)], ["one.js", "two words.js", "three.js"]);
});

test("local imports include require and createRequire calls", () => {
  const src = 'const require = createRequire(import.meta.url); require("./a.cjs"); await import("./b.js"); import "../c.js";';
  assert.deepEqual(localImports(src, "lib/x.js"), ["lib/a.cjs", "lib/b.js", "c.js"]);
});

test("Dockerfile copies every local module reachable from index.js", () => {
  const copied = copiedFiles();
  const missing = [...reachableFrom("index.js")].filter((f) => !copied.has(f));
  assert.deepEqual(missing, []);
});

test("every file the Dockerfile copies exists", () => {
  assert.deepEqual([...copiedFiles()].filter((f) => !existsSync(join(root, f))), []);
});

test("both Dockerfile stages use the same exact Node patch release", () => {
  const images = [...readDockerfile().matchAll(/^FROM\s+(\S+)/gm)].map((m) => m[1]);
  assert.equal(images.length, 2);
  assert.equal(images[0], images[1]);
  assert.match(images[0], /^node:\d+\.\d+\.\d+-/);
});

test("Dockerfile removes yarn from the runtime image", () => {
  const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
  const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  const rm = runtime.match(/rm -rf (?:.*\\\n)*.*/)[0];
  for (const path of ["/usr/local/bin/yarn", "/usr/local/bin/yarnpkg", "/opt/yarn-v*"]) {
    assert.ok(rm.split(/\s+/).includes(path), `${path} is not removed`);
  }
});

test("Dockerfile copies package.json into the runtime image", () => {
  assert.ok(copiedFiles().has("package.json"));
});

test("the runtime stage runs Node in production mode", () => {
  const dockerfile = readDockerfile();
  const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  assert.match(runtime, /^ENV NODE_ENV=production$/m);
});
