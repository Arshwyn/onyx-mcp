import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { challengeFromVerifier } from "../pkce.js";

const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "index.js");
const REDIRECT_URI = "https://example.com/callback";

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

// Starts the real entry point with placeholder configuration only. The working
// directory is empty so that no local .env is picked up.
async function startServer(t, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onyxsrv-"));
  const port = await freePort();
  const child = spawn(process.execPath, [entry], {
    cwd: dir,
    env: {
      PORT: String(port),
      TOKEN_STORE_PATH: path.join(dir, "tokens.json"),
      SUPABASE_URL: "http://127.0.0.1:1",
      SUPABASE_SERVICE_ROLE_KEY: "placeholder",
      OAUTH_CLIENTS: "test",
      OAUTH_CLIENT_TEST_ID: "test-client",
      OAUTH_CLIENT_TEST_SECRET: "placeholder",
      OAUTH_CLIENT_TEST_USER_ID: "test-user",
      OAUTH_CLIENT_TEST_REDIRECT_URI: REDIRECT_URI,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  t.after(async () => {
    child.kill();
    await exited;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let output = "";
  await new Promise((resolve, reject) => {
    const read = (chunk) => {
      output += chunk;
      if (output.includes("running on port")) resolve();
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    exited.then(() => reject(new Error(`server exited early: ${output}`)));
  });
  return `http://127.0.0.1:${port}`;
}

// Runs the full authorization-code flow and returns an access token.
async function getAccessToken(url) {
  const verifier = crypto.randomBytes(32).toString("hex");
  const query = new URLSearchParams({
    client_id: "test-client",
    redirect_uri: REDIRECT_URI,
    state: "xyz",
    code_challenge: challengeFromVerifier(verifier),
    code_challenge_method: "S256",
  });
  const authorize = await fetch(`${url}/oauth/authorize?${query}`, { redirect: "manual" });
  assert.equal(authorize.status, 302);
  const location = new URL(authorize.headers.get("location"));
  assert.equal(location.searchParams.get("state"), "xyz");

  const exchange = await fetch(`${url}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: "test-client",
      client_secret: "placeholder",
      code: location.searchParams.get("code"),
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    }),
  });
  assert.equal(exchange.status, 200);
  const { access_token } = await exchange.json();
  return access_token;
}

function mcpRequest(url, token, method, params) {
  return fetch(`${url}/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

test("authorize, token exchange and an MCP request work against index.js", { timeout: 20000 }, async (t) => {
  const url = await startServer(t);
  const list = await mcpRequest(url, await getAccessToken(url), "tools/list");
  assert.equal(list.status, 200);
  assert.match(await list.text(), /get_exercises/);
});

test("reading and removing a daily override reject invalid dates", { timeout: 20000 }, async (t) => {
  const url = await startServer(t);
  const token = await getAccessToken(url);

  for (const name of ["get_daily_override", "remove_daily_override"]) {
    for (const args of [{}, { date: "tomorrow" }, { date: "2026-02-30" }]) {
      const res = await mcpRequest(url, token, "tools/call", { name, arguments: args });
      const text = await res.text();
      const { result } = JSON.parse(text.match(/\{.*\}/)[0]);
      assert.equal(result.isError, true, `${name} ${JSON.stringify(args)}`);
      assert.equal(result.content[0].text, "date must be a valid date in YYYY-MM-DD format.");
    }
  }
});

test("discovery follows X-Forwarded-Proto by default and not with zero proxy hops", { timeout: 20000 }, async (t) => {
  for (const [env, scheme] of [[{}, "https"], [{ TRUST_PROXY_HOPS: "0" }, "http"]]) {
    const url = await startServer(t, env);
    const res = await fetch(`${url}/.well-known/oauth-protected-resource`, {
      headers: { "X-Forwarded-Proto": "https" },
    });
    assert.equal(new URL((await res.json()).resource).protocol, `${scheme}:`);
  }
});

test("an invalid TRUST_PROXY_HOPS stops startup", { timeout: 20000 }, async (t) => {
  await assert.rejects(startServer(t, { TRUST_PROXY_HOPS: "true" }), /Invalid configuration: TRUST_PROXY_HOPS/);
});

test("MCP_ALLOWED_HOSTS applies to index.js and an invalid entry stops startup", { timeout: 20000 }, async (t) => {
  const url = await startServer(t, { MCP_ALLOWED_HOSTS: "mcp.example.com" });
  const res = await mcpRequest(url, await getAccessToken(url), "tools/list");
  assert.equal(res.status, 403);
  await assert.rejects(
    startServer(t, { MCP_ALLOWED_HOSTS: "https://mcp.example.com" }),
    /Invalid configuration: MCP_ALLOWED_HOSTS/,
  );
});

test("authorize only echoes a string state", { timeout: 20000 }, async (t) => {
  const url = await startServer(t);
  const query = new URLSearchParams({
    client_id: "test-client",
    redirect_uri: REDIRECT_URI,
    code_challenge: challengeFromVerifier("a".repeat(43)),
    code_challenge_method: "S256",
  });
  for (const state of ["state=a&state=b", "state[key]=a", "state[toString]=a"]) {
    const res = await fetch(`${url}/oauth/authorize?${query}&${state}`, { redirect: "manual" });
    assert.equal(res.status, 302, state);
    const location = new URL(res.headers.get("location"));
    assert.ok(location.searchParams.get("code"));
    assert.equal(location.searchParams.get("state"), null, state);
  }
});
