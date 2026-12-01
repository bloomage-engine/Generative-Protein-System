/**
 * The runtime's OWN model-configuration surface (`/api/models*`).
 *
 * The service deliberately keeps no model catalog of its own: the runtime owns
 * the providers, credentials, and default selection (dsh: `settings.yaml` +
 * `.credentials.yaml`). These routes are a thin JSON boundary over the optional
 * `RuntimeModelAdmin` surface, plus the service-level lifecycle rules:
 *
 * - a model switch is refused while a run is active (409), never interrupting it;
 * - a selected default disposes cached environments so the next turn starts a
 *   child with the new route;
 * - the provider that owns the active model cannot be removed before switching;
 * - a default changed OUTSIDE the workbench (dsh's own UI) is noticed on the
 *   next read and applied when no run is active.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  RuntimeModelError,
  type Principal,
  type RuntimeModelAdmin,
  type RuntimeModelConfig,
  type RuntimeModelDiscoveryRequest,
  type RuntimeModelSelection,
  type RuntimeProviderDraft,
} from "@gps/transport";

export interface ModelRoutesOptions {
  models: RuntimeModelAdmin;
  /** Sessions with an in-flight run (the one-in-flight set from the server). */
  activeRuns: ReadonlySet<string>;
  /** Drop every cached environment; the next acquisition rebuilds the binding. */
  releaseAll: (principal: Principal) => Promise<void>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function canWrite(request: FastifyRequest): boolean {
  const principal = request.principal;
  return principal != null && (principal.local || principal.roles.includes("manager"));
}

function sendError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof RuntimeModelError) return reply.code(400).send({ error: err.message });
  // A file-system/YAML failure used to reach the client as Fastify's generic
  // "Internal Server Error" (the detail lives in `message`, which the UI does
  // not read). Relay the actual reason; it is a local deployment diagnostic.
  const message = err instanceof Error ? err.message : String(err);
  reply.log.error(err);
  return reply.code(500).send({ error: message });
}

function parseProviderDraft(value: unknown): RuntimeProviderDraft | { error: string } {
  if (!isPlainObject(value)) return { error: "body must be a JSON object" };
  const provider = text(value["provider"]);
  if (provider === undefined) return { error: "provider is required" };
  const draft: RuntimeProviderDraft = { provider };
  if ("displayName" in value) {
    if (typeof value["displayName"] !== "string") return { error: "displayName must be a string" };
    draft.displayName = value["displayName"];
  }
  if ("apiKey" in value) {
    const apiKey = value["apiKey"];
    if (apiKey !== null && typeof apiKey !== "string") {
      return { error: "apiKey must be a string or null" };
    }
    draft.apiKey = apiKey;
  }
  if ("baseURL" in value) {
    const baseURL = value["baseURL"];
    if (baseURL !== null && typeof baseURL !== "string") {
      return { error: "baseURL must be a string or null" };
    }
    draft.baseURL = baseURL;
  }
  if ("api" in value) {
    if (typeof value["api"] !== "string") return { error: "api must be a string" };
    draft.api = value["api"];
  }
  if ("models" in value) {
    const models = value["models"];
    if (models === null) {
      draft.models = null;
    } else if (!Array.isArray(models)) {
      return { error: "models must be an array of model ids or null" };
    } else {
      const ids: string[] = [];
      for (const entry of models) {
        const id = text(entry);
        if (id === undefined) return { error: "models entries must be non-empty strings" };
        ids.push(id);
      }
      draft.models = ids;
    }
  }
  return draft;
}

function parseSelection(value: unknown): RuntimeModelSelection | { error: string } {
  if (!isPlainObject(value)) return { error: "body must be a JSON object" };
  const provider = text(value["provider"]);
  const model = text(value["model"]);
  if (provider === undefined) return { error: "provider is required" };
  if (model === undefined) return { error: "model is required" };
  return { provider, model };
}

function parseDiscovery(value: unknown): RuntimeModelDiscoveryRequest | { error: string } {
  if (!isPlainObject(value)) return { error: "body must be a JSON object" };
  const request: RuntimeModelDiscoveryRequest = {};
  for (const key of ["provider", "baseURL", "api", "apiKey"] as const) {
    if (!(key in value)) continue;
    const entry = value[key];
    if (typeof entry !== "string") return { error: `${key} must be a string` };
    request[key] = entry;
  }
  return request;
}

