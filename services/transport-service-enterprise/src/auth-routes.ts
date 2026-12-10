/**
 * The hosted identity routes: login, logout, current user, password change, and
 * the administrator's account management.
 *
 * These are registered by the enterprise module through `Backend.registerRoutes`
 * (the composition seam), AFTER the service's own routes, so the shared
 * principal preHandler applies. `login`/`logout` declare
 * `config.access: "public"` — the one bypass the preHandler honors.
 *
 * Login is deliberately uninformative: the same status, body, and work (a dummy
 * Argon2 verification when the email is unknown) whether or not the account
 * exists. Failures are rate-limited per email, not per IP: every request arrives
 * through the same web proxy, so an IP limit would lock the whole company.
 */
import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { EnvironmentProvider, Principal } from "@gps/transport";
import {
  IdentityConflictError,
  normalizeEmail,
  type IdentityStore,
  type UserRole,
  type UserRow,
} from "./identity.js";
import { auditAction, requestActor } from "./audit.js";
import { hashPassword, verifyPassword } from "./password.js";
import { revokeAccount } from "./revocation.js";
import { signToken } from "./tokens.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the service's shared preHandler; `null` on a public route. */
    principal: Principal | null;
  }
}

export interface AuthRoutesOptions {
  identity: IdentityStore;
  /** The deployment's environments; a disabled/reset account's runs are stopped. */
  environments?: EnvironmentProvider;
  secret: string;
  ttlSeconds: number;
  /** `Secure` on the session cookie; true in production or behind HTTPS. */
  cookieSecure: boolean;
  /** Injectable clock (ms) for the rate limiter in tests. */
  now?: () => number;
  log?: (message: string) => void;
}

const COOKIE_NAME = "gps_token";
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60_000;
const MIN_PASSWORD_LENGTH = 8;

interface FailureState {
  count: number;
  lockedUntil: number;
}

