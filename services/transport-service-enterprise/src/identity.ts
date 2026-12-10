/// <reference path="./node-sqlite.d.ts" />
/**
 * The hosted identity store: accounts and their credential state.
 *
 * This is the ONE table set the enterprise module owns directly (the record
 * vocabulary stays in the `RecordStore` seam). It is deliberately tiny — the
 * design's membership/invite/share/ledger tables land in later slices — but
 * every column here is already the one the design names
 * (docs/design/multi-user-deployment.md §3.1, §4.2).
 *
 * SQLite is the store because the service is one process on one server: WAL
 * mode, no network dependency, and a backup is one file. `node:sqlite` ships
 * with Node 22.5+ (the deployment's Node 24 has it), so this adds no native
 * dependency.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type UserRole = "user" | "admin";

/** A member's role on one Project (same union as the service's `ProjectRole`). */
export type ProjectRole = "owner" | "editor" | "viewer";

export interface MemberRow {
  projectId: string;
  userId: string;
  role: ProjectRole;
  addedBy: string | null;
  addedAt: string;
}

/** A Project share link (the plaintext token is returned once, never stored). */
export interface ShareLinkRow {
  id: string;
  projectId: string;
  role: ProjectRole;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}

/** The default daily point grant when a user has no allowance row. */
export const DEFAULT_DAILY_POINTS = 100;

export interface UsageRow {
  userId: string;
  points: number;
  inputTokens: number;
  outputTokens: number;
  calls: number;
}

export interface ModelPrice {
  provider: string;
  model: string;
  input: number;
  output: number;
}

/** An email-bound invitation (only the matching account can accept it). */
export interface InviteRow {
  id: string;
  projectId: string;
  email: string;
  role: ProjectRole;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
}

/** One append-only audit row: who did what, to what, when. */
export interface AuditInput {
  actorId?: string | null;
  actorEmail?: string | null;
  /** A dotted action name, e.g. `member.removed`. */
  action: string;
  /** The thing acted on (user id, project id, provider/model, …). */
  target?: string | null;
  /** Free-form extra context. NEVER a secret. */
  detail?: string | null;
}

export interface AuditRow {
  id: number;
  at: string;
  actorId: string | null;
  actorEmail: string | null;
  action: string;
  target: string | null;
  detail: string | null;
}

export interface UserRow {
  id: string;
  email: string;
  displayName: string;
  passwordHash: string;
  role: UserRole;
  disabled: boolean;
  tokenVersion: number;
  createdAt: string;
}

export interface CreateUserInput {
  email: string;
  displayName: string;
  passwordHash: string;
  role?: UserRole;
}

/** A duplicate email is a caller mistake, not a server fault. */
export class IdentityConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdentityConflictError";
  }
}

