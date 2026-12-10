import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { createBackend, createServer } from "@gps/transport-service";
import { registerAuditRoutes } from "../src/audit-routes.js";
import { registerAuthRoutes } from "../src/auth-routes.js";
import { openIdentityStore, type IdentityStore } from "../src/identity.js";
import { registerMemberRoutes } from "../src/member-routes.js";
import { hashPassword } from "../src/password.js";
import { JwtPrincipalResolver } from "../src/principal.js";

const SECRET = "audit-secret-0123456789";
const PROJECT = "p-audit";

async function build(): Promise<{ app: FastifyInstance; identity: IdentityStore; adminId: string }> {
  const identity = openIdentityStore(":memory:");
  const admin = await identity.createUser({
    email: "admin@example.com",
    displayName: "Admin",
    passwordHash: await hashPassword("admin-password"),
    role: "admin",
  });
  await identity.addMember(PROJECT, admin.id, "owner");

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
  await registerAuthRoutes(app, { identity, secret: SECRET, ttlSeconds: 3600, cookieSecure: false });
  registerMemberRoutes(app, { identity });
  registerAuditRoutes(app, { identity });
  await app.ready();
  return { app, identity, adminId: admin.id };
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

test("state changes are audited, newest first, and never carry a secret", async () => {
  const { app, identity } = await build();
  const admin = await token(app, "admin@example.com", "admin-password");

  const created = await app.inject({
    method: "POST",
    url: "/api/admin/users",
    headers: auth(admin),
    payload: {
      email: "bob@example.com",
      displayName: "Bob",
      password: "bob-password",
      role: "user",
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const bobId = created.json().user.id as string;

  const added = await app.inject({
    method: "POST",
    url: `/api/projects/${PROJECT}/members`,
    headers: auth(admin),
    payload: { email: "bob@example.com", role: "viewer" },
  });
  assert.equal(added.statusCode, 200, added.body);

  const removed = await app.inject({
    method: "DELETE",
    url: `/api/projects/${PROJECT}/members/${bobId}`,
    headers: auth(admin),
  });
  assert.equal(removed.statusCode, 200, removed.body);

  const listed = await app.inject({
    method: "GET",
    url: "/api/admin/audit",
    headers: auth(admin),
  });
  assert.equal(listed.statusCode, 200, listed.body);
  const entries = listed.json().entries as Array<{
    action: string;
    actorEmail: string | null;
    target: string | null;
    detail: string | null;
    at: string;
  }>;
  assert.deepEqual(
    entries.map((entry) => entry.action),
    ["member.removed", "member.added", "admin.user_created", "auth.login"],
  );
  for (const entry of entries) {
    assert.equal(entry.actorEmail, "admin@example.com");
    assert.match(entry.at, /^\d{4}-\d{2}-\d{2}T/);
  }
  assert.equal(entries[0]?.target, PROJECT);
  assert.match(entries[0]?.detail ?? "", new RegExp(`user=${bobId}`));

  // A secret must never reach the log.
  const raw = JSON.stringify(entries);
  assert.equal(raw.includes("bob-password"), false);
  assert.equal(raw.includes("admin-password"), false);

  // The action filter narrows the read.
  const filtered = await app.inject({
    method: "GET",
    url: "/api/admin/audit?action=member.added",
    headers: auth(admin),
  });
  assert.deepEqual(
    (filtered.json().entries as Array<{ action: string }>).map((entry) => entry.action),
    ["member.added"],
  );

  // A failed login is audited (with the attempted address, never the password).
  const failed = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email: "nobody@example.com", password: "guess-guess" },
  });
  assert.equal(failed.statusCode, 401);
  const failures = await identity.listAudit({ action: "auth.login_failed" });
  assert.equal(failures.length, 1);
  assert.equal(failures[0]?.actorEmail, "nobody@example.com");
  assert.equal(failures[0]?.detail, "unknown account");

  await app.close();
});

test("only a manager may read the audit log", async () => {
  const { app } = await build();
  const admin = await token(app, "admin@example.com", "admin-password");
  await app.inject({
    method: "POST",
    url: "/api/admin/users",
    headers: auth(admin),
    payload: { email: "carol@example.com", displayName: "Carol", password: "carol-password" },
  });
  const carol = await token(app, "carol@example.com", "carol-password");
  const denied = await app.inject({
    method: "GET",
    url: "/api/admin/audit",
    headers: auth(carol),
  });
  assert.equal(denied.statusCode, 403);
  await app.close();
});

test("a Project created through the service core is audited end to end", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-audit-lifecycle-"));
  const env = {
    ...process.env,
    GPS_ENTERPRISE_MODULE: "@gps/transport-service-enterprise",
    GPS_AUTH_SECRET: "test-secret-0123456789",
    GPS_DATA: dir,
    GPS_IDENTITY_DB: join(dir, "gps.db"),
    RECORD_STORE: "memory",
    GPS_SANDBOX: "off",
    GPS_BOOTSTRAP_ADMIN_EMAIL: "admin@example.com",
    GPS_BOOTSTRAP_ADMIN_PASSWORD: "admin-password",
    GPS_BOOTSTRAP_ADMIN_NAME: "Admin",
    PROJECT_ROOT: "",
  };
  try {
    const app = await createServer(await createBackend(env));
    try {
      const login = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: "admin@example.com", password: "admin-password" },
      });
      assert.equal(login.statusCode, 200, login.body);
      const match = /gps_token=([^;]+)/.exec(String(login.headers["set-cookie"]));
      assert.ok(match);
      const headers = { authorization: `Bearer ${match[1]}` };

      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        headers,
        payload: { name: "Lifecycle audit" },
      });
      assert.equal(created.statusCode, 201, created.body);
      const projectId = created.json().project.id as string;

      const deleted = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/delete`,
        headers,
      });
      assert.equal(deleted.statusCode, 200, deleted.body);

      const audit = await app.inject({
        method: "GET",
        url: "/api/admin/audit?action=project.created",
        headers,
      });
      assert.equal(audit.statusCode, 200, audit.body);
      const entries = audit.json().entries as Array<{
        action: string;
        actorEmail: string | null;
        target: string | null;
        detail: string | null;
      }>;
      assert.equal(entries.length, 1);
      assert.equal(entries[0]?.actorEmail, "admin@example.com");
      assert.equal(entries[0]?.target, projectId);
      assert.equal(entries[0]?.detail, "name=Lifecycle audit");

      const removed = await app.inject({
        method: "GET",
        url: "/api/admin/audit?action=project.deleted",
        headers,
      });
      assert.deepEqual(
        (removed.json().entries as Array<{ target: string }>).map((entry) => entry.target),
        [projectId],
      );
    } finally {
      await app.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
