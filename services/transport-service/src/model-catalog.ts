import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import type {
  ModelProfile,
  ModelProfileView,
  ModelSource,
  RuntimeSettings,
} from "@gps/transport";

/** The merged model catalog the workbench Settings list renders. */
export interface ModelCatalog {
  models: ModelProfileView[];
  activeModelId?: string;
  /** The selected profile with its write-only credential (runtime only). */
  active?: ModelProfile & { source: ModelSource };
}

interface CatalogEntry extends ModelProfile {
  viewId: string;
  source: ModelSource;
  apiKeyConfigured: boolean;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function dshHome(env: NodeJS.ProcessEnv): string {
  return env.DSH_HOME ?? join(homedir(), ".dsh");
}

/** Read `<DSH_HOME>/settings.yaml`; a missing/unparsable file is no catalog. */
function readDshSettings(env: NodeJS.ProcessEnv): Record<string, unknown> | null {
  try {
    const parsed: unknown = parse(readFileSync(join(dshHome(env), "settings.yaml"), "utf8"));
    return record(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function routeEndpoint(route: Record<string, unknown>): string | undefined {
  return text(route.baseURL) ?? text(route.endpoint) ?? text(route.url);
}

function routeModelIds(route: Record<string, unknown>): string[] {
  const models = route.models;
  if (!Array.isArray(models)) return [];
  const ids: string[] = [];
  for (const model of models) {
    if (typeof model === "string") {
      const id = text(model);
      if (id) ids.push(id);
    } else if (record(model)) {
      const id = text(model.id);
      if (id) ids.push(id);
    }
  }
  return ids;
}

function routeKeyConfigured(env: NodeJS.ProcessEnv, route: Record<string, unknown>): boolean {
  const apiKeyEnv = text(route.apiKeyEnv);
  return apiKeyEnv !== undefined && text(env[apiKeyEnv]) !== undefined;
}

/**
 * Build the model catalog from three independent sources:
 *
 * - settings-owned profiles (editable),
 * - the single `.env` MODEL_* profile (read-only),
 * - dsh's own `agent-default-model` and `llm-pi-ai` routes (read-only).
 *
 * Selection priority is manual (`activeModelId`) -> `.env` -> dsh default ->
 * the first catalog entry. There is deliberately no hidden provider fallback.
 */
export function buildModelCatalog(
  settings: RuntimeSettings,
  env: NodeJS.ProcessEnv,
): ModelCatalog {
  const entries: CatalogEntry[] = [];
  const byId = new Map<string, CatalogEntry>();
  const add = (entry: CatalogEntry): void => {
    if (byId.has(entry.viewId)) return;
    byId.set(entry.viewId, entry);
    entries.push(entry);
  };

  // 1. Settings-owned profiles.
  for (const profile of settings.modelProfiles ?? []) {
    add({
      viewId: `settings:${profile.id}`,
      source: "settings",
      id: profile.id,
      provider: profile.provider,
      model: profile.model,
      ...(profile.endpoint === undefined ? {} : { endpoint: profile.endpoint }),
      ...(profile.apiKey === undefined ? {} : { apiKey: profile.apiKey }),
      apiKeyConfigured: profile.apiKey !== undefined,
    });
  }
  // Legacy single-model settings section: expose it once, until the user saves
  // a profile list. This keeps an existing settings.json usable.
  if ((settings.modelProfiles ?? []).length === 0) {
    const legacyProvider = text(settings.model.provider);
    const legacyModel = text(settings.model.model);
    if (legacyProvider && legacyModel) {
      add({
        viewId: "settings:legacy",
        source: "settings",
        id: "legacy",
        provider: legacyProvider,
        model: legacyModel,
        ...(text(settings.model.endpoint) === undefined
          ? {}
          : { endpoint: settings.model.endpoint }),
        ...(text(settings.model.apiKey) === undefined ? {} : { apiKey: settings.model.apiKey }),
        apiKeyConfigured: text(settings.model.apiKey) !== undefined,
      });
    }
  }

  // 2. The single `.env` profile.
  const envProvider = text(env.MODEL_PROVIDER);
  const envModel = text(env.MODEL_NAME);
  const envEndpoint = text(env.MODEL_BASE_URL);
  const envApiKey = text(env.MODEL_API_KEY);
  if (envProvider && envModel) {
    add({
      viewId: "env:model",
      source: "env",
      id: "model",
      provider: envProvider,
      model: envModel,
      ...(envEndpoint === undefined ? {} : { endpoint: envEndpoint }),
      ...(envApiKey === undefined ? {} : { apiKey: envApiKey }),
      apiKeyConfigured: envApiKey !== undefined,
    });
  }

  // Legacy launch-env selection (still useful for the examples and deployments
  // that export DSH_PROVIDER/DSH_MODEL directly). It is a dsh-source row, not a
  // project default.
  const ambientProvider = text(env.DSH_PROVIDER);
  const ambientModel = text(env.DSH_MODEL);
  if (ambientProvider && ambientModel) {
    add({
      viewId: "dsh:env",
      source: "dsh",
      id: "env",
      provider: ambientProvider,
      model: ambientModel,
      apiKeyConfigured:
        ambientProvider === "deepseek-official"
          ? text(env.DEEPSEEK_API_KEY) !== undefined
          : false,
    });
  }

  // 3. dsh's own settings, read-only.
  const dsh = readDshSettings(env);
  const routes = record(dsh?.["llm-pi-ai"])
    ? record((dsh!["llm-pi-ai"] as Record<string, unknown>).providers)
      ? ((dsh!["llm-pi-ai"] as Record<string, unknown>).providers as Record<string, unknown>)
      : undefined
    : undefined;
  const defaultSelection = record(dsh?.["agent-default-model"])
    ? {
        provider: text((dsh!["agent-default-model"] as Record<string, unknown>).provider),
        model: text((dsh!["agent-default-model"] as Record<string, unknown>).model),
      }
    : undefined;
  if (defaultSelection?.provider && defaultSelection.model) {
    const route = routes !== undefined ? routes[defaultSelection.provider] : undefined;
    add({
      viewId: "dsh:default",
      source: "dsh",
      id: "default",
      provider: defaultSelection.provider,
      model: defaultSelection.model,
      ...(record(route) && routeEndpoint(route) !== undefined
        ? { endpoint: routeEndpoint(route) }
        : {}),
      apiKeyConfigured:
        defaultSelection.provider === "deepseek-official"
          ? text(env.DEEPSEEK_API_KEY) !== undefined
          : record(route) && routeKeyConfigured(env, route),
    });
  }
  if (routes !== undefined) {
    for (const [provider, rawRoute] of Object.entries(routes)) {
      if (!record(rawRoute)) continue;
      const endpoint = routeEndpoint(rawRoute);
      const configured = routeKeyConfigured(env, rawRoute);
      for (const model of routeModelIds(rawRoute)) {
        if (defaultSelection?.provider === provider && defaultSelection.model === model) continue;
        add({
          viewId: `dsh:${provider}:${model}`,
          source: "dsh",
          id: `${provider}:${model}`,
          provider,
          model,
          ...(endpoint === undefined ? {} : { endpoint }),
          apiKeyConfigured: configured,
        });
      }
    }
  }

  const requested = text(settings.activeModelId);
  const envEntry = byId.get("env:model");
  const dshDefault = byId.get("dsh:default");
  const active =
    (requested !== undefined ? byId.get(requested) : undefined) ??
    envEntry ??
    dshDefault ??
    entries[0];

  return {
    models: entries.map((entry) => ({
      id: entry.viewId,
      source: entry.source,
      provider: entry.provider,
      model: entry.model,
      ...(entry.endpoint === undefined ? {} : { endpoint: entry.endpoint }),
      apiKeyConfigured: entry.apiKeyConfigured,
    })),
    ...(active === undefined ? {} : { activeModelId: active.viewId }),
    ...(active === undefined
      ? {}
      : {
          active: {
            id: active.id,
            provider: active.provider,
            model: active.model,
            ...(active.endpoint === undefined ? {} : { endpoint: active.endpoint }),
            ...(active.apiKey === undefined ? {} : { apiKey: active.apiKey }),
            source: active.source,
          },
        }),
  };
}
