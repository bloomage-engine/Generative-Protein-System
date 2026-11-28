import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeSettings } from "@gps/transport";
import { buildModelCatalog } from "../src/model-catalog.js";
import { applySettingsToEnv, emptySettings, mergeSettings, viewOf } from "../src/settings.js";

function base(): RuntimeSettings {
  return { model: {}, plugins: {}, agent: {} };
}

async function withHome(settings: string | undefined, body: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "gps-model-catalog-"));
  try {
    if (settings !== undefined) await writeFile(join(home, "settings.yaml"), settings);
    await body(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("the single .env model is a selectable env profile", async () => {
  await withHome(undefined, async (DSH_HOME) => {
    const env = {
      DSH_HOME,
      MODEL_PROVIDER: "ollama-local",
      MODEL_NAME: "qwen3.8:latest",
      MODEL_BASE_URL: "http://localhost:11434/v1",
      MODEL_API_KEY: "ollama",
    };
    const catalog = buildModelCatalog(base(), env);
    assert.equal(catalog.activeModelId, "env:model");
    const entry = catalog.models.find((profile) => profile.id === "env:model");
    assert.equal(entry?.source, "env");
    assert.equal(entry?.apiKeyConfigured, true);
    assert.equal(entry?.endpoint, "http://localhost:11434/v1");

    const next = applySettingsToEnv({ DSH_HOME }, base());
    assert.equal(next.GPS_REQUIRE_MODEL, "1");
    const withEnv = applySettingsToEnv(env, base());
    assert.equal(withEnv.DSH_PROVIDER, "ollama-local");
    assert.equal(withEnv.DSH_MODEL, "qwen3.8:latest");
    assert.equal(withEnv.GPS_MODEL_ENDPOINT, "http://localhost:11434/v1");
    assert.equal(withEnv.GPS_MODEL_API_KEY, "ollama");
  });
});

test("dsh agent-default-model and route models are exposed read-only", async () => {
  await withHome(
    [
      "agent-default-model:",
      "  provider: ollama-local",
      "  model: qwen3.8:latest",
      "llm-pi-ai:",
      "  providers:",
      "    ollama-local:",
      "      baseURL: http://localhost:11434/v1",
      "      apiKeyEnv: OLLAMA_LOCAL_API_KEY",
      "      models:",
      "        - id: qwen3.8:latest",
      "        - id: llama3.3:70b",
      "",
    ].join("\n"),
    async (DSH_HOME) => {
      const env = { DSH_HOME, OLLAMA_LOCAL_API_KEY: "ollama" };
      const catalog = buildModelCatalog(base(), env);
      assert.equal(catalog.activeModelId, "dsh:default");
      assert.deepEqual(
        catalog.models.map((profile) => [profile.id, profile.source]),
        [
          ["dsh:default", "dsh"],
          ["dsh:ollama-local:llama3.3:70b", "dsh"],
        ],
      );
      assert.equal(catalog.models[0]?.apiKeyConfigured, true);
    },
  );
});

test("an explicit active settings profile outranks .env", async () => {
  await withHome(undefined, async (DSH_HOME) => {
    const settings: RuntimeSettings = {
      ...base(),
      modelProfiles: [{ id: "lab", provider: "lab-route", model: "lab-model" }],
      activeModelId: "settings:lab",
    };
    const env = {
      DSH_HOME,
      MODEL_PROVIDER: "ollama-local",
      MODEL_NAME: "qwen3.8:latest",
    };
    const catalog = buildModelCatalog(settings, env);
    assert.equal(catalog.activeModelId, "settings:lab");
    assert.equal(catalog.active?.provider, "lab-route");
  });
});

test("an absent selection leaves the adapter with a clear no-model flag", async () => {
  await withHome(undefined, async (DSH_HOME) => {
    const next = applySettingsToEnv({ DSH_HOME }, base());
    assert.equal(next.GPS_REQUIRE_MODEL, "1");
    assert.equal(next.DSH_PROVIDER, undefined);
    assert.equal(next.DSH_MODEL, undefined);
  });
});

test("the settings view reports the merged catalog and redacts every key", async () => {
  await withHome(undefined, async (DSH_HOME) => {
    const settings: RuntimeSettings = {
      ...base(),
      modelProfiles: [
        { id: "lab", provider: "lab-route", model: "lab-model", endpoint: "http://lab/v1", apiKey: "secret" },
      ],
    };
    const view = viewOf(settings, "/tmp/settings.json", {
      DSH_HOME,
      MODEL_PROVIDER: "ollama-local",
      MODEL_NAME: "qwen3.8:latest",
    });
    assert.equal(view.models.length, 2);
    assert.equal(view.models.find((profile) => profile.id === "settings:lab")?.apiKeyConfigured, true);
    assert.ok(!JSON.stringify(view).includes("secret"), "the view never carries the key");
  });
});

test("model profile patches keep, delete, or replace keys by id", () => {
  const current: RuntimeSettings = {
    ...base(),
    modelProfiles: [{ id: "lab", provider: "p", model: "m", apiKey: "old" }],
  };
  const kept = mergeSettings(current, {
    modelProfiles: [{ id: "lab", provider: "p", model: "m2" }],
  });
  assert.equal(kept.modelProfiles?.[0]?.apiKey, "old");
  assert.equal(kept.modelProfiles?.[0]?.model, "m2");

  const cleared = mergeSettings(current, {
    modelProfiles: [{ id: "lab", provider: "p", model: "m", apiKey: null }],
  });
  assert.equal(cleared.modelProfiles?.[0]?.apiKey, undefined);

  const replaced = mergeSettings(current, {
    modelProfiles: [{ id: "lab", provider: "p", model: "m", apiKey: "new" }],
  });
  assert.equal(replaced.modelProfiles?.[0]?.apiKey, "new");
});
