import type {
  ModelProfile,
  ModelProfileView,
  ModelSource,
  RuntimeDefaultModel,
  RuntimeSettings,
} from "@gps/transport";

/** The merged model catalog the workbench Settings list renders. */
export interface ModelCatalog {
  models: ModelProfileView[];
  activeModelId?: string;
  /** The selected profile with its write-only credential (runtime only). */
  active?: ModelProfile & { source: ModelSource };
  /** Why the runtime could not report its own default (Settings diagnosis). */
  diagnostics: string[];
}

interface CatalogEntry extends ModelProfile {
  viewId: string;
  source: ModelSource;
  /** Absent for a runtime-owned row: the runtime manages the credential. */
  apiKeyConfigured?: boolean;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** The legacy single-model section, as a selectable settings profile. */
function legacyProfile(settings: RuntimeSettings): ModelProfile | undefined {
  const provider = text(settings.model.provider);
  const model = text(settings.model.model);
  if (!provider || !model) return undefined;
  const endpoint = text(settings.model.endpoint);
  const apiKey = text(settings.model.apiKey);
  return {
    id: "legacy",
    provider,
    model,
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(apiKey === undefined ? {} : { apiKey }),
  };
}

/** The single `.env` model profile. */
function envProfile(env: NodeJS.ProcessEnv): ModelProfile | undefined {
  const provider = text(env.MODEL_PROVIDER);
  const model = text(env.MODEL_NAME);
  if (!provider || !model) return undefined;
  const endpoint = text(env.MODEL_BASE_URL);
  const apiKey = text(env.MODEL_API_KEY);
  return {
    id: "model",
    provider,
    model,
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(apiKey === undefined ? {} : { apiKey }),
  };
}

/**
 * The model this deployment explicitly selects, in launch priority order:
 * a settings-owned profile (incl. the legacy section), then `.env`.
 *
 * `undefined` means "let the runtime resolve its own default" — including an
 * ambient `DSH_PROVIDER`/`DSH_MODEL` pair, which the runtime binding already
 * carries and the catalog exposes as `dsh:env`.
 */
export function explicitModelSelection(
  settings: RuntimeSettings,
  env: NodeJS.ProcessEnv,
): { source: "settings" | "env"; profile: ModelProfile } | undefined {
  const requested =
    typeof settings.activeModelId === "string" && settings.activeModelId !== ""
      ? settings.activeModelId
      : undefined;
  if (requested?.startsWith("settings:")) {
    const id = requested.slice("settings:".length);
    if (id === "legacy") {
      const legacy = legacyProfile(settings);
      if (legacy !== undefined) return { source: "settings", profile: legacy };
    } else {
      const profile = (settings.modelProfiles ?? []).find((entry) => entry.id === id);
      if (profile !== undefined) return { source: "settings", profile };
    }
  }
  // An explicit runtime-owned selection means "ask the runtime", never the
  // deployment's `.env`/legacy layers.
  if (requested?.startsWith("dsh:")) return undefined;
  const fromEnv = envProfile(env);
  if (fromEnv !== undefined) return { source: "env", profile: fromEnv };
  // The legacy section is only the live selection until a profile list replaces
  // it; an unselected new profile must not silently take effect.
  if ((settings.modelProfiles ?? []).length === 0) {
    const legacy = legacyProfile(settings);
    if (legacy !== undefined) return { source: "settings", profile: legacy };
  }
  return undefined;
}

/**
 * Build the model catalog from independent sources:
 *
 * - settings-owned profiles (editable),
 * - the single `.env` MODEL_* profile (read-only),
 * - an ambient `DSH_PROVIDER`/`DSH_MODEL` launch pair (read-only),
 * - the runtime's own effective default (read-only), resolved by the runtime
 *   itself — never a hardcoded provider here.
 *
 * Selection priority is manual (`activeModelId`) -> `.env` -> legacy settings
 * section -> ambient dsh pair -> the runtime's default. There is deliberately
 * no hidden provider fallback.
 */
export function buildModelCatalog(
  settings: RuntimeSettings,
  env: NodeJS.ProcessEnv,
  runtimeDefault?: RuntimeDefaultModel,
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
    const legacy = legacyProfile(settings);
    if (legacy !== undefined) {
      add({
        viewId: "settings:legacy",
        source: "settings",
        ...legacy,
        apiKeyConfigured: legacy.apiKey !== undefined,
      });
    }
  }

  // 2. The single `.env` profile.
  const fromEnv = envProfile(env);
  if (fromEnv !== undefined) {
    add({
      viewId: "env:model",
      source: "env",
      ...fromEnv,
      apiKeyConfigured: fromEnv.apiKey !== undefined,
    });
  }

  // 3. An ambient launch pair (the examples/deployments that export
  // DSH_PROVIDER/DSH_MODEL directly). Not a project default: it is the
  // operator's explicit launch env.
  const ambientProvider = text(env.DSH_PROVIDER);
  const ambientModel = text(env.DSH_MODEL);
  if (ambientProvider && ambientModel) {
    add({
      viewId: "dsh:env",
      source: "dsh",
      id: "env",
      provider: ambientProvider,
      model: ambientModel,
    });
  }

  // 4. The runtime's own effective default, read-only. The runtime package
  // owns where this comes from (dsh: settings.yaml -> composed profile dump).
  // Never synthesize one here: a hardcoded provider would override whatever
  // the user configured in the runtime.
  const defaultProvider = text(runtimeDefault?.provider);
  const defaultModel = text(runtimeDefault?.model);
  if (defaultProvider && defaultModel) {
    // Only dedupe another RUNTIME-owned row (the ambient launch pair): a
    // settings/env profile that happens to name the same model is a distinct
    // selectable source with its own credential/route facts.
    const duplicate = entries.some(
      (entry) =>
        entry.source === "dsh" &&
        entry.provider === defaultProvider &&
        entry.model === defaultModel,
    );
    if (!duplicate) {
      add({
        viewId: "dsh:default",
        source: "dsh",
        id: "default",
        provider: defaultProvider,
        model: defaultModel,
      });
    }
  }

  const requested = text(settings.activeModelId);
  const explicit = explicitModelSelection(settings, env);
  let active: CatalogEntry | undefined;
  if (explicit !== undefined) {
    active =
      explicit.source === "settings"
        ? byId.get(`settings:${explicit.profile.id}`)
        : byId.get("env:model");
  }
  if (active === undefined && requested !== undefined) active = byId.get(requested);
  if (active === undefined) active = byId.get("dsh:env");
  if (active === undefined) active = byId.get("dsh:default");

  return {
    models: entries.map((entry) => ({
      id: entry.viewId,
      source: entry.source,
      provider: entry.provider,
      model: entry.model,
      ...(entry.endpoint === undefined ? {} : { endpoint: entry.endpoint }),
      ...(entry.apiKeyConfigured === undefined
        ? {}
        : { apiKeyConfigured: entry.apiKeyConfigured }),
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
    diagnostics: [...(runtimeDefault?.diagnostics ?? [])],
  };
}
