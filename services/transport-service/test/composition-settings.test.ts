import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Principal, RuntimeAdapter, RuntimePlugin } from "@gps/transport";
import { createBackend } from "../src/index.js";

const PRINCIPAL: Principal = {
  id: "local",
  tenant: "local",
  displayName: "Local",
  roles: [],
  local: true,
};

function fakeAdapter(): RuntimeAdapter {
  return { runtime: "fake", init: async () => {}, run: async function* () {}, abort: () => {} };
}

function pluginWithBindings(seen: NodeJS.ProcessEnv[]): RuntimePlugin {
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
      create: (): RuntimeAdapter => fakeAdapter(),
    },
    localBinding: (env) => {
      seen.push({ ...env });
      return { runtime: "fake", config: {} };
    },
  };
}

test("the settings file wins over the ambient launch env in the binding", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-composition-settings-"));
  const settingsPath = join(dir, "settings.json");
  await writeFile(
    settingsPath,
    JSON.stringify({
      model: { provider: "from-file", model: "file-model", endpoint: "http://file/v1", apiKey: "file-key" },
      plugins: {},
      agent: {},
    }),
  );
  const seen: NodeJS.ProcessEnv[] = [];
  try {
    const backend = await createBackend(
      {
        TRANSPORT_RUNTIME: "fake",
        RECORD_STORE: "memory",
        GPS_SETTINGS_PATH: settingsPath,
        DSH_PROVIDER: "ambient",
        DSH_MODEL: "ambient-model",
      },
      [pluginWithBindings(seen)],
    );
    await backend.environments.acquire(PRINCIPAL, "project-default", "main");
    const captured = seen.at(-1);
    assert.ok(captured, "localBinding was called when the environment was built");
    assert.equal(captured.DSH_PROVIDER, "from-file");
    assert.equal(captured.DSH_MODEL, "file-model");
    assert.equal(captured.GPS_MODEL_ENDPOINT, "http://file/v1");
    assert.equal(captured.GPS_MODEL_API_KEY, "file-key");
    assert.equal(backend.settingsPath, settingsPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a settings change reaches the NEXT environment, not a stale boot binding", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-composition-rebind-"));
  const settingsPath = join(dir, "settings.json");
  const writeModel = async (provider: string, model: string): Promise<void> => {
    await writeFile(
      settingsPath,
      JSON.stringify({ model: { provider, model }, plugins: {}, agent: {} }),
    );
  };
  await writeModel("first-provider", "first-model");
  const seen: NodeJS.ProcessEnv[] = [];
  try {
    const backend = await createBackend(
      {
        TRANSPORT_RUNTIME: "fake",
        RECORD_STORE: "memory",
        GPS_SETTINGS_PATH: settingsPath,
      },
      [pluginWithBindings(seen)],
    );
    await backend.environments.acquire(PRINCIPAL, "project-default", "main");
    assert.equal(seen.at(-1)?.DSH_PROVIDER, "first-provider");

    await writeModel("second-provider", "second-model");
    await backend.environments.release?.(PRINCIPAL, "project-default");
    await backend.environments.acquire(PRINCIPAL, "project-default", "main");
    assert.equal(seen.at(-1)?.DSH_PROVIDER, "second-provider");
    assert.equal(seen.at(-1)?.DSH_MODEL, "second-model");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
