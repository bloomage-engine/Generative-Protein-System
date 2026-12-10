/**
 * Audit helpers: one call per state change, so "who did what" is answerable
 * after the fact (docs/design/multi-user-deployment.md §10.5).
 *
 * The store's `audit` is best-effort by contract — a failed audit write must
 * never fail the action it records — so every route can call this without a
 * try/catch. The actor's EMAIL is resolved here (a principal carries only the
 * id); pass it when the route already has the row and skip the lookup.
 *
 * Never log a secret: no passwords, no keys, no tokens. Invite/share-link
 * actions log the row id, never the plaintext token.
 */
import type { IdentityStore } from "./identity.js";

export interface AuditActor {
  id?: string | null;
  email?: string | null;
}

/**
 * Record one action. `action` is a dotted name (`member.removed`); `target` is
 * the id acted on (usually the Project id), and `detail` carries the rest
 * (`user=<id> role=viewer`).
 */
export async function auditAction(
  identity: IdentityStore,
  actor: AuditActor,
  action: string,
  target?: string | null,
  detail?: string | null,
): Promise<void> {
  const id = actor.id ?? null;
  const email =
    actor.email ??
    (id === null ? null : ((await identity.getUserById(id).catch(() => null))?.email ?? null));
  await identity.audit({
    actorId: id,
    actorEmail: email,
    action,
    target: target ?? null,
    detail: detail ?? null,
  });
}

/** The actor of a Fastify request (the shared preHandler filled it). */
export function requestActor(request: { principal: { id: string } | null }): AuditActor {
  return { id: request.principal?.id ?? null };
}
