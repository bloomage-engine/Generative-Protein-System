/**
 * The hosted backend's composition root.
 *
 * It COMPOSES the single-user backend (records, environments, runtime plugins)
 * and overrides only what multi-user changes: the principal resolver and the
 * routes the module owns. That keeps the single-user product byte-identical
 * when `GPS_ENTERPRISE_MODULE` is unset (docs/adr/0002, docs/architecture.md).
 *
 * Slice 1 is identity only. Project membership/ACL, the SQLite record store,
 * per-user environments and the sandbox arrive in the next slices; until the
 * ACL lands this module is NOT safe to expose to more than one person, and it
 * says so on every boot.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import type { RuntimePlugin } from "@gps/transport";
import type { Backend, EnterpriseContext, EnterprisePreparation } from "@gps/transport-service";
import type { RuntimeModelConfig } from "@gps/transport";
import { createAclDirectory } from "./acl.js";
import { auditAction } from "./audit.js";
import { registerAuditRoutes } from "./audit-routes.js";
import { registerAuthRoutes } from "./auth-routes.js";
import { openIdentityStore, type IdentityStore, type UserRow } from "./identity.js";
import { registerMemberRoutes } from "./member-routes.js";
import { startModelGateway, type ModelGateway, type ModelRoute, type ModelUsageMeter } from "./model-gateway.js";
import { registerByoRoutes } from "./byo-routes.js";
import { hashPassword } from "./password.js";
import { JwtPrincipalResolver } from "./principal.js";
import { createWorkspaceQuota, DEFAULT_USER_STORAGE_BYTES } from "./quota.js";
import { openSqliteRecordStore } from "./record-store.js";
import { prepareSandbox, setByoState } from "./sandbox.js";
import { registerUsageRoutes } from "./usage-routes.js";

const MIN_SECRET_LENGTH = 16;
const MIN_PASSWORD_LENGTH = 8;
const DEFAULT_TTL_SECONDS = 12 * 60 * 60;

/** Called by the service BEFORE it builds the base backend (sandbox + store + transform). */
export function prepare(env: NodeJS.ProcessEnv = process.env): EnterprisePreparation {
  const sandbox = prepareSandbox(env);
  const recordStore = hostedRecordStore(env);
  return recordStore ? { ...sandbox, recordStore } : sandbox;
}

/**
 * The hosted record store: SQLite by default, because a team shares one
 * process and one file and a torn append would lose a row. `RECORD_STORE=memory`
 * (tests) and `RECORD_STORE=jsonl` (an explicit opt-out) keep the base
 * deployment's store. `RECORD_DB` overrides the file, which otherwise sits
 * beside the identity database under `GPS_DATA`.
 */
function hostedRecordStore(
  env: NodeJS.ProcessEnv,
): (() => Promise<import("@gps/record").RecordStore>) | undefined {
  const choice = env.RECORD_STORE?.trim();
  if (choice === "memory" || choice === "jsonl") return undefined;
  const path = env.RECORD_DB?.trim() || join(dataDir(env), "records.db");
  return async () => openSqliteRecordStore(path);
}

