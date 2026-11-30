import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applySettingsToEnv,
  emptySettings,
  loadSettings,
  mergeSettings,
  parseSettingsPatch,
  resolveSettingsPath,
  saveSettings,
  viewOf,
} from "../src/settings.js";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "gps-settings-"));
}

function errorOf(result: ReturnType<typeof parseSettingsPatch>): string {
  if (!("error" in result)) throw new Error("expected a settings patch error");
  return result.error;
}

test("resolveSettingsPath prefers GPS_SETTINGS_PATH, else XDG_DATA_HOME", () => {
  assert.equal(resolveSettingsPath({ GPS_SETTINGS_PATH: "/tmp/x.json" }), "/tmp/x.json");
  assert.equal(
    resolveSettingsPath({ XDG_DATA_HOME: "/data" }),
    join("/data", "gps", "settings.json"),
  );
});

test("loadSettings returns defaults for an absent or malformed file", async () => {
  const dir = await tempDir();
  try {
    assert.deepEqual(await loadSettings(join(dir, "nope.json")), emptySettings());
    const bad = join(dir, "bad.json");
    await writeFile(bad, "{ not json");
    assert.deepEqual(await loadSettings(bad), emptySettings());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("saveSettings writes a 0600 file that loadSettings round-trips", async () => {
  const dir = await tempDir();
  try {
    const path = join(dir, "nested", "settings.json");
    await saveSettings(path, {
      plugins: { inventory: { enabled: true } },
      agent: {},
    });
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const loaded = await loadSettings(path);
    assert.deepEqual(loaded.plugins, { inventory: { enabled: true } });
    assert.match(await readFile(path, "utf8"), /inventory/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("viewOf reports the runtime and the settings path", () => {
  const view = viewOf({ plugins: {}, agent: {} }, "/tmp/settings.json", {
    TRANSPORT_RUNTIME: "dsh",
  });
  assert.equal(view.runtime, "dsh");
  assert.equal(view.settingsPath, "/tmp/settings.json");
  assert.deepEqual(view.subagents, {});
});

test("applySettingsToEnv strips every project-era model override", () => {
  const env = {
    DSH_PROVIDER: "ambient",
    DSH_MODEL: "ambient-model",
    GPS_MODEL_ENDPOINT: "http://old/v1",
    GPS_MODEL_API_KEY: "old-key",
    GPS_REQUIRE_MODEL: "1",
    KEEP: "1",
  };
  const next = applySettingsToEnv(env, emptySettings());
  assert.equal(next.DSH_PROVIDER, undefined);
  assert.equal(next.DSH_MODEL, undefined);
  assert.equal(next.GPS_MODEL_ENDPOINT, undefined);
  assert.equal(next.GPS_MODEL_API_KEY, undefined);
  assert.equal(next.GPS_REQUIRE_MODEL, undefined);
  assert.equal(next.KEEP, "1");
  assert.equal(env.DSH_PROVIDER, "ambient", "the input env is not mutated");
});

test("parseSettingsPatch validates and rejects the retired model keys", () => {
  assert.equal(errorOf(parseSettingsPatch("nope")), "settings body must be a JSON object");
  assert.equal(
    errorOf(parseSettingsPatch({ model: { provider: "p" } })),
    '"model" is no longer a deployment setting; configure models through /api/models',
  );
  assert.equal(
    errorOf(parseSettingsPatch({ modelProfiles: [] })),
    '"modelProfiles" is no longer a deployment setting; configure models through /api/models',
  );
  assert.equal(
    errorOf(parseSettingsPatch({ activeModelId: "x" })),
    '"activeModelId" is no longer a deployment setting; configure models through /api/models',
  );
  assert.equal(errorOf(parseSettingsPatch({ plugins: [] })), "plugins must be an object");
  assert.equal(errorOf(parseSettingsPatch({ agent: "x" })), "agent must be an object");
  assert.deepEqual(parseSettingsPatch({ plugins: { a: 1 } }), {
    patch: { plugins: { a: 1 } },
  });
});

test("mergeSettings sets and clears subagents.visibleWindowHours", () => {
  const base = { plugins: {}, agent: {} };
  const withHour = mergeSettings(base, { subagents: { visibleWindowHours: 48 } });
  assert.equal(withHour.subagents?.visibleWindowHours, 48);
  const cleared = mergeSettings(withHour, { subagents: { visibleWindowHours: null } });
  assert.equal(cleared.subagents?.visibleWindowHours, undefined);
  // An absent subagents patch leaves the stored value alone.
  const untouched = mergeSettings(withHour, {});
  assert.equal(untouched.subagents?.visibleWindowHours, 48);
});

test("parseSettingsPatch validates subagents.visibleWindowHours", () => {
  assert.deepEqual(parseSettingsPatch({ subagents: { visibleWindowHours: 48 } }), {
    patch: { subagents: { visibleWindowHours: 48 } },
  });
  assert.deepEqual(parseSettingsPatch({ subagents: { visibleWindowHours: 1 } }), {
    patch: { subagents: { visibleWindowHours: 1 } },
  });
  assert.deepEqual(parseSettingsPatch({ subagents: { visibleWindowHours: 720 } }), {
    patch: { subagents: { visibleWindowHours: 720 } },
  });
  assert.deepEqual(parseSettingsPatch({ subagents: { visibleWindowHours: null } }), {
    patch: { subagents: { visibleWindowHours: null } },
  });
  assert.equal(
    errorOf(parseSettingsPatch({ subagents: { visibleWindowHours: 0 } })),
    "subagents.visibleWindowHours must be an integer between 1 and 720",
  );
  assert.equal(
    errorOf(parseSettingsPatch({ subagents: { visibleWindowHours: 1000 } })),
    "subagents.visibleWindowHours must be an integer between 1 and 720",
  );
  assert.equal(
    errorOf(parseSettingsPatch({ subagents: { visibleWindowHours: 1.5 } })),
    "subagents.visibleWindowHours must be an integer between 1 and 720",
  );
  assert.equal(
    errorOf(parseSettingsPatch({ subagents: { visibleWindowHours: "x" } })),
    "subagents.visibleWindowHours must be an integer between 1 and 720",
  );
  assert.equal(errorOf(parseSettingsPatch({ subagents: [] })), "subagents must be an object");
});

test("loadSettings drops invalid MCP rows and keeps valid ones", async () => {
  const dir = await tempDir();
  try {
    const path = join(dir, "settings.json");
    await writeFile(
      path,
      JSON.stringify({
        plugins: {},
        agent: {},
        mcp: {
          servers: [
            { id: "ok", scope: "global", enabled: true, transport: "stdio", command: "srv" },
            { id: "bad id", scope: "global", enabled: true, transport: "stdio", command: "srv" },
            { id: "ok", scope: "global", enabled: true, transport: "stdio", command: "dup" },
          ],
        },
      }),
    );
    const loaded = await loadSettings(path);
    assert.deepEqual(loaded.mcp?.servers.map((server) => server.id), ["ok"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("applySettingsToEnv carries the enabled MCP catalog in the secret env", () => {
  const next = applySettingsToEnv(
    { GPS_MCP_SECRET_CONFIG: "stale" },
    {
      plugins: {},
      agent: {},
      mcp: {
        servers: [
          {
            id: "a",
            scope: "global",
            enabled: true,
            transport: "stdio",
            command: "a",
            env: { TOKEN: "x" },
          },
          {
            id: "b",
            scope: "project",
            projectId: "p",
            enabled: false,
            transport: "stdio",
            command: "b",
          },
        ],
      },
    },
  );
  const parsed = JSON.parse(next.GPS_MCP_SECRET_CONFIG ?? "[]") as { id: string }[];
  assert.deepEqual(parsed.map((server) => server.id), ["a"]);
  assert.equal(
    applySettingsToEnv({ GPS_MCP_SECRET_CONFIG: "stale" }, emptySettings()).GPS_MCP_SECRET_CONFIG,
    undefined,
  );
});

test("mergeSettings preserves the MCP catalog untouched", () => {
  const mcp = {
    servers: [
      { id: "a", scope: "global" as const, enabled: true, transport: "stdio" as const, command: "a" },
    ],
  };
  const base = { ...emptySettings(), mcp };
  const merged = mergeSettings(base, { plugins: { a: 1 } });
  assert.deepEqual(merged.mcp, mcp);
});
