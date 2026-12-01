import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createInMemoryRecordStore, type RecordStore } from "@gps/record";
import {
  LocalPrincipalResolver,
  NullWorkspace,
  type Environment,
  type EnvironmentProvider,
  type Principal,
  type PrincipalResolver,
  type RuntimeAdapter,
  type RuntimeModelAdmin,
  type RuntimeModelConfig,
} from "@gps/transport";
import type { Backend } from "../src/composition.js";
import { createTransportService } from "../src/index.js";

function fakeAdapter(): RuntimeAdapter {
  return { runtime: "fake", init: async () => {}, run: async function* () {}, abort: () => {} };
}

function config(active?: { provider: string; model: string }): RuntimeModelConfig {
  return {
    providers: [
      {
        id: "deepseek-official",
        name: "DeepSeek",
        kind: "official",
        configured: true,
        apiKeyConfigured: true,
        models: [{ id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" }],
      },
      {
        id: "openai",
        name: "OpenAI",
        kind: "catalog",
        configured: false,
        apiKeyConfigured: false,
        models: [{ id: "gpt-4", name: "GPT-4" }],
      },
    ],
    ...(active === undefined ? {} : { active }),
    diagnostics: [],
  };
}

interface Harness {
  models: RuntimeModelAdmin;
  saved: unknown[];
  removed: string[];
  selected: unknown[];
  released: string[];
  current: RuntimeModelConfig;
}

function harness(initial = config({ provider: "deepseek-official", model: "deepseek-v4-flash" })): Harness {
  const state: Harness = {
    current: initial,
    saved: [],
    removed: [],
    selected: [],
    released: [],
    models: {
      config: async () => state.current,
      saveProvider: async (draft) => {
        state.saved.push(draft);
        return state.current;
      },
      removeProvider: async (provider) => {
        state.removed.push(provider);
        return state.current;
      },
      selectModel: async (selection) => {
        state.selected.push(selection);
        state.current = { ...state.current, active: selection };
        return state.current;
      },
      discoverModels: async (request) => {
        assert.ok(request.baseURL);
        return [{ id: "lab-large", name: "lab-large" }];
      },
    },
  };
  return state;
}

function backend(
  models: RuntimeModelAdmin | undefined,
  released: string[],
  records: RecordStore,
  principal: PrincipalResolver = new LocalPrincipalResolver(),
): Backend {
  const environments: EnvironmentProvider = {
    acquire: async (_principal, projectId, worktreeId): Promise<Environment> => ({
      adapter: fakeAdapter(),
      workspace: new NullWorkspace(),
      projectId,
      worktreeId,
    }),
    release: async (_principal, projectId) => {
      released.push(projectId);
    },
    dispose: async () => {},
  };
  return {
    principal,
    environments,
    cors: { origin: true },
    records,
    settingsPath: "/tmp/gps-model-routes-settings.json",
    ...(models === undefined ? {} : { models }),
  };
}

async function withServer(
  models: RuntimeModelAdmin | undefined,
  released: string[],
  fn: (base: string, harnessState: Harness) => Promise<void>,
  principal?: PrincipalResolver,
): Promise<void> {
  const records = createInMemoryRecordStore();
  await records.createProject({ id: "p1", name: "Project", createdAt: new Date(0).toISOString() });
  const state = harness();
  const app = await createTransportService({
    backend: backend(models ?? state.models, released, records, principal),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  try {
    await fn(base, state);
  } finally {
    app.server.closeAllConnections?.();
    await app.close();
  }
}

const json = { "content-type": "application/json" };

test("GET /api/models returns the runtime's provider catalog", async () => {
  await withServer(undefined, [], async (base) => {
    const response = await fetch(`${base}/api/models`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as RuntimeModelConfig;
    assert.equal(body.active?.provider, "deepseek-official");
    assert.ok(body.providers.some((provider) => provider.id === "openai"));
  });
});

test("POST /api/models/providers saves a draft and DELETE refuses the active provider", async () => {
  await withServer(undefined, [], async (base, state) => {
    const save = await fetch(`${base}/api/models/providers`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ provider: "openai", apiKey: "sk-test" }),
    });
    assert.equal(save.status, 200);
    assert.deepEqual(state.saved, [{ provider: "openai", apiKey: "sk-test" }]);

    const refused = await fetch(`${base}/api/models/providers/deepseek-official`, {
      method: "DELETE",
    });
    assert.equal(refused.status, 409);
    assert.deepEqual(state.removed, []);

    const removed = await fetch(`${base}/api/models/providers/openai`, { method: "DELETE" });
    assert.equal(removed.status, 200);
    assert.deepEqual(state.removed, ["openai"]);
  });
});

test("PUT /api/models/active selects the model and releases environments", async () => {
  const released: string[] = [];
  await withServer(undefined, released, async (base, state) => {
    const response = await fetch(`${base}/api/models/active`, {
      method: "PUT",
      headers: json,
      body: JSON.stringify({ provider: "deepseek-official", model: "deepseek-v4-pro" }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(state.selected, [
      { provider: "deepseek-official", model: "deepseek-v4-pro" },
    ]);
    assert.deepEqual(released, ["p1"]);
  });
});

test("POST /api/models/discover asks for a draft endpoint's models", async () => {
  await withServer(undefined, [], async (base) => {
    const response = await fetch(`${base}/api/models/discover`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ baseURL: "https://lab.example/v1" }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      models: [{ id: "lab-large", name: "lab-large" }],
    });
  });
});

test("a hosted researcher reads the catalog but cannot write it", async () => {
  const researcher: Principal = {
    id: "u-1",
    tenant: "t-1",
    displayName: "Researcher",
    roles: ["researcher"],
    local: false,
  };
  await withServer(
    undefined,
    [],
    async (base) => {
      const get = await fetch(`${base}/api/models`);
      assert.equal(get.status, 200);
      const put = await fetch(`${base}/api/models/active`, {
        method: "PUT",
        headers: json,
        body: JSON.stringify({ provider: "openai", model: "gpt-4" }),
      });
      assert.equal(put.status, 403);
    },
    { resolve: async () => researcher },
  );
});

test("an internal model-config failure relays its real message", async () => {
  const failing: RuntimeModelAdmin = {
    config: async () => config(),
    saveProvider: async () => {
      throw new Error("disk full");
    },
    removeProvider: async () => config(),
    selectModel: async () => config(),
    discoverModels: async () => [],
  };
  await withServer(failing, [], async (base) => {
    const response = await fetch(`${base}/api/models/providers`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ provider: "openai" }),
    });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "disk full" });
  });
});

test("a runtime without a model surface explains that instead of 500ing", async () => {
  const records = createInMemoryRecordStore();
  const app = await createTransportService({ backend: backend(undefined, [], records) });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  try {
    const get = await fetch(`${base}/api/models`);
    assert.equal(get.status, 200);
    const body = (await get.json()) as RuntimeModelConfig;
    assert.match(body.diagnostics[0] ?? "", /does not expose model configuration/);
    const save = await fetch(`${base}/api/models/providers`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ provider: "openai" }),
    });
    assert.equal(save.status, 400);
  } finally {
    app.server.closeAllConnections?.();
    await app.close();
  }
});
