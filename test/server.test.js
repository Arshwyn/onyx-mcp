import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { challengeFromVerifier } from "../pkce.js";
import { SETTINGS_COLUMNS } from "../user-settings.js";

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

function postToken(url, fields) {
  return fetch(`${url}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({ client_id: "test-client", client_secret: "placeholder", ...fields }),
  });
}

// Authorizes and returns the fields of a code exchange that would succeed.
async function authorizeCode(url) {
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

  return {
    grant_type: "authorization_code",
    code: location.searchParams.get("code"),
    redirect_uri: REDIRECT_URI,
    code_verifier: verifier,
  };
}

// Runs the full authorization-code flow and returns the token response.
async function getTokens(url) {
  const exchange = await postToken(url, await authorizeCode(url));
  assert.equal(exchange.status, 200);
  return exchange.json();
}

async function getAccessToken(url) {
  return (await getTokens(url)).access_token;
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

// A stand-in for the Supabase REST API that records every request. `respond`
// may return { status, body } for a request; the default is an empty list.
async function startFakeSupabase(t, respond = () => undefined) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://localhost");
      const request = {
        method: req.method,
        table: url.pathname.split("/").pop(),
        query: url.searchParams,
        body: body ? JSON.parse(body) : null,
      };
      requests.push(request);
      const reply = respond(request) ?? { status: 200, body: [] };
      res.writeHead(reply.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

async function callTool(url, token, name, args) {
  const res = await mcpRequest(url, token, "tools/call", { name, arguments: args });
  return JSON.parse((await res.text()).match(/\{.*\}/)[0]).result;
}

test("a settings update writes only known columns for the signed-in user", { timeout: 20000 }, async (t) => {
  const fake = await startFakeSupabase(t);
  const url = await startServer(t, { SUPABASE_URL: fake.url });
  const token = await getAccessToken(url);

  const result = await callTool(url, token, "update_user_settings", {
    settings: { user_id: "someone-else", weight_unit: "kg", show_timer: false, name: null, extra: 1 },
  });
  assert.notEqual(result.isError, true);
  assert.match(result.content[0].text, /Ignored unrecognised fields: user_id, extra\./);
  assert.equal(fake.requests.length, 1);
  assert.deepEqual(fake.requests[0].body, { user_id: "test-user", weight_unit: "kg", show_timer: false, name: null });

  for (const args of [{}, { settings: null }, { settings: "kg" }, { settings: [] }, { settings: { user_id: "someone-else" } }]) {
    const rejected = await callTool(url, token, "update_user_settings", args);
    assert.equal(rejected.isError, true, JSON.stringify(args));
  }
  assert.equal(fake.requests.length, 1);
});

test("every tool stays scoped to the signed-in user", { timeout: 20000 }, async (t) => {
  // Rows for the ownership checks, so the writes behind them are exercised too.
  const fake = await startFakeSupabase(t, ({ method, table }) => (
    method === "GET" && (table === "global_exercises" || table === "routines")
      ? { status: 200, body: [{ id: "1" }] }
      : undefined
  ));
  const url = await startServer(t, { SUPABASE_URL: fake.url });
  const token = await getAccessToken(url);

  const date = "2026-01-02";
  const calls = {
    get_exercises: {},
    get_workout_history: { startDate: date, endDate: date },
    log_lift: { date, exerciseId: "1", sets: [] },
    get_routines: {},
    save_routine: [{ name: "new" }, { id: 1, name: "existing" }],
    log_cardio: { date, type: "Run", duration: 1 },
    get_body_metrics: {},
    log_body_weight: { date, weight: 1 },
    add_custom_exercise: { name: "x" },
    delete_custom_exercise: { id: 1 },
    update_log: { id: 1, date, sets: [] },
    delete_log: { id: 1 },
    update_cardio_log: { id: 1, date, type: "Run", duration: 1 },
    delete_cardio_log: { id: 1 },
    delete_routine: { id: 1 },
    log_measurement: { date, bodyPart: "Waist", measurement: 1 },
    delete_measurement: { id: 1 },
    delete_body_weight: { id: 1 },
    get_daily_override: { date },
    set_daily_override: [{ date, isRest: true }, { date, routineId: 1 }],
    remove_daily_override: { date },
    get_user_settings: {},
    update_user_settings: { settings: { weight_unit: "kg", user_id: "someone-else" } },
  };
  const list = await (await mcpRequest(url, token, "tools/list")).text();
  const { tools } = JSON.parse(list.match(/\{.*\}/)[0]).result;
  assert.deepEqual(tools.map((tool) => tool.name).sort(), Object.keys(calls).sort());
  const settingsSchema = tools.find((tool) => tool.name === "update_user_settings").inputSchema;
  assert.deepEqual(Object.keys(settingsSchema.properties.settings.properties), SETTINGS_COLUMNS);

  for (const [name, variants] of Object.entries(calls)) {
    for (const args of [variants].flat()) {
      const before = fake.requests.length;
      await callTool(url, token, name, { ...args, user_id: "someone-else", userId: "someone-else" });
      const made = fake.requests.slice(before);
      assert.ok(made.length > 0, `${name} made no query`);
      // The exercise library is shared by all users.
      for (const { method, table, query, body } of made.filter((r) => r.table !== "global_exercises")) {
        const label = `${name}: ${method} ${table}`;
        if (method !== "POST") assert.deepEqual(query.getAll("user_id"), ["eq.test-user"], label);
        if (body) for (const row of [body].flat()) {
          if (method === "POST" || "user_id" in row) assert.equal(row.user_id, "test-user", label);
        }
      }
    }
  }
});

test("a token request without a readable body is refused, not failed", { timeout: 20000 }, async (t) => {
  const url = await startServer(t);
  const bare = await fetch(`${url}/oauth/token`, { method: "POST" });
  assert.equal(bare.status, 400);
  const text = await fetch(`${url}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    body: "grant_type=refresh_token",
  });
  assert.equal(text.status, 400);
});

