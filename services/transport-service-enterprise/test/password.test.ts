import { test } from "node:test";
import assert from "node:assert/strict";
import { hashPassword, verifyPassword } from "../src/password.js";

test("argon2id hashes verify and reject the wrong password", async () => {
  const encoded = await hashPassword("correct horse battery staple");
  assert.match(encoded, /^argon2id\$\d+\$\d+\$\d+\$/);
  assert.equal(await verifyPassword("correct horse battery staple", encoded), true);
  assert.equal(await verifyPassword("wrong password", encoded), false);
});

test("a malformed or foreign encoding is a failed verification, never a throw", async () => {
  assert.equal(await verifyPassword("x", "not-a-hash"), false);
  assert.equal(await verifyPassword("x", "bcrypt$1$2$3$4$5"), false);
  assert.equal(await verifyPassword("x", "argon2id$0$0$0$aaaa$bbbb"), false);
});

test("the same password hashes differently (random nonce)", async () => {
  const a = await hashPassword("same password");
  const b = await hashPassword("same password");
  assert.notEqual(a, b);
  assert.equal(await verifyPassword("same password", a), true);
  assert.equal(await verifyPassword("same password", b), true);
});