export async function registerAuthRoutes(
  app: FastifyInstance,
  options: AuthRoutesOptions,
): Promise<void> {
  const { identity, secret, ttlSeconds, cookieSecure } = options;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? ((message: string) => console.warn(message));
  const failures = new Map<string, FailureState>();
  let dummyHash: string | null = null;

  const issue = (user: UserRow): string =>
    signToken(
      {
        sub: user.id,
        name: user.displayName,
        roles: user.role === "admin" ? ["researcher", "manager"] : ["researcher"],
        ver: user.tokenVersion,
      },
      { secret, ttlSeconds },
    );

  const setCookie = (reply: FastifyReply, token: string): void => {
    reply.header("set-cookie", cookie(COOKIE_NAME, token, ttlSeconds, cookieSecure));
  };
  const clearCookie = (reply: FastifyReply): void => {
    reply.header("set-cookie", cookie(COOKIE_NAME, "", 0, cookieSecure));
  };

  const locked = (email: string): boolean => {
    const state = failures.get(email);
    if (!state || state.lockedUntil === 0) return false;
    if (state.lockedUntil <= now()) {
      failures.delete(email);
      return false;
    }
    return true;
  };
  const recordFailure = (email: string): void => {
    const state = failures.get(email) ?? { count: 0, lockedUntil: 0 };
    state.count += 1;
    if (state.count >= MAX_FAILURES) state.lockedUntil = now() + LOCK_MS;
    failures.set(email, state);
    // A login form with random emails must not grow this map forever.
    if (failures.size > 1000) {
      for (const [key, value] of failures) {
        if (value.lockedUntil !== 0 && value.lockedUntil <= now()) failures.delete(key);
      }
    }
  };

  /** Equal-cost verification for an unknown email (no account oracle). */
  const verifyDummy = async (password: string): Promise<false> => {
    dummyHash ??= await hashPassword(randomBytes(16).toString("hex"));
    await verifyPassword(password, dummyHash);
    return false;
  };

  app.post(
    "/api/auth/login",
    { config: { access: "public" } },
    async (request, reply) => {
      const body = bodyOf(request);
      const email = typeof body.email === "string" ? normalizeEmail(body.email) : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!email || !password) {
        return reply.code(400).send({ error: "email and password are required" });
      }
      if (locked(email)) {
        return reply.code(429).send({ error: "too many failed attempts; try again later" });
      }
      const user = await identity.getUserByEmail(email);
      const valid =
        user !== null && !user.disabled
          ? await verifyPassword(password, user.passwordHash)
          : await verifyDummy(password);
      if (!user || user.disabled || !valid) {
        recordFailure(email);
        await auditAction(
          identity,
          { email },
          "auth.login_failed",
          null,
          !user ? "unknown account" : user.disabled ? "disabled account" : "bad password",
        );
        return reply.code(401).send({ error: "invalid credentials" });
      }
      failures.delete(email);
      await auditAction(identity, { id: user.id, email: user.email }, "auth.login");
      setCookie(reply, issue(user));
      return { user: publicUser(user) };
    },
  );

  app.post(
    "/api/auth/logout",
    { config: { access: "public" } },
    async (_request, reply) => {
      clearCookie(reply);
      return { ok: true };
    },
  );

  app.get("/api/auth/me", async (request, reply) => {
    const user = await currentUser(request, identity);
    if (!user) return reply.code(401).send({ error: "unauthorized" });
    return { user: publicUser(user) };
  });

  app.post("/api/auth/password", async (request, reply) => {
    const user = await currentUser(request, identity);
    if (!user) return reply.code(401).send({ error: "unauthorized" });
    const body = bodyOf(request);
    const currentPassword =
      typeof body.currentPassword === "string" ? body.currentPassword : "";
    const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      return reply
        .code(400)
        .send({ error: `the new password must be at least ${MIN_PASSWORD_LENGTH} characters` });
    }
    if (!(await verifyPassword(currentPassword, user.passwordHash))) {
      return reply.code(403).send({ error: "the current password is incorrect" });
    }
    const updated = await identity.updatePassword(user.id, await hashPassword(newPassword));
    await auditAction(
      identity,
      { id: updated.id, email: updated.email },
      "auth.password_changed",
    );
    setCookie(reply, issue(updated));
    return { ok: true, user: publicUser(updated) };
  });

  // -- Administrator account management ------------------------------------

  app.post("/api/admin/users", async (request, reply) => {
    if (!requireManager(request, reply)) return;
    const body = bodyOf(request);
    const email = typeof body.email === "string" ? body.email : "";
    const displayName = typeof body.displayName === "string" ? body.displayName : "";
    const password = typeof body.password === "string" ? body.password : "";
    const role: UserRole = body.role === "admin" ? "admin" : "user";
    if (!email || !displayName || password.length < MIN_PASSWORD_LENGTH) {
      return reply.code(400).send({
        error: `email, displayName, and a password of at least ${MIN_PASSWORD_LENGTH} characters are required`,
      });
    }
    try {
      const user = await identity.createUser({
        email,
        displayName,
        passwordHash: await hashPassword(password),
        role,
      });
      log(`[enterprise] created ${role} account ${user.email}`);
      await auditAction(identity, requestActor(request), "admin.user_created", user.id, `role=${role}`);
      return reply.code(201).send({ user: publicUser(user) });
    } catch (err) {
      if (err instanceof IdentityConflictError) {
        return reply.code(409).send({ error: err.message });
      }
      throw err;
    }
  });

  app.get("/api/admin/users", async (request, reply) => {
    if (!requireManager(request, reply)) return;
    return { users: (await identity.listUsers()).map(publicUser) };
  });

  app.post("/api/admin/users/:id/disable", async (request, reply) => {
    if (!requireManager(request, reply)) return;
    const id = (request.params as { id?: string }).id ?? "";
    if (id === request.principal?.id) {
      return reply.code(400).send({ error: "you cannot disable your own account" });
    }
    const target = await identity.getUserById(id);
    if (!target) return reply.code(404).send({ error: "user not found" });
    if (target.role === "admin" && (await isLastActiveAdmin(identity, target))) {
      return reply.code(400).send({ error: "the last active administrator cannot be disabled" });
    }
    const user = await identity.setDisabled(id, true);
    // Tokens are invalidated BY the write; the turn already streaming is not.
    // Stop it and drop the account's harness children.
    const abortedRuns = await revokeAccount(app, options.environments, user);
    await auditAction(
      identity,
      requestActor(request),
      "admin.user_disabled",
      id,
      `abortedRuns=${abortedRuns}`,
    );
    log(`[enterprise] disabled ${target.email} (${abortedRuns} run(s) aborted)`);
    return { user: publicUser(user), abortedRuns };
  });

  app.post("/api/admin/users/:id/enable", async (request, reply) => {
    if (!requireManager(request, reply)) return;
    const id = (request.params as { id?: string }).id ?? "";
    const target = await identity.getUserById(id);
    if (!target) return reply.code(404).send({ error: "user not found" });
    const enabled = await identity.setDisabled(id, false);
    await auditAction(identity, requestActor(request), "admin.user_enabled", id);
    return { user: publicUser(enabled) };
  });

  app.post("/api/admin/users/:id/reset-password", async (request, reply) => {
    if (!requireManager(request, reply)) return;
    const id = (request.params as { id?: string }).id ?? "";
    const body = bodyOf(request);
    const password = typeof body.password === "string" ? body.password : "";
    if (password.length < MIN_PASSWORD_LENGTH) {
      return reply
        .code(400)
        .send({ error: `the password must be at least ${MIN_PASSWORD_LENGTH} characters` });
    }
    const target = await identity.getUserById(id);
    if (!target) return reply.code(404).send({ error: "user not found" });
    const updated = await identity.updatePassword(id, await hashPassword(password));
    // Every existing token is invalid now, but an in-flight turn is not.
    const abortedRuns = await revokeAccount(app, options.environments, updated);
    await auditAction(
      identity,
      requestActor(request),
      "admin.password_reset",
      id,
      `abortedRuns=${abortedRuns}`,
    );
    log(`[enterprise] reset the password of ${target.email} (${abortedRuns} run(s) aborted)`);
    return { ok: true, abortedRuns };
  });

  app.post("/api/admin/users/:id/role", async (request, reply) => {
    if (!requireManager(request, reply)) return;
    const id = (request.params as { id?: string }).id ?? "";
    const body = bodyOf(request);
    const role: UserRole | null = body.role === "admin" ? "admin" : body.role === "user" ? "user" : null;
    if (!role) return reply.code(400).send({ error: 'role must be "user" or "admin"' });
    const target = await identity.getUserById(id);
    if (!target) return reply.code(404).send({ error: "user not found" });
    if (target.role === "admin" && role === "user" && (await isLastActiveAdmin(identity, target))) {
      return reply.code(400).send({ error: "the last active administrator cannot be demoted" });
    }
    const changed = await identity.setRole(id, role);
    await auditAction(
      identity,
      requestActor(request),
      "admin.role_changed",
      id,
      `${target.role} -> ${role}`,
    );
    return { user: publicUser(changed) };
  });
}

function cookie(name: string, value: string, maxAgeSeconds: number, secure: boolean): string {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${
    secure ? "; Secure" : ""
  }`;
}

function publicUser(user: UserRow): {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  disabled: boolean;
} {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    disabled: user.disabled,
  };
}

function bodyOf(request: FastifyRequest): Record<string, unknown> {
  return request.body && typeof request.body === "object"
    ? (request.body as Record<string, unknown>)
    : {};
}

function requireManager(request: FastifyRequest, reply: FastifyReply): boolean {
  const principal = request.principal;
  if (!principal || !principal.roles.includes("manager")) {
    void reply.code(403).send({ error: "manager principal required" });
    return false;
  }
  return true;
}

async function currentUser(
  request: FastifyRequest,
  identity: IdentityStore,
): Promise<UserRow | null> {
  const principal = request.principal;
  if (!principal) return null;
  return identity.getUserById(principal.id);
}

async function isLastActiveAdmin(identity: IdentityStore, target: UserRow): Promise<boolean> {
  const admins = (await identity.listUsers()).filter(
    (user) => user.role === "admin" && !user.disabled,
  );
  return admins.length === 1 && admins[0]!.id === target.id;
}
