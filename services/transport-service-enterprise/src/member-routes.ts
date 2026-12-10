/**
 * The Project membership and share-link routes (owner-managed).
 *
 * These live beside the auth routes in the enterprise module because they read
 * the identity store's `project_members` / `share_links` tables — the same
 * tables the ACL directory enforces. The service's shared preHandler has already
 * resolved the caller; every route re-checks the role here.
 *
 * A share link is a high-entropy token whose HASH is stored; the plaintext is
 * shown to the creator once and never again. It grants a viewer/editor role and
 * is redeemable only by an authenticated account; revoking or expiring it makes
 * redemption a 404. The owner's role is never issued by a link (no second owner).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { EnvironmentProvider } from "@gps/transport";
import type { IdentityStore, ProjectRole, UserRow } from "./identity.js";
import { normalizeEmail } from "./identity.js";
import { auditAction, requestActor } from "./audit.js";
import { revokeProjectAccess } from "./revocation.js";

export interface MemberRoutesOptions {
  identity: IdentityStore;
  /**
   * The deployment's environments, so a removed (or downgraded-to-viewer)
   * member's live runs stop and their warm harness child goes with them.
   * Absent = only the ACL changes (a unit test with a bare app).
   */
  environments?: EnvironmentProvider;
  /** The Project's display name (the record store); absent = the id. */
  projectNameOf?: (projectId: string) => Promise<string>;
}

const ASSIGNABLE_ROLES: ReadonlySet<ProjectRole> = new Set<ProjectRole>(["viewer", "editor"]);

