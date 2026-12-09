import { test } from "node:test";
import assert from "node:assert/strict";
import { createInMemoryRecordStore } from "@gps/record";
import { createRecordDirectory } from "@gps/transport-service";
import type { Principal } from "@gps/transport";
import { createAclDirectory } from "../src/acl.js";
import { openIdentityStore } from "../src/identity.js";

const principal = (id: string): Principal => ({
  id,
  tenant: id,
  displayName: id,
  roles: ["researcher"],
  local: false,
});

async function setup() {
  const identity = openIdentityStore(":memory:");
  const alice = await identity.createUser({
    email: "alice@example.com",
    displayName: "Alice",
    passwordHash: "unused",
  });
  const bob = await identity.createUser({
    email: "bob@example.com",
    displayName: "Bob",
    passwordHash: "unused",
  });
  const base = createRecordDirectory({ store: createInMemoryRecordStore() });
  const directory = createAclDirectory({ base, identity });
  return {
    identity,
    directory,
    alice,
    bob,
    asAlice: directory.forPrincipal(principal(alice.id)),
    asBob: directory.forPrincipal(principal(bob.id)),
  };
}

function accessCode(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const statusCode = (err as { statusCode?: unknown }).statusCode;
  return typeof statusCode === "number" ? statusCode : null;
}

test("a new Project is private to its creator", async () => {
  const { directory, asAlice, asBob } = await setup();
  const project = await asAlice.createProject("Alice's project");

  assert.deepEqual(
    (await asAlice.listProjects()).map((row) => row.id),
    [project.id],
  );
  assert.deepEqual(await asBob.listProjects(), []);
  assert.equal(await directory.roleOn?.(principal("nobody"), project.id), null);

  await assert.rejects(
    () => asBob.ensureWorktree(project.id),
    (err: unknown) => accessCode(err) === 404,
  );
  await assert.rejects(
    () => asBob.renameProject(project.id, "stolen"),
    (err: unknown) => accessCode(err) === 404,
  );
});

test("an invited viewer can read but not write or manage", async () => {
  const { identity, alice, bob, asAlice, asBob } = await setup();
  const project = await asAlice.createProject("Shared project");
  const session = await asAlice.createSession(project.id, { title: "Alice's chat" });

  await identity.addMember(project.id, bob.id, "viewer", alice.id);

  assert.deepEqual(
    (await asBob.listProjects()).map((row) => row.id),
    [project.id],
  );
  // Sessions are private even inside a shared Project.
  assert.deepEqual(await asBob.listSessions(project.id), []);
  await assert.rejects(
    () => asBob.assertSessionRead!(session.id),
    (err: unknown) => accessCode(err) === 404,
  );
  await asBob.assertSessionRead!("not-created-yet"); // the mount probe owns it later
  await asAlice.assertSessionRead!(session.id);
  await assert.rejects(
    () => asBob.renameSession(session.id, "not mine"),
    (err: unknown) => accessCode(err) === 404,
  );
  // A viewer can read the Project's worktrees but cannot create one.
  await asBob.ensureWorktree(project.id);
  assert.equal((await asBob.listWorktrees(project.id)).length, 1);
  await assert.rejects(
    () => asBob.addWorktree(project.id, { id: "exp", name: "exp", branch: "exp" }),
    (err: unknown) => accessCode(err) === 403,
  );
  // Explicit session creation is editor+; the mount probe is covered below.
  await assert.rejects(
    () => asBob.createSession(project.id, { title: "viewer chat" }),
    (err: unknown) => accessCode(err) === 403,
  );
  // The viewer's mount probe may first-use an EMPTY session of their own.
  const probe = await asBob.resolveOrCreateSession(project.id, "bob-thread");
  assert.equal(probe.id, "bob-thread");
  assert.deepEqual(
    (await asBob.listSessions(project.id)).map((row) => row.id),
    ["bob-thread"],
  );
  await assert.rejects(
    () => asBob.renameProject(project.id, "renamed by viewer"),
    (err: unknown) => accessCode(err) === 403,
  );
});

test("an editor can write but only the owner manages", async () => {
  const { identity, alice, bob, asAlice, asBob } = await setup();
  const project = await asAlice.createProject("Team project");
  await identity.addMember(project.id, bob.id, "editor", alice.id);

  const bobSession = await asBob.createSession(project.id, { title: "Bob's chat" });
  assert.equal((await asBob.listSessions(project.id)).length, 1);
  assert.deepEqual(await asAlice.listSessions(project.id), []);

  const worktree = await asBob.addWorktree(project.id, {
    id: "experiment",
    name: "Experiment",
    branch: "experiment",
  });
  assert.equal(worktree.id, "experiment");

  await assert.rejects(
    () => asBob.renameProject(project.id, "editor rename"),
    (err: unknown) => accessCode(err) === 403,
  );
  const renamed = await asAlice.renameProject(project.id, "Owner rename");
  assert.equal(renamed.name, "Owner rename");

  // Another user's session id is a 404 even for an editor.
  const aliceSession = await asAlice.createSession(project.id, { title: "Alice's chat" });
  await assert.rejects(
    () => asBob.renameSession(aliceSession.id, "hijacked"),
    (err: unknown) => accessCode(err) === 404,
  );
  await assert.rejects(
    () => asBob.resolveOrCreateSession(project.id, aliceSession.id),
    (err: unknown) => (err as { name?: string }).name === "SessionScopeMismatchError",
  );
  assert.notEqual(bobSession.id, aliceSession.id);
});

test("deleting a Project removes its memberships and session owners", async () => {
  const { identity, alice, bob, asAlice, asBob } = await setup();
  const project = await asAlice.createProject("Temporary");
  await identity.addMember(project.id, bob.id, "viewer", alice.id);
  await asAlice.createSession(project.id, { title: "chat" });

  await asAlice.deleteProject(project.id);
  assert.deepEqual(await asAlice.listProjects(), []);
  assert.deepEqual(await asBob.listProjects(), []);
  assert.deepEqual(await identity.listMembers(project.id), []);
});

test("the unscoped directory refuses every operation", async () => {
  const { directory } = await setup();
  assert.throws(() => directory.listProjects(), /unscoped directory access/);
  assert.throws(() => directory.createProject("x"), /unscoped directory access/);
});
