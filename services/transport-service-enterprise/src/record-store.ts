/**
 * The hosted deployment's `RecordStore`: SQLite via Node's built-in
 * `node:sqlite` (docs/design/multi-user-deployment.md §4.1).
 *
 * The single-user product keeps the dependency-free JSONL store; a team shares
 * one process and one file, and a torn append loses a row. SQLite gives that
 * file real transactions (WAL, one writer at a time, `busy_timeout`) without a
 * native addon.
 *
 * Tables mirror the record vocabulary one-to-one. Opaque payloads the record
 * does not interpret — a Run's `parameters`, the persisted transcript, a
 * Subagent, a Compute Job — are JSON columns. Listing order is INSERTION order
 * (`rowid`); an upsert keeps its row's position, exactly like the in-memory and
 * JSONL stores.
 *
 * The identity/ACL database is a SEPARATE file (`gps.db`); this one holds only
 * the research record (`records.db`). Two connections, two files, no shared
 * transaction — the record never participates in an identity write.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type {
  ComputeJob,
  Id,
  PersistedTranscript,
  Project,
  RecordStore,
  Run,
  Session,
  Subagent,
  Worktree,
} from "@gps/record";
import { DEFAULT_WORKTREE_ID } from "@gps/record";

/** The store plus a handle tests (and a shutdown) can close. */
export interface SqliteRecordStore extends RecordStore {
  close(): void;
}

const SCHEMA_VERSION = 1;

