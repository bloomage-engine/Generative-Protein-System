import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Principal, RuntimeAdapter, RuntimePlugin } from "@gps/transport";
import { createBackend } from "../src/index.js";

/**
 * The per-user environment LRU at the deployment level: the cap is an env var
 * read by the composition root, and the provider it builds must honour it —
 * an idle child is dropped, never a running one (the run registry probe is
 * filled by the server; absent here, so nothing is busy).
 */

const PRINCIPAL: Principal = {
  id: "local",
  tenant: "local",
  displayName: "Local",
  roles: [],
  local: true,
};

function plugin(disposed: string[], built: string[]): RuntimePlugin {
  return {
    runtime: "fake",
    factory: {
      runtime: "fake",
      capabilities: {
        commandCatalog: false,
        remoteSettleWatch: false,
        tokenStreaming: false,
        approvals: false,
        hostedSandbox: false,
        perSessionCwd: false,
        subagents: false,
        subagentTranscript: false,
        mcp: false,
      },
      create: (): RuntimeAdapter => {
        const id = `adapter-${built.length}`;
        built.push(id);
        return {
          runtime: "fake",
          init: async () => {},
          run: async function* () {},
          abort: () => {},
          dispose: async () => {
            disposed.push(id);
          },
        };
      },
    },
    localBinding: () => ({ runtime: "fake", config: {} }),
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("GPS_MAX_ENVIRONMENTS_PER_USER bounds the environment cache", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-env-lru-"));
  const disposed: string[] = [];
  const built: string[] = [];
  try {
    const backend = await createBackend(
      {
        TRANSPORT_RUNTIME: "fake",
        RECORD_STORE: "memory",
        GPS_SETTINGS_PATH: join(dir, "settings.json"),
        GPS_MAX_ENVIRONMENTS_PER_USER: "1",
      },
      [plugin(disposed, built)],
    );
    assert.ok(backend.records);
    for (const id of ["p1", "p2", "p3"]) {
      await backend.records.createProject({ id, name: id, createdAt: new Date().toISOString() });
    }
    await backend.environments.acquire(PRINCIPAL, "p1", "main");
    await backend.environments.acquire(PRINCIPAL, "p2", "main");
    await backend.environments.acquire(PRINCIPAL, "p3", "main");
    await settle();
    // Three built, and each new one evicted the previous — the cap is 1.
    assert.equal(built.length, 3);
    assert.deepEqual(disposed, ["adapter-0", "adapter-1"]);

    // The evicted Project is rebuilt on demand, not served stale.
    await backend.environments.acquire(PRINCIPAL, "p1", "main");
    assert.equal(built.length, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the default cap is 4 per principal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-env-lru-default-"));
  const disposed: string[] = [];
  const built: string[] = [];
  try {
    const backend = await createBackend(
      {
        TRANSPORT_RUNTIME: "fake",
        RECORD_STORE: "memory",
        GPS_SETTINGS_PATH: join(dir, "settings.json"),
      },
      [plugin(disposed, built)],
    );
    for (const id of ["p1", "p2", "p3", "p4", "p5"]) {
      await backend.records!.createProject({ id, name: id, createdAt: new Date().toISOString() });
      await backend.environments.acquire(PRINCIPAL, id, "main");
    }
    await settle();
    assert.equal(built.length, 5);
    assert.deepEqual(disposed, ["adapter-0"], "only the fifth acquisition forced one eviction");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