export interface IdentityStore {
  createUser(input: CreateUserInput): Promise<UserRow>;
  getUserByEmail(email: string): Promise<UserRow | null>;
  getUserById(id: string): Promise<UserRow | null>;
  listUsers(): Promise<UserRow[]>;
  countUsers(): Promise<number>;
  /** Replace the hash and invalidate every existing token (bump `token_version`). */
  updatePassword(id: string, passwordHash: string): Promise<UserRow>;
  /** Disable/enable an account; disabling also invalidates its tokens. */
  setDisabled(id: string, disabled: boolean): Promise<UserRow>;
  /** Change the system role; bumps `token_version` so the new role takes effect. */
  setRole(id: string, role: UserRole): Promise<UserRow>;
  // -- Project membership + session ownership (the ACL's data) ---------------
  addMember(
    projectId: string,
    userId: string,
    role: ProjectRole,
    addedBy?: string,
  ): Promise<void>;
  getMemberRole(projectId: string, userId: string): Promise<ProjectRole | null>;
  listMembers(projectId: string): Promise<MemberRow[]>;
  listProjectIds(userId: string): Promise<string[]>;
  removeMember(projectId: string, userId: string): Promise<void>;
  removeProjectMembers(projectId: string): Promise<void>;
  recordSessionOwner(sessionId: string, userId: string): Promise<void>;
  getSessionOwner(sessionId: string): Promise<string | null>;
  listSessionIds(userId: string): Promise<string[]>;
  removeSessionOwner(sessionId: string): Promise<void>;
  removeSessionOwners(sessionIds: readonly string[]): Promise<void>;
  // -- Share links (the owner-issued join links) ------------------------------
  /** Mint a link; the plaintext token is returned ONCE and only its hash is stored. */
  createShareLink(input: {
    projectId: string;
    role: ProjectRole;
    createdBy: string;
    expiresAt?: string;
  }): Promise<{ id: string; token: string }>;
  listShareLinks(projectId: string): Promise<ShareLinkRow[]>;
  revokeShareLink(projectId: string, id: string): Promise<void>;
  /** Resolve a link for an authenticated user and join them (idempotent). */
  redeemShareLink(token: string, userId: string): Promise<{ projectId: string; role: ProjectRole } | null>;
  // -- Email invitations (bound to one address) ------------------------------
  createInvite(input: {
    projectId: string;
    email: string;
    role: ProjectRole;
    createdBy: string;
    expiresAt?: string;
  }): Promise<{ id: string; token: string }>;
  /** Open (pending, unexpired) invites for one email address. */
  listPendingInvites(email: string): Promise<InviteRow[]>;
  /** Accept by id; the caller's email must match the invite. */
  acceptInvite(id: string, userId: string): Promise<{ projectId: string; role: ProjectRole } | null>;
  declineInvite(id: string, userId: string): Promise<boolean>;
  /** Redeem an email invite's link token (same email check). */
  redeemInviteToken(token: string, userId: string): Promise<{ projectId: string; role: ProjectRole } | null>;
  // -- Model usage / points (the admin quota ledger) --------------------------
  /** The user's daily pool grant (default 100). */
  dailyAllowance(userId: string): Promise<number>;
  setDailyAllowance(userId: string, points: number, updatedBy?: string): Promise<void>;
  /** Points charged today (pool channel only). */
  usedPoints(userId: string, day: string): Promise<number>;
  /** Company-wide points charged today (pool channel only). */
  companyPoints(day: string): Promise<number>;
  usageReport(day: string): Promise<UsageRow[]>;
  /** Current price in points per 1k tokens (default 1/1). */
  priceFor(provider: string, model: string): Promise<{ input: number; output: number }>;
  setPrice(provider: string, model: string, input: number, output: number): Promise<void>;
  listPrices(): Promise<ModelPrice[]>;
  charge(input: {
    userId: string;
    day: string;
    provider: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    points: number;
  }): Promise<void>;
  /** Providers the user has switched to their own key. */
  listByoProviders(userId: string): Promise<string[]>;
  setByoProvider(userId: string, provider: string, enabled: boolean): Promise<void>;
  // -- Audit log (append-only; survives account deletion) ---------------------
  /**
   * Append one audit row. NEVER throws: an audit write must not fail the action
   * it records (a failed login audit must not turn a 401 into a 500).
   */
  audit(input: AuditInput): Promise<void>;
  /** Newest first, with optional action/actor filters. */
  listAudit(options?: {
    limit?: number;
    offset?: number;
    action?: string;
    actorId?: string;
  }): Promise<AuditRow[]>;
  close(): void;
}

export interface IdentityStoreOptions {
  /** Injectable clock so tests are deterministic. */
  now?: () => string;
  /** Injectable id factory so tests are deterministic. */
  newId?: () => string;
}

