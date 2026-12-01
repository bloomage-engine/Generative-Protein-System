import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { RuntimeModelError } from "@gps/transport";
import { dshModelAdmin } from "../src/index.js";

async function withHome(body: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "gps-model-config-"));
  try {
    await body(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

function admin(home: string) {
  return dshModelAdmin({ DSH_HOME: home });
}

function settings(home: string): Promise<Record<string, unknown>> {
  return readFile(join(home, "settings.yaml"), "utf8")
    .then((text) => parse(text) as Record<string, unknown>)
    .catch(() => ({}));
}

function credentials(home: string): Promise<Record<string, unknown>> {
  return readFile(join(home, ".credentials.yaml"), "utf8")
    .then((text) => parse(text) as Record<string, unknown>)
    .catch(() => ({}));
}

test("the provider catalog is the runtime's own, with the DeepSeek official route", async () => {
  await withHome(async (home) => {
    await writeFile(
      join(home, "settings.yaml"),
      "agent-default-model:\n  provider: deepseek-official\n  model: deepseek-v4-flash\n",
    );
    const config = await admin(home).config();
    const deepseek = config.providers.find((provider) => provider.id === "deepseek-official");
    assert.equal(deepseek?.kind, "official");
    assert.ok(deepseek?.models.some((model) => model.id === "deepseek-v4-flash"));
    assert.ok(config.providers.some((provider) => provider.id === "openai"));
    assert.ok(config.providers.some((provider) => provider.id === "anthropic"));
    assert.deepEqual(config.active, {
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
    });
  });
});

test("adding a catalog provider writes settings and stores the key in dsh's credentials", async () => {
  await withHome(async (home) => {
    await writeFile(
      join(home, "settings.yaml"),
      "agent-default-model:\n  provider: deepseek-official\n  model: deepseek-v4-flash\n",
    );
    const modelAdmin = admin(home);
    const config = await modelAdmin.saveProvider({ provider: "openai", apiKey: "sk-test" });
    const openai = config.providers.find((provider) => provider.id === "openai");
    assert.equal(openai?.configured, true);
    assert.equal(openai?.apiKeyConfigured, true);

    const doc = await settings(home);
    const profile = (doc["llm-pi-ai"] as Record<string, unknown>)["providers"] as Record<
      string,
      Record<string, unknown>
    >;
    assert.equal(profile["openai"]?.["apiKeyEnv"], "OPENAI_API_KEY");
    assert.ok(!JSON.stringify(doc).includes("sk-test"), "the key is not in settings.yaml");

    const creds = await credentials(home);
    assert.equal((creds["refs"] as Record<string, string>)["OPENAI_API_KEY"], "sk-test");

    const reloaded = await modelAdmin.config();
    assert.equal(reloaded.providers.find((provider) => provider.id === "openai")?.apiKeyConfigured, true);
  });
});

test("a custom provider requires an endpoint and models", async () => {
  await withHome(async (home) => {
    const modelAdmin = admin(home);
    await assert.rejects(
      modelAdmin.saveProvider({ provider: "lab", apiKey: "k" }),
      (err: unknown) => err instanceof RuntimeModelError && /baseURL/.test(err.message),
    );
    await assert.rejects(
      modelAdmin.saveProvider({ provider: "lab", baseURL: "https://lab.example/v1", apiKey: "k" }),
      (err: unknown) => err instanceof RuntimeModelError && /at least one model/.test(err.message),
    );
    const config = await modelAdmin.saveProvider({
      provider: "lab",
      displayName: "Lab Gateway",
      baseURL: "https://lab.example/v1",
      apiKey: "k",
      api: "openai-completions",
      models: ["lab-large", "lab-fast"],
    });
    const lab = config.providers.find((provider) => provider.id === "lab");
    assert.equal(lab?.kind, "custom");
    assert.equal(lab?.name, "Lab Gateway");
    assert.deepEqual(lab?.models.map((model) => model.id), ["lab-large", "lab-fast"]);
  });
});

test("selecting a model writes agent-default-model", async () => {
  await withHome(async (home) => {
    await writeFile(
      join(home, "settings.yaml"),
      "agent-default-model:\n  provider: deepseek-official\n  model: deepseek-v4-flash\n",
    );
    const modelAdmin = admin(home);
    const config = await modelAdmin.selectModel({
      provider: "deepseek-official",
      model: "deepseek-v4-pro",
    });
    assert.deepEqual(config.active, {
      provider: "deepseek-official",
      model: "deepseek-v4-pro",
    });
    const doc = await settings(home);
    assert.deepEqual(doc["agent-default-model"], {
      provider: "deepseek-official",
      model: "deepseek-v4-pro",
    });
  });
});

test("adding into an empty providers map survives add -> remove -> add again", async () => {
  await withHome(async (home) => {
    await writeFile(join(home, "settings.yaml"), "llm-pi-ai:\n  providers: {}\n");
    const modelAdmin = admin(home);
    const first = await modelAdmin.saveProvider({ provider: "openai", apiKey: "sk-one" });
    assert.equal(first.providers.find((provider) => provider.id === "openai")?.configured, true);
    let doc = await settings(home);
    const providers = (doc["llm-pi-ai"] as Record<string, unknown>)["providers"] as Record<
      string,
      Record<string, unknown>
    >;
    assert.equal(providers["openai"]?.["apiKeyEnv"], "OPENAI_API_KEY");

    await modelAdmin.removeProvider("openai");
    doc = await settings(home);
    assert.equal(
      (doc["llm-pi-ai"] as Record<string, unknown> | undefined)?.["providers"],
      undefined,
      "the empty providers map is cleaned up",
    );

    const again = await modelAdmin.saveProvider({ provider: "openai", apiKey: "sk-two" });
    assert.equal(again.providers.find((provider) => provider.id === "openai")?.apiKeyConfigured, true);
  });
});

test("adding DeepSeek into an empty llm-deepseek section works", async () => {
  await withHome(async (home) => {
    await writeFile(join(home, "settings.yaml"), "llm-deepseek: {}\n");
    const config = await admin(home).saveProvider({
      provider: "deepseek-official",
      apiKey: "sk-deepseek",
    });
    const deepseek = config.providers.find((provider) => provider.id === "deepseek-official");
    assert.equal(deepseek?.apiKeyConfigured, true);
    const doc = await settings(home);
    assert.equal(
      (doc["llm-deepseek"] as Record<string, unknown>)["apiKeyEnv"],
      "DEEPSEEK_API_KEY",
    );
  });
});

test("removing a provider deletes its profile and managed credential", async () => {
  await withHome(async (home) => {
    const modelAdmin = admin(home);
    await modelAdmin.saveProvider({ provider: "openai", apiKey: "sk-test" });
    await modelAdmin.removeProvider("openai");
    const doc = await settings(home);
    const providers = ((doc["llm-pi-ai"] as Record<string, unknown> | undefined)?.["providers"] ??
      {}) as Record<string, unknown>;
    assert.equal(providers["openai"], undefined);
    const creds = await credentials(home);
    assert.equal((creds["refs"] as Record<string, string> | undefined)?.["OPENAI_API_KEY"], undefined);
  });
});

test("discovery answers a catalog provider without a network call", async () => {
  await withHome(async (home) => {
    const models = await admin(home).discoverModels({ provider: "openai" });
    assert.ok(models.some((model) => model.id === "gpt-4"));
  });
});

test("discovery reads an OpenAI-compatible /models listing for a custom endpoint", async () => {
  await withHome(async (home) => {
    const original = globalThis.fetch;
    let seenURL: string | undefined;
    globalThis.fetch = (async (input: string | URL | Request) => {
      seenURL = String(input);
      return new Response(JSON.stringify({ data: [{ id: "lab-large" }, { id: "lab-fast" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const models = await admin(home).discoverModels({
        baseURL: "https://lab.example/v1",
        apiKey: "k",
      });
      assert.equal(seenURL, "https://lab.example/v1/models");
      assert.deepEqual(models.map((model) => model.id), ["lab-large", "lab-fast"]);
    } finally {
      globalThis.fetch = original;
    }
  });
});
