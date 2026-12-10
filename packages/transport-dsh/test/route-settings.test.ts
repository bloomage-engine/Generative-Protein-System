import { test } from "node:test";
import assert from "node:assert/strict";
import { dshLocalBinding, parseDshBinding } from "../src/binding.js";
import { dshModelRoute } from "../src/model-config.js";

test("dshLocalBinding maps the service-owned endpoint/apiKey env names", () => {
  const binding = dshLocalBinding({
    DSH_PROVIDER: "ollama-local",
    DSH_MODEL: "qwen3.8:latest",
    GPS_MODEL_ENDPOINT: "http://10.0.0.1:11434/v1",
    GPS_MODEL_API_KEY: "secret",
    GPS_DSH_BIN: "/opt/gps/dsh-sandbox.mjs",
  });
  const parsed = parseDshBinding(binding);
  assert.equal(parsed.provider, "ollama-local");
  assert.equal(parsed.model, "qwen3.8:latest");
  assert.equal(parsed.endpoint, "http://10.0.0.1:11434/v1");
  assert.equal(parsed.apiKey, "secret");
  assert.equal(parsed.dshBin, "/opt/gps/dsh-sandbox.mjs");
});

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { applyRouteSettings } from "../src/route-settings.js";

const ROUTE_FIXTURE = `# my harness settings
llm-pi-ai:
  providers:
    ollama-local:
      api: openai-completions
      # the LAN endpoint
      baseURL: http://old:11434/v1
      models:
        - id: qwen3.8:latest
      apiKeyEnv: OLLAMA_LOCAL_API_KEY
other:
  keep: me
`;