test("an MCP POST without a usable body gets a client error", { timeout: 20000 }, async (t) => {
  const url = await startServer(t);
  const token = await getAccessToken(url);
  for (const type of ["application/json", "text/plain"]) {
    const res = await fetch(`${url}/`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json, text/event-stream", "Content-Type": type },
    });
    assert.ok(res.status >= 400 && res.status < 500, `${type}: ${res.status}`);
  }
});

test("a port that cannot be bound stops startup", { timeout: 20000 }, async (t) => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, resolve));
  t.after(() => new Promise((resolve) => blocker.close(resolve)));
  await assert.rejects(
    startServer(t, { PORT: String(blocker.address().port) }),
    /server exited early: [\s\S]*Failed to listen/,
  );
});

test("a daily override replaces the row for the same user and date", { timeout: 20000 }, async (t) => {
  const fake = await startFakeSupabase(t);
  const url = await startServer(t, { SUPABASE_URL: fake.url });
  await callTool(url, await getAccessToken(url), "set_daily_override", { date: "2026-01-02", isRest: true });
  const write = fake.requests.find((r) => r.method === "POST" && r.table === "daily_overrides");
  assert.equal(write.query.get("on_conflict"), "user_id,date");
});

test("an invalid CORS origin stops startup and names the rule, not the value", { timeout: 20000 }, async (t) => {
  await assert.rejects(startServer(t, { CORS_ALLOWED_ORIGINS: "http://app.example.com" }), (err) => {
    assert.match(err.message, /entry 1: must use https/);
    assert.doesNotMatch(err.message, /app\.example\.com/);
    return true;
  });
});

