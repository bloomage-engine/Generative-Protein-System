/**
 * dsh's model configuration, read and written in place.
 *
 * The workbench Settings → Model editor is a UI over the harness's OWN model
 * configuration, never a second source:
 *
 * - `<DSH_HOME>/settings.yaml`
 *   - `llm-pi-ai.providers.<route>` — catalog and hand-declared pi-ai routes
 *   - `llm-deepseek` — the first-party DeepSeek route
 *   - `agent-default-model` — the model new agents use
 * - `<DSH_HOME>/.credentials.yaml` — `refs.<NAME>: <key>` (the same writable
 *   store dsh's own Models page uses)
 *
 * The shipped provider/model catalog comes from `@earendil-works/pi-ai` — the
 * exact package dsh itself derives it from — so the list cannot drift from the
 * harness release. File edits use dsh's own cross-process lock and atomic
 * replace, and preserve comments/unknown keys with a YAML document patch.
 */
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isMap, parse, parseDocument, YAMLMap } from "yaml";
import { withFileLock, writeFileAtomic } from "@deepseek-ai/dsh-atomic-write";
import { supportedProtocols } from "@deepseek-ai/dsh-llm-pi-ai";
import {
  RuntimeModelError,
  type RuntimeModelAdmin,
  RuntimeModelConfig,
  RuntimeModelDiscoveryRequest,
  RuntimeModelOption,
  RuntimeModelProvider,
  RuntimeModelSelection,
  RuntimeProviderDraft,
} from "@gps/transport";
import { DSH_DEFAULT_PROFILE } from "./binding.js";
import { readHarnessDefaultModel } from "./harness-model.js";

const PI_AI_NS = "llm-pi-ai";
const DEEPSEEK_NS = "llm-deepseek";
const DEEPSEEK_PROVIDER = "deepseek-official";
const DEEPSEEK_KEY = "DEEPSEEK_API_KEY";
const DEFAULT_MODEL_NS = "agent-default-model";
const ROUTE_GRAMMAR = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CREDENTIAL_GRAMMAR = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DISCOVERY_TIMEOUT_MS = 10_000;

interface CatalogProvider {
  id: string;
  name: string;
}

interface CatalogData {
  providers: CatalogProvider[];
  models: Map<string, RuntimeModelOption[]>;
}

let catalogPromise: Promise<CatalogData> | null = null;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function dshHome(env: Readonly<Record<string, string | undefined>>): string {
  return env["DSH_HOME"] ?? join(homedir(), ".dsh");
}

function settingsFile(env: Readonly<Record<string, string | undefined>>): string {
  return join(dshHome(env), "settings.yaml");
}

function credentialsFile(env: Readonly<Record<string, string | undefined>>): string {
  return join(dshHome(env), ".credentials.yaml");
}

/** The shipped provider/model catalog (the same one dsh's pi-ai adapter uses). */
function loadCatalog(): Promise<CatalogData> {
  catalogPromise ??= import("@earendil-works/pi-ai/providers/all").then((mod) => {
    const providers = mod.builtinProviders().map((provider) => ({
      id: provider.id,
      name: provider.name,
    }));
    const models = new Map<string, RuntimeModelOption[]>();
    for (const provider of providers) {
      const entries = mod.getBuiltinModels(
        provider.id as Parameters<typeof mod.getBuiltinModels>[0],
      );
      models.set(
        provider.id,
        entries.map((entry) => ({ id: entry.id, name: entry.name || entry.id })),
      );
    }
    return { providers, models };
  });
  return catalogPromise;
}

function modelOptions(value: unknown): RuntimeModelOption[] {
  if (!Array.isArray(value)) return [];
  const out: RuntimeModelOption[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      const id = text(entry);
      if (id) out.push({ id, name: id });
    } else if (record(entry)) {
      const id = text(entry["id"]);
      if (id) out.push({ id, name: text(entry["name"]) ?? id });
    }
  }
  return out;
}