function activeKey(config: RuntimeModelConfig): string | undefined {
  return config.active === undefined
    ? undefined
    : `${config.active.provider}\u0000${config.active.model}`;
}

export function registerModelRoutes(
  app: FastifyInstance,
  options: ModelRoutesOptions,
): void {
  const { models, activeRuns, releaseAll } = options;
  /** Last default the service knows the adapter generation was built for. */
  let lastActive: string | undefined;
  /** A switch landed while a run started; release once that run finishes. */
  let needsRelease = false;

  /** Apply a default changed outside the workbench once no run can be hit. */
  const syncExternalDefault = async (
    config: RuntimeModelConfig,
    principal: Principal,
  ): Promise<void> => {
    const key = activeKey(config);
    if (lastActive === undefined) {
      lastActive = key;
      return;
    }
    if (key === lastActive || activeRuns.size > 0) return;
    try {
      await releaseAll(principal);
      lastActive = key;
    } catch (err) {
      console.error("[transport-service] releasing environments after an external model change failed", err);
    }
  };

  app.get("/api/models", async (request) => {
    let config: RuntimeModelConfig;
    try {
      config = await models.config();
    } catch (err) {
      return {
        providers: [],
        diagnostics: [`model configuration is unavailable: ${err instanceof Error ? err.message : String(err)}`],
      } satisfies RuntimeModelConfig;
    }
    await syncExternalDefault(config, request.principal!);
    // A switch that raced a newly-started run was saved but not applied; the
    // next turn after that run must get the new child.
    if (needsRelease && activeRuns.size === 0) {
      try {
        await releaseAll(request.principal!);
        needsRelease = false;
      } catch (err) {
        console.error("[transport-service] deferred model release failed", err);
      }
    }
    return config;
  });

  app.post("/api/models/providers", async (request, reply) => {
    if (!canWrite(request)) {
      return reply.code(403).send({ error: "changing model configuration requires a local or manager principal" });
    }
    const draft = parseProviderDraft(request.body);
    if ("error" in draft) return reply.code(400).send({ error: draft.error });
    try {
      return await models.saveProvider(draft);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete<{ Params: { provider: string } }>("/api/models/providers/:provider", async (request, reply) => {
    if (!canWrite(request)) {
      return reply.code(403).send({ error: "changing model configuration requires a local or manager principal" });
    }
    const provider = request.params.provider;
    let current: RuntimeModelConfig;
    try {
      current = await models.config();
    } catch (err) {
      return sendError(reply, err);
    }
    if (current.active?.provider === provider) {
      return reply.code(409).send({
        error: "select a different model before removing the provider that owns the current default",
      });
    }
    try {
      return await models.removeProvider(provider);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put("/api/models/active", async (request, reply) => {
    if (!canWrite(request)) {
      return reply.code(403).send({ error: "changing model configuration requires a local or manager principal" });
    }
    const selection = parseSelection(request.body);
    if ("error" in selection) return reply.code(400).send({ error: selection.error });
    if (activeRuns.size > 0) {
      return reply.code(409).send({
        error: "a model change cannot be applied while a run is active; wait for it to finish or stop it first",
      });
    }
    let config: RuntimeModelConfig;
    try {
      config = await models.selectModel(selection);
    } catch (err) {
      return sendError(reply, err);
    }
    lastActive = activeKey(config);
    // A run may have started between the 409 check and the save. Do not tear
    // its child down; remember the switch and release after that run ends.
    if (activeRuns.size === 0) {
      try {
        await releaseAll(request.principal!);
        needsRelease = false;
      } catch (err) {
        console.error("[transport-service] releasing environments after a model change failed", err);
        needsRelease = true;
      }
    } else {
      needsRelease = true;
    }
    return config;
  });

  app.post("/api/models/discover", async (request, reply) => {
    if (!canWrite(request)) {
      return reply.code(403).send({ error: "changing model configuration requires a local or manager principal" });
    }
    const discovery = parseDiscovery(request.body);
    if ("error" in discovery) return reply.code(400).send({ error: discovery.error });
    try {
      return { models: await models.discoverModels(discovery) };
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
