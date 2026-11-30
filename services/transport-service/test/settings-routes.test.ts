import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createInMemoryRecordStore } from "@gps/record";
import {
  LocalEnvironmentProvider,
  LocalPrincipalResolver,
  NullWorkspace,
  type Principal,
  type PrincipalResolver,
  type RuntimeAdapter,
} from "@gps/transport";
import type { Backend } from "../src/composition.js";
import { createTransportService } from "../src/index.js";

function fakeAdapter(): RuntimeAdapter {
  return { runtime: "fake", init: async () => {}, run: async function* () {}, abort: () => {} };
}

/** A fixed non-local principal, so the hosted write gate can be exercised. */
function fixedPrincipal(principal: Principal): PrincipalResolver {
  return { resolve: async () => principal };
}

function backend(
  settingsPath: string,
  principal: PrincipalResolver = new LocalPrincipalResolver(),
): Backend {
  return {
    principal,
    environments: new LocalEnvironmentProvider({
      environmentFor: async () => ({ adapter: fakeAdapter(), workspace: new NullWorkspace() }),
    }),
    cors: { origin: true },
    records: createInMemoryRecordStore(),
    settingsPath,
  };
}

async function withServer(
  settingsPath: string,
  fn: (base: string) => Promise<void>,
  principal?: PrincipalResolver,
): Promise<void> {
  const app = await createTransportService({ backend: backend(settingsPath, principal) });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  try {
    await fn(base);
  } finally {
    app.server.closeAllConnections?.();
    await app.close();
  }
}

const json = { "content-type": "application/json" };

test("PUT /api/settings merges deployment settings and GET returns them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-settings-routes-"));
  try {
    await withServer(join(dir, "settings.json"), async (base) => {
      const put = await fetch(`${base}/api/settings`, {
        method: "PUT",
        headers: json,
        body: JSON.stringify({ subagents: { visibleWindowHours: 48 } }),
      });
      assert.equal(put.status, 200);
      const view = (await put.json()) as { subagents: { visibleWindowHours?: number } };
      assert.equal(view.subagents.visibleWindowHours, 48);

      const get = await fetch(`${base}/api/settings`);
      const fetched = (await get.json()) as { subagents: { visibleWindowHours?: number } };
      assert.equal(fetched.subagents.visibleWindowHours, 48);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PUT /api/settings rejects a bad body with 400", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-settings-routes-bad-"));
  try {
    await withServer(join(dir, "settings.json"), async (base) => {
      const res = await fetch(`${base}/api/settings`, {
        method: "PUT",
        headers: json,
        body: JSON.stringify({ subagents: { visibleWindowHours: 0 } }),
      });
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), {
        error: "subagents.visibleWindowHours must be an integer between 1 and 720",
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PUT /api/settings rejects the retired model fields and points at /api/models", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-settings-routes-models-"));
  try {
    await withServer(join(dir, "settings.json"), async (base) => {
      const res = await fetch(`${base}/api/settings`, {
        method: "PUT",
        headers: json,
        body: JSON.stringify({ modelProfiles: [] }),
      });
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), {
        error: '"modelProfiles" is no longer a deployment setting; configure models through /api/models',
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a non-local non-manager principal can GET but not PUT", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-settings-routes-hosted-"));
  const researcher: Principal = {
    id: "u-1",
    tenant: "t-1",
    displayName: "Researcher",
    roles: ["researcher"],
    local: false,
  };
  const manager: Principal = { ...researcher, roles: ["researcher", "manager"] };
  try {
    await withServer(
      join(dir, "researcher.json"),
      async (base) => {
        const get = await fetch(`${base}/api/settings`);
        assert.equal(get.status, 200, "GET stays available to any principal");
        const put = await fetch(`${base}/api/settings`, {
          method: "PUT",
          headers: json,
          body: JSON.stringify({ subagents: { visibleWindowHours: 48 } }),
        });
        assert.equal(put.status, 403, "a researcher cannot overwrite shared settings");
      },
      fixedPrincipal(researcher),
    );
    await withServer(
      join(dir, "manager.json"),
      async (base) => {
        const put = await fetch(`${base}/api/settings`, {
          method: "PUT",
          headers: json,
          body: JSON.stringify({ subagents: { visibleWindowHours: 48 } }),
        });
        assert.equal(put.status, 200, "a hosted manager may write");
      },
      fixedPrincipal(manager),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
