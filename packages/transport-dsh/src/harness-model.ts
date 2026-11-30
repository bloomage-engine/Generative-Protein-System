/**
 * Read the model the harness will ACTUALLY use when this deployment selects
 * none.
 *
 * The harness resolves its default in two layers, and both matter:
 *
 * 1. `<DSH_HOME>/settings.yaml`'s `agent-default-model` section — the user
 *    layer. The `agent-default-model` plugin installs a settings section and
 *    swaps its source to the stored value, so it wins over the composition.
 * 2. The composed profile tree's `agent-default-model` plugin config — the
 *    bundled default (or a profile patch's override). `dsh --dump-config`
 *    prints exactly that composition and exits.
 *
 * `--dump-config` deliberately does NOT include the settings-file layer (it
 * dumps the plugin tree, not runtime settings), so reading only one of the two
 * is wrong: reading only the dump misses a user's saved selection, and reading
 * only settings.yaml misses the bundled default (the common case — a user who
 * only supplied an API key during onboarding).
 *
 * This module never guesses a provider. A missing/unreadable harness is
 * reported as a diagnostic and the caller decides (the adapter fails with an
 * actionable message; Settings shows the reason).
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { DSH_DEFAULT_PROFILE } from "./binding.js";

export type HarnessModelOrigin = "settings" | "composed";

/** A concrete provider/model pair the harness resolves on its own. */
export interface HarnessModelSelection {
  provider: string;
  model: string;
  /** Which layer supplied the selection (diagnosis only). */
  origin: HarnessModelOrigin;
}

export interface HarnessModelProbeResult {
  selection?: HarnessModelSelection;
  /** Non-fatal problems worth surfacing (a malformed settings file, a dump failure). */
  diagnostics: string[];
}

export interface HarnessDumpInput {
  home: string;
  profile: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export interface HarnessModelProbeOptions {
  /** The harness home whose `settings.yaml` is the user layer. */
  home: string;
  /** The harness profile whose composed tree supplies the bundled default. */
  profile?: string;
  env?: NodeJS.ProcessEnv;
  /** Test seam: replace the `dsh --dump-config` subprocess. */
  runDump?: (input: HarnessDumpInput) => Promise<string>;
  /** How long a composed-dump answer stays cached (0 disables caching). */
  ttlMs?: number;
  /** Subprocess deadline. */
  timeoutMs?: number;
}

interface CachedProbe {
  at: number;
  ttlMs: number;
  result: HarnessModelProbeResult;
}

/** Same binary the SDK client launches (its own `@deepseek-ai/dsh` dependency). */
function dshExecutable(): string {
  const require = createRequire(import.meta.url);
  const clientManifest = require.resolve("@deepseek-ai/dsh-sdk-client/package.json");
  const dshManifest = createRequire(clientManifest).resolve("@deepseek-ai/dsh/package.json");
  const manifest = JSON.parse(readFileSync(dshManifest, "utf8")) as {
    bin?: string | Record<string, string>;
  };
  const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.["dsh"];
  if (!bin) throw new Error("@deepseek-ai/dsh declares no dsh executable");
  return resolve(dirname(dshManifest), bin);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function tail(text: string, max = 500): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length <= max ? compact : `${compact.slice(0, max)}…`;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** Run the same `dsh --profile <name> --dump-config` the CLI documents. */
async function runDshDump(input: HarnessDumpInput): Promise<string> {
  const executable = dshExecutable();
  return await new Promise<string>((resolvePromise, reject) => {
    const child = spawn(process.execPath, [executable, "--profile", input.profile, "--dump-config"], {
      env: { ...input.env, DSH_HOME: input.home },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (err: Error | null, value?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolvePromise(value ?? "");
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`timed out after ${input.timeoutMs}ms`));
    }, input.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => finish(err));
    child.on("close", (code) => {
      if (code === 0) finish(null, stdout);
      else finish(new Error(`exited with code ${String(code)}${stderr ? `: ${tail(stderr)}` : ""}`));
    });
  });
}

interface SettingsRead {
  selection?: HarnessModelSelection;
  diagnostics: string[];
  /** Cache-buster for the composed dump: the user layer's current identity. */
  signature: string;
}

/** The settings-file layer (wins over the composition). */
async function readSettingsLayer(home: string): Promise<SettingsRead> {
  const file = join(home, "settings.yaml");
  let signature = "missing";
  try {
    const info = await stat(file);
    signature = `${info.mtimeMs}:${info.size}`;
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") signature = "unreadable";
  }

  let text_: string;
  try {
    text_ = await readFile(file, "utf8");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") {
      return { diagnostics: [], signature };
    }
    return {
      diagnostics: [`cannot read ${file}: ${message(err)}`],
      signature,
    };
  }