test("database errors are reported generically by read and write tools", { timeout: 30000 }, async (t) => {
  let failing = null;
  const fake = await startFakeSupabase(t, ({ table }) => (
    table === failing ? { status: 400, body: { code: "XX000", message: "internal detail" } } : undefined
  ));
  const url = await startServer(t, { SUPABASE_URL: fake.url });
  const token = await getAccessToken(url);
  const date = "2026-01-02";
  const cases = [
    ["get_exercises", "global_exercises", {}],
    ["get_exercises", "custom_exercises", {}],
    ["get_workout_history", "workout_logs", {}],
    ["get_workout_history", "cardio_logs", {}],
    ["get_routines", "routines", {}],
    ["get_body_metrics", "body_weights", {}],
    ["get_daily_override", "daily_overrides", { date }],
    ["get_user_settings", "user_settings", {}],
    ["log_cardio", "cardio_logs", { date, type: "Run", duration: 1 }],
    ["delete_log", "workout_logs", { id: 1 }],
  ];
  for (const [name, table, args] of cases) {
    failing = table;
    const result = await callTool(url, token, name, args);
    assert.equal(result.isError, true, `${name} ${table}`);
    assert.equal(result.content[0].text, `The ${name} request failed. Try again later.`);
  }

  const unknown = await callTool(url, token, "no_such_tool", {});
  assert.equal(unknown.isError, true);
  assert.equal(unknown.content[0].text, "Tool not found: no_such_tool");
});

// Fake rows that honour the eq. filters of a request.
function fakeTables(tables) {
  return ({ method, table, query }) => {
    if (method !== "GET") return undefined;
    const matches = (row) => [...query].every(([key, value]) => (
      !value.startsWith("eq.") || String(row[key]) === value.slice(3)
    ));
    return { status: 200, body: (tables[table] ?? []).filter(matches) };
  };
}

test("log_lift inserts library, owned and merged ids and refuses any other", { timeout: 20000 }, async (t) => {
  const fake = await startFakeSupabase(t, fakeTables({
    global_exercises: [{ id: "lib_squat", library_id: "squat" }],
    custom_exercises: [
      { id: 7, user_id: "test-user", library_id: null },
      { id: 8, user_id: "test-user", library_id: "squat" },
      { id: 9, user_id: "someone-else", library_id: null },
    ],
  }));
  const url = await startServer(t, { SUPABASE_URL: fake.url });
  const token = await getAccessToken(url);
  const inserts = () => fake.requests.filter((r) => r.method === "POST");
  const log = (exerciseId) => callTool(url, token, "log_lift", { date: "2026-01-02", exerciseId, sets: [] });

  for (const [given, stored] of [["lib_squat", "lib_squat"], ["7", "7"], ["8", "lib_squat"]]) {
    const result = await log(given);
    assert.notEqual(result.isError, true, given);
    assert.equal([inserts().at(-1).body].flat()[0].exercise_id, stored, given);
  }
  for (const given of ["9", "lib_missing"]) {
    const result = await log(given);
    assert.equal(result.isError, true, given);
    assert.match(result.content[0].text, /^Unknown exercise id/);
  }
  assert.equal(inserts().length, 3);
});

test("set_daily_override accepts only the user's own routine", { timeout: 20000 }, async (t) => {
  const fake = await startFakeSupabase(t, fakeTables({
    routines: [{ id: 1, user_id: "test-user" }, { id: 2, user_id: "someone-else" }],
  }));
  const url = await startServer(t, { SUPABASE_URL: fake.url });
  const token = await getAccessToken(url);
  const set = (args) => callTool(url, token, "set_daily_override", { date: "2026-01-02", ...args });

  assert.notEqual((await set({ routineId: 1 })).isError, true);
  for (const routineId of [2, 3]) {
    const result = await set({ routineId });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /^No routine with that id/);
  }
  assert.notEqual((await set({ isRest: true })).isError, true);
  assert.equal(fake.requests.filter((r) => r.method === "POST").length, 2);
});

test("a failed ownership lookup writes nothing", { timeout: 20000 }, async (t) => {
  const fake = await startFakeSupabase(t, ({ method }) => (
    method === "GET" ? { status: 400, body: { code: "XX000", message: "internal detail" } } : undefined
  ));
  const url = await startServer(t, { SUPABASE_URL: fake.url });
  const token = await getAccessToken(url);
  for (const [name, args] of [
    ["log_lift", { date: "2026-01-02", exerciseId: "7", sets: [] }],
    ["set_daily_override", { date: "2026-01-02", routineId: 1 }],
  ]) {
    const result = await callTool(url, token, name, args);
    assert.equal(result.content[0].text, `The ${name} request failed. Try again later.`);
  }
  assert.equal(fake.requests.filter((r) => r.method === "POST").length, 0);
});

