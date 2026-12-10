/**
 * Mid-flight revocation: stopping work whose authorization just went away.
 *
 * Revoking access is two steps, and the second one is the one that is easy to
 * forget:
 *
 * 1. The identity/ACL write (`project_members` / `users.disabled` /
 *    `token_version`), which every SUBSEQUENT request already enforces.
 * 2. Stopping what is ALREADY running. A conversation streams for minutes; a
 *    removed member would otherwise keep driving the agent (and the company
 *    model pool) until that turn happened to end.
 *
 * Step 2 must go through the run registry, never through an environment
 * acquisition: acquiring BUILDS an adapter (for dsh, a harness child), so
 * "find the run" would spawn the very child it means to stop. The registry
 * holds each live run's own adapter, so the abort is immediate. Afterwards the
 * environment is released too, so a revoked member keeps no warm process and no
 * cached workspace handle.
 *
 * Everything here is best-effort: the ACL change is authoritative and already
 * written, so a runtime that cannot cancel must not turn the revocation into a
 * 500.
 */
import type { FastifyInstance } from "fastify";
import type { EnvironmentProvider, Principal } from "@gps/transport";
import type { RunRegistry, RunRevokeSelector } from "@gps/transport-service";
import type { UserRow } from "./identity.js";

/** The registry decorator, or nothing (a bare app in a unit test). */
function registryOf(app: FastifyInstance): RunRegistry | undefined {
  return (app as FastifyInstance & { runRegistry?: RunRegistry }).runRegistry;
}

function principalOf(user: UserRow): Principal {
  return {
    id: user.id,
    tenant: user.id,
    displayName: user.displayName,
    roles: user.role === "admin" ? ["researcher", "manager"] : ["researcher"],
    local: false,
  };
}

/** Abort the live runs the selector now forbids; returns how many were aborted. */
export function revokeRuns(app: FastifyInstance, selector: RunRevokeSelector): number {
  return registryOf(app)?.revoke(selector) ?? 0;
}

/**
 * A member lost access to ONE Project: abort that Project's runs for the user,
 * then drop the Project's environment so no harness child stays warm.
 */
export async function revokeProjectAccess(
  app: FastifyInstance,
  environments: EnvironmentProvider | undefined,
  user: UserRow,
  projectId: string,
): Promise<number> {
  const aborted = revokeRuns(app, { projectId, tenant: user.id });
  if (environments?.release) {
    try {
      await environments.release(principalOf(user), projectId);
    } catch (err) {
      console.error(`[enterprise] releasing ${user.id}/${projectId} failed`, err);
    }
  }
  return aborted;
}

/**
 * An account was disabled or had every token invalidated: abort everything it
 * is running and tear down all of its environments.
 */
export async function revokeAccount(
  app: FastifyInstance,
  environments: EnvironmentProvider | undefined,
  user: UserRow,
): Promise<number> {
  const aborted = revokeRuns(app, { tenant: user.id });
  try {
    await environments?.dispose(principalOf(user));
  } catch (err) {
    console.error(`[enterprise] disposing ${user.id} failed`, err);
  }
  return aborted;
}
