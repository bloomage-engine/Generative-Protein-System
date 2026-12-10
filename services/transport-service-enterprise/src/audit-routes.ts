/**
 * The audit log's read surface (manager-only).
 *
 * `audit_log` is append-only and written by the routes themselves through
 * `auditAction`; this file only reads it, newest first, with optional filters.
 * There is deliberately no write or delete route: an audit trail the audited
 * administrator can edit is not an audit trail.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { IdentityStore } from "./identity.js";

export interface AuditRoutesOptions {
  identity: IdentityStore;
}

export function registerAuditRoutes(app: FastifyInstance, options: AuditRoutesOptions): void {
  const { identity } = options;

  app.get("/api/admin/audit", async (request, reply) => {
    if (!requireManager(request, reply)) return;
    const query = request.query as {
      limit?: unknown;
      offset?: unknown;
      action?: unknown;
      actorId?: unknown;
    };
    const limit = boundedInt(query.limit, 1, 500) ?? 100;
    const offset = boundedInt(query.offset, 0, 10_000_000) ?? 0;
    const action = typeof query.action === "string" && query.action !== "" ? query.action : undefined;
    const actorId =
      typeof query.actorId === "string" && query.actorId !== "" ? query.actorId : undefined;
    const entries = await identity.listAudit({
      limit,
      offset,
      ...(action ? { action } : {}),
      ...(actorId ? { actorId } : {}),
    });
    return { entries, limit, offset };
  });
}

function boundedInt(value: unknown, min: number, max: number): number | null {
  const parsed =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

function requireManager(request: FastifyRequest, reply: FastifyReply): boolean {
  const principal = request.principal;
  if (!principal || !principal.roles.includes("manager")) {
    void reply.code(403).send({ error: "manager principal required" });
    return false;
  }
  return true;
}