test("the code exchange returns a refresh token that works", { timeout: 20000 }, async (t) => {
  const url = await startServer(t);
  const { refresh_token } = await getTokens(url);
  assert.ok(refresh_token);
  const refreshed = await postToken(url, { grant_type: "refresh_token", refresh_token });
  assert.equal(refreshed.status, 200);
  assert.ok((await refreshed.json()).access_token);
});

test("a token of a client that is no longer configured is refused", { timeout: 20000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onyxtok-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shared = { TOKEN_STORE_PATH: path.join(dir, "tokens.json") };
  const before = await startServer(t, shared);
  const token = await getAccessToken(before);
  assert.equal((await mcpRequest(before, token, "tools/list")).status, 200);

  const after = await startServer(t, {
    ...shared,
    OAUTH_CLIENTS: "other",
    OAUTH_CLIENT_OTHER_ID: "other-client",
    OAUTH_CLIENT_OTHER_SECRET: "placeholder",
    OAUTH_CLIENT_OTHER_USER_ID: "other-user",
    OAUTH_CLIENT_OTHER_REDIRECT_URI: REDIRECT_URI,
  });
  assert.equal((await mcpRequest(after, token, "tools/list")).status, 401);
});

test("the metadata advertises only S256", { timeout: 20000 }, async (t) => {
  const url = await startServer(t);
  const res = await fetch(`${url}/.well-known/oauth-authorization-server`);
  assert.deepEqual((await res.json()).code_challenge_methods_supported, ["S256"]);
});

test("authorize without PKCE redirects with an error and no code", { timeout: 20000 }, async (t) => {
  const url = await startServer(t);
  const query = new URLSearchParams({ client_id: "test-client", redirect_uri: REDIRECT_URI, state: "xyz" });
  const res = await fetch(`${url}/oauth/authorize?${query}`, { redirect: "manual" });
  assert.equal(res.status, 302);
  const location = new URL(res.headers.get("location"));
  assert.equal(location.searchParams.get("error"), "invalid_request");
  assert.equal(location.searchParams.get("state"), "xyz");
  assert.equal(location.searchParams.get("code"), null);
});

test("the token endpoint refuses a bad verifier, client or grant", { timeout: 20000 }, async (t) => {
  const url = await startServer(t);
  const cases = [
    [{ code_verifier: "x".repeat(43) }, 400, "invalid_grant"],
    [{ client_secret: "wrong" }, 401, "invalid_client"],
    [{ grant_type: "password" }, 400, "unsupported_grant_type"],
  ];
  for (const [change, status, error] of cases) {
    const res = await postToken(url, { ...(await authorizeCode(url)), ...change });
    assert.equal(res.status, status, error);
    assert.deepEqual(await res.json(), { error });
  }
});

// Fails the first read of each table once, then answers from `tables`.
function failOnce(tables) {
  const seen = new Set();
  const answer = fakeTables(tables);
  return (request) => {
    if (request.method === "GET" && !seen.has(request.table)) {
      seen.add(request.table);
      return { status: 401, body: { code: "PGRST301", message: "transient" } };
    }
    return answer(request);
  };
}

test("a single failed lookup or read is retried", { timeout: 30000 }, async (t) => {
  const date = "2026-01-02";
  const fake = await startFakeSupabase(t, failOnce({
    custom_exercises: [{ id: 8, user_id: "test-user", library_id: "squat" }],
    global_exercises: [{ id: "lib_squat", library_id: "squat" }],
    routines: [{ id: 1, user_id: "test-user" }],
    daily_overrides: [{ user_id: "test-user", date, routine_id: 1, is_rest: false }],
    user_settings: [{ user_id: "test-user", weight_unit: "kg" }],
  }));
  const url = await startServer(t, { SUPABASE_URL: fake.url });
  const token = await getAccessToken(url);
  for (const [name, args] of [
    ["log_lift", { date, exerciseId: "8", sets: [] }],
    ["set_daily_override", { date, routineId: 1 }],
    ["get_daily_override", { date }],
    ["get_user_settings", {}],
  ]) {
    const result = await callTool(url, token, name, args);
    assert.notEqual(result.isError, true, `${name}: ${result.content[0].text}`);
  }
  const inserted = fake.requests.find((r) => r.method === "POST" && r.table === "workout_logs");
  assert.equal([inserted.body].flat()[0].exercise_id, "lib_squat");
});

