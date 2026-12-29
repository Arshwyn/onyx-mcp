import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import http from "node:http";
import os from "os";
import path from "path";
import express from "express";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createTokenStore } from "../token-store.js";
import { createAuthenticator, mountMcpRoutes } from "../mcp-http.js";

const CLIENTS = new Map([["c1", { userId: "user-1" }], ["c2", { userId: "user-2" }]]);
const PATHS = ["/", "/sse"];

// Tool that echoes the user id the server was built for.
function fakeServer(userId) {
  const server = new Server({ name: "fake", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: "whoami", inputSchema: { type: "object" } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async () => {
    await new Promise((r) => setTimeout(r, 20));
    return { content: [{ type: "text", text: userId }] };
  });
  return server;
}

async function start(t, tokens = createTokenStore(), clients = CLIENTS, allowedHosts = []) {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const built = [];
  const closed = [];
  const app = express();
  mountMcpRoutes(app, {
    authenticate: createAuthenticator(tokens, clients),
    allowedHosts,
    createServer: (userId) => {
      built.push(userId);
      const server = fakeServer(userId);
      server.onclose = () => closed.push(userId);
      return server;
    },
  });
  const listener = await new Promise((resolve) => {
    const l = app.listen(0, "127.0.0.1", () => resolve(l));
  });
  const stop = () => new Promise((resolve) => {
    listener.close(resolve);
    listener.closeAllConnections();
  });
  t.after(stop);
  const url = `http://127.0.0.1:${listener.address().port}`;
  return { url, tokens, built, closed, stop };
}

function send(app, method, route, { token, headers = {}, body } = {}) {
  return fetch(app.url + route, {
    method,
    headers: {
      Accept: "application/json, text/event-stream",
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

const rpc = (method, params = {}) => ({ jsonrpc: "2.0", id: 1, method, params });
const INIT = rpc("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "test", version: "1" },
});

async function result(res) {
  assert.equal(res.status, 200);
  const data = (await res.text()).split("\n").find((l) => l.startsWith("data: "));
  return JSON.parse(data.slice(6)).result;
}

test("initialize, tools/list and tools/call work without any session", async (t) => {
  const app = await start(t);
  const { accessToken: token } = app.tokens.issue("c1");
  for (const route of PATHS) {
    const init = await send(app, "POST", route, { token, body: INIT });
    assert.equal(init.headers.get("mcp-session-id"), null);
    assert.ok((await result(init)).serverInfo);
    const list = await send(app, "POST", route, { token, body: rpc("tools/list") });
    assert.equal((await result(list)).tools[0].name, "whoami");
    const call = await send(app, "POST", route, { token, body: rpc("tools/call", { name: "whoami" }) });
    assert.equal((await result(call)).content[0].text, "user-1");
  }
  assert.equal(app.built.length, 6);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(app.closed.length, 6);
});

test("a session id from before a restart still works", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcphttp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, "tokens.json");

  const first = await start(t, createTokenStore({ filePath }));
  const { accessToken: token } = first.tokens.issue("c1");
  await result(await send(first, "POST", "/", { token, body: INIT }));
  await first.stop();

  const second = await start(t, createTokenStore({ filePath }));
  const headers = { "Mcp-Session-Id": "session-from-the-old-process", "Mcp-Protocol-Version": "2025-06-18" };
  for (const route of PATHS) {
    const list = await send(second, "POST", route, { token, headers, body: rpc("tools/list") });
    assert.equal((await result(list)).tools.length, 1);
    const note = await send(second, "POST", route, {
      token, headers, body: { jsonrpc: "2.0", method: "notifications/initialized" },
    });
    assert.equal(note.status, 202);
  }
});

test("DELETE and stream requests are refused with 405 after authentication", async (t) => {
  const app = await start(t);
  const { accessToken: token } = app.tokens.issue("c1");
  const stream = { Accept: "text/event-stream" };
  const cases = [
    ["DELETE", "/", {}],
    ["DELETE", "/sse", { "Mcp-Session-Id": "old" }],
    ["GET", "/", stream],
    ["GET", "/sse", { ...stream, "Mcp-Protocol-Version": "2025-06-18" }],
    ["GET", "/sse", { ...stream, "Mcp-Session-Id": "old" }],
  ];
  for (const [method, route, headers] of cases) {
    const res = await send(app, method, route, { token, headers });
    assert.equal(res.status, 405, `${method} ${route}`);
    assert.equal(res.headers.get("allow"), "POST");
  }
  assert.deepEqual(app.built, []);
});

test("GET / without an event stream Accept stays an open health check", async (t) => {
  const app = await start(t);
  const res = await fetch(`${app.url}/`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "Onyx MCP Connector is online");
});

test("bad tokens get 401 with WWW-Authenticate and nothing is built", async (t) => {
  let now = 1000;
  const tokens = createTokenStore({ now: () => now, accessTtlMs: 100 });
  const app = await start(t, tokens);
  const expired = tokens.issue("c1").accessToken;
  now += 100;
  const orphan = tokens.issue("removed-client").accessToken;
  const headers = { "Mcp-Session-Id": "old" };
  const requests = [
    ["POST", "/", { body: rpc("tools/list") }],
    ["POST", "/sse", { body: rpc("tools/list") }],
    ["DELETE", "/", {}],
    ["DELETE", "/sse", {}],
    ["GET", "/", { headers: { ...headers, Accept: "text/event-stream" } }],
    ["GET", "/sse", { headers: { ...headers, Accept: "text/event-stream" } }],
    ["GET", "/sse", { headers: { Accept: "text/event-stream" } }],
  ];
  for (const token of [undefined, "unknown", expired, orphan]) {
    for (const [method, route, options] of requests) {
      const res = await send(app, method, route, { headers, ...options, token });
      assert.equal(res.status, 401, `${method} ${route}`);
      assert.equal(
        res.headers.get("www-authenticate"),
        `Bearer resource_metadata="${app.url}/.well-known/oauth-protected-resource"`,
      );
    }
  }
  assert.deepEqual(app.built, []);
});

test("concurrent requests only ever reach their own user", async (t) => {
  const app = await start(t);
  const one = app.tokens.issue("c1").accessToken;
  const two = app.tokens.issue("c2").accessToken;
  const headers = { "Mcp-Session-Id": "shared-session-id" };
  const call = (token) => send(app, "POST", "/", {
    token, headers, body: rpc("tools/call", { name: "whoami" }),
  }).then(result).then((r) => r.content[0].text);

  assert.equal(await call(one), "user-1");
  const tokens = Array.from({ length: 10 }, (_, i) => (i % 2 ? two : one));
  const seen = await Promise.all(tokens.map(call));
  assert.deepEqual(seen, tokens.map((t2) => (t2 === one ? "user-1" : "user-2")));
});

test("the legacy SSE transport is gone", async (t) => {
  const app = await start(t);
  const { accessToken: token } = app.tokens.issue("c1");
  for (const headers of [{}, { Accept: "text/event-stream" }]) {
    const res = await send(app, "GET", "/sse", { token, headers });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "POST");
  }
  const post = await send(app, "POST", "/messages/any-id", { token, body: rpc("tools/list") });
  assert.equal(post.status, 404);
  assert.deepEqual(app.built, []);
});

// fetch does not allow overriding Host, so these use node:http.
function postWithHost(app, route, host, token) {
  return new Promise((resolve, reject) => {
    const req = http.request(app.url + route, {
      method: "POST",
      headers: {
        Host: host,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
    }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end(JSON.stringify(rpc("tools/list")));
  });
}

test("an allowlist limits the Host header on the MCP endpoint, ignoring the port", async (t) => {
  const app = await start(t, createTokenStore(), CLIENTS, ["mcp.example.com", "other.example.com"]);
  const { accessToken: token } = app.tokens.issue("c1");
  for (const route of PATHS) {
    for (const host of ["mcp.example.com", "MCP.example.com:443", "other.example.com"]) {
      assert.equal(await postWithHost(app, route, host, token), 200, `${route} ${host}`);
    }
    for (const host of ["evil.example.com", "127.0.0.1", "mcp.example.com.evil.example.com"]) {
      assert.equal(await postWithHost(app, route, host, token), 403, `${route} ${host}`);
    }
  }
  assert.equal(app.built.length, 6);
  assert.equal((await fetch(`${app.url}/`)).status, 200);
});

test("without an allowlist any Host is accepted", async (t) => {
  const app = await start(t);
  const { accessToken: token } = app.tokens.issue("c1");
  assert.equal(await postWithHost(app, "/", "anything.example.com", token), 200);
});

test("a POST without a valid token is refused before its body is read", async (t) => {
  const app = await start(t);
  const json = "application/json";
  const bodies = [
    [json, "{not json"],
    [json, JSON.stringify({ pad: "x".repeat(200 * 1024) })],
    [`${json}; charset=latin9`, "{}"],
  ];
  for (const route of PATHS) {
    for (const authorization of [undefined, "Bearer nope"]) {
      for (const [type, body] of bodies) {
        const res = await fetch(app.url + route, {
          method: "POST",
          headers: { "Content-Type": type, ...(authorization && { Authorization: authorization }) },
          body,
        });
        assert.equal(res.status, 401, `${route} ${type}`);
        assert.equal(await res.text(), "Unauthorized");
        assert.match(res.headers.get("www-authenticate"), /^Bearer resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"$/);
      }
    }
  }
  assert.deepEqual(app.built, []);
});

test("a failed MCP request is logged on one line with token-like values removed", async (t) => {
  t.mock.method(console, "log", () => {});
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args));
  const token = "cd".repeat(32);
  const app = express();
  mountMcpRoutes(app, {
    authenticate: () => "user-1",
    createServer: () => {
      throw Object.assign(new Error(`setup failed for ${token} with Bearer opaque-value`), { extra: "attached-detail" });
    },
  });
  const listener = await new Promise((resolve) => {
    const l = app.listen(0, "127.0.0.1", () => resolve(l));
  });
  t.after(() => new Promise((resolve) => listener.close(resolve)));

  const res = await fetch(`http://127.0.0.1:${listener.address().port}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(res.status, 500);
  assert.equal(await res.text(), "MCP Request Error");
  assert.equal(logged.length, 1);
  assert.equal(logged[0].length, 1);
  const [line] = logged[0];
  assert.match(line, /^Failed to handle MCP request: message="setup failed for \[redacted\] with Bearer \[redacted\]" stack=".*mcp-http\.test\.js:\d+/);
  assert.ok(![token, "opaque-value", "attached-detail", "\n"].some((v) => line.includes(v)));
});