export async function createBackend(
  env: NodeJS.ProcessEnv = process.env,
  _plugins?: readonly RuntimePlugin[],
  context?: EnterpriseContext,
): Promise<Backend> {
  if (!context) {
    throw new Error(
      "the hosted backend requires the service context (base backend + directory factory)",
    );
  }
  const { base, createDirectory } = context;
  const records = base.records;
  if (!records) {
    throw new Error("the local backend has no record store; hosted mode needs one");
  }
  const secret = env.GPS_AUTH_SECRET;
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `GPS_AUTH_SECRET must be set to at least ${MIN_SECRET_LENGTH} characters (hosted mode)`,
    );
  }

  const identity = openIdentityStore(env.GPS_IDENTITY_DB ?? join(dataDir(env), "gps.db"));
  const bootstrapped = await bootstrapAdmin(identity, env);

  // The single-user directory over the same record store, wrapped by the ACL
  // facade. Every route asks `directory.forPrincipal(caller)`; the unscoped
  // object refuses, so a forgotten scope fails loudly instead of leaking.
  const baseDirectory = createDirectory();
  const directory = createAclDirectory({ base: baseDirectory, identity });

  // First hosted boot over an existing single-user data directory: assign the
  // existing Projects (including the bootstrap `project-default`) to the first
  // administrator, so the upgrade does not orphan them behind the new ACL. A
  // fresh deployment has nothing to claim beyond `project-default`.
  if (bootstrapped) {
    for (const project of await records.listProjects({ includeArchived: true })) {
      if ((await identity.getMemberRole(project.id, bootstrapped.id)) === null) {
        await identity.addMember(project.id, bootstrapped.id, "owner", bootstrapped.id);
      }
    }
  }

  const ttlSeconds = positiveInt(env.GPS_AUTH_TTL_SECONDS) ?? DEFAULT_TTL_SECONDS;
  const cookieSecure = env.GPS_COOKIE_SECURE === "1" || env.NODE_ENV === "production";
  const principal = new JwtPrincipalResolver(identity, secret);

  // The hosted model gateway: a loopback OpenAI-compatible relay. The child is
  // configured with this URL + a per-environment token; the company credential
  // never enters its env or its home. Requires the runtime's model-route seam.
  const runtimeName = env.TRANSPORT_RUNTIME ?? "dsh";
  const runtimePlugin = _plugins?.find((plugin) => plugin.runtime === runtimeName);
  const companyCap = positiveInt(env.GPS_MODEL_DAILY_COMPANY_POINTS) ?? 2000;
  // The per-user storage quota needs the host-side Project root: with no
  // PROJECT_ROOT there is no workspace surface at all, so nothing to bound.
  const projectRoot = env.PROJECT_ROOT;
  const userStorageBytes = positiveInt(env.GPS_USER_STORAGE_BYTES) ?? DEFAULT_USER_STORAGE_BYTES;
  const today = (): string => new Date().toISOString().slice(0, 10);
  let gateway: ModelGateway | null = null;
  let modelConfig: (() => Promise<RuntimeModelConfig>) | null = null;
  if (runtimePlugin?.models && runtimePlugin.modelRoute) {
    const admin = runtimePlugin.models(env);
    let cached: { at: number; config: RuntimeModelConfig } | null = null;
    const currentConfig = async (): Promise<RuntimeModelConfig> => {
      if (!cached || Date.now() - cached.at > 10_000) {
        cached = { at: Date.now(), config: await admin.config() };
      }
      return cached.config;
    };
    modelConfig = currentConfig;
    const resolveRoute = async (model: string): Promise<ModelRoute | null> => {
      const config = await currentConfig();
      const provider =
        config.providers.find((entry) => entry.models.some((option) => option.id === model))?.id ??
        config.active?.provider;
      if (!provider) return null;
      const route = await runtimePlugin.modelRoute!(env, provider);
      return route ? { ...route, provider } : null;
    };
    const meter: ModelUsageMeter = {
      async remaining(userId) {
        return (await identity.dailyAllowance(userId)) - (await identity.usedPoints(userId, today()));
      },
      async companyRemaining() {
        return companyCap - (await identity.companyPoints(today()));
      },
      async charge({ userId, provider, model, usage }) {
        const price = await identity.priceFor(provider, model);
        const points =
          Math.ceil((usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens) / 1000) *
            price.input +
          Math.ceil(usage.outputTokens / 1000) * price.output;
        await identity.charge({
          userId,
          day: today(),
          provider,
          model,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          points,
        });
        return points;
      },
    };
    gateway = await startModelGateway({ secret, resolveRoute, meter });
    env.GPS_MODEL_GATEWAY_URL = gateway.url;
    setByoState({
      enabled: (userId) => identity.listByoProviders(userId),
      activeProvider: async () => (await currentConfig()).active?.provider ?? null,
    });
    console.log(
      `[enterprise] model gateway on ${gateway.url}; company credentials stay in the service`,
    );
  } else {
    console.warn(
      "[enterprise] this runtime exposes no model-route surface; per-user homes fall back to the seeded credential.",
    );
  }

  console.warn(
    `[enterprise] hosted identity, Project ACL and the dsh sandbox are enabled (sandbox ${
      env.GPS_SANDBOX === "off" ? "OFF (evaluation only)" : "ON"
    }). Per-user harness homes are isolated; the model gateway enforces the daily points grant ` +
      "and the company cap, and BYO keys are available per user/provider. The deployment-level " +
      "egress allowlist remains the operator's responsibility (GPS_EGRESS_ENFORCED).",
  );

  return {
    ...base,
    directory,
    principal,
    // The per-user storage quota: a directory walk over the Projects the user
    // can reach, cached for a minute and reserved per declared upload.
    ...(projectRoot
      ? {
          quota: createWorkspaceQuota({
            identity,
            projectRoot,
            limitBytes: userStorageBytes,
          }),
        }
      : {}),
    // The SERVICE CORE owns the Project/Session lifecycle routes (the record is
    // its seam), so it calls this hook; the audit row lands in the same table
    // the enterprise routes write.
    audit: (event) =>
      auditAction(identity, { id: event.actorId }, event.action, event.target, event.detail),
    registerRoutes: async (app) => {
      await registerAuthRoutes(app, {
        identity,
        environments: base.environments,
        secret,
        ttlSeconds,
        cookieSecure,
        log: (message) => console.log(message),
      });
      registerMemberRoutes(app, {
        identity,
        environments: base.environments,
        projectNameOf: async (projectId) =>
          (await records.getProject(projectId))?.name ?? projectId,
      });
      registerUsageRoutes(app, { identity, companyCap });
      registerAuditRoutes(app, { identity });
      if (runtimePlugin?.models && modelConfig) {
        registerByoRoutes(app, {
          identity,
          dataRoot: dataDir(env),
          env,
          config: modelConfig,
          models: (perUserEnv) => runtimePlugin.models!(perUserEnv),
        });
      }
      if (gateway) {
        app.addHook("onClose", async () => {
          await gateway?.close();
        });
      }
    },
  };
}

