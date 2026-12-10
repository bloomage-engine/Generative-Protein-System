import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Principal } from "@gps/transport";
import { openIdentityStore } from "../src/identity.js";
import { createWorkspaceQuota, directorySize } from "../src/quota.js";

const principalOf = (id: string): Principal => ({
  id,
  tenant: id,
  displayName: id,
  roles: [],
  local: false,
});

test("the quota bounds one user's accessible footprint and reserves declared bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "gps-quota-"));
  const identity = openIdentityStore(":memory:");
  try {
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
    await identity.addMember("p1", alice.id, "owner");
    await identity.addMember("p2", bob.id, "owner");

    // p1 = 1000 bytes (Alice), p2 = 5000 bytes (Bob only).
    await mkdir(join(root, "p1"), { recursive: true });
    await mkdir(join(root, "p2"), { recursive: true });
    await writeFile(join(root, "p1", "a.bin"), Buffer.alloc(1000));
    await writeFile(join(root, "p2", "a.bin"), Buffer.alloc(5000));

    let clock = 1_000;
    const quota = createWorkspaceQuota({
      identity,
      projectRoot: root,
      limitBytes: 2_000,
      ttlMs: 1_000,
      now: () => clock,
    });
    const aliceP = principalOf(alice.id);
    const bobP = principalOf(bob.id);

    // 1000 used + 500 declared fits.
    await quota.check(aliceP, 500);
    // The declaration is RESERVED: another 600 would exceed 2000.
    await assert.rejects(quota.check(aliceP, 600), /storage quota exceeded/);
    // Bob's footprint is his own (p2 is 5000, over the limit already).
    await assert.rejects(quota.check(bobP, 0), /use 5000 of 2000/);

    // After the cache expires, real growth is measured.
    await writeFile(join(root, "p1", "b.bin"), Buffer.alloc(1_500));
    clock += 2_000;
    await assert.rejects(quota.check(aliceP, 0), /use 2500 of 2000/);
  } finally {
    identity.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a symlink is not charged to the quota", async () => {
  const root = await mkdtemp(join(tmpdir(), "gps-quota-link-"));
  try {
    const outside = join(root, "outside.bin");
    await writeFile(outside, Buffer.alloc(9_000));
    await mkdir(join(root, "p1"), { recursive: true });
    await writeFile(join(root, "p1", "real.bin"), Buffer.alloc(100));
    await symlink(outside, join(root, "p1", "link.bin"));

    // A symlink can point outside the Project (or loop); only real bytes count.
    assert.equal(await directorySize(join(root, "p1")), 100);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an upload over the per-user storage quota answers 507 end to end", async () => {
  const { createBackend, createServer } = await import("@gps/transport-service");
  const dir = await mkdtemp(join(tmpdir(), "gps-quota-e2e-"));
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
    PROJECT_ROOT: join(dir, "projects"),
    GPS_USER_STORAGE_BYTES: "100000",
  };
  await mkdir(join(dir, "projects"), { recursive: true });
  const app = await createServer(await createBackend(env));
  await app.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  try {
    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "admin@example.com", password: "admin-password" }),
    });
    assert.equal(login.status, 200, await login.clone().text());
    const match = /gps_token=([^;]+)/.exec(String(login.headers.get("set-cookie")));
    assert.ok(match);
    const headers = { authorization: `Bearer ${match[1]}` };

    const project = await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ name: "Quota" }),
    });
    assert.equal(project.status, 201, await project.clone().text());
    const projectId = ((await project.json()) as { project: { id: string } }).project.id;
    // The directory is normally scaffolded by the runtime's project plugin; the
    // scripted deployment has none, so create it the way a first turn would.
    await mkdir(join(dir, "projects", projectId), { recursive: true });

    const upload = (bytes: number) =>
      fetch(
        `${base}/api/workspace/upload?projectId=${encodeURIComponent(projectId)}&path=big.bin`,
        {
          method: "POST",
          headers: { ...headers, "content-type": "application/octet-stream" },
          body: Buffer.alloc(bytes),
        },
      );

    const first = await upload(60_000);
    assert.equal(first.status, 200, await first.clone().text());
    // The declaration was reserved, so a second one exceeds the 100 kB limit.
    const second = await upload(60_000);
    assert.equal(second.status, 507, await second.clone().text());
    const body = (await second.json()) as { error: string };
    assert.match(body.error, /storage quota exceeded/);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
