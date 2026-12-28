import crypto from "crypto";

// Constant-time secret comparison over SHA-256 digests (fixed length, so
// timingSafeEqual never throws). Missing or non-string values never match.
export function secretsMatch(expected, provided) {
  if (typeof expected !== "string" || typeof provided !== "string") return false;
  const a = crypto.createHash("sha256").update(expected).digest();
  const b = crypto.createHash("sha256").update(provided).digest();
  return crypto.timingSafeEqual(a, b);
}

// Render a client-supplied value for a log line: JSON-quoted so control
// characters and newlines are escaped and cannot forge extra log lines.
export function logValue(value) {
  const json = JSON.stringify(value);
  return json === undefined ? "undefined" : json;
}

// Number of reverse proxies in front of the server whose X-Forwarded-* headers
// are trusted. Unset or blank means one.
export function parseProxyHops(raw) {
  const value = String(raw ?? "").trim();
  if (value === "") return 1;
  if (!/^\d{1,2}$/.test(value)) throw new Error("TRUST_PROXY_HOPS must be an integer from 0 to 99");
  return Number(value);
}

// Comma-separated hostnames (no scheme, port or path) accepted in the Host
// header. Unset or blank means no restriction.
export function parseAllowedHosts(raw) {
  const entries = String(raw ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  for (const entry of entries) {
    let hostname;
    try {
      hostname = new URL(`http://${entry}`).hostname;
    } catch { /* handled below */ }
    if (hostname !== entry || entry.includes("*")) {
      throw new Error("MCP_ALLOWED_HOSTS contains an invalid hostname");
    }
  }
  return [...new Set(entries)];
}