test("applyRouteSettings updates baseURL and preserves the rest", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-route-settings-"));
  try {
    const file = join(dir, "settings.yaml");
    await writeFile(file, ROUTE_FIXTURE);
    const result = await applyRouteSettings({
      home: dir,
      provider: "ollama-local",
      model: "qwen3.8:latest",
      endpoint: "http://new:11434/v1",
      apiKey: "secret",
    });
    assert.deepEqual(result, { env: { OLLAMA_LOCAL_API_KEY: "secret" } });
    const text = await readFile(file, "utf8");
    assert.match(text, /baseURL: http:\/\/new:11434\/v1/);
    assert.match(text, /# my harness settings/, "unrelated content survives");
    assert.match(text, /# the LAN endpoint/, "the route's comment survives");
    assert.match(text, /other:\n  keep: me/);
    assert.doesNotMatch(text, /^\s*(items|range):/m, "no leaked yaml node internals");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("applyRouteSettings creates a route when the file is absent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-route-settings-new-"));
  try {
    const result = await applyRouteSettings({
      home: dir,
      provider: "acme",
      model: "m1",
      endpoint: "http://acme/v1",
      apiKey: "k",
    });
    assert.deepEqual(result, { env: { ACME_API_KEY: "k" } });
    const doc = parseYaml(await readFile(join(dir, "settings.yaml"), "utf8")) as {
      "llm-pi-ai": { providers: Record<string, { baseURL: string; apiKeyEnv: string }> };
    };
    assert.equal(doc["llm-pi-ai"].providers.acme!.baseURL, "http://acme/v1");
    assert.equal(doc["llm-pi-ai"].providers.acme!.apiKeyEnv, "ACME_API_KEY");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("applyRouteSettings is a no-op without an endpoint or key", async () => {
  assert.equal(await applyRouteSettings({ home: "/nope", provider: "p" }), null);
});

test("applyRouteSettings reuses an existing, differently-named apiKeyEnv", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-route-settings-reuse-"));
  try {
    const file = join(dir, "settings.yaml");
    await writeFile(
      file,
      `llm-pi-ai:\n  providers:\n    ollama-local:\n      api: openai-completions\n      baseURL: http://old:11434/v1\n      apiKeyEnv: CUSTOM_KEY_NAME\n`,
    );
    const result = await applyRouteSettings({
      home: dir,
      provider: "ollama-local",
      apiKey: "secret",
    });
    assert.deepEqual(result, { env: { CUSTOM_KEY_NAME: "secret" } });
    const text = await readFile(file, "utf8");
    assert.match(text, /apiKeyEnv: CUSTOM_KEY_NAME/);
    assert.doesNotMatch(text, /OLLAMA_LOCAL_API_KEY/, "the derived name must not overwrite the existing one");
    assert.doesNotMatch(text, /secret/, "the raw key never appears in the file");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an endpoint-only apply never adds an apiKeyEnv", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-route-settings-endpoint-"));
  try {
    const file = join(dir, "settings.yaml");
    await writeFile(
      file,
      `llm-pi-ai:\n  providers:\n    ollama-local:\n      api: openai-completions\n      baseURL: http://old:11434/v1\n`,
    );
    const result = await applyRouteSettings({
      home: dir,
      provider: "ollama-local",
      endpoint: "http://new:11434/v1",
    });
    assert.deepEqual(result, { env: {} });
    const doc = parseYaml(await readFile(file, "utf8")) as {
      "llm-pi-ai": { providers: Record<string, { baseURL: string; apiKeyEnv?: string }> };
    };
    assert.equal(doc["llm-pi-ai"].providers["ollama-local"]!.baseURL, "http://new:11434/v1");
    assert.equal(
      doc["llm-pi-ai"].providers["ollama-local"]!.apiKeyEnv,
      undefined,
      "no apiKeyEnv is fabricated for an endpoint-only call",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unchanged endpoint with no key writes nothing and returns null", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-route-settings-noop-"));
  try {
    const file = join(dir, "settings.yaml");
    const fixture = `llm-pi-ai:\n  providers:\n    ollama-local:\n      baseURL: http://same:11434/v1\n`;
    await writeFile(file, fixture);
    const result = await applyRouteSettings({
      home: dir,
      provider: "ollama-local",
      endpoint: "http://same:11434/v1",
    });
    assert.equal(result, null);
    assert.equal(await readFile(file, "utf8"), fixture, "the file is left untouched");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deepseek-official writes the llm-deepseek section, never a pi-ai route", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-route-settings-deepseek-"));
  try {
    const file = join(dir, "settings.yaml");
    await writeFile(file, "other:\n  keep: me\n");
    const result = await applyRouteSettings({
      home: dir,
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      endpoint: "https://api.deepseek.com",
      apiKey: "secret",
    });
    assert.deepEqual(result, { env: { DEEPSEEK_API_KEY: "secret" } });
    const doc = parseYaml(await readFile(file, "utf8")) as {
      "llm-pi-ai"?: unknown;
      "llm-deepseek"?: { baseURL?: string; apiKeyEnv?: string };
      other?: { keep?: string };
    };
    assert.equal(doc["llm-pi-ai"], undefined);
    assert.equal(doc["llm-deepseek"]?.baseURL, "https://api.deepseek.com");
    assert.equal(doc["llm-deepseek"]?.apiKeyEnv, "DEEPSEEK_API_KEY");
    assert.equal(doc.other?.keep, "me");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("dshModelRoute resolves the official default and explicit pi-ai routes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-model-route-"));
  await writeFile(
    join(dir, "settings.yaml"),
    `llm-deepseek:
  baseURL: https://official.example/v1
llm-pi-ai:
  providers:
    custom:
      baseURL: https://custom.example/v1
      api: openai-completions
      apiKeyEnv: CUSTOM_KEY
`,
  );
  await writeFile(
    join(dir, ".credentials.yaml"),
    `refs:
  DEEPSEEK_API_KEY: official-secret
  CUSTOM_KEY: custom-secret
`,
  );
  try {
    const env = { DSH_HOME: dir };
    assert.deepEqual(await dshModelRoute(env, "deepseek-official"), {
      baseURL: "https://official.example/v1",
      apiKey: "official-secret",
    });
    assert.deepEqual(await dshModelRoute(env, "custom"), {
      baseURL: "https://custom.example/v1",
      apiKey: "custom-secret",
    });
    assert.equal(await dshModelRoute(env, "unknown"), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("dshModelRoute keeps the official default URL when the section is absent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-model-route-default-"));
  await writeFile(join(dir, ".credentials.yaml"), "refs:\n  DEEPSEEK_API_KEY: dk\n");
  try {
    assert.deepEqual(await dshModelRoute({ DSH_HOME: dir }, "deepseek-official"), {
      baseURL: "https://api.deepseek.com",
      apiKey: "dk",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
