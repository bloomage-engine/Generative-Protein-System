import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import { createInMemoryRecordStore } from "@gps/record";
import type { EnvironmentProvider } from "@gps/transport";
import { createRecordDirectory, type RunRegistry } from "@gps/transport-service";
import { createAclDirectory } from "../src/acl.js";
import { registerAuthRoutes } from "../src/auth-routes.js";
import { openIdentityStore, type IdentityStore, type UserRow } from "../src/identity.js";
import { registerMemberRoutes } from "../src/member-routes.js";
import { registerUsageRoutes } from "../src/usage-routes.js";
import { hashPassword } from "../src/password.js";
import { JwtPrincipalResolver } from "../src/principal.js";

const SECRET = "member-secret-0123456789";

async function build(): Promise<{
  app: FastifyInstance;
  identity: IdentityStore;
  projectId: string;
  owner: UserRow;
  bob: UserRow;
  carol: UserRow;
  revoked: Array<{ projectId?: string; tenant?: string }>;
  released: Array<{ userId: string; projectId: string }>;
  disposed: string[];
}> {
  const identity = openIdentityStore(":memory:");
  const owner = await identity.createUser({
    email: "owner@example.com",
    displayName: "Owner",
    passwordHash: await hashPassword("owner-password"),
    role: "admin",
  });
  const bob = await identity.createUser({
    email: "bob@example.com",
    displayName: "Bob",
    passwordHash: await hashPassword("bob-password"),
  });
  const carol = await identity.createUser({
    email: "carol@example.com",
    displayName: "Carol",
    passwordHash: await hashPassword("carol-password"),
  });

  const base = createRecordDirectory({ store: createInMemoryRecordStore() });
  const directory = createAclDirectory({ base, identity });
  const project = await directory
    .forPrincipal({ id: owner.id, tenant: owner.id, displayName: "Owner", roles: ["researcher"], local: false })
    .createProject("Shared project");

  const app = Fastify();
  // The live-run surface the service decorates: a revoke answers "1 run",
  // and the environment provider records the teardown a revocation triggers.
  const revoked: Array<{ projectId?: string; tenant?: string }> = [];
  const released: Array<{ userId: string; projectId: string }> = [];
  const disposed: string[] = [];
  const registry: RunRegistry = {
    activeRuns: new Set<string>(),
    add: () => {},
    remove: () => {},
    isBusy: () => false,
    revoke: (selector) => {
      revoked.push(selector);
      return 1;
    },
  };
  app.decorate("runRegistry", registry);
  const environments: EnvironmentProvider = {
    acquire: async () => {
      throw new Error("not used by these tests");
    },
    release: async (principal, projectId) => {
      released.push({ userId: principal.id, projectId });
    },
    dispose: async (principal) => {
      disposed.push(principal.id);
    },
  };
  const resolver = new JwtPrincipalResolver(identity, SECRET);
  app.decorateRequest("principal", null);
  app.addHook("preHandler", async (request, reply) => {
    const access = (request.routeOptions?.config as { access?: string } | undefined)?.access;
    if (access === "public") return;
    const principal = await resolver.resolve({
      headers: request.headers as Record<string, string | undefined>,
      url: request.url,
    });
    if (!principal) {
      await reply.code(401).send("unauthorized");
      return;
    }
    request.principal = principal;
  });
  await registerAuthRoutes(app, {
    identity,
    environments,
    secret: SECRET,
    ttlSeconds: 3600,
    cookieSecure: false,
  });
  registerMemberRoutes(app, { identity, environments });
  registerUsageRoutes(app, { identity, companyCap: 1000 });
  await app.ready();
  return { app, identity, projectId: project.id, owner, bob, carol, revoked, released, disposed };
}

async function token(app: FastifyInstance, email: string, password: string): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email, password },
  });
  assert.equal(response.statusCode, 200, response.body);
  const match = /gps_token=([^;]+)/.exec(String(response.headers["set-cookie"]));
  assert.ok(match);
  return match[1]!;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

test("owner adds members; non-owners cannot", async () => {
  const { app, projectId, bob } = await build();
  const owner = await token(app, "owner@example.com", "owner-password");
  const bobToken = await token(app, "bob@example.com", "bob-password");

  const added = await app.inject({
    method: "POST",
    url: `/api/projects/${projectId}/members`,
    headers: auth(owner),
    payload: { email: "bob@example.com", role: "viewer" },
  });
  assert.equal(added.statusCode, 200, added.body);
  assert.equal(added.json().member.userId, bob.id);

  const bobView = await app.inject({
    method: "GET",
    url: `/api/projects/${projectId}/members`,
    headers: auth(bobToken),
  });
  assert.equal(bobView.statusCode, 200);
  assert.equal(bobView.json().role, "viewer");
  assert.equal(bobView.json().members.length, 2);

  const denied = await app.inject({
    method: "POST",
    url: `/api/projects/${projectId}/members`,
    headers: auth(bobToken),
    payload: { email: "carol@example.com", role: "editor" },
  });
  assert.equal(denied.statusCode, 403);

  const outsider = await token(app, "carol@example.com", "carol-password");
  const hidden = await app.inject({
    method: "GET",
    url: `/api/projects/${projectId}/members`,
    headers: auth(outsider),
  });
  assert.equal(hidden.statusCode, 404);
  await app.close();
});

