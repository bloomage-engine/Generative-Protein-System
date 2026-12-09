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
import { createLocalBackend, type Backend } from "@gps/transport-service";
import { registerAuthRoutes } from "./auth-routes.js";
import { openIdentityStore, type IdentityStore } from "./identity.js";
import { hashPassword } from "./password.js";
import { JwtPrincipalResolver } from "./principal.js";

const MIN_SECRET_LENGTH = 16;
const MIN_PASSWORD_LENGTH = 8;
const DEFAULT_TTL_SECONDS = 12 * 60 * 60;

export async function createBackend(
  env: NodeJS.ProcessEnv = process.env,
  plugins?: readonly RuntimePlugin[],
): Promise<Backend> {
  const secret = env.GPS_AUTH_SECRET;
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `GPS_AUTH_SECRET must be set to at least ${MIN_SECRET_LENGTH} characters (hosted mode)`,
    );
  }

  const base = await createLocalBackend(env, plugins);
  const identity = openIdentityStore(env.GPS_IDENTITY_DB ?? join(dataDir(env), "gps.db"));
  await bootstrapAdmin(identity, env);

  const ttlSeconds = positiveInt(env.GPS_AUTH_TTL_SECONDS) ?? DEFAULT_TTL_SECONDS;
  const cookieSecure = env.GPS_COOKIE_SECURE === "1" || env.NODE_ENV === "production";
  const principal = new JwtPrincipalResolver(identity, secret);

  console.warn(
    "[enterprise] hosted identity is enabled, but Project membership/ACL is not implemented yet. " +
      "Do not expose this deployment to more than one user until the ACL slice lands.",
  );

  return {
    ...base,
    principal,
    registerRoutes: (app) =>
      registerAuthRoutes(app, {
        identity,
        secret,
        ttlSeconds,
        cookieSecure,
        log: (message) => console.log(message),
      }),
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
): Promise<void> {
  if ((await identity.countUsers()) > 0) return;
  const email = env.GPS_BOOTSTRAP_ADMIN_EMAIL?.trim();
  const password = env.GPS_BOOTSTRAP_ADMIN_PASSWORD;
  if (!email || !password) {
    console.warn(
      "[enterprise] no accounts exist. Set GPS_BOOTSTRAP_ADMIN_EMAIL and " +
        "GPS_BOOTSTRAP_ADMIN_PASSWORD to create the first administrator.",
    );
    return;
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
}

function positiveInt(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return value > 0 ? value : undefined;
}
