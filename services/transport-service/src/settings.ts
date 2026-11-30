/**
 * The deployment settings file: where the workbench's Model / Plugins / Agent
 * dialog persists. Deployment configuration, NOT record rows — the record stays
 * authoritative for Project/Session identity (docs/adr/0002, 0007).
 *
 * The key is stored plaintext (a single-user local install has no secret
 * store) but is write-only over HTTP and never logged.
 */
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  HpcEndpointSettings,
  HpcSettings,
  HpcSettingsPatch,
  ModelProfile,
  ModelProfilePatch,
  ModelSettings,
  RuntimeDefaultModel,
  RuntimeSettings,
  RuntimeSettingsPatch,
  RuntimeSettingsView,
  SubagentSettings,
  SubagentSettingsPatch,
  ThreadSettings,
  ThreadSettingsPatch,
} from "@gps/transport";
import { isSafeRemotePath, isValidEndpointId } from "@gps/hpc";
import { buildModelCatalog, explicitModelSelection } from "./model-catalog.js";
import { parseMcpSettings } from "./mcp/codec.js";

export function resolveSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.GPS_SETTINGS_PATH) return env.GPS_SETTINGS_PATH;
  const base = env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
  return join(base, "gps", "settings.json");
}

export function emptySettings(): RuntimeSettings {
  return {
    model: {},
    modelProfiles: [],
    plugins: {},
    agent: {},
    subagents: {},
    thread: {},
    hpc: { endpoints: [] },
    mcp: { servers: [] },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const MODEL_PROFILE_ID = /^[A-Za-z0-9_-]{1,32}$/;

/** Validate a model-profile list persisted in the settings file or sent by PUT. */
function parseModelProfiles(value: unknown): { profiles: ModelProfile[]; errors: string[] } {
  if (value === undefined) return { profiles: [], errors: [] };
  if (!Array.isArray(value)) return { profiles: [], errors: ["modelProfiles must be an array"] };
  const profiles: ModelProfile[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const raw = value[index];
    const label = `modelProfiles[${index}]`;
    if (!isPlainObject(raw)) {
      errors.push(`${label} must be an object`);
      continue;
    }
    const id = typeof raw.id === "string" ? raw.id : "";
    const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
    const model = typeof raw.model === "string" ? raw.model.trim() : "";
    if (!MODEL_PROFILE_ID.test(id)) {
      errors.push(`${label}.id must match [A-Za-z0-9_-]{1,32}`);
      continue;
    }
    if (seen.has(id)) {
      errors.push(`${label}.id duplicates "${id}"`);
      continue;
    }
    if (!provider) {
      errors.push(`${label}.provider is required`);
      continue;
    }
    if (!model) {
      errors.push(`${label}.model is required`);
      continue;
    }
    const endpoint = typeof raw.endpoint === "string" && raw.endpoint !== "" ? raw.endpoint : undefined;
    if (endpoint !== undefined && !/^https?:\/\//.test(endpoint)) {
      errors.push(`${label}.endpoint must be an http(s) URL`);
      continue;
    }
    const apiKey = typeof raw.apiKey === "string" ? raw.apiKey : undefined;
    seen.add(id);
    profiles.push({
      id,
      provider,
      model,
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(apiKey === undefined ? {} : { apiKey }),
    });
  }
  return { profiles, errors };
}

/** A plain hostname / IPv4 / IPv6-literal / ssh-config alias — first char alnum. */
const HOST_GRAMMAR = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,252}$/;
const USER_GRAMMAR = /^[A-Za-z0-9._-]{1,63}$/;

/**
 * Validate one endpoint definition into a clean `HpcEndpointSettings` (the
 * single source for both the `PUT` path and a hand-edited settings file). An
 * endpoint the service could not SSH with is refused at the door: a typo in
 * `host`/`id`/`kind` is a config bug, and a broken row must not poison the
 * whole list.
 */
export function validateHpcEndpoint(raw: unknown, index: number): { endpoint: HpcEndpointSettings } | { error: string } {
  const label = `hpc.endpoints[${index}]`;
  if (!isPlainObject(raw)) return { error: `${label} must be an object` };
  const text = (key: string): string | undefined => {
    const value = raw[key];
    return typeof value === "string" && value !== "" ? value : undefined;
  };
  const id = text("id") ?? "";
  if (!isValidEndpointId(id)) return { error: `${label}.id must match [a-z0-9][a-z0-9-]{0,63}` };
  const name = text("name");
  if (!name) return { error: `${label}.name is required` };
  const kind = text("kind");
  if (kind !== "slurm" && kind !== "linux") return { error: `${label}.kind must be "slurm" or "linux"` };
  // host/user/keyPath reach the ssh argv positionally, so the one thing they
  // must NEVER be is an option: a leading `-` would let a settings value drive
  // ssh's own parser (`-oProxyCommand=…` executes on the SERVICE host). The
  // grammars below forbid that by construction (first char alnum, no shell).
  const host = text("host");
  if (!host || !HOST_GRAMMAR.test(host)) {
    return { error: `${label}.host must be a plain hostname/IP/ssh-config alias (no spaces, not starting with '-')` };
  }
  const user = text("user");
  if (user !== undefined && !USER_GRAMMAR.test(user)) {
    return { error: `${label}.user must be a plain username` };
  }
  const keyPath = text("keyPath");
  if (keyPath !== undefined && !isSafeRemotePath(keyPath)) {
    return { error: `${label}.keyPath must be a safe path (no spaces, no '..', not starting with '-')` };
  }
  const port = raw.port;
  if (port !== undefined && (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)) {
    return { error: `${label}.port must be an integer between 1 and 65535` };
  }
  const maxConcurrentJobs = raw.maxConcurrentJobs;
  if (
    maxConcurrentJobs !== undefined &&
    (typeof maxConcurrentJobs !== "number" || !Number.isInteger(maxConcurrentJobs) || maxConcurrentJobs < 0)
  ) {
    return { error: `${label}.maxConcurrentJobs must be a non-negative integer` };
  }
  const endpoint: HpcEndpointSettings = {
    id,
    name,
    kind,
    host,
    ...(text("user") ? { user: text("user") } : {}),
    ...(typeof port === "number" ? { port } : {}),
    ...(text("keyPath") ? { keyPath: text("keyPath") } : {}),
    ...(text("defaultPartition") ? { defaultPartition: text("defaultPartition") } : {}),
    ...(text("defaultTime") ? { defaultTime: text("defaultTime") } : {}),
    ...(typeof maxConcurrentJobs === "number" ? { maxConcurrentJobs } : {}),
  };
  return { endpoint };
}

/** Validate and sanitize a whole endpoint list (duplicate ids refused). */
export function validateHpcEndpoints(value: unknown): { endpoints: HpcEndpointSettings[] } | { error: string } {
  if (!Array.isArray(value)) return { error: "hpc.endpoints must be an array" };
  const endpoints: HpcEndpointSettings[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const parsed = validateHpcEndpoint(value[index], index);
    if ("error" in parsed) return parsed;
    if (seen.has(parsed.endpoint.id)) return { error: `duplicate endpoint id: ${parsed.endpoint.id}` };
    seen.add(parsed.endpoint.id);
    endpoints.push(parsed.endpoint);
  }
  return { endpoints };
}

export async function loadSettings(path: string): Promise<RuntimeSettings> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (!isPlainObject(parsed)) throw new Error("settings must be a JSON object");
    // A hand-edited endpoint that cannot work is dropped WITH A WARNING rather
    // than poisoning the file — the same honesty as the rest of the loader.
    let hpc: HpcSettings = { endpoints: [] };
    const hpcRaw = isPlainObject(parsed.hpc) ? parsed.hpc.endpoints : undefined;
    if (Array.isArray(hpcRaw)) {
      const validated = validateHpcEndpoints(hpcRaw);
      if ("error" in validated) {
        console.warn(`[transport-service] ignoring invalid hpc.endpoints in ${path}: ${validated.error}`);
      } else {
        hpc = { endpoints: validated.endpoints };
      }
    }
    const mcp = parseMcpSettings(parsed.mcp);
    for (const error of mcp.errors) {
      console.warn(`[transport-service] ignoring invalid MCP server in ${path}: ${error}`);
    }
    const modelProfiles = parseModelProfiles(parsed.modelProfiles);
    for (const error of modelProfiles.errors) {
      console.warn(`[transport-service] ignoring invalid model profile in ${path}: ${error}`);
    }
    const activeModelId = typeof parsed.activeModelId === "string" && parsed.activeModelId !== ""
      ? parsed.activeModelId
      : undefined;
    return {
      model: isPlainObject(parsed.model) ? (parsed.model as ModelSettings) : {},
      modelProfiles: modelProfiles.profiles,
      ...(activeModelId === undefined ? {} : { activeModelId }),
      plugins: isPlainObject(parsed.plugins) ? parsed.plugins : {},
      agent: isPlainObject(parsed.agent) ? parsed.agent : {},
      subagents: isPlainObject(parsed.subagents) ? (parsed.subagents as SubagentSettings) : {},
      thread: isPlainObject(parsed.thread) ? (parsed.thread as ThreadSettings) : {},
      hpc,
      mcp: mcp.settings,
    };
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") {
      console.warn(`[transport-service] settings unreadable at ${path}`, err);
    }
    return emptySettings();
  }
}

