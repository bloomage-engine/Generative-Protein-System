/**
 * `createJsonlRecordStore` — a dependency-free, durable `RecordStore`.
 *
 * The whole store is an append-only JSONL log (`{ "t": <table>, "v": <row> }`
 * per line) plus in-memory indexes rebuilt on load. It exists so the single-user
 * service's Project/Session/Run lists and their Runs survive a restart without
 * adding a database dependency (docs/adr/0007); SQLite/Postgres stay swappable
 * behind the same `RecordStore` contract.
 *
 * Durability: appends are serialized so lines never interleave, and the loader
 * skips a torn final line — the crash semantics are "the last record may be
 * lost, earlier ones survive". Startup compacts the log (one row per entity,
 * via a temp file + rename) so restarts also bound its growth — but ONLY when
 * the file is still exactly what was loaded: the path can be shared by a
 * second process (a second desktop launch, a dev server beside the desktop),
 * and a rewrite from a snapshot that missed its appends would silently drop
 * them.
 */
import { appendFile, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import type { Stats } from "node:fs";
import { dirname, join } from "node:path";
import type { RecordStore } from "./index.js";
import type { ComputeJob, Id, Project, Run, Session, PersistedTranscript, Subagent, Worktree } from "./types.js";
import { DEFAULT_WORKTREE_ID, sessionWorktreeId } from "./worktree.js";

type Row =
  | { t: "project"; v: Project }
  | { t: "session"; v: Session }
  | { t: "run"; v: Run }
  | { t: "worktree"; v: Worktree }
  /**
   * A deletion tombstone. Deletes must be durable, and the log is append-only,
   * so a removed row leaves a drop behind; the loader applies it and compaction
   * simply never writes it (it serializes the in-memory tables). A worktree
   * tombstone also carries its `projectId` — the id alone is ambiguous.
   */
  | { t: "drop"; table: "project" | "session" | "worktree" | "run"; id: Id; projectId?: Id };

interface Tables {
  projects: Map<Id, Project>;
  sessions: Map<Id, Session>;
  runs: Map<Id, Run>;
  /** Keyed `${projectId}\u0000${id}` — `main` is reserved per Project. */
  worktrees: Map<string, Worktree>;
}

function apply(tables: Tables, row: Row): void {
  switch (row.t) {
    case "project":
      tables.projects.set(row.v.id, row.v);
      break;
    case "session": {
      const session = row.v.worktreeId === undefined ? { ...row.v, worktreeId: DEFAULT_WORKTREE_ID } : row.v;
      tables.sessions.set(session.id, session);
      break;
    }
    case "run":
      tables.runs.set(row.v.id, row.v);
      break;
    case "worktree":
      tables.worktrees.set(`${row.v.projectId}\u0000${row.v.id}`, row.v);
      break;
    case "drop":
      if (row.table === "project") tables.projects.delete(row.id);
      else if (row.table === "session") tables.sessions.delete(row.id);
      else if (row.table === "worktree") tables.worktrees.delete(`${row.projectId}\u0000${row.id}`);
      else tables.runs.delete(row.id);
      break;
  }
}

function parseLine(line: string): Row | null {
  const trimmed = line.trim();
  if (trimmed === "") return null;
  try {
    const parsed = JSON.parse(trimmed) as Row;
    if (
      parsed &&
      (parsed.t === "project" ||
        parsed.t === "session" ||
        parsed.t === "run" ||
        parsed.t === "worktree" ||
        parsed.t === "drop")
    ) {
      return parsed;
    }
    return null;
  } catch {
    // A torn final line from a crashed append (or any unparsable line): skip.
    return null;
  }
}

/** What the loaded tables were built against — the compaction safety check. */
interface LogSnapshot {
  size: number;
  mtimeMs: number;
  /** False when the file changed between the stat and the read (a concurrent append). */
  stable: boolean;
}

async function load(path: string, tables: Tables): Promise<LogSnapshot | null> {
  let before: Stats;
  try {
    before = await stat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const raw = await readFile(path, "utf8");
  for (const line of raw.split("\n")) {
    const row = parseLine(line);
    if (row) apply(tables, row);
  }
  // If the file grew between the stat and the read, another process appended a
  // row this load never saw — the tables are not a complete snapshot.
  return {
    size: before.size,
    mtimeMs: before.mtimeMs,
    stable: Buffer.byteLength(raw, "utf8") === before.size,
  };
}

/**
 * Rewrite the log as one row per entity (temp sibling + rename) — ONLY when the
 * file is still exactly what was loaded. The log path can be shared by a second
 * process; rewriting from a stale snapshot would drop every row it appended
 * after that snapshot was read. A changed size/mtime skips compaction and keeps
 * the log instead, so the other writer's bytes survive.
 */
async function compactIfUnchanged(
  path: string,
  tables: Tables,
  loaded: LogSnapshot,
): Promise<void> {
  if (!loaded.stable) return;
  const current = await statOrNull(path);
  if (!current || current.size !== loaded.size || current.mtimeMs !== loaded.mtimeMs) return;

  const rows: Row[] = [
    ...[...tables.projects.values()].map((v): Row => ({ t: "project", v })),
    ...[...tables.sessions.values()].map((v): Row => ({ t: "session", v })),
    ...[...tables.worktrees.values()].map((v): Row => ({ t: "worktree", v })),
    ...[...tables.runs.values()].map((v): Row => ({ t: "run", v })),
  ];
  const body = rows.map((row) => `${JSON.stringify(row)}\n`).join("");
  const tmp = `${path}.tmp`;
  await writeFile(tmp, body, "utf8");

  // Re-check right before the rename: an append that landed while the snapshot
  // was being written must not be discarded.
  const again = await statOrNull(path);
  if (!again || again.size !== loaded.size || again.mtimeMs !== loaded.mtimeMs) {
    await unlink(tmp).catch(() => {});
    return;
  }
  await rename(tmp, path);
}

async function statOrNull(path: string): Promise<Stats | null> {
  try {
    return await stat(path);
  } catch {
    return null;
  }
}

async function writeFileAtomic(path: string, value: unknown): Promise<void> {
  const body = JSON.stringify(value);
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(tmp, body, "utf8");
  await rename(tmp, path);
}

async function readJSONOrNull<T>(path: string): Promise<T | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    return (JSON.parse(raw) as T) ?? null;
  } catch {
    // A corrupt/torn file: degrade to absent (the record's own parseLine does the same).
    return null;
  }
}