test("role changes and removal, with the owner protected", async () => {
  const { app, projectId, bob, owner: ownerUser, revoked, released } = await build();
  const owner = await token(app, "owner@example.com", "owner-password");
  await app.inject({
    method: "POST",
    url: `/api/projects/${projectId}/members`,
    headers: auth(owner),
    payload: { email: "bob@example.com", role: "viewer" },
  });

  const promoted = await app.inject({
    method: "PATCH",
    url: `/api/projects/${projectId}/members/${bob.id}`,
    headers: auth(owner),
    payload: { role: "editor" },
  });
  assert.equal(promoted.statusCode, 200);
  assert.equal(promoted.json().role, "editor");

  const ownerRow = await app.inject({
    method: "DELETE",
    url: `/api/projects/${projectId}/members/${ownerUser.id}`,
    headers: auth(owner),
  });
  assert.equal(ownerRow.statusCode, 400);

  const removed = await app.inject({
    method: "DELETE",
    url: `/api/projects/${projectId}/members/${bob.id}`,
    headers: auth(owner),
  });
  assert.equal(removed.statusCode, 200);
  // Revocation is two steps: the ACL write, then stopping the live work.
  assert.equal(removed.json().abortedRuns, 1);
  assert.deepEqual(revoked, [{ projectId, tenant: bob.id }]);
  assert.deepEqual(released, [{ userId: bob.id, projectId }]);
  const after = await app.inject({
    method: "GET",
    url: `/api/projects/${projectId}/members`,
    headers: auth(owner),
  });
  assert.equal(after.json().members.length, 1);
  await app.close();
});

test("a downgrade to viewer stops that member's live runs", async () => {
  const { app, projectId, bob, revoked, released } = await build();
  const owner = await token(app, "owner@example.com", "owner-password");
  await app.inject({
    method: "POST",
    url: `/api/projects/${projectId}/members`,
    headers: auth(owner),
    payload: { email: "bob@example.com", role: "editor" },
  });

  const downgraded = await app.inject({
    method: "PATCH",
    url: `/api/projects/${projectId}/members/${bob.id}`,
    headers: auth(owner),
    payload: { role: "viewer" },
  });
  assert.equal(downgraded.statusCode, 200);
  assert.equal(downgraded.json().abortedRuns, 1);
  assert.deepEqual(revoked, [{ projectId, tenant: bob.id }]);
  assert.deepEqual(released, [{ userId: bob.id, projectId }]);
  await app.close();
});

test("disabling an account stops its live runs and disposes its environments", async () => {
  const { app, bob, revoked, disposed } = await build();
  const owner = await token(app, "owner@example.com", "owner-password");

  const disabled = await app.inject({
    method: "POST",
    url: `/api/admin/users/${bob.id}/disable`,
    headers: auth(owner),
  });
  assert.equal(disabled.statusCode, 200, disabled.body);
  assert.equal(disabled.json().abortedRuns, 1);
  assert.deepEqual(revoked, [{ tenant: bob.id }]);
  assert.deepEqual(disposed, [bob.id]);
  await app.close();
});

test("a share link joins an authenticated account and is revocable", async () => {  const { app, projectId } = await build();
  const owner = await token(app, "owner@example.com", "owner-password");

  const created = await app.inject({
    method: "POST",
    url: `/api/projects/${projectId}/share-links`,
    headers: auth(owner),
    payload: { role: "viewer" },
  });
  assert.equal(created.statusCode, 201, created.body);
  const tokenValue = created.json().token as string;
  const linkId = created.json().id as string;

  const carol = await token(app, "carol@example.com", "carol-password");
  const redeemed = await app.inject({
    method: "POST",
    url: "/api/invites/accept-link",
    headers: auth(carol),
    payload: { token: tokenValue },
  });
  assert.equal(redeemed.statusCode, 200, redeemed.body);
  assert.equal(redeemed.json().projectId, projectId);

  const members = await app.inject({
    method: "GET",
    url: `/api/projects/${projectId}/members`,
    headers: auth(owner),
  });
  assert.equal(members.json().members.length, 2);

  const revoke = await app.inject({
    method: "POST",
    url: `/api/projects/${projectId}/share-links/${linkId}/revoke`,
    headers: auth(owner),
  });
  assert.equal(revoke.statusCode, 200);

  const again = await app.inject({
    method: "POST",
    url: "/api/invites/accept-link",
    headers: auth(carol),
    payload: { token: tokenValue },
  });
  assert.equal(again.statusCode, 404);

  await app.close();
});