/** The single canonical spelling of an email, everywhere. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function openIdentityStore(
  path: string,
  options: IdentityStoreOptions = {},
): IdentityStore {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            TEXT PRIMARY KEY,
      email         TEXT NOT NULL UNIQUE,
      display_name  TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role          TEXT NOT NULL CHECK (role IN ('user','admin')),
      disabled      INTEGER NOT NULL DEFAULT 0,
      token_version INTEGER NOT NULL DEFAULT 1,
      created_at    TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS project_members (
      project_id TEXT NOT NULL,
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role       TEXT NOT NULL CHECK (role IN ('owner','editor','viewer')),
      added_by   TEXT,
      added_at   TEXT NOT NULL,
      PRIMARY KEY (project_id, user_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS project_one_owner
      ON project_members(project_id) WHERE role = 'owner';
    CREATE TABLE IF NOT EXISTS session_owners (
      session_id TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS share_links (
      id         TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      role       TEXT NOT NULL CHECK (role IN ('viewer','editor')),
      token_hash TEXT NOT NULL UNIQUE,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      revoked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS invites (
      id          TEXT PRIMARY KEY,
      project_id  TEXT NOT NULL,
      email       TEXT NOT NULL,
      role        TEXT NOT NULL CHECK (role IN ('viewer','editor')),
      token_hash  TEXT NOT NULL UNIQUE,
      created_by  TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      expires_at  TEXT,
      accepted_by TEXT,
      accepted_at TEXT,
      declined_at TEXT,
      revoked_at  TEXT
    );
    CREATE INDEX IF NOT EXISTS invites_email ON invites(email);
    CREATE TABLE IF NOT EXISTS user_allowances (
      user_id      TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      daily_points INTEGER NOT NULL DEFAULT 100,
      updated_by   TEXT,
      updated_at   TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_prices (
      provider            TEXT NOT NULL,
      model               TEXT NOT NULL,
      input_points_per_1k INTEGER NOT NULL,
      output_points_per_1k INTEGER NOT NULL,
      updated_at          TEXT NOT NULL,
      PRIMARY KEY (provider, model)
    );
    CREATE TABLE IF NOT EXISTS usage_ledger (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id            TEXT NOT NULL,
      day                TEXT NOT NULL,
      provider           TEXT NOT NULL,
      model              TEXT NOT NULL,
      input_tokens       INTEGER NOT NULL DEFAULT 0,
      output_tokens      INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      points             INTEGER NOT NULL,
      channel            TEXT NOT NULL DEFAULT 'pool' CHECK (channel IN ('pool','byok')),
      at                 TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS usage_ledger_user_day ON usage_ledger(user_id, day);
    CREATE INDEX IF NOT EXISTS usage_ledger_day ON usage_ledger(day);
    CREATE TABLE IF NOT EXISTS user_byo_providers (
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider   TEXT NOT NULL,
      enabled_at TEXT NOT NULL,
      PRIMARY KEY (user_id, provider)
    );
    -- Deliberately no foreign keys: the log outlives the account/project it
    -- names (a deleted user's history must not vanish with the row).
    CREATE TABLE IF NOT EXISTS audit_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      at          TEXT NOT NULL,
      actor_id    TEXT,
      actor_email TEXT,
      action      TEXT NOT NULL,
      target      TEXT,
      detail      TEXT
    );
    CREATE INDEX IF NOT EXISTS audit_log_at ON audit_log(at);
    CREATE INDEX IF NOT EXISTS audit_log_action ON audit_log(action);
  `);

  const now = options.now ?? (() => new Date().toISOString());
  const newId =
    options.newId ?? (() => `user-${randomBytes(12).toString("hex")}`);

  const getUserById = async (id: string): Promise<UserRow | null> => {
    const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    return row ? toUser(row) : null;
  };

  /** An invite that can still be accepted: not revoked/declined/accepted/expired. */
  const isOpenInvite = (row: Record<string, unknown>): boolean => {
    if (row["revoked_at"] != null || row["accepted_at"] != null || row["declined_at"] != null) {
      return false;
    }
    const expiresAt = row["expires_at"];
    return !(typeof expiresAt === "string" && expiresAt <= now());
  };

  const memberRoleOf = (projectId: string, userId: string): ProjectRole | null => {
    const row = db
      .prepare("SELECT role FROM project_members WHERE project_id = ? AND user_id = ?")
      .get(projectId, userId);
    return row ? toRole(row["role"]) : null;
  };

  const addMemberRow = (
    projectId: string,
    userId: string,
    role: ProjectRole,
    addedBy: string | null,
  ): void => {
    db.prepare(
      `INSERT INTO project_members (project_id, user_id, role, added_by, added_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id, user_id) DO UPDATE SET role = excluded.role`,
    ).run(projectId, userId, role, addedBy, now());
  };

  /** Accept one invite row for a user whose verified email matches it. */
  const acceptInviteRow = async (
    row: Record<string, unknown>,
    userId: string,
  ): Promise<{ projectId: string; role: ProjectRole } | null> => {
    const user = await getUserById(userId);
    if (!user || normalizeEmail(user.email) !== String(row["email"])) return null;
    const projectId = String(row["project_id"]);
    const role = toRole(row["role"]);
    const existing = memberRoleOf(projectId, userId);
    if (existing === null) addMemberRow(projectId, userId, role, String(row["created_by"]));
    db.prepare("UPDATE invites SET accepted_by = ?, accepted_at = ? WHERE id = ?").run(
      userId,
      now(),
      String(row["id"]),
    );
    return { projectId, role: existing ?? role };
  };

  /**
   * Accept or re-open an invite: the same account that already accepted it gets
   * the same membership again (idempotent redemption); anyone else gets null.
   */
  const resolveInviteFor = async (
    row: Record<string, unknown>,
    userId: string,
  ): Promise<{ projectId: string; role: ProjectRole } | null> => {
    if (row["accepted_at"] != null) {
      if (String(row["accepted_by"]) !== userId) return null;
      const projectId = String(row["project_id"]);
      const role = memberRoleOf(projectId, userId);
      return role === null ? null : { projectId, role };
    }
    if (!isOpenInvite(row)) return null;
    return acceptInviteRow(row, userId);
  };

  const requireUser = async (id: string): Promise<UserRow> => {
    const user = await getUserById(id);
    if (!user) throw new Error(`user not found: ${id}`);
    return user;
  };

  return {
    async createUser(input) {
      const email = normalizeEmail(input.email);
      if (!email.includes("@")) throw new IdentityConflictError("a valid email is required");
      const displayName = input.displayName.trim();
      if (!displayName) throw new IdentityConflictError("a display name is required");
      const id = newId();
      const createdAt = now();
      try {
        db.prepare(
          `INSERT INTO users
             (id, email, display_name, password_hash, role, disabled, token_version, created_at)
           VALUES (?, ?, ?, ?, ?, 0, 1, ?)`,
        ).run(id, email, displayName, input.passwordHash, input.role ?? "user", createdAt);
      } catch (err) {
        if (String((err as Error).message).includes("UNIQUE")) {
          throw new IdentityConflictError(`email already in use: ${email}`);
        }
        throw err;
      }
      return (await getUserById(id))!;
    },

    async getUserByEmail(email) {
      const row = db.prepare("SELECT * FROM users WHERE email = ?").get(normalizeEmail(email));
      return row ? toUser(row) : null;
    },

    getUserById,

    async listUsers() {
      return db
        .prepare("SELECT * FROM users ORDER BY created_at ASC, id ASC")
        .all()
        .map(toUser);
    },

    async countUsers() {
      const row = db.prepare("SELECT COUNT(*) AS n FROM users").get();
      return Number(row?.["n"] ?? 0);
    },

    async updatePassword(id, passwordHash) {
      db.prepare(
        "UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?",
      ).run(passwordHash, id);
      return requireUser(id);
    },

    async setDisabled(id, disabled) {
      const flag = disabled ? 1 : 0;
      db.prepare(
        `UPDATE users
            SET token_version = token_version + CASE WHEN ? = 1 AND disabled = 0 THEN 1 ELSE 0 END,
                disabled = ?
          WHERE id = ?`,
      ).run(flag, flag, id);
      return requireUser(id);
    },

    async setRole(id, role) {
      db.prepare(
        "UPDATE users SET role = ?, token_version = token_version + 1 WHERE id = ?",
      ).run(role, id);
      return requireUser(id);
    },

    async addMember(projectId, userId, role, addedBy) {
      addMemberRow(projectId, userId, role, addedBy ?? null);
    },

    async getMemberRole(projectId, userId) {
      return memberRoleOf(projectId, userId);
    },

    async listMembers(projectId) {
      return db
        .prepare("SELECT * FROM project_members WHERE project_id = ? ORDER BY added_at ASC, user_id ASC")
        .all(projectId)
        .map(toMember);
    },

    async listProjectIds(userId) {
      return db
        .prepare("SELECT project_id FROM project_members WHERE user_id = ? ORDER BY added_at ASC")
        .all(userId)
        .map((row) => String(row["project_id"]));
    },

    async removeMember(projectId, userId) {
      db.prepare("DELETE FROM project_members WHERE project_id = ? AND user_id = ?").run(
        projectId,
        userId,
      );
    },

    async removeProjectMembers(projectId) {
      db.prepare("DELETE FROM project_members WHERE project_id = ?").run(projectId);
    },

    async recordSessionOwner(sessionId, userId) {
      db.prepare(
        `INSERT INTO session_owners (session_id, user_id, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO NOTHING`,
      ).run(sessionId, userId, now());
    },

    async getSessionOwner(sessionId) {
      const row = db
        .prepare("SELECT user_id FROM session_owners WHERE session_id = ?")
        .get(sessionId);
      return row ? String(row["user_id"]) : null;
    },

    async listSessionIds(userId) {
      return db
        .prepare("SELECT session_id FROM session_owners WHERE user_id = ?")
        .all(userId)
        .map((row) => String(row["session_id"]));
    },

    async removeSessionOwner(sessionId) {
      db.prepare("DELETE FROM session_owners WHERE session_id = ?").run(sessionId);
    },

    async removeSessionOwners(sessionIds) {
      const statement = db.prepare("DELETE FROM session_owners WHERE session_id = ?");
      for (const sessionId of sessionIds) statement.run(sessionId);
    },

    async createShareLink(input) {
      const id = `link-${randomBytes(10).toString("hex")}`;
      const token = randomBytes(32).toString("base64url");
      db.prepare(
        `INSERT INTO share_links
           (id, project_id, role, token_hash, created_by, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.projectId,
        input.role === "editor" ? "editor" : "viewer",
        sha256(token),
        input.createdBy,
        now(),
        input.expiresAt ?? null,
      );
      return { id, token };
    },

    async listShareLinks(projectId) {
      return db
        .prepare("SELECT * FROM share_links WHERE project_id = ? ORDER BY created_at DESC, id DESC")
        .all(projectId)
        .map(toShareLink);
    },

    async revokeShareLink(projectId, id) {
      db.prepare(
        "UPDATE share_links SET revoked_at = ? WHERE id = ? AND project_id = ? AND revoked_at IS NULL",
      ).run(now(), id, projectId);
    },

    async redeemShareLink(token, userId) {
      const row = db
        .prepare("SELECT * FROM share_links WHERE token_hash = ?")
        .get(sha256(token));
      if (!row) return null;
      if (row["revoked_at"] !== null) return null;
      const expiresAt = row["expires_at"];
      if (typeof expiresAt === "string" && expiresAt <= now()) return null;
      const projectId = String(row["project_id"]);
      const role = toRole(row["role"]);
      const existing = await this.getMemberRole(projectId, userId);
      if (existing) return { projectId, role: existing };
      await this.addMember(projectId, userId, role, String(row["created_by"]));
      return { projectId, role };
    },

    async createInvite(input) {
      const id = `invite-${randomBytes(10).toString("hex")}`;
      const token = randomBytes(32).toString("base64url");
      db.prepare(
        `INSERT INTO invites
           (id, project_id, email, role, token_hash, created_by, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.projectId,
        normalizeEmail(input.email),
        input.role === "editor" ? "editor" : "viewer",
        sha256(token),
        input.createdBy,
        now(),
        input.expiresAt ?? null,
      );
      return { id, token };
    },

    async listPendingInvites(email) {
      return db
        .prepare("SELECT * FROM invites WHERE email = ? ORDER BY created_at DESC, id DESC")
        .all(normalizeEmail(email))
        .filter(isOpenInvite)
        .map(toInvite);
    },

    async acceptInvite(id, userId) {
      const row = db.prepare("SELECT * FROM invites WHERE id = ?").get(id);
      if (!row) return null;
      return resolveInviteFor(row, userId);
    },

    async declineInvite(id, userId) {
      const row = db.prepare("SELECT * FROM invites WHERE id = ?").get(id);
      if (!row || !isOpenInvite(row)) return false;
      const user = await getUserById(userId);
      if (!user || normalizeEmail(user.email) !== String(row["email"])) return false;
      db.prepare("UPDATE invites SET declined_at = ? WHERE id = ?").run(now(), id);
      return true;
    },

    async redeemInviteToken(token, userId) {
      const row = db.prepare("SELECT * FROM invites WHERE token_hash = ?").get(sha256(token));
      if (!row) return null;
      return resolveInviteFor(row, userId);
    },

    async dailyAllowance(userId) {
      const row = db
        .prepare("SELECT daily_points FROM user_allowances WHERE user_id = ?")
        .get(userId);
      return row ? Number(row["daily_points"]) : DEFAULT_DAILY_POINTS;
    },

    async setDailyAllowance(userId, points, updatedBy) {
      db.prepare(
        `INSERT INTO user_allowances (user_id, daily_points, updated_by, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           daily_points = excluded.daily_points,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      ).run(userId, Math.max(0, Math.trunc(points)), updatedBy ?? null, now());
    },

    async usedPoints(userId, day) {
      const row = db
        .prepare(
          `SELECT COALESCE(SUM(points), 0) AS n FROM usage_ledger
           WHERE user_id = ? AND day = ? AND channel = 'pool'`,
        )
        .get(userId, day);
      return Number(row?.["n"] ?? 0);
    },

    async companyPoints(day) {
      const row = db
        .prepare(
          `SELECT COALESCE(SUM(points), 0) AS n FROM usage_ledger
           WHERE day = ? AND channel = 'pool'`,
        )
        .get(day);
      return Number(row?.["n"] ?? 0);
    },

    async usageReport(day) {
      return db
        .prepare(
          `SELECT user_id, SUM(points) AS points,
                  SUM(input_tokens) AS input_tokens,
                  SUM(output_tokens) AS output_tokens,
                  COUNT(*) AS calls
             FROM usage_ledger
            WHERE day = ? AND channel = 'pool'
            GROUP BY user_id`,
        )
        .all(day)
        .map((row) => ({
          userId: String(row["user_id"]),
          points: Number(row["points"] ?? 0),
          inputTokens: Number(row["input_tokens"] ?? 0),
          outputTokens: Number(row["output_tokens"] ?? 0),
          calls: Number(row["calls"] ?? 0),
        }));
    },

    async priceFor(provider, model) {
      const row = db
        .prepare(
          "SELECT input_points_per_1k, output_points_per_1k FROM model_prices WHERE provider = ? AND model = ?",
        )
        .get(provider, model);
      return row
        ? {
            input: Number(row["input_points_per_1k"]),
            output: Number(row["output_points_per_1k"]),
          }
        : { input: 1, output: 1 };
    },

    async setPrice(provider, model, input, output) {
      db.prepare(
        `INSERT INTO model_prices (provider, model, input_points_per_1k, output_points_per_1k, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(provider, model) DO UPDATE SET
           input_points_per_1k = excluded.input_points_per_1k,
           output_points_per_1k = excluded.output_points_per_1k,
           updated_at = excluded.updated_at`,
      ).run(provider, model, Math.max(0, Math.trunc(input)), Math.max(0, Math.trunc(output)), now());
    },

    async listPrices() {
      return db
        .prepare("SELECT provider, model, input_points_per_1k, output_points_per_1k FROM model_prices ORDER BY provider, model")
        .all()
        .map((row) => ({
          provider: String(row["provider"]),
          model: String(row["model"]),
          input: Number(row["input_points_per_1k"]),
          output: Number(row["output_points_per_1k"]),
        }));
    },

    async charge(input) {
      db.prepare(
        `INSERT INTO usage_ledger
           (user_id, day, provider, model, input_tokens, output_tokens,
            cache_read_tokens, cache_write_tokens, points, channel, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pool', ?)`,
      ).run(
        input.userId,
        input.day,
        input.provider,
        input.model,
        input.inputTokens,
        input.outputTokens,
        input.cacheReadTokens,
        input.cacheWriteTokens,
        Math.max(0, Math.trunc(input.points)),
        now(),
      );
    },

    async listByoProviders(userId) {
      return db
        .prepare("SELECT provider FROM user_byo_providers WHERE user_id = ? ORDER BY provider")
        .all(userId)
        .map((row) => String(row["provider"]));
    },

    async setByoProvider(userId, provider, enabled) {
      if (enabled) {
        db.prepare(
          `INSERT INTO user_byo_providers (user_id, provider, enabled_at)
           VALUES (?, ?, ?)
           ON CONFLICT(user_id, provider) DO NOTHING`,
        ).run(userId, provider, now());
      } else {
        db.prepare("DELETE FROM user_byo_providers WHERE user_id = ? AND provider = ?").run(
          userId,
          provider,
        );
      }
    },

    async audit(input) {
      try {
        db.prepare(
          `INSERT INTO audit_log (at, actor_id, actor_email, action, target, detail)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          now(),
          input.actorId ?? null,
          input.actorEmail ?? null,
          input.action,
          input.target ?? null,
          input.detail ?? null,
        );
      } catch (err) {
        // Best-effort by contract (see IdentityStore.audit).
        console.error("[enterprise] audit write failed", err);
      }
    },

    async listAudit(options) {
      const conditions: string[] = [];
      const values: Array<string | number> = [];
      if (options?.action) {
        conditions.push("action = ?");
        values.push(options.action);
      }
      if (options?.actorId) {
        conditions.push("actor_id = ?");
        values.push(options.actorId);
      }
      const limit = Math.min(Math.max(Math.trunc(options?.limit ?? 100), 1), 500);
      const offset = Math.max(Math.trunc(options?.offset ?? 0), 0);
      const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      return db
        .prepare(`SELECT * FROM audit_log ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
        .all(...values, limit, offset)
        .map((row) => ({
          id: Number(row["id"]),
          at: String(row["at"]),
          actorId: row["actor_id"] === null ? null : String(row["actor_id"]),
          actorEmail: row["actor_email"] === null ? null : String(row["actor_email"]),
          action: String(row["action"]),
          target: row["target"] === null ? null : String(row["target"]),
          detail: row["detail"] === null ? null : String(row["detail"]),
        }));
    },

    close() {
      db.close();
    },
  };
}

function toUser(row: Record<string, unknown>): UserRow {
  return {
    id: String(row["id"]),
    email: String(row["email"]),
    displayName: String(row["display_name"]),
    passwordHash: String(row["password_hash"]),
    role: row["role"] === "admin" ? "admin" : "user",
    disabled: Number(row["disabled"]) !== 0,
    tokenVersion: Number(row["token_version"]),
    createdAt: String(row["created_at"]),
  };
}

function toRole(value: unknown): ProjectRole {
  return value === "owner" || value === "editor" ? value : "viewer";
}

function toMember(row: Record<string, unknown>): MemberRow {
  return {
    projectId: String(row["project_id"]),
    userId: String(row["user_id"]),
    role: toRole(row["role"]),
    addedBy: row["added_by"] === null || row["added_by"] === undefined ? null : String(row["added_by"]),
    addedAt: String(row["added_at"]),
  };
}

function toShareLink(row: Record<string, unknown>): ShareLinkRow {
  const optional = (value: unknown): string | null =>
    value === null || value === undefined ? null : String(value);
  return {
    id: String(row["id"]),
    projectId: String(row["project_id"]),
    role: toRole(row["role"]),
    createdBy: String(row["created_by"]),
    createdAt: String(row["created_at"]),
    expiresAt: optional(row["expires_at"]),
    revokedAt: optional(row["revoked_at"]),
  };
}

function toInvite(row: Record<string, unknown>): InviteRow {
  const optional = (value: unknown): string | null =>
    value === null || value === undefined ? null : String(value);
  return {
    id: String(row["id"]),
    projectId: String(row["project_id"]),
    email: String(row["email"]),
    role: toRole(row["role"]),
    createdBy: String(row["created_by"]),
    createdAt: String(row["created_at"]),
    expiresAt: optional(row["expires_at"]),
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