export function openSqliteRecordStore(path: string): SqliteRecordStore {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = OFF;");

  migrate(db);

  const statements = new Map<string, StatementSync>();
  const statement = (sql: string): StatementSync => {
    let prepared = statements.get(sql);
    if (!prepared) {
      prepared = db.prepare(sql);
      statements.set(sql, prepared);
    }
    return prepared;
  };

  const transaction = <T>(run: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* a failed rollback must not mask the original error */
      }
      throw err;
    }
  };

  const projectOf = (row: Record<string, unknown>): Project => {
    const project: Project = {
      id: String(row["id"]),
      name: String(row["name"]),
      createdAt: String(row["created_at"]),
    };
    if (row["archived_at"] !== null) project.archivedAt = String(row["archived_at"]);
    return project;
  };

  const worktreeOf = (row: Record<string, unknown>): Worktree => {
    const worktree: Worktree = {
      id: String(row["id"]),
      projectId: String(row["project_id"]),
      name: String(row["name"]),
      branch: String(row["branch"]),
      createdAt: String(row["created_at"]),
    };
    if (row["archived_at"] !== null) worktree.archivedAt = String(row["archived_at"]);
    return worktree;
  };

  const sessionOf = (row: Record<string, unknown>): Session => {
    const session: Session = {
      id: String(row["id"]),
      projectId: String(row["project_id"]),
      agentId: String(row["agent_id"]),
      createdAt: String(row["created_at"]),
      updatedAt: String(row["updated_at"]),
    };
    if (row["worktree_id"] !== null) session.worktreeId = String(row["worktree_id"]);
    if (row["title"] !== null) session.title = String(row["title"]);
    if (row["archived_at"] !== null) session.archivedAt = String(row["archived_at"]);
    return session;
  };

  const runOf = (row: Record<string, unknown>): Run => {
    const run: Run = {
      id: String(row["id"]),
      sessionId: String(row["session_id"]),
      projectId: String(row["project_id"]),
      status: String(row["status"]) as Run["status"],
      agentId: String(row["agent_id"]),
      parameters: JSON.parse(String(row["parameters"])) as Record<string, unknown>,
      input: String(row["input"]),
    };
    if (row["output"] !== null) run.output = String(row["output"]);
    if (row["started_at"] !== null) run.startedAt = String(row["started_at"]);
    if (row["finished_at"] !== null) run.finishedAt = String(row["finished_at"]);
    return run;
  };

  const getProject = (id: Id): Project | null => {
    const row = statement("SELECT * FROM projects WHERE id = ?").get(id);
    return row ? projectOf(row) : null;
  };
  const getWorktree = (projectId: Id, id: Id): Worktree | null => {
    const row = statement("SELECT * FROM worktrees WHERE project_id = ? AND id = ?").get(
      projectId,
      id,
    );
    return row ? worktreeOf(row) : null;
  };
  const getSession = (id: Id): Session | null => {
    const row = statement("SELECT * FROM sessions WHERE id = ?").get(id);
    return row ? sessionOf(row) : null;
  };

  /** Session ids of one Project (used by the delete cascades). */
  const sessionIdsOfProject = (projectId: Id): Id[] =>
    statement("SELECT id FROM sessions WHERE project_id = ?")
      .all(projectId)
      .map((row) => String(row["id"]));

  const deleteSessionRows = (sessionId: Id): void => {
    statement("DELETE FROM runs WHERE session_id = ?").run(sessionId);
    statement("DELETE FROM session_transcripts WHERE session_id = ?").run(sessionId);
    statement("DELETE FROM subagents WHERE parent_session_id = ?").run(sessionId);
    statement("DELETE FROM sessions WHERE id = ?").run(sessionId);
  };

  return {
    async createProject(project) {
      statement(
        "INSERT INTO projects (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)",
      ).run(project.id, project.name, project.createdAt, project.archivedAt ?? null);
      return projectOf(statement("SELECT * FROM projects WHERE id = ?").get(project.id)!);
    },
    async getProject(id) {
      return getProject(id);
    },
    async listProjects(opts = {}) {
      const rows =
        opts.includeArchived === true
          ? statement("SELECT * FROM projects ORDER BY rowid").all()
          : statement("SELECT * FROM projects WHERE archived_at IS NULL ORDER BY rowid").all();
      return rows.map(projectOf);
    },
    async updateProject(id, patch) {
      const result = statement("UPDATE projects SET name = ? WHERE id = ?").run(patch.name, id);
      if (Number(result.changes) === 0) throw new Error(`project not found: ${id}`);
      return getProject(id)!;
    },
    async archiveProject(id, archivedAt) {
      const result = statement("UPDATE projects SET archived_at = ? WHERE id = ?").run(
        archivedAt,
        id,
      );
      if (Number(result.changes) === 0) throw new Error(`project not found: ${id}`);
      return getProject(id)!;
    },
    async unarchiveProject(id) {
      const result = statement("UPDATE projects SET archived_at = NULL WHERE id = ?").run(id);
      if (Number(result.changes) === 0) throw new Error(`project not found: ${id}`);
      return getProject(id)!;
    },
    async deleteProject(id) {
      transaction(() => {
        for (const sessionId of sessionIdsOfProject(id)) deleteSessionRows(sessionId);
        statement("DELETE FROM runs WHERE project_id = ?").run(id);
        statement("DELETE FROM compute_jobs WHERE project_id = ?").run(id);
        statement("DELETE FROM worktrees WHERE project_id = ?").run(id);
        statement("DELETE FROM projects WHERE id = ?").run(id);
      });
    },

    async addWorktree(worktree) {
      statement(
        `INSERT INTO worktrees (project_id, id, name, branch, created_at, archived_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, id) DO UPDATE SET
           name = excluded.name, branch = excluded.branch, archived_at = excluded.archived_at`,
      ).run(
        worktree.projectId,
        worktree.id,
        worktree.name,
        worktree.branch,
        worktree.createdAt,
        worktree.archivedAt ?? null,
      );
      return getWorktree(worktree.projectId, worktree.id)!;
    },
    async getWorktree(projectId, id) {
      return getWorktree(projectId, id);
    },
    async listWorktrees(projectId, opts = {}) {
      const rows =
        opts.includeArchived === true
          ? statement(
              "SELECT * FROM worktrees WHERE project_id = ? ORDER BY rowid",
            ).all(projectId)
          : statement(
              "SELECT * FROM worktrees WHERE project_id = ? AND archived_at IS NULL ORDER BY rowid",
            ).all(projectId);
      return rows.map(worktreeOf);
    },
    async updateWorktree(projectId, id, patch) {
      const result = statement(
        "UPDATE worktrees SET name = ? WHERE project_id = ? AND id = ?",
      ).run(patch.name, projectId, id);
      if (Number(result.changes) === 0) throw new Error(`worktree not found: ${projectId}/${id}`);
      return getWorktree(projectId, id)!;
    },
    async archiveWorktree(projectId, id, archivedAt) {
      const result = statement(
        "UPDATE worktrees SET archived_at = ? WHERE project_id = ? AND id = ?",
      ).run(archivedAt, projectId, id);
      if (Number(result.changes) === 0) throw new Error(`worktree not found: ${projectId}/${id}`);
      return getWorktree(projectId, id)!;
    },
    async unarchiveWorktree(projectId, id) {
      const result = statement(
        "UPDATE worktrees SET archived_at = NULL WHERE project_id = ? AND id = ?",
      ).run(projectId, id);
      if (Number(result.changes) === 0) throw new Error(`worktree not found: ${projectId}/${id}`);
      return getWorktree(projectId, id)!;
    },
    async deleteWorktree(projectId, id) {
      transaction(() => {
        // A legacy Session with no `worktreeId` IS the `main` worktree.
        const rows = statement(
          `SELECT id FROM sessions
           WHERE project_id = ? AND (worktree_id = ? OR (worktree_id IS NULL AND ? = ?))`,
        ).all(projectId, id, id, DEFAULT_WORKTREE_ID);
        for (const row of rows) deleteSessionRows(String(row["id"]));
        statement("DELETE FROM worktrees WHERE project_id = ? AND id = ?").run(projectId, id);
      });
    },

    async addSession(session) {
      statement(
        `INSERT INTO sessions
           (id, project_id, worktree_id, agent_id, title, created_at, updated_at, archived_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           project_id = excluded.project_id,
           worktree_id = excluded.worktree_id,
           agent_id = excluded.agent_id,
           title = excluded.title,
           archived_at = excluded.archived_at`,
      ).run(
        session.id,
        session.projectId,
        session.worktreeId ?? null,
        session.agentId,
        session.title ?? null,
        session.createdAt,
        session.updatedAt,
        session.archivedAt ?? null,
      );
      return getSession(session.id)!;
    },
    async getSession(id) {
      return getSession(id);
    },
    async listSessions(projectId, opts = {}) {
      const rows =
        opts.includeArchived === true
          ? statement(
              "SELECT * FROM sessions WHERE project_id = ? ORDER BY rowid",
            ).all(projectId)
          : statement(
              "SELECT * FROM sessions WHERE project_id = ? AND archived_at IS NULL ORDER BY rowid",
            ).all(projectId);
      return rows.map(sessionOf);
    },
    async updateSession(id, patch) {
      const result = statement(
        "UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?",
      ).run(patch.title, patch.updatedAt, id);
      if (Number(result.changes) === 0) throw new Error(`session not found: ${id}`);
      return getSession(id)!;
    },
    async archiveSession(id, archivedAt) {
      const result = statement("UPDATE sessions SET archived_at = ? WHERE id = ?").run(
        archivedAt,
        id,
      );
      if (Number(result.changes) === 0) throw new Error(`session not found: ${id}`);
      return getSession(id)!;
    },
    async unarchiveSession(id) {
      const result = statement("UPDATE sessions SET archived_at = NULL WHERE id = ?").run(id);
      if (Number(result.changes) === 0) throw new Error(`session not found: ${id}`);
      return getSession(id)!;
    },
    async deleteSession(id) {
      transaction(() => deleteSessionRows(id));
    },

    async addRun(run) {
      statement(
        `INSERT INTO runs
           (id, session_id, project_id, status, agent_id, parameters, input, output,
            started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           parameters = excluded.parameters,
           output = excluded.output,
           started_at = excluded.started_at,
           finished_at = excluded.finished_at`,
      ).run(
        run.id,
        run.sessionId,
        run.projectId,
        run.status,
        run.agentId,
        JSON.stringify(run.parameters ?? {}),
        run.input,
        run.output ?? null,
        run.startedAt ?? null,
        run.finishedAt ?? null,
      );
      return runOf(statement("SELECT * FROM runs WHERE id = ?").get(run.id)!);
    },
    async listRuns(projectId) {
      return statement("SELECT * FROM runs WHERE project_id = ? ORDER BY rowid")
        .all(projectId)
        .map(runOf);
    },

    async saveSessionTranscript(sessionId, doc) {
      statement(
        `INSERT INTO session_transcripts (session_id, doc) VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET doc = excluded.doc`,
      ).run(sessionId, JSON.stringify(doc));
    },
    async loadSessionTranscript(sessionId) {
      const row = statement("SELECT doc FROM session_transcripts WHERE session_id = ?").get(
        sessionId,
      );
      return row ? (JSON.parse(String(row["doc"])) as PersistedTranscript) : null;
    },
    async upsertSubagent(subagent) {
      statement(
        `INSERT INTO subagents (id, parent_session_id, started_at, doc) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           parent_session_id = excluded.parent_session_id,
           started_at = excluded.started_at,
           doc = excluded.doc`,
      ).run(subagent.id, subagent.parentSessionId, subagent.startedAt, JSON.stringify(subagent));
    },
    async loadSubagent(id) {
      const row = statement("SELECT doc FROM subagents WHERE id = ?").get(id);
      return row ? (JSON.parse(String(row["doc"])) as Subagent) : null;
    },
    async listSubagents(parentSessionId) {
      return statement("SELECT doc FROM subagents WHERE parent_session_id = ? ORDER BY rowid")
        .all(parentSessionId)
        .map((row) => JSON.parse(String(row["doc"])) as Subagent);
    },

    async upsertComputeJob(job) {
      statement(
        `INSERT INTO compute_jobs (id, project_id, doc) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, doc = excluded.doc`,
      ).run(job.id, job.projectId, JSON.stringify(job));
    },
    async loadComputeJob(id) {
      const row = statement("SELECT doc FROM compute_jobs WHERE id = ?").get(id);
      return row ? (JSON.parse(String(row["doc"])) as ComputeJob) : null;
    },
    async listComputeJobs(projectId) {
      return statement("SELECT doc FROM compute_jobs WHERE project_id = ? ORDER BY rowid")
        .all(projectId)
        .map((row) => JSON.parse(String(row["doc"])) as ComputeJob);
    },

    close() {
      db.close();
    },
  };
}