  try {
    const parsed: unknown = parse(text_, { logLevel: "silent" });
    if (!record(parsed)) return { diagnostics: [], signature };
    const section = parsed["agent-default-model"];
    if (section === undefined) return { diagnostics: [], signature };
    if (!record(section)) {
      return {
        diagnostics: [`${file}: agent-default-model must be an object with provider and model`],
        signature,
      };
    }
    const provider = text(section["provider"]);
    const model = text(section["model"]);
    if (!provider || !model) {
      return {
        diagnostics: [`${file}: agent-default-model needs both provider and model`],
        signature,
      };
    }
    return {
      selection: { provider, model, origin: "settings" },
      diagnostics: [],
      signature,
    };
  } catch (err) {
    return {
      diagnostics: [`${file} is not valid YAML: ${message(err)}`],
      signature,
    };
  }
}

/** The composed-profile layer: find the final `agent-default-model` entry. */
function readComposedLayer(output: string): HarnessModelProbeResult {
  let parsed: unknown;
  try {
    // The composed tree can carry harness-specific `!!js` tags; they are not
    // errors for this read, and the warning is noise in the service log.
    parsed = parse(output, { logLevel: "silent" });
  } catch (err) {
    return { diagnostics: [`dsh --dump-config output is not valid YAML: ${message(err)}`] };
  }
  if (!Array.isArray(parsed)) {
    return { diagnostics: ["dsh --dump-config did not return a plugin list"] };
  }
  let found: { provider?: string; model?: string } | undefined;
  for (const entry of parsed) {
    if (!record(entry) || entry["id"] !== "agent-default-model") continue;
    const config = record(entry["config"]) ? entry["config"] : undefined;
    // Later layers win; keep the last entry when a patch repeats the id.
    found = {
      provider: text(config?.["provider"]),
      model: text(config?.["model"]),
    };
  }
  if (found === undefined) {
    return { diagnostics: ["dsh --dump-config reported no agent-default-model entry"] };
  }
  if (!found.provider || !found.model) {
    return {
      diagnostics: ["dsh --dump-config agent-default-model is missing provider or model"],
    };
  }
  return {
    selection: { provider: found.provider, model: found.model, origin: "composed" },
    diagnostics: [],
  };
}

const dumpCache = new Map<string, CachedProbe>();
const dumpInflight = new Map<string, Promise<HarnessModelProbeResult>>();

/**
 * Resolve the harness's effective default model.
 *
 * Order: `settings.yaml` -> composed profile tree. Both layers are consulted
 * only when needed; the subprocess result is cached briefly because the CLI
 * costs ~250 ms and Settings may be opened repeatedly.
 */
export async function readHarnessDefaultModel(
  options: HarnessModelProbeOptions,
): Promise<HarnessModelProbeResult> {
  const home = options.home;
  const profile = options.profile ?? DSH_DEFAULT_PROFILE;
  const env = options.env ?? process.env;
  const ttlMs = options.ttlMs ?? 10_000;
  const timeoutMs = options.timeoutMs ?? 10_000;

  const settings = await readSettingsLayer(home);
  if (settings.selection) {
    return { selection: settings.selection, diagnostics: settings.diagnostics };
  }

  const key = `${home}\u0000${profile}\u0000${settings.signature}`;
  const cached = dumpCache.get(key);
  if (cached !== undefined && ttlMs > 0 && Date.now() - cached.at < cached.ttlMs) {
    return {
      ...(cached.result.selection === undefined ? {} : { selection: cached.result.selection }),
      diagnostics: [...settings.diagnostics, ...cached.result.diagnostics],
    };
  }

  let pending = dumpInflight.get(key);
  if (pending === undefined) {
    const run = options.runDump ?? runDshDump;
    pending = run({ home, profile, env, timeoutMs })
      .then(readComposedLayer)
      .catch((err: unknown) => ({
        diagnostics: [`dsh --profile ${profile} --dump-config failed: ${message(err)}`],
      }));
    dumpInflight.set(key, pending);
    void pending.finally(() => dumpInflight.delete(key));
  }
  const result = await pending;
  if (ttlMs > 0) {
    // A failure is retried sooner: the harness may be installed/configured
    // while the workbench is open.
    dumpCache.set(key, {
      at: Date.now(),
      ttlMs: result.selection === undefined ? Math.min(ttlMs, 5_000) : ttlMs,
      result,
    });
  }
  return {
    ...(result.selection === undefined ? {} : { selection: result.selection }),
    diagnostics: [...settings.diagnostics, ...result.diagnostics],
  };
}

/** Drop the process-wide dump cache (tests, or after a harness reinstall). */
export function clearHarnessModelCache(): void {
  dumpCache.clear();
  dumpInflight.clear();
}