/** A catalog route's effective models: explicit list, else the shipped catalog. */
function profileModels(
  profile: Record<string, unknown>,
  catalog: CatalogData,
  provider: string,
): RuntimeModelOption[] {
  if (Array.isArray(profile["models"])) return modelOptions(profile["models"]);
  const base = catalog.models.get(provider) ?? [];
  const overrides = record(profile["modelOverrides"]) ? profile["modelOverrides"] : undefined;
  if (overrides === undefined) return base;
  return base.map((model) => {
    const override = overrides[model.id];
    return record(override) && text(override["name"]) !== undefined
      ? { id: model.id, name: text(override["name"])! }
      : model;
  });
}

function deriveKeyRef(provider: string): string {
  const sanitized = provider
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `${sanitized || "PROVIDER"}_API_KEY`;
}

async function readYaml(file: string): Promise<{ value: Record<string, unknown>; error?: string }> {
  try {
    const parsed: unknown = parse(await readFile(file, "utf8"), { logLevel: "silent" });
    return record(parsed) ? { value: parsed } : { value: {} };
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return { value: {} };
    return { value: {}, error: `${file} is not readable YAML: ${message(err)}` };
  }
}

async function readCredentials(
  env: Readonly<Record<string, string | undefined>>,
): Promise<Map<string, string>> {
  const { value } = await readYaml(credentialsFile(env));
  const refs = record(value["refs"]) ? value["refs"] : {};
  const out = new Map<string, string>();
  for (const [name, secret] of Object.entries(refs)) {
    if (typeof secret === "string" && secret.length > 0) out.set(name, secret);
  }
  return out;
}

function credentialPresent(
  env: Readonly<Record<string, string | undefined>>,
  refs: ReadonlyMap<string, string>,
  ref: string,
): boolean {
  return refs.has(ref) || text(env[ref]) !== undefined;
}

type MutableDocument = ReturnType<typeof parseDocument>;

/** One comment-preserving, cross-process-locked YAML read-modify-write. */
async function mutateYaml(file: string, mutate: (doc: MutableDocument) => void): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await withFileLock(
    file,
    async () => {
      let existing = "";
      try {
        existing = await readFile(file, "utf8");
      } catch (err) {
        if ((err as { code?: string }).code !== "ENOENT") throw err;
      }
      const doc = parseDocument(existing, { logLevel: "silent" });
      mutate(doc);
      await writeFileAtomic(file, doc.toString(), { mode: 0o600 });
    },
    { waitMs: 5_000 },
  );
}

/**
 * Make `path` addressable as a block map.
 *
 * The YAML library cannot write a child into a plain `{}` placeholder it just
 * inserted (the failure is `Expected YAML collection at <key>`), and an empty
 * flow map inherited from `providers: {}` also renders the whole subtree in
 * flow style. Replacing an absent/null/empty node with a real block map keeps
 * both the write and the rendered file well-formed.
 */
function ensureBlockMap(doc: MutableDocument, path: readonly string[]): void {
  const node = doc.getIn(path, true);
  if (node === undefined || node === null || !isMap(node) || node.items.length === 0) {
    const map = new YAMLMap();
    map.flow = false;
    doc.setIn(path, map);
  }
}

/** Write/remove one credential ref in dsh's own writable store. */
async function setCredential(
  env: Readonly<Record<string, string | undefined>>,
  ref: string,
  value: string | null,
): Promise<void> {
  if (!CREDENTIAL_GRAMMAR.test(ref)) {
    throw new Error(`invalid credential reference "${ref}"`);
  }
  await mutateYaml(credentialsFile(env), (doc) => {
    if (doc.get("version") === undefined) doc.set("version", 1);
    if (value === null) doc.deleteIn(["refs", ref]);
    else doc.setIn(["refs", ref], value);
  });
}

