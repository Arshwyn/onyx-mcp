import test from "node:test";
import assert from "node:assert/strict";
import { secretsMatch, logValue, parseProxyHops } from "../security.js";

test("secretsMatch accepts equal secrets only", () => {
  assert.equal(secretsMatch("secret-1", "secret-1"), true);
  assert.equal(secretsMatch("secret-1", "secret-2"), false);
  assert.equal(secretsMatch("secret-1", "secret-1 "), false);
});

test("secretsMatch treats missing or non-string values as invalid without throwing", () => {
  for (const v of [undefined, null, 5, {}, ["secret-1"]]) {
    assert.equal(secretsMatch("secret-1", v), false);
    assert.equal(secretsMatch(v, "secret-1"), false);
  }
});

test("logValue escapes control characters", () => {
  const out = logValue("a\nb\r\nc");
  assert.equal(out.includes("\n"), false);
  assert.equal(out.includes("\r"), false);
  assert.equal(logValue(undefined), "undefined");
});

test("parseProxyHops defaults to one hop and accepts small non-negative integers", () => {
  for (const raw of [undefined, "", "  "]) assert.equal(parseProxyHops(raw), 1);
  assert.equal(parseProxyHops("0"), 0);
  assert.equal(parseProxyHops(" 2 "), 2);
  for (const raw of ["true", "-1", "1.5", "1e1", "100"]) assert.throws(() => parseProxyHops(raw), /TRUST_PROXY_HOPS/);
});
