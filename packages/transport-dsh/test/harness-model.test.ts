import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearHarnessModelCache,
  readHarnessDefaultModel,
  type HarnessDumpInput,
} from "../src/index.js";

async function withHome(body: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "gps-harness-model-"));
  clearHarnessModelCache();
  try {
    await body(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const DUMP = [
  "- id: timer",
  "  name: '@deepseek-ai/cordis-plugin-timer'",
  "- id: agent-default-model",
  "  name: '@deepseek-ai/dsh-agent-default-model'",
  "  config:",
  "    provider: deepseek-official",
  "    model: deepseek-v4-flash",
  "",
].join("\n");

function dump(input: HarnessDumpInput, output = DUMP): { calls: HarnessDumpInput[]; run: () => Promise<string> } {
  const calls: HarnessDumpInput[] = [];
  return {
    calls,
    run: async () => {
      calls.push(input);
      return output;
    },
  };
}

test("the settings-file layer wins without running the dump", async () => {
  await withHome(async (home) => {
    await writeFile(
      join(home, "settings.yaml"),
      "agent-default-model:\n  provider: ollama-local\n  model: qwen3.8:latest\n",
    );
    const fake = dump({ home, profile: "sdk", env: {}, timeoutMs: 10 });
    const result = await readHarnessDefaultModel({
      home,
      runDump: fake.run,
      ttlMs: 0,
    });
    assert.deepEqual(result.selection, {
      provider: "ollama-local",
      model: "qwen3.8:latest",
      origin: "settings",
    });
    assert.deepEqual(result.diagnostics, []);
    assert.equal(fake.calls.length, 0, "the composed dump is not needed");
  });
});

test("the composed profile default is used when settings.yaml has no model", async () => {
  await withHome(async (home) => {
    const fake = dump({ home, profile: "sdk", env: {}, timeoutMs: 10 });
    const result = await readHarnessDefaultModel({
      home,
      profile: "sdk",
      runDump: fake.run,
      ttlMs: 0,
    });
    assert.deepEqual(result.selection, {
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      origin: "composed",
    });
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]?.profile, "sdk");
  });
});

test("a profile patch override is read from the last agent-default-model entry", async () => {
  await withHome(async (home) => {
    const patched = [
      "- id: agent-default-model",
      "  config:",
      "    provider: deepseek-official",
      "    model: deepseek-v4-flash",
      "# == patched by @deepseek-ai/dsh-sdk-app",
      "- id: agent-default-model",
      "  config:",
      "    provider: lab-route",
      "    model: lab-model",
      "",
    ].join("\n");
    const fake = dump({ home, profile: "sdk", env: {}, timeoutMs: 10 }, patched);
    const result = await readHarnessDefaultModel({ home, runDump: fake.run, ttlMs: 0 });
    assert.deepEqual(result.selection, {
      provider: "lab-route",
      model: "lab-model",
      origin: "composed",
    });
  });
});

test("a dump failure is a diagnostic, never a provider guess", async () => {
  await withHome(async (home) => {
    const result = await readHarnessDefaultModel({
      home,
      runDump: async () => {
        throw new Error("spawn dsh ENOENT");
      },
      ttlMs: 0,
    });
    assert.equal(result.selection, undefined);
    assert.match(result.diagnostics[0] ?? "", /spawn dsh ENOENT/);
  });
});

test("a dump without the entry is a diagnostic", async () => {
  await withHome(async (home) => {
    const result = await readHarnessDefaultModel({
      home,
      runDump: async () => "- id: timer\n  name: timer\n",
      ttlMs: 0,
    });
    assert.equal(result.selection, undefined);
    assert.match(result.diagnostics[0] ?? "", /reported no agent-default-model/);
  });
});

test("a malformed settings file is reported but the composed default still resolves", async () => {
  await withHome(async (home) => {
    await writeFile(join(home, "settings.yaml"), "agent-default-model: *missing-anchor\n");
    const fake = dump({ home, profile: "sdk", env: {}, timeoutMs: 10 });
    const result = await readHarnessDefaultModel({ home, runDump: fake.run, ttlMs: 0 });
    assert.equal(result.selection?.origin, "composed");
    assert.ok(result.diagnostics.some((line) => /not valid YAML/.test(line)));
  });
});

test("the composed dump is cached until its TTL expires", async () => {
  await withHome(async (home) => {
    const fake = dump({ home, profile: "sdk", env: {}, timeoutMs: 10 });
    const first = await readHarnessDefaultModel({ home, runDump: fake.run, ttlMs: 60_000 });
    const second = await readHarnessDefaultModel({ home, runDump: fake.run, ttlMs: 60_000 });
    assert.deepEqual(first.selection, second.selection);
    assert.equal(fake.calls.length, 1, "one subprocess for both reads");
  });
});
