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

function settingsWithMcp(server: string): string {
  return JSON.stringify({
    plugins: {},
    agent: {},
    mcp: {
      servers: [
        { id: server, scope: "global", enabled: true, transport: "stdio", command: server },
      ],
    },
  });
}

function mcpServerId(env: NodeJS.ProcessEnv | undefined): string | undefined {
  const parsed = JSON.parse(env?.GPS_MCP_SECRET_CONFIG ?? "[]") as { id?: string }[];
  return parsed[0]?.id;
}

test("the current settings reach the environment binding and model env is stripped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-composition-settings-"));
  const settingsPath = join(dir, "settings.json");
  await writeFile(settingsPath, settingsWithMcp("catalog-a"));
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
    assert.equal(mcpServerId(captured), "catalog-a");
    assert.equal(captured.DSH_PROVIDER, undefined, "model configuration is not a deployment env");
    assert.equal(captured.DSH_MODEL, undefined);
    assert.equal(backend.settingsPath, settingsPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a settings change reaches the NEXT environment, not a stale boot binding", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-composition-rebind-"));
  const settingsPath = join(dir, "settings.json");
  await writeFile(settingsPath, settingsWithMcp("catalog-a"));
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
    assert.equal(mcpServerId(seen.at(-1)), "catalog-a");

    await writeFile(settingsPath, settingsWithMcp("catalog-b"));
    await backend.environments.release?.(PRINCIPAL, "project-default");
    await backend.environments.acquire(PRINCIPAL, "project-default", "main");
    assert.equal(mcpServerId(seen.at(-1)), "catalog-b");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