async function listDir(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

async function unlinkIfExists(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

export async function createJsonlRecordStore(path: string): Promise<RecordStore> {
  const tables: Tables = { projects: new Map(), sessions: new Map(), runs: new Map(), worktrees: new Map() };

  await mkdir(dirname(path), { recursive: true });
  const loaded = await load(path, tables);
  if (loaded) await compactIfUnchanged(path, tables, loaded);

  // One append at a time: interleaved writes would corrupt lines. A FAILED
  // append must not poison the queue — a rejected tail used to make every
  // later write fail with the OLD error (a transient disk hiccup at startup
  // disabled the record's writes for the rest of the process). Each caller
  // still gets its own rejection; the next write is attempted regardless.
  let tail: Promise<void> = Promise.resolve();
  const append = (row: Row): Promise<void> => {
    const line = `${JSON.stringify(row)}\n`;
    const attempt = (): Promise<void> => appendFile(path, line, "utf8");
    tail = tail.then(attempt, attempt);
    return tail;
  };

  const clone = <T>(v: T): T => structuredClone(v);
  const ordered = <T>(map: Map<Id, T>, matches: (v: T) => boolean): T[] =>
    [...map.values()].filter(matches).map(clone);
  const drop = (table: "project" | "session" | "worktree" | "run", id: Id, projectId?: Id): Promise<void> =>
    append({ t: "drop", table, id, projectId });

  const rootDir = dirname(path);
  const transcriptsDir = join(rootDir, "transcripts");
  const subagentsDir = join(rootDir, "subagents");
  const computeJobsDir = join(rootDir, "compute-jobs");

  // Compute Job rows are per-entity files (like subagents — the service is the
  // ONLY writer, docs/adr/0024), so a Project delete cascades by scanning the
  // directory: unlink every file whose row is the Project's.
  const removeProjectComputeJobs = async (projectId: Id): Promise<void> => {
    for (const name of await listDir(computeJobsDir)) {
      if (!name.endsWith(".json")) continue;
      const file = join(computeJobsDir, name);
      const job = await readJSONOrNull<ComputeJob>(file);
      if (job && job.projectId === projectId) await unlinkIfExists(file);
    }
  };

  // A session's durable siblings live as sibling files (ADR 0019), not in the
  // JSONL log, so a cascade must unlink them directly: its transcript, plus
  // every subagent whose parentSessionId is this session. ENOENT is fine —
  // a missing transcript/subagent never blocks the delete.
  const removeSessionDurable = async (sessionId: Id): Promise<void> => {
    await unlinkIfExists(join(transcriptsDir, `${encodeURIComponent(sessionId)}.json`));
    for (const name of await listDir(subagentsDir)) {
      if (!name.endsWith(".json")) continue;
      const sub = await readJSONOrNull<Subagent>(join(subagentsDir, name));
      if (sub && sub.parentSessionId === sessionId) await unlinkIfExists(join(subagentsDir, name));
    }
  };

  return {
    async createProject(project: Project): Promise<Project> {
      await append({ t: "project", v: project });
      tables.projects.set(project.id, clone(project));
      return clone(project);
    },
    async getProject(id: Id): Promise<Project | null> {
      const p = tables.projects.get(id);
      return p ? clone(p) : null;
    },
    async listProjects(opts: { includeArchived?: boolean } = {}): Promise<Project[]> {
      return ordered(tables.projects, (p) => opts.includeArchived === true || p.archivedAt === undefined);
    },
    async updateProject(id: Id, patch: { name: string }): Promise<Project> {
      const prev = tables.projects.get(id);
      if (!prev) throw new Error(`project not found: ${id}`);
      const next = { ...prev, name: patch.name };
      await append({ t: "project", v: next });
      tables.projects.set(id, clone(next));
      return clone(next);
    },
    async archiveProject(id: Id, archivedAt: string): Promise<Project> {
      const prev = tables.projects.get(id);
      if (!prev) throw new Error(`project not found: ${id}`);
      const next = { ...prev, archivedAt };
      await append({ t: "project", v: next });
      tables.projects.set(id, clone(next));
      return clone(next);
    },
    async unarchiveProject(id: Id): Promise<Project> {
      const prev = tables.projects.get(id);
      if (!prev) throw new Error(`project not found: ${id}`);
      const { archivedAt: _dropped, ...rest } = prev;
      await append({ t: "project", v: rest });
      tables.projects.set(id, clone(rest));
      return clone(rest);
    },
    async deleteProject(id: Id): Promise<void> {
      for (const session of [...tables.sessions.values()]) {
        if (session.projectId === id) {
          await drop("session", session.id);
          tables.sessions.delete(session.id);
          await removeSessionDurable(session.id);
        }
      }
      for (const run of [...tables.runs.values()]) {
        if (run.projectId === id) {
          await drop("run", run.id);
          tables.runs.delete(run.id);
        }
      }
      for (const worktree of [...tables.worktrees.values()]) {
        if (worktree.projectId === id) {
          await drop("worktree", worktree.id, id);
          tables.worktrees.delete(`${id}\u0000${worktree.id}`);
        }
      }
      await drop("project", id);
      tables.projects.delete(id);
      await removeProjectComputeJobs(id);
    },
    async addWorktree(worktree: Worktree): Promise<Worktree> {
      await append({ t: "worktree", v: worktree });
      tables.worktrees.set(`${worktree.projectId}\u0000${worktree.id}`, clone(worktree));
      return clone(worktree);
    },
    async getWorktree(projectId: Id, id: Id): Promise<Worktree | null> {
      const w = tables.worktrees.get(`${projectId}\u0000${id}`);
      return w ? clone(w) : null;
    },
    async listWorktrees(
      projectId: Id,
      opts: { includeArchived?: boolean } = {},
    ): Promise<Worktree[]> {
      return ordered(
        tables.worktrees,
        (w) => w.projectId === projectId && (opts.includeArchived === true || w.archivedAt === undefined),
      );
    },
    async updateWorktree(projectId: Id, id: Id, patch: { name: string }): Promise<Worktree> {
      const key = `${projectId}\u0000${id}`;
      const prev = tables.worktrees.get(key);
      if (!prev) throw new Error(`worktree not found: ${projectId}/${id}`);
      const next = { ...prev, name: patch.name };
      await append({ t: "worktree", v: next });
      tables.worktrees.set(key, clone(next));
      return clone(next);
    },
    async archiveWorktree(projectId: Id, id: Id, archivedAt: string): Promise<Worktree> {
      const key = `${projectId}\u0000${id}`;
      const prev = tables.worktrees.get(key);
      if (!prev) throw new Error(`worktree not found: ${projectId}/${id}`);
      const next = { ...prev, archivedAt };
      await append({ t: "worktree", v: next });
      tables.worktrees.set(key, clone(next));
      return clone(next);
    },
    async unarchiveWorktree(projectId: Id, id: Id): Promise<Worktree> {
      const key = `${projectId}\u0000${id}`;
      const prev = tables.worktrees.get(key);
      if (!prev) throw new Error(`worktree not found: ${projectId}/${id}`);
      const { archivedAt: _dropped, ...rest } = prev;
      await append({ t: "worktree", v: rest });
      tables.worktrees.set(key, clone(rest));
      return clone(rest);
    },
    async deleteWorktree(projectId: Id, id: Id): Promise<void> {
      const removed = new Set<Id>();
      for (const session of [...tables.sessions.values()]) {
        if (sessionWorktreeId(session) === id && session.projectId === projectId) {
          await drop("session", session.id);
          tables.sessions.delete(session.id);
          await removeSessionDurable(session.id);
          removed.add(session.id);
        }
      }
      for (const run of [...tables.runs.values()]) {
        if (removed.has(run.sessionId)) {
          await drop("run", run.id);
          tables.runs.delete(run.id);
        }
      }
      await drop("worktree", id, projectId);
      tables.worktrees.delete(`${projectId}\u0000${id}`);
    },
    async addSession(session: Session): Promise<Session> {
      await append({ t: "session", v: session });
      tables.sessions.set(session.id, clone(session));
      return clone(session);
    },
    async getSession(id: Id): Promise<Session | null> {
      const s = tables.sessions.get(id);
      return s ? clone(s) : null;
    },
    async listSessions(
      projectId: Id,
      opts: { includeArchived?: boolean } = {},
    ): Promise<Session[]> {
      return ordered(
        tables.sessions,
        (s) => s.projectId === projectId && (opts.includeArchived === true || s.archivedAt === undefined),
      );
    },
    async updateSession(id: Id, patch: { title: string; updatedAt: string }): Promise<Session> {
      const prev = tables.sessions.get(id);
      if (!prev) throw new Error(`session not found: ${id}`);
      const next = { ...prev, title: patch.title, updatedAt: patch.updatedAt };
      await append({ t: "session", v: next });
      tables.sessions.set(id, clone(next));
      return clone(next);
    },
    async archiveSession(id: Id, archivedAt: string): Promise<Session> {
      const prev = tables.sessions.get(id);
      if (!prev) throw new Error(`session not found: ${id}`);
      const next = { ...prev, archivedAt };
      await append({ t: "session", v: next });
      tables.sessions.set(id, clone(next));
      return clone(next);
    },
    async unarchiveSession(id: Id): Promise<Session> {
      const prev = tables.sessions.get(id);
      if (!prev) throw new Error(`session not found: ${id}`);
      const { archivedAt: _dropped, ...rest } = prev;
      await append({ t: "session", v: rest });
      tables.sessions.set(id, clone(rest));
      return clone(rest);
    },
    async deleteSession(id: Id): Promise<void> {
      for (const run of [...tables.runs.values()]) {
        if (run.sessionId === id) {
          await drop("run", run.id);
          tables.runs.delete(run.id);
        }
      }
      await drop("session", id);
      tables.sessions.delete(id);
      await removeSessionDurable(id);
    },
    async addRun(run: Run): Promise<Run> {
      await append({ t: "run", v: run });
      tables.runs.set(run.id, clone(run));
      return clone(run);
    },
    async listRuns(projectId: Id): Promise<Run[]> {
      return ordered(tables.runs, (r) => r.projectId === projectId);
    },
    async saveSessionTranscript(sessionId: Id, doc: PersistedTranscript): Promise<void> {
      await writeFileAtomic(join(transcriptsDir, `${encodeURIComponent(sessionId)}.json`), doc);
    },
    async loadSessionTranscript(sessionId: Id): Promise<PersistedTranscript | null> {
      return readJSONOrNull<PersistedTranscript>(join(transcriptsDir, `${encodeURIComponent(sessionId)}.json`));
    },
    async upsertSubagent(subagent: Subagent): Promise<void> {
      await writeFileAtomic(join(subagentsDir, `${encodeURIComponent(subagent.id)}.json`), subagent);
    },
    async loadSubagent(id: Id): Promise<Subagent | null> {
      return readJSONOrNull<Subagent>(join(subagentsDir, `${encodeURIComponent(id)}.json`));
    },
    async listSubagents(parentSessionId: Id): Promise<Subagent[]> {
      const names = await listDir(subagentsDir);
      const out: Subagent[] = [];
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const s = (await readJSONOrNull<Subagent>(join(subagentsDir, name))) ?? null;
        if (s && s.parentSessionId === parentSessionId) out.push(s);
      }
      return out;
    },
    // Compute Job rows (docs/adr/0024): the service's ledger, sibling files
    // keyed by the server-minted row id. `listComputeJobs` scans — same order
    // caveat as subagents; the routes sort.
    async upsertComputeJob(job: ComputeJob): Promise<void> {
      await writeFileAtomic(join(computeJobsDir, `${encodeURIComponent(job.id)}.json`), job);
    },
    async loadComputeJob(id: Id): Promise<ComputeJob | null> {
      return readJSONOrNull<ComputeJob>(join(computeJobsDir, `${encodeURIComponent(id)}.json`));
    },
    async listComputeJobs(projectId: Id): Promise<ComputeJob[]> {
      const names = await listDir(computeJobsDir);
      const out: ComputeJob[] = [];
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const job = await readJSONOrNull<ComputeJob>(join(computeJobsDir, name));
        if (job && job.projectId === projectId) out.push(job);
      }
      return out;
    },
  };
}
