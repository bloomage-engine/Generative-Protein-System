import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { RuntimeModelAdmin, RuntimeProviderDraft } from "@gps/transport";
import { registerByoRoutes } from "../src/byo-routes.js";
import { openIdentityStore } from "../src/identity.js";

const PROVIDER = {
  id: "p1",
  name: "Provider One",
  kind: "custom" as const,
  configured: true,
  apiKeyConfigured: true,
  baseURL: "https://provider.example/v1",
  models: [],
};

test("a user stores their own key for an approved provider and can switch back", async () => {
  const root = await mkdtemp(join(tmpdir(), "gps-byo-"));
  const identity = openIdentityStore(":memory:");
  const user = await identity.createUser({
    email: "user@example.com",
    displayName: "User",
    passwordHash: "unused",
  });
  const saved: RuntimeProviderDraft[] = [];
  const admin: RuntimeModelAdmin = {
    config: async () => ({ providers: [PROVIDER], diagnostics: [] }),
    saveProvider: async (draft) => {
      saved.push(draft);
      return { providers: [PROVIDER], diagnostics: [] };
    },
    removeProvider: async () => ({ providers: [PROVIDER], diagnostics: [] }),
    selectModel: async () => ({ providers: [PROVIDER], diagnostics: [] }),
    discoverModels: async () => [],
  };
  const app = Fastify();
  app.decorateRequest("principal", null);
  app.addHook("preHandler", async (request) => {
    request.principal = {
      id: user.id,
      tenant: user.id,
      displayName: user.displayName,
      roles: ["researcher"],
      local: false,
    };
  });
  registerByoRoutes(app, {
    identity,
    dataRoot: root,
    env: {},
    config: async () => ({ providers: [PROVIDER], diagnostics: [] }),
    models: () => admin,
  });
  await app.ready();
  try {
    const put = await app.inject({
      method: "PUT",
      url: "/api/models/byo",
      payload: { provider: "p1", apiKey: "user-secret" },
    });
    assert.equal(put.statusCode, 200, put.body);
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.provider, "p1");
    assert.equal(saved[0]?.apiKey, "user-secret");
    assert.equal(saved[0]?.baseURL, "https://provider.example/v1");
    assert.deepEqual(await identity.listByoProviders(user.id), ["p1"]);
    assert.equal(existsSync(join(root, "users", user.id, "dsh")), true);

    const get = await app.inject({ method: "GET", url: "/api/models/byo" });
    assert.deepEqual(get.json(), { providers: ["p1"] });

    const unknown = await app.inject({
      method: "PUT",
      url: "/api/models/byo",
      payload: { provider: "not-approved", apiKey: "x" },
    });
    assert.equal(unknown.statusCode, 400);

    const off = await app.inject({ method: "DELETE", url: "/api/models/byo/p1" });
    assert.equal(off.statusCode, 200);
    assert.deepEqual(await identity.listByoProviders(user.id), []);
  } finally {
    await app.close();
    identity.close();
    await rm(root, { recursive: true, force: true });
  }
});