test("an id that does not fit the column type is unknown and not retried", { timeout: 20000 }, async (t) => {
  const fake = await startFakeSupabase(t, ({ table }) => (
    table === "custom_exercises" ? { status: 400, body: { code: "22P02", message: "bad input" } } : undefined
  ));
  const url = await startServer(t, { SUPABASE_URL: fake.url });
  const result = await callTool(url, await getAccessToken(url), "log_lift", { date: "2026-01-02", exerciseId: "abc", sets: [] });
  assert.match(result.content[0].text, /^Unknown exercise id/);
  assert.equal(fake.requests.filter((r) => r.table === "custom_exercises").length, 1);
});

test("save_routine reports an id that matches none of the user's routines", { timeout: 20000 }, async (t) => {
  const own = [{ id: 1, user_id: "test-user" }, { id: 2, user_id: "someone-else" }];
  const fake = await startFakeSupabase(t, ({ method, query }) => {
    if (method !== "PATCH") return undefined;
    const body = own.filter((r) => `eq.${r.id}` === query.get("id") && `eq.${r.user_id}` === query.get("user_id"));
    return { status: 200, body };
  });
  const url = await startServer(t, { SUPABASE_URL: fake.url });
  const token = await getAccessToken(url);
  const save = (id) => callTool(url, token, "save_routine", { id, name: "Legs" });

  assert.notEqual((await save(1)).isError, true);
  for (const id of [2, 3]) {
    const result = await save(id);
    assert.equal(result.isError, true, String(id));
    assert.match(result.content[0].text, /^No routine with that id/);
  }
});

test("an unreadable request body gets a generic error with the right status", { timeout: 20000 }, async (t) => {
  const url = await startServer(t);
  const token = await getAccessToken(url);
  const json = "application/json";
  const cases = [
    [json, "{not json", 400],
    [json, JSON.stringify({ pad: "x".repeat(200 * 1024) }), 413],
    [`${json}; charset=latin9`, "{}", 415],
  ];
  for (const route of ["/oauth/token", "/", "/sse"]) {
    for (const [type, body, status] of cases) {
      const res = await fetch(`${url}${route}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": type },
        body,
      });
      assert.equal(res.status, status, `${route} ${status}`);
      assert.match(res.headers.get("content-type"), /^application\/json/);
      assert.deepEqual(await res.json(), { error: "invalid_request" });
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    }
  }
});

test("save_routine lists mergeMark and saves it unchanged", { timeout: 20000 }, async (t) => {
  const fake = await startFakeSupabase(t);
  const url = await startServer(t, { SUPABASE_URL: fake.url });
  const token = await getAccessToken(url);

  const list = await (await mcpRequest(url, token, "tools/list")).text();
  const { tools } = JSON.parse(list.match(/\{.*\}/)[0]).result;
  const item = tools.find((tool) => tool.name === "save_routine").inputSchema.properties.exercises.items;
  assert.equal(item.properties.mergeMark.type, "string");
  assert.match(item.properties.mergeMark.description, /get_routines/);
  assert.deepEqual(item.required, ["id"]);

  const exercises = [{ id: "lib_squat", sets: 3, reps: 5, mergeMark: "token:1" }, { id: "lib_bench" }];
  await callTool(url, token, "save_routine", { name: "Legs", exercises });
  const write = fake.requests.find((r) => r.method === "POST" && r.table === "routines");
  assert.deepEqual([write.body].flat()[0].exercises, exercises);
});