/** Apply the schema in one transaction, keyed by `PRAGMA user_version`. */
function migrate(db: DatabaseSync): void {
  const version = Number(
    (db.prepare("PRAGMA user_version").get() as Record<string, unknown>)["user_version"] ?? 0,
  );
  if (version >= SCHEMA_VERSION) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (version < 1) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS projects (
          id          TEXT PRIMARY KEY,
          name        TEXT NOT NULL,
          created_at  TEXT NOT NULL,
          archived_at TEXT
        );
        CREATE TABLE IF NOT EXISTS worktrees (
          project_id  TEXT NOT NULL,
          id          TEXT NOT NULL,
          name        TEXT NOT NULL,
          branch      TEXT NOT NULL,
          created_at  TEXT NOT NULL,
          archived_at TEXT,
          PRIMARY KEY (project_id, id)
        );
        CREATE TABLE IF NOT EXISTS sessions (
          id          TEXT PRIMARY KEY,
          project_id  TEXT NOT NULL,
          worktree_id TEXT,
          agent_id    TEXT NOT NULL,
          title       TEXT,
          created_at  TEXT NOT NULL,
          updated_at  TEXT NOT NULL,
          archived_at TEXT
        );
        CREATE INDEX IF NOT EXISTS sessions_project ON sessions(project_id);
        CREATE TABLE IF NOT EXISTS runs (
          id          TEXT PRIMARY KEY,
          session_id  TEXT NOT NULL,
          project_id  TEXT NOT NULL,
          status      TEXT NOT NULL,
          agent_id    TEXT NOT NULL,
          parameters  TEXT NOT NULL,
          input       TEXT NOT NULL,
          output      TEXT,
          started_at  TEXT,
          finished_at TEXT
        );
        CREATE INDEX IF NOT EXISTS runs_project ON runs(project_id);
        CREATE INDEX IF NOT EXISTS runs_session ON runs(session_id);
        CREATE TABLE IF NOT EXISTS session_transcripts (
          session_id TEXT PRIMARY KEY,
          doc        TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS subagents (
          id                TEXT PRIMARY KEY,
          parent_session_id TEXT NOT NULL,
          started_at        TEXT NOT NULL,
          doc               TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS subagents_parent ON subagents(parent_session_id);
        CREATE TABLE IF NOT EXISTS compute_jobs (
          id         TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          doc        TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS compute_jobs_project ON compute_jobs(project_id);
      `);
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* keep the original error */
    }
    throw err;
  }
}