export function registerMemberRoutes(
  app: FastifyInstance,
  options: MemberRoutesOptions,
): void {
  const { identity } = options;
  const projectNameOf = options.projectNameOf ?? ((projectId: string) => Promise.resolve(projectId));

  const projectIdOf = (request: FastifyRequest): string =>
    (request.params as { id?: string }).id ?? "";

  const roleOf = (request: FastifyRequest, projectId: string): Promise<ProjectRole | null> => {
    const principal = request.principal;
    return principal ? identity.getMemberRole(projectId, principal.id) : Promise.resolve(null);
  };

  /** A non-member is a 404; a member with too low a role is a 403. */
  const requireRole = async (
    request: FastifyRequest,
    reply: FastifyReply,
    projectId: string,
    minimum: "member" | "owner",
  ): Promise<ProjectRole | null> => {
    const role = await roleOf(request, projectId);
    if (role === null) {
      await reply.code(404).send({ error: "project not found" });
      return null;
    }
    if (minimum === "owner" && role !== "owner") {
      await reply.code(403).send({ error: "only the project owner can do this" });
      return null;
    }
    return role;
  };

  app.get("/api/projects/:id/members", async (request, reply) => {
    const projectId = projectIdOf(request);
    const role = await requireRole(request, reply, projectId, "member");
    if (role === null) return;
    const members = await Promise.all(
      (await identity.listMembers(projectId)).map(async (member) => {
        const user = await identity.getUserById(member.userId);
        return {
          userId: member.userId,
          role: member.role,
          email: user?.email ?? "",
          displayName: user?.displayName ?? member.userId,
        };
      }),
    );
    return { members, role };
  });

  app.post("/api/projects/:id/members", async (request, reply) => {
    const projectId = projectIdOf(request);
    const role = await requireRole(request, reply, projectId, "owner");
    if (role === null) return;
    const body = bodyOf(request);
    const email = typeof body.email === "string" ? normalizeEmail(body.email) : "";
    const targetRole = parseAssignableRole(body.role);
    if (!email || !targetRole) {
      return reply
        .code(400)
        .send({ error: 'email and role ("viewer" or "editor") are required' });
    }
    const user: UserRow | null = await identity.getUserByEmail(email);
    if (!user) {
      return reply.code(404).send({
        error: "no account with that email — share a join link instead",
      });
    }
    if (user.disabled) {
      return reply.code(400).send({ error: "that account is disabled" });
    }
    await identity.addMember(projectId, user.id, targetRole, request.principal!.id);
    await auditAction(
      identity,
      requestActor(request),
      "member.added",
      projectId,
      `user=${user.id} role=${targetRole}`,
    );
    return { member: { userId: user.id, email: user.email, displayName: user.displayName, role: targetRole } };
  });

  app.patch("/api/projects/:id/members/:userId", async (request, reply) => {
    const projectId = projectIdOf(request);
    const role = await requireRole(request, reply, projectId, "owner");
    if (role === null) return;
    const userId = (request.params as { userId?: string }).userId ?? "";
    const targetRole = parseAssignableRole(bodyOf(request).role);
    if (!targetRole) {
      return reply.code(400).send({ error: 'role must be "viewer" or "editor"' });
    }
    const current = await identity.getMemberRole(projectId, userId);
    if (current === null) return reply.code(404).send({ error: "member not found" });
    if (current === "owner") {
      return reply.code(400).send({ error: "ownership transfer is not supported yet" });
    }
    await identity.addMember(projectId, userId, targetRole, request.principal!.id);
    await auditAction(
      identity,
      requestActor(request),
      "member.role_changed",
      projectId,
      `user=${userId} ${current} -> ${targetRole}`,
    );
    // A viewer may not drive the agent, so a downgrade stops what is running.
    let abortedRuns = 0;
    if (targetRole === "viewer") {
      const user = await identity.getUserById(userId);
      if (user) abortedRuns = await revokeProjectAccess(app, options.environments, user, projectId);
    }
    return { ok: true, role: targetRole, abortedRuns };
  });

  app.delete("/api/projects/:id/members/:userId", async (request, reply) => {
    const projectId = projectIdOf(request);
    const role = await requireRole(request, reply, projectId, "owner");
    if (role === null) return;
    const userId = (request.params as { userId?: string }).userId ?? "";
    const current = await identity.getMemberRole(projectId, userId);
    if (current === null) return reply.code(404).send({ error: "member not found" });
    if (current === "owner") {
      return reply.code(400).send({ error: "the owner cannot be removed; transfer is not supported yet" });
    }
    await identity.removeMember(projectId, userId);
    const removed = await identity.getUserById(userId);
    const abortedRuns = removed
      ? await revokeProjectAccess(app, options.environments, removed, projectId)
      : 0;
    await auditAction(
      identity,
      requestActor(request),
      "member.removed",
      projectId,
      `user=${userId} abortedRuns=${abortedRuns}`,
    );
    return { ok: true, abortedRuns };
  });

  app.get("/api/projects/:id/share-links", async (request, reply) => {
    const projectId = projectIdOf(request);
    const role = await requireRole(request, reply, projectId, "owner");
    if (role === null) return;
    return { links: await identity.listShareLinks(projectId) };
  });

  app.post("/api/projects/:id/share-links", async (request, reply) => {
    const projectId = projectIdOf(request);
    const role = await requireRole(request, reply, projectId, "owner");
    if (role === null) return;
    const body = bodyOf(request);
    const targetRole = parseAssignableRole(body.role);
    if (!targetRole) {
      return reply.code(400).send({ error: 'role must be "viewer" or "editor"' });
    }
    const expiresAt =
      typeof body.expiresAt === "string" && body.expiresAt !== "" ? body.expiresAt : undefined;
    const link = await identity.createShareLink({
      projectId,
      role: targetRole,
      createdBy: request.principal!.id,
      ...(expiresAt ? { expiresAt } : {}),
    });
    await auditAction(
      identity,
      requestActor(request),
      "share_link.created",
      projectId,
      `id=${link.id} role=${targetRole}`,
    );
    return reply.code(201).send({ id: link.id, token: link.token, role: targetRole });
  });

  app.post("/api/projects/:id/share-links/:linkId/revoke", async (request, reply) => {
    const projectId = projectIdOf(request);
    const role = await requireRole(request, reply, projectId, "owner");
    if (role === null) return;
    const linkId = (request.params as { linkId?: string }).linkId ?? "";
    await identity.revokeShareLink(projectId, linkId);
    await auditAction(
      identity,
      requestActor(request),
      "share_link.revoked",
      projectId,
      `id=${linkId}`,
    );
    return { ok: true };
  });

  app.post("/api/projects/:id/invites", async (request, reply) => {
    const projectId = projectIdOf(request);
    const role = await requireRole(request, reply, projectId, "owner");
    if (role === null) return;
    const body = bodyOf(request);
    const email = typeof body.email === "string" ? normalizeEmail(body.email) : "";
    const targetRole = parseAssignableRole(body.role);
    if (!email || !targetRole) {
      return reply
        .code(400)
        .send({ error: 'email and role ("viewer" or "editor") are required' });
    }
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const invite = await identity.createInvite({
      projectId,
      email,
      role: targetRole,
      createdBy: request.principal!.id,
      expiresAt,
    });
    await auditAction(
      identity,
      requestActor(request),
      "invite.created",
      projectId,
      `id=${invite.id} email=${email} role=${targetRole}`,
    );
    return reply.code(201).send({ id: invite.id, token: invite.token, email, role: targetRole });
  });

  app.get("/api/invites", async (request, reply) => {
    const principal = request.principal;
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const user = await identity.getUserById(principal.id);
    if (!user) return reply.code(401).send({ error: "unauthorized" });
    const rows = await identity.listPendingInvites(user.email);
    const invites = await Promise.all(
      rows.map(async (invite) => {
        const inviter = await identity.getUserById(invite.createdBy);
        return {
          id: invite.id,
          projectId: invite.projectId,
          projectName: await projectNameOf(invite.projectId),
          role: invite.role,
          invitedBy: inviter?.displayName ?? invite.createdBy,
          createdAt: invite.createdAt,
          expiresAt: invite.expiresAt,
        };
      }),
    );
    return { invites };
  });

  app.post("/api/invites/:id/accept", async (request, reply) => {
    const principal = request.principal;
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const id = (request.params as { id?: string }).id ?? "";
    const accepted = await identity.acceptInvite(id, principal.id);
    if (!accepted) {
      return reply.code(404).send({ error: "the invitation is invalid or already resolved" });
    }
    await auditAction(
      identity,
      requestActor(request),
      "invite.accepted",
      accepted.projectId,
      `id=${id} role=${accepted.role}`,
    );
    return accepted;
  });

  app.post("/api/invites/:id/decline", async (request, reply) => {
    const principal = request.principal;
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const id = (request.params as { id?: string }).id ?? "";
    const declined = await identity.declineInvite(id, principal.id);
    if (!declined) {
      return reply.code(404).send({ error: "the invitation is invalid or already resolved" });
    }
    await auditAction(identity, requestActor(request), "invite.declined", null, `id=${id}`);
    return { ok: true };
  });

  app.post("/api/invites/accept-link", async (request, reply) => {
    const principal = request.principal;
    if (!principal) return reply.code(401).send({ error: "unauthorized" });
    const token = bodyOf(request).token;
    if (typeof token !== "string" || token === "") {
      return reply.code(400).send({ error: "token is required" });
    }
    // One redemption route for both link kinds: an open share link joins any
    // signed-in account; an email invite only joins the matching address.
    const redeemed =
      (await identity.redeemShareLink(token, principal.id)) ??
      (await identity.redeemInviteToken(token, principal.id));
    if (!redeemed) {
      return reply.code(404).send({ error: "the link is invalid, expired, or revoked" });
    }
    await auditAction(
      identity,
      requestActor(request),
      "invite.link_accepted",
      redeemed.projectId,
      `role=${redeemed.role}`,
    );
    return { projectId: redeemed.projectId, role: redeemed.role };
  });
}

function bodyOf(request: FastifyRequest): Record<string, unknown> {
  return request.body && typeof request.body === "object"
    ? (request.body as Record<string, unknown>)
    : {};
}

function parseAssignableRole(value: unknown): ProjectRole | null {
  return typeof value === "string" && ASSIGNABLE_ROLES.has(value as ProjectRole)
    ? (value as ProjectRole)
    : null;
}
