import { test } from "node:test";
import assert from "node:assert/strict";
import { IdentityConflictError, openIdentityStore } from "../src/identity.js";
import { hashPassword } from "../src/password.js";

async function store() {
  return openIdentityStore(":memory:", {
    now: () => "2026-12-09T00:00:00.000Z",
    newId: (() => {
      let n = 0;
      return () => `user-${++n}`;
    })(),
  });
}

test("create, look up by id and email (case-insensitive), list", async () => {
  const identity = await store();
  const created = await identity.createUser({
    email: "Jane@Example.COM ",
    displayName: "Jane",
    passwordHash: await hashPassword("password-1"),
  });
  assert.equal(created.email, "jane@example.com");
  assert.equal(created.role, "user");
  assert.equal(created.disabled, false);
  assert.equal(created.tokenVersion, 1);
  assert.equal((await identity.getUserByEmail("JANE@example.com"))?.id, created.id);
  assert.equal((await identity.getUserById(created.id))?.displayName, "Jane");
  assert.equal(await identity.countUsers(), 1);
  assert.equal((await identity.listUsers()).length, 1);
  identity.close();
});

test("a duplicate email is a conflict", async () => {
  const identity = await store();
  await identity.createUser({
    email: "jane@example.com",
    displayName: "Jane",
    passwordHash: await hashPassword("password-1"),
  });
  await assert.rejects(
    identity.createUser({
      email: "JANE@example.com",
      displayName: "Other Jane",
      passwordHash: await hashPassword("password-2"),
    }),
    (err: unknown) => err instanceof IdentityConflictError,
  );
  identity.close();
});

test("password, disable, and role changes bump token_version", async () => {
  const identity = await store();
  const user = await identity.createUser({
    email: "jane@example.com",
    displayName: "Jane",
    passwordHash: await hashPassword("password-1"),
  });
  assert.equal((await identity.updatePassword(user.id, await hashPassword("password-2"))).tokenVersion, 2);
  assert.equal((await identity.setDisabled(user.id, true)).tokenVersion, 3);
  assert.equal((await identity.setDisabled(user.id, true)).tokenVersion, 3); // idempotent disable
  assert.equal((await identity.setDisabled(user.id, false)).tokenVersion, 3); // enabling does not bump
  assert.equal((await identity.setRole(user.id, "admin")).tokenVersion, 4);
  assert.equal((await identity.getUserById(user.id))?.role, "admin");
  identity.close();
});
