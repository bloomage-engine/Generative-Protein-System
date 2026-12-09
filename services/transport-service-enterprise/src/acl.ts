/**
 * The hosted ACL directory: the ONE membership choke point for record access.
 *
 * The service hands every record operation to `directory.forPrincipal(principal)`
 * (the single-user directory returns itself). Here that facade checks the
 * `project_members` table on EVERY method:
 *
 *   - non-member            → 404 (never an existence oracle)
 *   - viewer attempting write → 403
 *   - non-owner managing      → 403
 *
 * Sessions are private: the facade filters `listSessions`/`listRuns` to the
 * caller's own `session_owners` rows and refuses another user's session id.
 * The unscoped object refuses everything, so a route that forgets
 * `forPrincipal` fails loudly instead of silently bypassing membership.
 *
 * The record vocabulary itself is unchanged; this is a policy layer over the
 * single-user `RecordDirectory` (docs/design/multi-user-deployment.md §5).
 */
import {
  type Id,
  type Project,
  type Run,
  type Session,
  type Worktree,
} from "@gps/record";
import type { Principal } from "@gps/transport";
import type { ProjectRole, RecordDirectory } from "@gps/transport-service";
import type { IdentityStore } from "./identity.js";

/**
 * Local error types: the enterprise module must NOT import the service's error
 * classes at runtime (that is the ESM cycle). The service's error handler reads
 * `statusCode`, and the names match the service's classes for diagnostics.
 */
class AclAccessError extends Error {
  constructor(
    message: string,
    readonly statusCode: 403 | 404,
  ) {
    super(message);
    this.name = "ProjectAccessError";
  }
}

class AclSessionScopeError extends Error {
  readonly statusCode = 404;
  constructor(sessionId: string) {
    super(`session not found in this project/worktree: ${sessionId}`);
    this.name = "SessionScopeMismatchError";
  }
}

type Minimum = "read" | "write" | "manage";

export interface AclDirectoryOptions {
  /** The single-user directory over the deployment's record store. */
  base: RecordDirectory;
  identity: IdentityStore;
}

