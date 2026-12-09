import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import { registerAuthRoutes } from "../src/auth-routes.js";
import { openIdentityStore, type IdentityStore } from "../src/identity.js";
import { hashPassword } from "../src/password.js";
import { JwtPrincipalResolver } from "../src/principal.js";

const SECRET = "test-secret-0123456789";

async function build(): Promise<{ app: FastifyInstance; identity: IdentityStore }> {
  const identity = openIdentityStore(":memory:");
  const app = Fastify();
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
    secret: SECRET,
    ttlSeconds: 3600,
    cookieSecure: false,
  });
  await app.ready();
  return { app, identity };
}

async function createAdmin(identity: IdentityStore) {
  return identity.createUser({
    email: "admin@example.com",
    displayName: "Admin",
    passwordHash: await hashPassword("admin-password"),
    role: "admin",
  });
}

async function login(app: FastifyInstance, email: string, password: string) {
  return app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email, password },
  });
}

function tokenOf(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers["set-cookie"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const match = /gps_token=([^;]+)/.exec(typeof value === "string" ? value : "");
  assert.ok(match, `no gps_token cookie in ${String(value)}`);
  return match[1]!;
}

test("login issues an httpOnly cookie and /me resolves the account", async () => {
  const { app, identity } = await build();
  await createAdmin(identity);

  const response = await login(app, "ADMIN@example.com", "admin-password");
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().user.role, "admin");
  const cookie = String(response.headers["set-cookie"]);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Max-Age=3600/);

  const me = await app.inject({
    method: "GET",
    url: "/api/auth/me",
    headers: { authorization: `Bearer ${tokenOf(response)}` },
  });
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().user.email, "admin@example.com");

  const anonymous = await app.inject({ method: "GET", url: "/api/auth/me" });
  assert.equal(anonymous.statusCode, 401);
  await app.close();
  identity.close();
});

test("wrong credentials are generic and rate-limited per email", async () => {
  const { app, identity } = await build();
  await createAdmin(identity);

  for (let i = 0; i < 5; i += 1) {
    const response = await login(app, "admin@example.com", "wrong-password");
    assert.equal(response.statusCode, 401);
    assert.deepEqual(response.json(), { error: "invalid credentials" });
  }
  const locked = await login(app, "admin@example.com", "admin-password");
  assert.equal(locked.statusCode, 429);
  await app.close();
  identity.close();
});

test("an unknown email answers exactly like a wrong password", async () => {
  const { app, identity } = await build();
  await createAdmin(identity);
  const unknown = await login(app, "nobody@example.com", "whatever-password");
  assert.equal(unknown.statusCode, 401);
  assert.deepEqual(unknown.json(), { error: "invalid credentials" });
  await app.close();
  identity.close();
});

test("a password change invalidates the old token and returns a fresh one", async () => {
  const { app, identity } = await build();
  await createAdmin(identity);
  const first = await login(app, "admin@example.com", "admin-password");
  const oldToken = tokenOf(first);

  const changed = await app.inject({
    method: "POST",
    url: "/api/auth/password",
    headers: { authorization: `Bearer ${oldToken}` },
    payload: { currentPassword: "admin-password", newPassword: "new-admin-password" },
  });
  assert.equal(changed.statusCode, 200);
  const newToken = tokenOf(changed);
  assert.notEqual(newToken, oldToken);

  const oldMe = await app.inject({
    method: "GET",
    url: "/api/auth/me",
    headers: { authorization: `Bearer ${oldToken}` },
  });
  assert.equal(oldMe.statusCode, 401);
  const newMe = await app.inject({
    method: "GET",
    url: "/api/auth/me",
    headers: { authorization: `Bearer ${newToken}` },
  });
  assert.equal(newMe.statusCode, 200);
  await app.close();
  identity.close();
});

test("logout clears the cookie", async () => {
  const { app, identity } = await build();
  const response = await app.inject({ method: "POST", url: "/api/auth/logout" });
  assert.equal(response.statusCode, 200);
  assert.match(String(response.headers["set-cookie"]), /Max-Age=0/);
  await app.close();
  identity.close();
});

test("administrators create and disable accounts; non-managers are refused", async () => {
  const { app, identity } = await build();
  await createAdmin(identity);
  const adminToken = tokenOf(await login(app, "admin@example.com", "admin-password"));

  const created = await app.inject({
    method: "POST",
    url: "/api/admin/users",
    headers: { authorization: `Bearer ${adminToken}` },
    payload: {
      email: "jane@example.com",
      displayName: "Jane",
      password: "jane-password",
      role: "user",
    },
  });
  assert.equal(created.statusCode, 201);
  const janeId = created.json().user.id as string;

  const list = await app.inject({
    method: "GET",
    url: "/api/admin/users",
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().users.length, 2);

  const janeToken = tokenOf(await login(app, "jane@example.com", "jane-password"));
  const forbidden = await app.inject({
    method: "POST",
    url: "/api/admin/users",
    headers: { authorization: `Bearer ${janeToken}` },
    payload: { email: "x@example.com", displayName: "X", password: "x-password", role: "user" },
  });
  assert.equal(forbidden.statusCode, 403);

  const selfDisable = await app.inject({
    method: "POST",
    url: `/api/admin/users/${janeId}/disable`,
    headers: { authorization: `Bearer ${janeToken}` },
  });
  assert.equal(selfDisable.statusCode, 403); // Jane is not a manager at all

  const disabled = await app.inject({
    method: "POST",
    url: `/api/admin/users/${janeId}/disable`,
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(disabled.statusCode, 200);
  assert.equal(disabled.json().user.disabled, true);

  const afterDisable = await login(app, "jane@example.com", "jane-password");
  assert.equal(afterDisable.statusCode, 401);

  const me = await app.inject({
    method: "GET",
    url: "/api/auth/me",
    headers: { authorization: `Bearer ${janeToken}` },
  });
  assert.equal(me.statusCode, 401);

  const self = await app.inject({
    method: "POST",
    url: `/api/admin/users/${(await identity.getUserByEmail("admin@example.com"))!.id}/disable`,
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(self.statusCode, 400);
  await app.close();
  identity.close();
});