function officialProvider(
  settings: Record<string, unknown>,
  catalog: CatalogData,
  refs: ReadonlyMap<string, string>,
  env: Readonly<Record<string, string | undefined>>,
): RuntimeModelProvider {
  const section = record(settings[DEEPSEEK_NS]) ? settings[DEEPSEEK_NS] : undefined;
  const ref = text(section?.["apiKeyEnv"]) ?? DEEPSEEK_KEY;
  const baseURL = text(section?.["baseURL"]);
  const hasKey = credentialPresent(env, refs, ref);
  return {
    id: DEEPSEEK_PROVIDER,
    name: "DeepSeek",
    kind: "official",
    configured: section !== undefined || hasKey,
    apiKeyConfigured: hasKey,
    auth: hasKey ? "key" : "missing",
    ...(baseURL === undefined ? {} : { baseURL }),
    models: modelOptions(section?.["models"]).length > 0
      ? modelOptions(section?.["models"])
      : (catalog.models.get("deepseek") ?? []),
  };
}

async function buildConfig(
  env: Readonly<Record<string, string | undefined>>,
): Promise<RuntimeModelConfig> {
  const catalog = await loadCatalog();
  const { value: settings, error } = await readYaml(settingsFile(env));
  const refs = await readCredentials(env);
  const piSection = record(settings[PI_AI_NS]) ? settings[PI_AI_NS] : undefined;
  const profiles = record(piSection?.["providers"]) ? (piSection!["providers"] as Record<string, unknown>) : {};

  const providers: RuntimeModelProvider[] = [
    officialProvider(settings, catalog, refs, env),
  ];
  for (const provider of catalog.providers) {
    if (provider.id === DEEPSEEK_PROVIDER) continue;
    const profile = record(profiles[provider.id])
      ? (profiles[provider.id] as Record<string, unknown>)
      : undefined;
    const ref = text(profile?.["apiKeyEnv"]);
    const baseURL = text(profile?.["baseURL"]);
    providers.push({
      id: provider.id,
      // The pi-ai catalog also ships a `deepseek` route; keep its name distinct
      // from the first-party `deepseek-official` adapter.
      name: provider.id === "deepseek" ? "DeepSeek (pi-ai)" : provider.name,
      kind: "catalog",
      configured: profile !== undefined,
      // A profile naming no ref authenticates through the provider's own path
      // (Bedrock/Vertex/native OAuth); only a named ref can be missing.
      apiKeyConfigured:
        profile !== undefined && (ref === undefined || credentialPresent(env, refs, ref)),
      auth:
        profile === undefined
          ? "missing"
          : ref === undefined
            ? "native"
            : credentialPresent(env, refs, ref)
              ? "key"
              : "missing",
      ...(baseURL === undefined ? {} : { baseURL }),
      // Only a configured route ships its model list; the add form fetches a
      // dormant provider's catalog on demand (`discoverModels`), so the initial
      // Settings payload stays small instead of carrying all ~40 catalogs.
      models: profile === undefined ? [] : profileModels(profile, catalog, provider.id),
    });
  }
  for (const [provider, raw] of Object.entries(profiles)) {
    if (!record(raw) || catalog.providers.some((entry) => entry.id === provider)) continue;
    const ref = text(raw["apiKeyEnv"]);
    const baseURL = text(raw["baseURL"]);
    const api = text(raw["api"]);
    providers.push({
      id: provider,
      name: text(raw["displayName"]) ?? provider,
      kind: "custom",
      configured: true,
      apiKeyConfigured: ref === undefined || credentialPresent(env, refs, ref),
      auth:
        ref === undefined
          ? "native"
          : credentialPresent(env, refs, ref)
            ? "key"
            : "missing",
      ...(baseURL === undefined ? {} : { baseURL }),
      ...(api === undefined ? {} : { api }),
      models: profileModels(raw, catalog, provider),
    });
  }

  const profile = text(env["DSH_PROFILE"]) ?? DSH_DEFAULT_PROFILE;
  const probe = await readHarnessDefaultModel({
    home: dshHome(env),
    profile,
    env: { ...env },
  });
  const active =
    probe.selection === undefined
      ? undefined
      : { provider: probe.selection.provider, model: probe.selection.model };
  const diagnostics = [...probe.diagnostics];
  if (error !== undefined) diagnostics.push(error);
  if (active !== undefined && !providers.some((provider) => provider.id === active.provider)) {
    diagnostics.push(`active model provider "${active.provider}" has no configuration`);
  }
  return {
    providers,
    ...(active === undefined ? {} : { active }),
    protocols: [...supportedProtocols()],
    diagnostics,
  };
}

