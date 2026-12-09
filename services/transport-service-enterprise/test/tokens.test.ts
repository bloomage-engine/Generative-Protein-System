import { test } from "node:test";
import assert from "node:assert/strict";
import { signToken, verifyToken } from "../src/tokens.js";

const SECRET = "0123456789abcdef";

function token(nowSeconds = 1000): string {
  return signToken(
    { sub: "user-1", name: "Jane", roles: ["researcher"], ver: 3 },
    { secret: SECRET, ttlSeconds: 60, nowSeconds },
  );
}

test("a signed token round-trips its claims", () => {
  const claims = verifyToken(token(), SECRET, 1001);
  assert.equal(claims?.sub, "user-1");
  assert.equal(claims?.name, "Jane");
  assert.equal(claims?.ver, 3);
  assert.deepEqual(claims?.roles, ["researcher"]);
  assert.equal(claims?.iat, 1000);
  assert.equal(claims?.exp, 1060);
});

test("expiry is strict; iat tolerates a small clock skew", () => {
  assert.equal(verifyToken(token(), SECRET, 1060), null);
  assert.equal(verifyToken(token(2000), SECRET, 1900), null); // issued in the future
  assert.notEqual(verifyToken(token(2000), SECRET, 2000 + 30), null); // within skew
});

test("a wrong secret or a tampered payload is rejected", () => {
  assert.equal(verifyToken(token(), "fedcba9876543210", 1001), null);
  const [header, payload, signature] = token().split(".") as [string, string, string];
  const tampered = Buffer.from(
    JSON.stringify({ sub: "user-2", name: "Mallory", roles: ["manager"], ver: 1, iat: 1000, exp: 1060 }),
  ).toString("base64url");
  assert.equal(verifyToken(`${header}.${tampered}.${signature}`, SECRET, 1001), null);
  const tamperedSignature = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
  assert.equal(verifyToken(`${header}.${payload}.${tamperedSignature}`, SECRET, 1001), null);
  assert.equal(verifyToken("not.a.jwt", SECRET, 1001), null);
});
