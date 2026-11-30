import { test } from "node:test";
import assert from "node:assert/strict";
import type { RuntimeSettings } from "@gps/transport";
import { buildModelCatalog, explicitModelSelection } from "../src/model-catalog.js";
import {
  applySettingsToEnv,
  emptySettings,
  launchFingerprint,
  mergeSettings,
  viewOf,
} from "../src/settings.js";

function base(): RuntimeSettings {
  return { model: {}, plugins: {}, agent: {} };
}

test("the single .env model is a selectable env profile", () => {
  const env = {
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

  const withEnv = applySettingsToEnv(env, base());
  assert.equal(withEnv.DSH_PROVIDER, "ollama-local");
  assert.equal(withEnv.DSH_MODEL, "qwen3.8:latest");
  assert.equal(withEnv.GPS_MODEL_ENDPOINT, "http://localhost:11434/v1");
  assert.equal(withEnv.GPS_MODEL_API_KEY, "ollama");
  assert.equal(withEnv.GPS_REQUIRE_MODEL, undefined, "no stale no-model flag");
});

test("the runtime's own default is ONE read-only row (no route enumeration)", () => {
  const catalog = buildModelCatalog(base(), {}, {
    provider: "deepseek-official",
    model: "deepseek-v4-flash",
  });
  assert.equal(catalog.activeModelId, "dsh:default");
  assert.deepEqual(
    catalog.models.map((profile) => [profile.id, profile.source, profile.provider, profile.model]),
    [["dsh:default", "dsh", "deepseek-official", "deepseek-v4-flash"]],
  );
  assert.equal(
    catalog.models[0]?.apiKeyConfigured,
    undefined,
    "the runtime owns its credential; the workbench does not claim a key state",
  );
});

test("runtime model diagnostics ride the catalog", () => {
  const catalog = buildModelCatalog(base(), {}, {
    diagnostics: ["dsh --dump-config failed: spawn ENOENT"],
  });
  assert.equal(catalog.models.length, 0);
  assert.match(catalog.diagnostics[0] ?? "", /spawn ENOENT/);
});

test("an ambient DSH pair is a dsh row and outranks the runtime default", () => {
  const env = { DSH_PROVIDER: "ambient-route", DSH_MODEL: "ambient-model" };
  const catalog = buildModelCatalog(base(), env, {
    provider: "deepseek-official",
    model: "deepseek-v4-flash",
  });
  assert.deepEqual(
    catalog.models.map((profile) => profile.id),
    ["dsh:env", "dsh:default"],
  );
  assert.equal(catalog.activeModelId, "dsh:env");
});

test("an explicit active settings profile outranks .env", () => {
  const settings: RuntimeSettings = {
    ...base(),
    modelProfiles: [{ id: "lab", provider: "lab-route", model: "lab-model" }],
    activeModelId: "settings:lab",
  };
  const env = {
    MODEL_PROVIDER: "ollama-local",
    MODEL_NAME: "qwen3.8:latest",
  };
  const catalog = buildModelCatalog(settings, env);
  assert.equal(catalog.activeModelId, "settings:lab");
  assert.equal(catalog.active?.provider, "lab-route");
  assert.deepEqual(explicitModelSelection(settings, env)?.profile.provider, "lab-route");
});

test("no explicit selection leaves the runtime to decide (no require flag)", () => {
  const next = applySettingsToEnv({}, base());
  assert.equal(next.GPS_REQUIRE_MODEL, undefined);
  assert.equal(next.DSH_PROVIDER, undefined);
  assert.equal(next.DSH_MODEL, undefined);
});

test("choosing the runtime default clears an ambient pair", () => {
  const env = { DSH_PROVIDER: "ambient", DSH_MODEL: "ambient-model" };
  const next = applySettingsToEnv(env, { ...base(), activeModelId: "dsh:default" });
  assert.equal(next.DSH_PROVIDER, undefined);
  assert.equal(next.DSH_MODEL, undefined);
  assert.equal(env.DSH_PROVIDER, "ambient", "the input env is not mutated");
});

test("the launch fingerprint follows the effective selection only", () => {
  const env = { MODEL_PROVIDER: "ollama-local", MODEL_NAME: "qwen3.8:latest" };
  const before = launchFingerprint(base(), env);
  const unselectedProfile = mergeSettings(base(), {
    modelProfiles: [{ id: "lab", provider: "p", model: "m" }],
  });
  assert.equal(
    launchFingerprint(unselectedProfile, env),
    before,
    "adding an unselected profile does not restart a child",
  );
  const selected = { ...unselectedProfile, activeModelId: "settings:lab" };
  assert.notEqual(launchFingerprint(selected, env), before);
});

test("the settings view reports the merged catalog and redacts every key", () => {
  const settings: RuntimeSettings = {
    ...base(),
    modelProfiles: [
      { id: "lab", provider: "lab-route", model: "lab-model", endpoint: "http://lab/v1", apiKey: "secret" },
    ],
  };
  const view = viewOf(settings, "/tmp/settings.json", {
    MODEL_PROVIDER: "ollama-local",
    MODEL_NAME: "qwen3.8:latest",
  });
  assert.equal(view.models.length, 2);
  assert.equal(view.models.find((profile) => profile.id === "settings:lab")?.apiKeyConfigured, true);
  assert.ok(!JSON.stringify(view).includes("secret"), "the view never carries the key");
});

test("the settings view shows runtime diagnostics without failing the read", () => {
  const view = viewOf(base(), "/tmp/settings.json", {}, {
    diagnostics: ["dsh settings.yaml is not valid YAML: bad"],
  });
  assert.deepEqual(view.modelDiagnostics, ["dsh settings.yaml is not valid YAML: bad"]);
  assert.equal(view.models.length, 0);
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