function requireRoute(provider: string): string {
  const id = provider.trim();
  if (!ROUTE_GRAMMAR.test(id)) {
    throw new RuntimeModelError("provider must match [a-z0-9][a-z0-9-]{0,63}");
  }
  return id;
}

function requireBaseURL(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RuntimeModelError("baseURL must be an absolute http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new RuntimeModelError("baseURL must be an absolute http(s) URL");
  }
  return value.replace(/\/+$/, "");
}

/** Add or update one provider, writing dsh's settings and credential store. */
async function saveProvider(
  env: Readonly<Record<string, string | undefined>>,
  draft: RuntimeProviderDraft,
): Promise<RuntimeModelConfig> {
  const provider = requireRoute(draft.provider);
  const catalog = await loadCatalog();
  const official = provider === DEEPSEEK_PROVIDER;
  const known = catalog.providers.some((entry) => entry.id === provider);
  const { value: settings } = await readYaml(settingsFile(env));
  const piSection = record(settings[PI_AI_NS])
    ? (settings[PI_AI_NS] as Record<string, unknown>)
    : undefined;
  const piProviders = record(piSection?.["providers"])
    ? (piSection!["providers"] as Record<string, unknown>)
    : {};
  const existing = official
    ? (record(settings[DEEPSEEK_NS]) ? (settings[DEEPSEEK_NS] as Record<string, unknown>) : undefined)
    : (record(piProviders[provider]) ? (piProviders[provider] as Record<string, unknown>) : undefined);

  const models = draft.models === undefined ? undefined : draft.models === null ? null : draft.models;
  const baseURL =
    draft.baseURL === undefined
      ? undefined
      : draft.baseURL === null || draft.baseURL.trim() === ""
        ? null
        : requireBaseURL(draft.baseURL.trim());
  const api = text(draft.api);
  const displayName = text(draft.displayName);
  if (!known && api !== undefined && !supportedProtocols().includes(api)) {
    throw new RuntimeModelError(
      `unsupported protocol "${api}"; choose one of ${supportedProtocols().join(", ")}`,
    );
  }

  if (!official && !known) {
    const effectiveBase = baseURL === null ? undefined : (baseURL ?? text(existing?.["baseURL"]));
    const effectiveModels = models === null ? [] : (models ?? modelOptions(existing?.["models"]));
    if (effectiveBase === undefined) {
      throw new RuntimeModelError("a custom provider needs a baseURL");
    }
    if (effectiveModels.length === 0) {
      throw new RuntimeModelError("a custom provider needs at least one model");
    }
  }

  const existingRef = text(existing?.["apiKeyEnv"]);
  const keyRef = existingRef ?? (official ? DEEPSEEK_KEY : deriveKeyRef(provider));
  if (draft.apiKey !== undefined) {
    if (draft.apiKey === null) {
      await setCredential(env, keyRef, null);
    } else if (draft.apiKey !== "") {
      await setCredential(env, keyRef, draft.apiKey);
    }
  }

  await mutateYaml(settingsFile(env), (doc) => {
    if (official) ensureBlockMap(doc, [DEEPSEEK_NS]);
    else ensureBlockMap(doc, [PI_AI_NS, "providers"]);
    const root = official ? [DEEPSEEK_NS] : [PI_AI_NS, "providers", provider];
    if (doc.getIn(root) === undefined) doc.setIn(root, doc.createNode({}));
    if (official) {
      if (draft.apiKey !== undefined) {
        if (draft.apiKey === null) doc.deleteIn([...root, "apiKeyEnv"]);
        else if (draft.apiKey !== "") doc.setIn([...root, "apiKeyEnv"], keyRef);
      }
      if (baseURL === null) doc.deleteIn([...root, "baseURL"]);
      else if (baseURL !== undefined) doc.setIn([...root, "baseURL"], baseURL);
      return;
    }
    if (displayName !== undefined) doc.setIn([...root, "displayName"], displayName);
    else if (!known && text(existing?.["displayName"]) === undefined) {
      doc.setIn([...root, "displayName"], provider);
    }
    if (draft.apiKey !== undefined) {
      if (draft.apiKey === null) doc.deleteIn([...root, "apiKeyEnv"]);
      else if (draft.apiKey !== "") doc.setIn([...root, "apiKeyEnv"], keyRef);
    }
    if (baseURL === null) doc.deleteIn([...root, "baseURL"]);
    else if (baseURL !== undefined) doc.setIn([...root, "baseURL"], baseURL);
    if (!known) {
      doc.setIn([...root, "api"], api ?? text(existing?.["api"]) ?? "openai-completions");
      if (Array.isArray(models) && models.length > 0) {
        doc.setIn([...root, "models"], models.map((id) => ({ id })));
      } else if (models === null) {
        doc.deleteIn([...root, "models"]);
      }
    } else if (models === null) {
      doc.deleteIn([...root, "models"]);
    } else if (Array.isArray(models) && models.length > 0) {
      doc.setIn([...root, "models"], models.map((id) => ({ id })));
    }
  });
  return buildConfig(env);
}

