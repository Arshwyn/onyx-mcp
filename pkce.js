import crypto from "node:crypto";

// PKCE (RFC 7636) helpers. Only the S256 method is supported.

const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

export function challengeFromVerifier(verifier) {
  return crypto.createHash("sha256").update(verifier).digest("base64url");
}

// Returns { ok: true } or { ok: false, reason } for the authorize request.
export function validateChallengeRequest(codeChallenge, codeChallengeMethod) {
  if (typeof codeChallenge !== "string" || !codeChallenge) return { ok: false, reason: "missing code_challenge" };
  if (codeChallengeMethod !== "S256") return { ok: false, reason: "code_challenge_method must be S256" };
  if (!CHALLENGE_RE.test(codeChallenge)) return { ok: false, reason: "malformed code_challenge" };
  return { ok: true };
}

// Constant-time check of a verifier against the stored S256 challenge.
export function verifyCodeVerifier(storedChallenge, verifier) {
  if (typeof storedChallenge !== "string" || typeof verifier !== "string") return false;
  if (!VERIFIER_RE.test(verifier)) return false;
  const computed = Buffer.from(challengeFromVerifier(verifier));
  const stored = Buffer.from(storedChallenge);
  if (computed.length !== stored.length) return false;
  return crypto.timingSafeEqual(computed, stored);
}

export const MAX_PENDING_CODES = 20;

// Adds a pending authorization code. Expired codes are pruned and each client
// keeps at most MAX_PENDING_CODES, the oldest dropped first (Map insertion
// order), so memory stays bounded without refusing a request.
export function storeAuthCode(codes, code, entry, now = Date.now()) {
  const own = [];
  for (const [key, e] of codes) {
    if (e.expiresAt < now) codes.delete(key);
    else if (e.clientId === entry.clientId) own.push(key);
  }
  for (const key of own.slice(0, Math.max(0, own.length - MAX_PENDING_CODES + 1))) codes.delete(key);
  codes.set(code, entry);
}

// Looks up and consumes an authorization code (one-time), then checks client,
// redirect_uri, expiry and the PKCE verifier. Returns { ok: true }, or
// { ok: false, reason } with a reason meant for the server log only.
export function redeemAuthCode(codes, { code, clientId, redirectUri, codeVerifier, now = Date.now() }) {
  const entry = codes.get(code);
  if (!entry) return { ok: false, reason: "unknown code" };
  codes.delete(code);
  const fail = (reason) => ({ ok: false, reason });
  if (entry.expiresAt < now) return fail("expired code");
  if (entry.clientId !== clientId) return fail("client mismatch");
  if (entry.redirectUri !== redirectUri) return fail("redirect_uri mismatch");
  if (typeof codeVerifier !== "string" || !codeVerifier) return fail("missing code_verifier");
  if (!VERIFIER_RE.test(codeVerifier)) return fail("malformed code_verifier");
  if (!verifyCodeVerifier(entry.codeChallenge, codeVerifier)) return fail("code_verifier mismatch");
  return { ok: true };
}