export function createAclDirectory(options: AclDirectoryOptions): RecordDirectory {
  const { base, identity } = options;

  const roleOf = (principal: Principal, projectId: Id): Promise<ProjectRole | null> =>
    identity.getMemberRole(projectId, principal.id);

  const requireRole = async (
    principal: Principal,
    projectId: Id,
    minimum: Minimum,
  ): Promise<ProjectRole> => {
    const role = await roleOf(principal, projectId);
    if (role === null) throw new AclAccessError("project not found", 404);
    if (minimum === "write" && role === "viewer") {
      throw new AclAccessError("this project is read-only for you", 403);
    }
    if (minimum === "manage" && role !== "owner") {
      throw new AclAccessError("only the project owner can do this", 403);
    }
    return role;
  };

  /** The caller's own session, in a Project they still belong to. */
  const ownSession = async (principal: Principal, sessionId: Id): Promise<Session> => {
    const session = await base.resolveSession(sessionId);
    if (!session) throw new AclAccessError("session not found", 404);
    await requireRole(principal, session.projectId, "read");
    const owner = await identity.getSessionOwner(sessionId);
    if (owner !== principal.id) throw new AclAccessError("session not found", 404);
    return session;
  };

  const scoped = (principal: Principal): RecordDirectory => {
    const directory: RecordDirectory = {
      forPrincipal: () => directory,
      roleOn: (_principal, projectId) => roleOf(principal, projectId),
      async assertSessionRead(sessionId): Promise<void> {
        const session = await base.resolveSession(sessionId);
        if (!session) return; // not created yet — the mount probe will own it
        await requireRole(principal, session.projectId, "read");
        const owner = await identity.getSessionOwner(sessionId);
        if (owner !== principal.id) {
          throw new AclAccessError("session not found", 404);
        }
      },

      async createProject(name): Promise<Project> {
        const project = await base.createProject(name);
        try {
          await identity.addMember(project.id, principal.id, "owner", principal.id);
        } catch (err) {
          // The record is authoritative: a Project with no owner would be
          // invisible forever, so roll it back.
          await base.deleteProject(project.id).catch(() => {});
          throw err;
        }
        return project;
      },

      async listProjects(opts): Promise<Project[]> {
        const mine = new Set(await identity.listProjectIds(principal.id));
        return (await base.listProjects(opts)).filter((project) => mine.has(project.id));
      },

      async renameProject(id, name) {
        await requireRole(principal, id, "manage");
        return base.renameProject(id, name);
      },
      async archiveProject(id) {
        await requireRole(principal, id, "manage");
        return base.archiveProject(id);
      },
      async unarchiveProject(id) {
        await requireRole(principal, id, "manage");
        return base.unarchiveProject(id);
      },
      async deleteProject(id): Promise<void> {
        await requireRole(principal, id, "manage");
        const sessions = await base.listSessions(id, { includeArchived: true });
        await base.deleteProject(id);
        await identity.removeSessionOwners(sessions.map((session) => session.id));
        await identity.removeProjectMembers(id);
      },

      async ensureWorktree(projectId): Promise<Worktree> {
        await requireRole(principal, projectId, "read");
        return base.ensureWorktree(projectId);
      },
      async findWorktree(projectId, id) {
        await requireRole(principal, projectId, "read");
        return base.findWorktree(projectId, id);
      },
      async requireWorktree(projectId, id) {
        await requireRole(principal, projectId, "read");
        return base.requireWorktree(projectId, id);
      },
      async mintWorktreeId(projectId, name) {
        await requireRole(principal, projectId, "write");
        return base.mintWorktreeId(projectId, name);
      },
      async addWorktree(projectId, input) {
        await requireRole(principal, projectId, "write");
        return base.addWorktree(projectId, input);
      },
      async listWorktrees(projectId, opts) {
        await requireRole(principal, projectId, "read");
        return base.listWorktrees(projectId, opts);
      },
      async renameWorktree(projectId, id, name) {
        await requireRole(principal, projectId, "write");
        return base.renameWorktree(projectId, id, name);
      },
      async archiveWorktree(projectId, id) {
        await requireRole(principal, projectId, "write");
        return base.archiveWorktree(projectId, id);
      },
      async unarchiveWorktree(projectId, id) {
        await requireRole(principal, projectId, "write");
        return base.unarchiveWorktree(projectId, id);
      },
      async deleteWorktree(projectId, id) {
        await requireRole(principal, projectId, "write");
        return base.deleteWorktree(projectId, id);
      },

      async createSession(projectId, opts): Promise<Session> {
        await requireRole(principal, projectId, "write");
        const session = await base.createSession(projectId, opts);
        await identity.recordSessionOwner(session.id, principal.id);
        return session;
      },

      async listSessions(projectId, opts): Promise<Session[]> {
        await requireRole(principal, projectId, "read");
        const mine = new Set(await identity.listSessionIds(principal.id));
        return (await base.listSessions(projectId, opts)).filter((session) => mine.has(session.id));
      },

      async renameSession(id, title) {
        await ownSession(principal, id);
        return base.renameSession(id, title);
      },
      async archiveSession(id) {
        await ownSession(principal, id);
        return base.archiveSession(id);
      },
      async unarchiveSession(id) {
        await ownSession(principal, id);
        return base.unarchiveSession(id);
      },
      async deleteSession(id): Promise<void> {
        await ownSession(principal, id);
        await base.deleteSession(id);
        await identity.removeSessionOwner(id);
      },

      async resolveSession(sessionKey): Promise<Session | null> {
        const session = await base.resolveSession(sessionKey);
        if (!session) return null;
        const owner = await identity.getSessionOwner(sessionKey);
        return owner === principal.id ? session : null;
      },

      async resolveOrCreateSession(projectId, sessionKey, worktreeId): Promise<Session> {
        const existing = await base.resolveSession(sessionKey);
        if (existing) {
          // `base` enforces the (Project, Worktree) scope; then ownership.
          const session = await base.resolveOrCreateSession(projectId, sessionKey, worktreeId);
          const owner = await identity.getSessionOwner(sessionKey);
          if (owner !== null && owner !== principal.id) {
            throw new AclSessionScopeError(sessionKey);
          }
          if (owner === null) await identity.recordSessionOwner(sessionKey, principal.id);
          return session;
        }
        // The mount probe may first-use-record an EMPTY session for a viewer
        // (they can read their own history); actually RUNNING is blocked by the
        // transport route's write check. An explicit session create above stays
        // editor+.
        await requireRole(principal, projectId, "read");
        const session = await base.resolveOrCreateSession(projectId, sessionKey, worktreeId);
        await identity.recordSessionOwner(session.id, principal.id);
        return session;
      },

      async listRuns(projectId): Promise<Run[]> {
        await requireRole(principal, projectId, "read");
        const mine = new Set(await identity.listSessionIds(principal.id));
        return (await base.listRuns(projectId)).filter((run) => mine.has(run.sessionId));
      },
    };
    return directory;
  };

  const unscoped = (method: string): never => {
    throw new Error(`unscoped directory access: ${method} (call forPrincipal first)`);
  };

  return {
    forPrincipal: (principal) => scoped(principal),
    roleOn: (principal, projectId) => roleOf(principal, projectId),
    assertSessionRead: () => unscoped("assertSessionRead"),
    createProject: () => unscoped("createProject"),
    listProjects: () => unscoped("listProjects"),
    renameProject: () => unscoped("renameProject"),
    archiveProject: () => unscoped("archiveProject"),
    unarchiveProject: () => unscoped("unarchiveProject"),
    deleteProject: () => unscoped("deleteProject"),
    ensureWorktree: () => unscoped("ensureWorktree"),
    findWorktree: () => unscoped("findWorktree"),
    requireWorktree: () => unscoped("requireWorktree"),
    mintWorktreeId: () => unscoped("mintWorktreeId"),
    addWorktree: () => unscoped("addWorktree"),
    listWorktrees: () => unscoped("listWorktrees"),
    renameWorktree: () => unscoped("renameWorktree"),
    archiveWorktree: () => unscoped("archiveWorktree"),
    unarchiveWorktree: () => unscoped("unarchiveWorktree"),
    deleteWorktree: () => unscoped("deleteWorktree"),
    createSession: () => unscoped("createSession"),
    listSessions: () => unscoped("listSessions"),
    renameSession: () => unscoped("renameSession"),
    archiveSession: () => unscoped("archiveSession"),
    unarchiveSession: () => unscoped("unarchiveSession"),
    deleteSession: () => unscoped("deleteSession"),
    resolveSession: () => unscoped("resolveSession"),
    resolveOrCreateSession: () => unscoped("resolveOrCreateSession"),
    listRuns: () => unscoped("listRuns"),
  };
}
