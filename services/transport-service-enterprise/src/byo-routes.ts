/**
 * BYO keys: a user's own credential for an APPROVED provider.
 *
 * The key is written into that user's private harness home through the runtime's
 * own model admin (`saveProvider`), so the service never keeps a readable copy
 * in its database and the sandbox isolates it from other users. Enabling the
 * switch only records (user, provider) in `user_byo_providers`; the environment
 * builder then skips the model gateway for that provider, so calls use the
 * user's key and charge no company points.
 *
 * Only a provider that is already CONFIGURED in the deployment may be chosen:
 * "bring your own key", not "bring your own endpoint". The egress allowlist
 * still bounds the network.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { RuntimeModelAdmin, RuntimeModelConfig } from "@gps/transport";
import { auditAction, requestActor } from "./audit.js";
import type { IdentityStore } from "./identity.js";

export interface ByoRoutesOptions {
  identity: IdentityStore;
  /** The deployment's data root; user homes live under `users/<id>/dsh`. */
  dataRoot: string;
  env: NodeJS.ProcessEnv;
  /** The deployment model configuration (read-only here). */
  config: () => Promise<RuntimeModelConfig>;
  /** The runtime's model admin, bound to a per-user env. */
  models: (env: NodeJS.ProcessEnv) => RuntimeModelAdmin | undefined;
}

export function registerByoRoutes(app: FastifyInstance, options: ByoRoutesOptions): void {
  const currentUser = async (request: FastifyRequest, reply: FastifyReply) => {
    const principal = request.principal;
    if (!principal) {
      await reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    const user = await options.identity.getUserById(principal.id);
    if (!user) {
      await reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    return user;
  };

  app.get("/api/models/byo", async (request, reply) => {
    const user = await currentUser(request, reply);
    if (!user) return;
    return { providers: await options.identity.listByoProviders(user.id) };
  });

  app.put("/api/models/byo", async (request, reply) => {
    const user = await currentUser(request, reply);
    if (!user) return;
    const body = (request.body ?? {}) as { provider?: unknown; apiKey?: unknown };
    const provider = typeof body.provider === "string" ? body.provider.trim() : "";
    const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    if (!provider || apiKey === "") {
      return reply.code(400).send({ error: "provider and apiKey are required" });
    }
    const config = await options.config();
    const approved = config.providers.find((entry) => entry.id === provider && entry.configured);
    if (!approved) {
      return reply.code(400).send({
        error: "that provider is not configured on this deployment; pick an approved provider",
      });
    }
    const home = await ensureUserHome(options, user.id);
    const userAdmin = options.models({ ...options.env, DSH_HOME: home });
    if (!userAdmin) {
      return reply.code(501).send({ error: "this runtime has no model configuration surface" });
    }
    try {
      await userAdmin.saveProvider({
        provider: approved.id,
        displayName: approved.name,
        apiKey,
        ...(approved.baseURL === undefined ? {} : { baseURL: approved.baseURL }),
      });
    } catch (err) {
      return reply
        .code(400)
        .send({ error: err instanceof Error ? err.message : String(err) });
    }
    await options.identity.setByoProvider(user.id, approved.id, true);
    // The key itself is never audited (it is a secret); the switch is.
    await auditAction(
      options.identity,
      requestActor(request),
      "byo.enabled",
      approved.id,
      `user=${user.id}`,
    );
    return { ok: true, provider: approved.id };
  });

  app.delete("/api/models/byo/:provider", async (request, reply) => {
    const user = await currentUser(request, reply);
    if (!user) return;
    const provider = (request.params as { provider?: string }).provider ?? "";
    await options.identity.setByoProvider(user.id, provider, false);
    await auditAction(
      options.identity,
      requestActor(request),
      "byo.disabled",
      provider,
      `user=${user.id}`,
    );
    return { ok: true };
  });
}

function userEnv(options: ByoRoutesOptions, userId: string): NodeJS.ProcessEnv {
  const safeId = userId.replace(/[^A-Za-z0-9._-]/g, "_");
  return { ...options.env, DSH_HOME: join(options.dataRoot, "users", safeId, "dsh") };
}

/** Ensure a user's harness home exists before the admin writes into it. */
export async function ensureUserHome(
  options: ByoRoutesOptions,
  userId: string,
): Promise<string> {
  const env = userEnv(options, userId);
  const home = env.DSH_HOME!;
  await mkdir(home, { recursive: true });
  return home;
}