export async function saveSettings(path: string, settings: RuntimeSettings): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  // A unique temp name keeps two writers from racing on one scratch file; the
  // rename is atomic either way, but a shared `${path}.tmp` could be clobbered
  // mid-write. `chmod` is explicit so an existing file's mode can never leak in.
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

export function mergeSettings(current: RuntimeSettings, patch: RuntimeSettingsPatch): RuntimeSettings {
  let model: ModelSettings = { ...current.model };
  if (patch.model) {
    // An empty-string provider/model/endpoint is a CLEAR: `applySettingsToEnv`
    // uses truthiness, so persisting "" would invisibly lose to the ambient env
    // (making `settings > env` inconsistent). `apiKey: ""` stays a value (only
    // `null` clears) because the dialog uses it as a real, distinct input.
    for (const key of ["provider", "model", "endpoint"] as const) {
      const value = patch.model[key];
      if (value === undefined) continue;
      if (value === "") delete model[key];
      else model[key] = value;
    }
    if ("apiKey" in patch.model) {
      if (patch.model.apiKey === null) delete model.apiKey;
      else if (patch.model.apiKey !== undefined) model.apiKey = patch.model.apiKey;
    }
  }
  // Settings-owned model profiles are a list replace. Secret maps follow the
  // write-only rule per profile id: absent keeps, null deletes, string replaces.
  let modelProfiles: ModelProfile[] = [...(current.modelProfiles ?? [])];
  if (patch.modelProfiles !== undefined) {
    if (patch.modelProfiles === null) {
      modelProfiles = [];
    } else {
      const previous = new Map((current.modelProfiles ?? []).map((profile) => [profile.id, profile]));
      modelProfiles = patch.modelProfiles.map((profile: ModelProfilePatch) => {
        const existing = previous.get(profile.id);
        const apiKey =
          profile.apiKey === null
            ? undefined
            : profile.apiKey !== undefined
              ? profile.apiKey
              : existing?.apiKey ??
                (profile.id === "legacy" ? current.model.apiKey : undefined);
        return {
          id: profile.id,
          provider: profile.provider,
          model: profile.model,
          ...(profile.endpoint === undefined ? {} : { endpoint: profile.endpoint }),
          ...(apiKey === undefined ? {} : { apiKey }),
        };
      });
    }
    // The profile list is now authoritative; retire the legacy single-model
    // section so a removed legacy row cannot reappear from the old field.
    model = {};
  }
  const activeModelId =
    patch.activeModelId === null
      ? undefined
      : patch.activeModelId !== undefined
        ? patch.activeModelId
        : current.activeModelId;
  const subagents: SubagentSettings = { ...(current.subagents ?? {}) };
  if (patch.subagents !== undefined && "visibleWindowHours" in patch.subagents) {
    const value = patch.subagents.visibleWindowHours;
    if (value === null) delete subagents.visibleWindowHours;
    else if (value !== undefined) subagents.visibleWindowHours = value;
  }
  const thread: ThreadSettings = { ...(current.thread ?? {}) };
  if (patch.thread !== undefined && "visibleMessageCount" in patch.thread) {
    const value = patch.thread.visibleMessageCount;
    if (value === null) delete thread.visibleMessageCount;
    else if (value !== undefined) thread.visibleMessageCount = value;
  }
  // The hpc section is a list replace (the whole endpoint inventory), with
  // `null` clearing every endpoint.
  const hpc: HpcSettings = { endpoints: [...(current.hpc?.endpoints ?? [])] };
  if (patch.hpc !== undefined && "endpoints" in patch.hpc) {
    const value = patch.hpc.endpoints;
    if (value === null) hpc.endpoints = [];
    else if (value !== undefined) hpc.endpoints = [...value];
  }
  return {
    model,
    modelProfiles,
    ...(activeModelId === undefined ? {} : { activeModelId }),
    plugins: patch.plugins ? { ...current.plugins, ...patch.plugins } : current.plugins,
    agent: patch.agent ? { ...current.agent, ...patch.agent } : current.agent,
    subagents,
    thread,
    hpc,
    mcp: current.mcp ?? { servers: [] },
  };
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * The launch-effect fingerprint a settings PUT compares. It mirrors what
 * `applySettingsToEnv` puts into the runtime binding, so an edit that cannot
 * affect the launch (adding an unselected profile, a UI-only setting) does not
 * release environments.
 */
export function launchFingerprint(
  settings: RuntimeSettings,
  env: NodeJS.ProcessEnv,
): string {
  const explicit = explicitModelSelection(settings, env);
  if (explicit !== undefined) {
    return JSON.stringify({
      mode: explicit.source,
      provider: explicit.profile.provider,
      model: explicit.profile.model,
      endpoint: explicit.profile.endpoint,
      apiKey: explicit.profile.apiKey,
    });
  }
  if (settings.activeModelId?.startsWith("dsh:default")) {
    return JSON.stringify({ mode: "dsh-default" });
  }
  // Ambient launch env is the effective selection when nothing explicit wins.
  return JSON.stringify({
    mode: "ambient",
    provider: text(env.DSH_PROVIDER),
    model: text(env.DSH_MODEL),
    endpoint: text(env.GPS_MODEL_ENDPOINT),
    apiKey: text(env.GPS_MODEL_API_KEY),
  });
}

export function viewOf(
  settings: RuntimeSettings,
  settingsPath: string,
  env: NodeJS.ProcessEnv,
  runtimeModel?: RuntimeDefaultModel,
): RuntimeSettingsView {
  const catalog = buildModelCatalog(settings, env, runtimeModel);
  const activeView = catalog.models.find((profile) => profile.id === catalog.activeModelId);
  const legacyModel = settings.model;
  const modelView =
    activeView !== undefined
      ? {
          provider: activeView.provider,
          model: activeView.model,
          ...(activeView.endpoint === undefined ? {} : { endpoint: activeView.endpoint }),
          apiKeyConfigured: activeView.apiKeyConfigured ?? false,
        }
      : {
          ...(legacyModel.provider === undefined ? {} : { provider: legacyModel.provider }),
          ...(legacyModel.model === undefined ? {} : { model: legacyModel.model }),
          ...(legacyModel.endpoint === undefined ? {} : { endpoint: legacyModel.endpoint }),
          apiKeyConfigured: legacyModel.apiKey !== undefined,
        };
  return {
    model: modelView,
    models: catalog.models,
    ...(catalog.activeModelId === undefined ? {} : { activeModelId: catalog.activeModelId }),
    ...(catalog.diagnostics.length === 0 ? {} : { modelDiagnostics: catalog.diagnostics }),
    plugins: settings.plugins,
    agent: settings.agent,
    subagents: { ...(settings.subagents ?? {}) },
    thread: { ...(settings.thread ?? {}) },
    // An endpoint's key is referenced by PATH — show the endpoints as-is.
    hpc: { endpoints: [...(settings.hpc?.endpoints ?? [])] },
    runtime: env.TRANSPORT_RUNTIME ?? "dsh",
    settingsPath,
  };
}

export function applySettingsToEnv(
  env: NodeJS.ProcessEnv,
  settings: RuntimeSettings,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  // A stale flag from an older launch must never survive: whether a model is
  // available is the runtime's own fact now (it resolves its default itself).
  delete next.GPS_REQUIRE_MODEL;
  const explicit = explicitModelSelection(settings, env);
  if (explicit !== undefined) {
    next.DSH_PROVIDER = explicit.profile.provider;
    next.DSH_MODEL = explicit.profile.model;
    if (explicit.profile.endpoint !== undefined) next.GPS_MODEL_ENDPOINT = explicit.profile.endpoint;
    else delete next.GPS_MODEL_ENDPOINT;
    if (explicit.profile.apiKey !== undefined) next.GPS_MODEL_API_KEY = explicit.profile.apiKey;
    else delete next.GPS_MODEL_API_KEY;
  } else if (settings.activeModelId?.startsWith("dsh:default")) {
    // The user explicitly chose the harness's own default: drop any launch-env
    // override so the adapter asks dsh, not the ambient pair.
    delete next.DSH_PROVIDER;
    delete next.DSH_MODEL;
    delete next.GPS_MODEL_ENDPOINT;
    delete next.GPS_MODEL_API_KEY;
  }
  // Otherwise the ambient launch env (DSH_PROVIDER/DSH_MODEL, GPS_MODEL_*) is
  // the effective selection. With none, the adapter reads dsh's own default.
  // The full enabled catalog rides the dsh binding; the dsh adapter filters it
  // to the active Project and passes only that slice to its child. The name
  // contains SECRET so the harness's subprocess scrub keeps it out of ordinary
  // tool envs (docs/adr/0026).
  const enabled = (settings.mcp?.servers ?? []).filter((server) => server.enabled);
  if (enabled.length > 0) next.GPS_MCP_SECRET_CONFIG = JSON.stringify(enabled);
  else delete next.GPS_MCP_SECRET_CONFIG;
  return next;
}

export function parseSettingsPatch(
  body: unknown,
): { patch: RuntimeSettingsPatch } | { error: string } {
  if (!isPlainObject(body)) return { error: "settings body must be a JSON object" };
  const patch: RuntimeSettingsPatch = {};
  if ("model" in body) {
    const raw = body.model;
    if (!isPlainObject(raw)) return { error: "model must be an object" };
    const model: NonNullable<RuntimeSettingsPatch["model"]> = {};
    for (const key of ["provider", "model", "endpoint"] as const) {
      if (key in raw) {
        const value = raw[key];
        if (typeof value !== "string") return { error: `model.${key} must be a string` };
        model[key] = value;
      }
    }
    if (model.endpoint !== undefined && model.endpoint !== "" && !/^https?:\/\//.test(model.endpoint)) {
      return { error: "model.endpoint must be an http(s) URL" };
    }
    if ("apiKey" in raw) {
      const value = raw.apiKey;
      if (value !== null && typeof value !== "string") {
        return { error: "model.apiKey must be a string or null" };
      }
      model.apiKey = value;
    }
    patch.model = model;
  }
  if ("modelProfiles" in body) {
    const raw = body.modelProfiles;
    if (raw === null) {
      patch.modelProfiles = null;
    } else if (!Array.isArray(raw)) {
      return { error: "modelProfiles must be an array or null" };
    } else {
      const profiles: ModelProfilePatch[] = [];
      const seen = new Set<string>();
      for (let index = 0; index < raw.length; index += 1) {
        const value = raw[index];
        const label = `modelProfiles[${index}]`;
        if (!isPlainObject(value)) return { error: `${label} must be an object` };
        const id = typeof value.id === "string" ? value.id : "";
        const provider = typeof value.provider === "string" ? value.provider.trim() : "";
        const model = typeof value.model === "string" ? value.model.trim() : "";
        if (!MODEL_PROFILE_ID.test(id)) {
          return { error: `${label}.id must match [A-Za-z0-9_-]{1,32}` };
        }
        if (seen.has(id)) return { error: `${label}.id duplicates "${id}"` };
        if (!provider) return { error: `${label}.provider is required` };
        if (!model) return { error: `${label}.model is required` };
        const endpoint = value.endpoint;
        if (endpoint !== undefined && (typeof endpoint !== "string" || (endpoint !== "" && !/^https?:\/\//.test(endpoint)))) {
          return { error: `${label}.endpoint must be an http(s) URL` };
        }
        const apiKey = value.apiKey;
        if (apiKey !== undefined && apiKey !== null && typeof apiKey !== "string") {
          return { error: `${label}.apiKey must be a string or null` };
        }
        seen.add(id);
        profiles.push({
          id,
          provider,
          model,
          ...(typeof endpoint === "string" && endpoint !== "" ? { endpoint } : {}),
          ...(apiKey === undefined ? {} : { apiKey }),
        });
      }
      patch.modelProfiles = profiles;
    }
  }
  if ("activeModelId" in body) {
    const value = body.activeModelId;
    if (value !== null && typeof value !== "string") {
      return { error: "activeModelId must be a string or null" };
    }
    patch.activeModelId = value === "" ? null : value;
  }
  if ("plugins" in body) {
    if (!isPlainObject(body.plugins)) return { error: "plugins must be an object" };
    patch.plugins = body.plugins;
  }
  if ("agent" in body) {
    if (!isPlainObject(body.agent)) return { error: "agent must be an object" };
    patch.agent = body.agent;
  }
  if ("subagents" in body) {
    if (!isPlainObject(body.subagents)) return { error: "subagents must be an object" };
    const sub: SubagentSettingsPatch = {};
    if ("visibleWindowHours" in body.subagents) {
      const value = body.subagents.visibleWindowHours;
      if (value === null) sub.visibleWindowHours = null;
      else if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 720)
        sub.visibleWindowHours = value;
      else return { error: "subagents.visibleWindowHours must be an integer between 1 and 720" };
    }
    patch.subagents = sub;
  }
  if ("thread" in body) {
    if (!isPlainObject(body.thread)) return { error: "thread must be an object" };
    const thr: ThreadSettingsPatch = {};
    if ("visibleMessageCount" in body.thread) {
      const value = body.thread.visibleMessageCount;
      if (value === null) thr.visibleMessageCount = null;
      else if (typeof value === "number" && Number.isInteger(value) && value >= 10 && value <= 100)
        thr.visibleMessageCount = value;
      else return { error: "thread.visibleMessageCount must be an integer between 10 and 100" };
    }
    patch.thread = thr;
  }
  if ("hpc" in body) {
    if (!isPlainObject(body.hpc)) return { error: "hpc must be an object" };
    const hpc: HpcSettingsPatch = {};
    if ("endpoints" in body.hpc) {
      const value = body.hpc.endpoints;
      if (value === null) {
        hpc.endpoints = null;
      } else {
        const validated = validateHpcEndpoints(value);
        if ("error" in validated) return { error: validated.error };
        hpc.endpoints = validated.endpoints;
      }
    }
    patch.hpc = hpc;
  }
  return { patch };
}