/** The deployment's data directory (the design's `GPS_DATA`). */
function dataDir(env: NodeJS.ProcessEnv): string {
  if (env.GPS_DATA) return env.GPS_DATA;
  const base = env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
  return join(base, "gps");
}

/**
 * Create the first administrator from the deployment env when the store is
 * empty. There is deliberately no default password: an unconfigured deployment
 * boots with zero users and a warning, and nobody can log in until the
 * administrator sets the bootstrap variables (or creates an account directly).
 */
async function bootstrapAdmin(
  identity: IdentityStore,
  env: NodeJS.ProcessEnv,
): Promise<UserRow | null> {
  if ((await identity.countUsers()) > 0) return null;
  const email = env.GPS_BOOTSTRAP_ADMIN_EMAIL?.trim();
  const password = env.GPS_BOOTSTRAP_ADMIN_PASSWORD;
  if (!email || !password) {
    console.warn(
      "[enterprise] no accounts exist. Set GPS_BOOTSTRAP_ADMIN_EMAIL and " +
        "GPS_BOOTSTRAP_ADMIN_PASSWORD to create the first administrator.",
    );
    return null;
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(
      `GPS_BOOTSTRAP_ADMIN_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters`,
    );
  }
  const user = await identity.createUser({
    email,
    displayName: env.GPS_BOOTSTRAP_ADMIN_NAME?.trim() || "Administrator",
    passwordHash: await hashPassword(password),
    role: "admin",
  });
  console.log(`[enterprise] created the bootstrap administrator ${user.email}`);
  return user;
}

function positiveInt(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return value > 0 ? value : undefined;
}
