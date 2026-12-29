// Response header policy: baseline security headers, no-store for OAuth
// routes and an explicit CORS origin allowlist. Kept separate from index.js
// so it can be unit tested without starting the server.

const BASELINE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};

function applyBaseline(res) {
  for (const [name, value] of Object.entries(BASELINE_HEADERS)) {
    res.setHeader(name, value);
  }
}

// Sets the baseline headers on every response. They are applied again just
// before the head is written because Express's default error and 404 pages
// set their own Content-Security-Policy. Headers a transport passes to
// writeHead (such as Cache-Control on SSE) are left alone.
export function baselineHeaders(req, res, next) {
  applyBaseline(res);
  const writeHead = res.writeHead;
  res.writeHead = function (...args) {
    applyBaseline(this);
    return writeHead.apply(this, args);
  };
  next();
}

// Mounted on /oauth so authorization codes and tokens are never cached.
export function noStore(req, res, next) {
  res.setHeader("Cache-Control", "no-store");
  next();
}

export const CORS_ALLOW_METHODS = "GET, POST, DELETE, OPTIONS";
export const CORS_ALLOW_HEADERS =
  "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID";
export const CORS_EXPOSE_HEADERS = "Mcp-Session-Id, WWW-Authenticate";
export const CORS_MAX_AGE = "600";

// Returns the rule an entry breaks, or null for an exact, allowed origin.
function originProblem(entry) {
  if (entry.includes("*")) return "wildcards are not allowed";
  let url;
  try {
    url = new URL(entry);
  } catch {
    return "not a URL";
  }
  // url.origin drops paths, queries, trailing slashes and userinfo, and
  // normalizes case and default ports; requiring an exact match rejects all
  // of those.
  if (url.origin !== entry) return "not a bare origin (no path, trailing slash, userinfo, default port or uppercase)";
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && url.hostname === "localhost") return null;
  return "must use https, or http with the host localhost";
}

// Parses a comma-separated list of exact origins. Returns a de-duplicated
// array (empty when unset or blank). Throws an Error naming the variable, the
// entry's position and the failed rule, never the offending value.
export function parseAllowedOrigins(raw) {
  if (raw === undefined || raw === null) return [];
  const entries = String(raw)
    .split(",")
    .map((e) => e.trim())
    .filter((e) => e !== "");
  entries.forEach((entry, i) => {
    const problem = originProblem(entry);
    if (problem) throw new Error(`CORS_ALLOWED_ORIGINS contains an invalid origin (entry ${i + 1}: ${problem})`);
  });
  return [...new Set(entries)];
}

// CORS middleware for an allowlist of exact origins. With an empty list it
// does nothing. Never uses "*", never sends credentials headers, never
// reflects an origin that is not in the list. Requests from other origins
// are handled normally, just without any Access-Control-* headers.
export function corsAllowlist(origins) {
  const allowed = new Set(origins);
  if (allowed.size === 0) return (req, res, next) => next();
  return (req, res, next) => {
    res.vary("Origin");
    const origin = req.headers.origin;
    if (typeof origin !== "string" || !allowed.has(origin)) return next();
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS);
    const isPreflight =
      req.method === "OPTIONS" && req.headers["access-control-request-method"] !== undefined;
    if (!isPreflight) return next();
    res.setHeader("Access-Control-Allow-Methods", CORS_ALLOW_METHODS);
    res.setHeader("Access-Control-Allow-Headers", CORS_ALLOW_HEADERS);
    res.setHeader("Access-Control-Max-Age", CORS_MAX_AGE);
    res.setHeader("Content-Length", "0");
    res.statusCode = 204;
    res.end();
  };
}

// Access tokens and authorization codes (64 hex digits) and Authorization
// header values, in case an error message carries one.
function redact(text) {
  return String(text)
    .replace(/\b[0-9a-f]{64}\b/gi, "[redacted]")
    .replace(/\b(Bearer|Basic) +[A-Za-z0-9._~+/=-]+/g, "$1 [redacted]");
}

// An error's message and stack for a server log, redacted and JSON-quoted so
// that a multi-line stack stays on one line. Other properties are left out.
export function formatError(err) {
  return `message=${JSON.stringify(redact(err?.message ?? err))} stack=${JSON.stringify(redact(err?.stack ?? ""))}`;
}

// Terminal error handler: a generic JSON body with the error's client status
// (500 otherwise). The log holds the method, path, status and error type. Only
// a server error also logs its message and stack: a client error's message can
// quote the request body.
export function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  const given = err?.status;
  const status = Number.isInteger(given) && given >= 400 && given < 500 ? given : 500;
  const log = status < 500 ? console.warn : console.error;
  let line = `${req.method} ${JSON.stringify(req.path)} failed: status=${status} type=${JSON.stringify(err?.type ?? err?.name ?? null)}`;
  if (status >= 500) line += ` ${formatError(err)}`;
  log(line);
  res.status(status).json({ error: status < 500 ? "invalid_request" : "server_error" });
}