/** Remove one provider and its page-managed credential. */
async function removeProvider(
  env: Readonly<Record<string, string | undefined>>,
  providerId: string,
): Promise<RuntimeModelConfig> {
  const provider = requireRoute(providerId);
  const { value: settings } = await readYaml(settingsFile(env));
  const official = provider === DEEPSEEK_PROVIDER;
  const profile = official
    ? (record(settings[DEEPSEEK_NS]) ? (settings[DEEPSEEK_NS] as Record<string, unknown>) : undefined)
    : (() => {
        const pi = record(settings[PI_AI_NS]) ? (settings[PI_AI_NS] as Record<string, unknown>) : undefined;
        const providers = record(pi?.["providers"]) ? (pi!["providers"] as Record<string, unknown>) : undefined;
        return record(providers?.[provider]) ? (providers![provider] as Record<string, unknown>) : undefined;
      })();
  const ref = text(profile?.["apiKeyEnv"]) ?? (official ? DEEPSEEK_KEY : undefined);
  await mutateYaml(settingsFile(env), (doc) => {
    if (official) {
      doc.delete(DEEPSEEK_NS);
      return;
    }
    doc.deleteIn([PI_AI_NS, "providers", provider]);
    // Never leave `providers: {}` behind: an empty flow map is the shape that
    // used to make the next add fail (and it carries no information).
    const remaining = doc.getIn([PI_AI_NS, "providers"], true);
    if (isMap(remaining) && remaining.items.length === 0) {
      doc.deleteIn([PI_AI_NS, "providers"]);
      const pi = doc.getIn([PI_AI_NS], true);
      if (isMap(pi) && pi.items.length === 0) doc.delete(PI_AI_NS);
    }
  });
  // Only a page-derived ref is ours to remove; a shared/custom ref may still
  // serve another profile.
  if (ref !== undefined && (official || ref === deriveKeyRef(provider))) {
    const { value: settingsNow } = await readYaml(settingsFile(env));
    const piNow = record(settingsNow[PI_AI_NS])
      ? (settingsNow[PI_AI_NS] as Record<string, unknown>)
      : undefined;
    const providersNow = record(piNow?.["providers"])
      ? (piNow!["providers"] as Record<string, unknown>)
      : {};
    const shared = Object.values(providersNow).some(
      (entry) => record(entry) && text(entry["apiKeyEnv"]) === ref,
    );
    if (!shared) await setCredential(env, ref, null);
  }
  return buildConfig(env);
}

