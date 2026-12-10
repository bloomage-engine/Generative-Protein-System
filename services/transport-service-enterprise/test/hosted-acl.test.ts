import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackend, createServer } from "@gps/transport-service";

/**
 * End-to-end hosted wiring: the enterprise backend is loaded through
 * `GPS_ENTERPRISE_MODULE`, its auth routes are registered by `createServer`,
 * and the ACL directory is what the Project routes actually use.
 */
test("two hosted users cannot see each other's Projects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-hosted-acl-"));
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
  const app = await createServer(await createBackend(env));
  try {
    const login = async (email: string, password: string): Promise<string> => {
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email, password },
      });
      assert.equal(response.statusCode, 200, response.body);
      const cookie = String(response.headers["set-cookie"]);
      const match = /gps_token=([^;]+)/.exec(cookie);
      assert.ok(match);
      return match[1]!;
    };
    const auth = (token: string) => ({ authorization: `Bearer ${token}` });

    const admin = await login("admin@example.com", "admin-password");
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

    const bob = await login("bob@example.com", "bob-password");
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: auth(bob),
      payload: { name: "Bob's project" },
    });
    assert.equal(project.statusCode, 201, project.body);
    const bobProjectId = project.json().project.id as string;

    const bobList = await app.inject({
      method: "GET",
      url: "/api/projects",
      headers: auth(bob),
    });
    assert.deepEqual(
      bobList.json().projects.map((row: { id: string }) => row.id),
      [bobProjectId],
    );

    const adminList = await app.inject({
      method: "GET",
      url: "/api/projects",
      headers: auth(admin),
    });
    assert.equal(
      adminList.json().projects.some((row: { id: string }) => row.id === bobProjectId),
      false,
    );

    // A non-member gets "not found", never a hint that the Project exists.
    for (const [method, url] of [
      ["GET", `/api/projects/${bobProjectId}/sessions`],
      ["GET", `/api/projects/${bobProjectId}/runs`],
      ["POST", `/api/projects/${bobProjectId}/rename`],
      ["GET", `/api/worktrees?projectId=${bobProjectId}`],
    ] as const) {
      const response = await app.inject({
        method,
        url,
        headers: auth(admin),
        ...(method === "POST" ? { payload: { name: "stolen" } } : {}),
      });
      assert.equal(response.statusCode, 404, `${method} ${url} → ${response.body}`);
    }

    const bobSessions = await app.inject({
      method: "GET",
      url: `/api/projects/${bobProjectId}/sessions`,
      headers: auth(bob),
    });
    assert.equal(bobSessions.statusCode, 200);
    assert.deepEqual(bobSessions.json().sessions, []);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