test("an email invite is visible only to its address and can be accepted or declined", async () => {
  const { app, projectId } = await build();
  const owner = await token(app, "owner@example.com", "owner-password");

  const created = await app.inject({
    method: "POST",
    url: `/api/projects/${projectId}/invites`,
    headers: auth(owner),
    payload: { email: "carol@example.com", role: "editor" },
  });
  assert.equal(created.statusCode, 201, created.body);
  const inviteId = created.json().id as string;

  const bob = await token(app, "bob@example.com", "bob-password");
  const bobInbox = await app.inject({
    method: "GET",
    url: "/api/invites",
    headers: auth(bob),
  });
  assert.deepEqual(bobInbox.json().invites, []);
  const bobAccept = await app.inject({
    method: "POST",
    url: `/api/invites/${inviteId}/accept`,
    headers: auth(bob),
  });
  assert.equal(bobAccept.statusCode, 404);

  const carol = await token(app, "carol@example.com", "carol-password");
  const carolInbox = await app.inject({
    method: "GET",
    url: "/api/invites",
    headers: auth(carol),
  });
  assert.equal(carolInbox.json().invites.length, 1);
  assert.equal(carolInbox.json().invites[0].projectId, projectId);
  assert.equal(carolInbox.json().invites[0].role, "editor");

  const accepted = await app.inject({
    method: "POST",
    url: `/api/invites/${inviteId}/accept`,
    headers: auth(carol),
  });
  assert.equal(accepted.statusCode, 200);
  assert.equal(accepted.json().projectId, projectId);

  // Re-opening the accepted invite is idempotent for the same account only.
  const acceptedAgain = await app.inject({
    method: "POST",
    url: `/api/invites/${inviteId}/accept`,
    headers: auth(carol),
  });
  assert.equal(acceptedAgain.statusCode, 200);
  assert.equal(acceptedAgain.json().projectId, projectId);
  const bobRetry = await app.inject({
    method: "POST",
    url: `/api/invites/${inviteId}/accept`,
    headers: auth(bob),
  });
  assert.equal(bobRetry.statusCode, 404);

  const members = await app.inject({
    method: "GET",
    url: `/api/projects/${projectId}/members`,
    headers: auth(owner),
  });
  assert.equal(members.json().members.length, 2);

  // A second invite can be declined and leaves the inbox.
  const second = await app.inject({
    method: "POST",
    url: `/api/projects/${projectId}/invites`,
    headers: auth(owner),
    payload: { email: "carol@example.com", role: "viewer" },
  });
  const declined = await app.inject({
    method: "POST",
    url: `/api/invites/${second.json().id}/decline`,
    headers: auth(carol),
  });
  assert.equal(declined.statusCode, 200);
  const after = await app.inject({
    method: "GET",
    url: "/api/invites",
    headers: auth(carol),
  });
  assert.deepEqual(after.json().invites, []);
  await app.close();
});

test("managers read usage and set a user's daily points", async () => {
  const { app, identity, owner, bob } = await build();
  const admin = await token(app, "owner@example.com", "owner-password");
  const day = new Date().toISOString().slice(0, 10);
  await identity.charge({
    userId: owner.id,
    day,
    provider: "p1",
    model: "m1",
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    points: 7,
  });

  const report = await app.inject({
    method: "GET",
    url: "/api/admin/usage",
    headers: auth(admin),
  });
  assert.equal(report.statusCode, 200);
  assert.equal(report.json().companyCap, 1000);
  assert.equal(report.json().companyUsed, 7);
  assert.equal(
    report.json().users.find((row: { userId: string }) => row.userId === owner.id).used,
    7,
  );

  const put = await app.inject({
    method: "PUT",
    url: `/api/admin/users/${bob.id}/allowance`,
    headers: auth(admin),
    payload: { dailyPoints: 42 },
  });
  assert.equal(put.statusCode, 200);
  const after = await app.inject({
    method: "GET",
    url: "/api/admin/usage",
    headers: auth(admin),
  });
  assert.equal(
    after.json().users.find((row: { userId: string }) => row.userId === bob.id).dailyPoints,
    42,
  );

  const bobToken = await token(app, "bob@example.com", "bob-password");
  const forbidden = await app.inject({
    method: "GET",
    url: "/api/admin/usage",
    headers: auth(bobToken),
  });
  assert.equal(forbidden.statusCode, 403);
  await app.close();
});