async function selectModel(
  env: Readonly<Record<string, string | undefined>>,
  selection: RuntimeModelSelection,
): Promise<RuntimeModelConfig> {
  const provider = requireRoute(selection.provider);
  const model = selection.model.trim();
  if (model === "") throw new RuntimeModelError("model is required");
  await mutateYaml(settingsFile(env), (doc) => {
    doc.setIn([DEFAULT_MODEL_NS], { provider, model });
  });
  return buildConfig(env);
}

function listingUrl(baseURL: string): string {
  const base = baseURL.replace(/\/+$/, "");
  return base.endsWith("/models") ? base : `${base}/models`;
}

async function discoverModels(
  env: Readonly<Record<string, string | undefined>>,
  request: RuntimeModelDiscoveryRequest,
): Promise<RuntimeModelOption[]> {
  const catalog = await loadCatalog();
  const provider = text(request.provider);
  if (provider === DEEPSEEK_PROVIDER) return catalog.models.get("deepseek") ?? [];
  if (provider !== undefined && catalog.models.has(provider)) {
    return catalog.models.get(provider) ?? [];
  }
  let baseURL = text(request.baseURL);
  let apiKey = text(request.apiKey);
  if (provider !== undefined) {
    // Editing an existing route: fall back to its stored endpoint and
    // credential (the form's key field is blank unless the user replaces it).
    const { value: settings } = await readYaml(settingsFile(env));
    const pi = record(settings[PI_AI_NS]) ? (settings[PI_AI_NS] as Record<string, unknown>) : undefined;
    const providers = record(pi?.["providers"])
      ? (pi!["providers"] as Record<string, unknown>)
      : {};
    const profile = record(providers[provider])
      ? (providers[provider] as Record<string, unknown>)
      : undefined;
    baseURL ??= text(profile?.["baseURL"]);
    if (apiKey === undefined) {
      const ref = text(profile?.["apiKeyEnv"]);
      if (ref !== undefined) {
        const refs = await readCredentials(env);
        apiKey = refs.get(ref) ?? text(env[ref]);
      }
    }
  }
  if (baseURL === undefined) {
    throw new RuntimeModelError("a custom provider needs a baseURL before its models can be discovered");
  }
  const headers: Record<string, string> = { accept: "application/json" };
  if (apiKey !== undefined) headers["authorization"] = `Bearer ${apiKey}`;
  const response = await fetch(listingUrl(requireBaseURL(baseURL)), {
    headers,
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).trim().slice(0, 200);
    throw new RuntimeModelError(
      `model discovery failed: HTTP ${response.status}${detail === "" ? "" : `: ${detail}`}`,
    );
  }
  const body: unknown = await response.json();
  const entries = Array.isArray(body)
    ? body
    : record(body) && Array.isArray(body["data"])
      ? body["data"]
      : record(body) && Array.isArray(body["models"])
        ? body["models"]
        : [];
  return modelOptions(entries);
}

/** Build the deployment-bound model admin the service exposes. */
export function dshModelAdmin(
  env: Readonly<Record<string, string | undefined>>,
): RuntimeModelAdmin {
  return {
    config: () => buildConfig(env),
    saveProvider: (draft) => saveProvider(env, draft),
    removeProvider: (provider) => removeProvider(env, provider),
    selectModel: (selection) => selectModel(env, selection),
    discoverModels: (request) => discoverModels(env, request),
  };
}
