import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComputeJob, Project, Run, Session, Subagent, Worktree } from "@gps/record";
import { openSqliteRecordStore } from "../src/record-store.js";

const project = (over: Partial<Project> = {}): Project => ({
  id: "p1",
  name: "Metabolism",
  createdAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const worktree = (over: Partial<Worktree> = {}): Worktree => ({
  id: "exp-a",
  projectId: "p1",
  name: "Experiment A",
  branch: "exp-a",
  createdAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const session = (over: Partial<Session> = {}): Session => ({
  id: "s1",
  projectId: "p1",
  worktreeId: "main",
  agentId: "main",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const run = (over: Partial<Run> = {}): Run => ({
  id: "r1",
  sessionId: "s1",
  projectId: "p1",
  status: "completed",
  agentId: "main",
  parameters: { totalTokens: 42 },
  input: "hi",
  output: "hello",
  ...over,
});

const subagent = (over: Partial<Subagent> = {}): Subagent => ({
  id: "sub-1",
  parentSessionId: "s1",
  origin: "subagent",
  status: "completed",
  startedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const job = (over: Partial<ComputeJob> = {}): ComputeJob => ({
  id: "job-1",
  projectId: "p1",
  endpointId: "cluster",
  kind: "slurm",
  name: "md",
  state: "running",
  submittedAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

async function withStore(fn: (path: string, store: ReturnType<typeof openSqliteRecordStore>) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "gps-sqlite-record-"));
  const path = join(dir, "records.db");
  const store = openSqliteRecordStore(path);
  try {
    await fn(path, store);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("projects keep insertion order and support rename/archive/unarchive", async () => {
  await withStore(async (_path, store) => {
    await store.createProject(project());
    await store.createProject(project({ id: "p2", name: "Other" }));
    assert.deepEqual(
      (await store.listProjects()).map((entry) => entry.id),
      ["p1", "p2"],
    );

    const renamed = await store.updateProject("p1", { name: "Renamed" });
    assert.equal(renamed.name, "Renamed");
    assert.equal(renamed.id, "p1");
    // An update does not move the row: listing order is insertion order.
    assert.deepEqual(
      (await store.listProjects({ includeArchived: true })).map((entry) => entry.id),
      ["p1", "p2"],
    );

    await store.archiveProject("p2", "2026-02-01T00:00:00.000Z");
    assert.deepEqual(
      (await store.listProjects()).map((entry) => entry.id),
      ["p1"],
    );
    const archived = await store.getProject("p2");
    assert.equal(archived?.archivedAt, "2026-02-01T00:00:00.000Z");
    const restored = await store.unarchiveProject("p2");
    assert.equal(restored.archivedAt, undefined);

    await assert.rejects(store.updateProject("missing", { name: "x" }), /project not found/);
  });
});

test("worktrees are keyed per project and a legacy session reads as main", async () => {
  await withStore(async (_path, store) => {
    await store.createProject(project());
    await store.createProject(project({ id: "p2", name: "Other" }));
    // `main` is reserved PER PROJECT: the same id exists in two projects.
    await store.addWorktree(worktree({ id: "main", branch: "main", name: "Main" }));
    await store.addWorktree(worktree({ projectId: "p2", id: "main", branch: "main", name: "P2 main" }));
    await store.addWorktree(worktree({ id: "exp-a" }));
    assert.deepEqual(
      (await store.listWorktrees("p1")).map((entry) => entry.id),
      ["main", "exp-a"],
    );
    assert.equal((await store.getWorktree("p2", "exp-a")), null);
    assert.equal((await store.getWorktree("p2", "main"))?.name, "P2 main");

    // A Session with no worktreeId is the `main` worktree (legacy rows).
    await store.addSession(session({ worktreeId: undefined }));
    await store.addSession(session({ id: "s2", worktreeId: "exp-a" }));
    await store.deleteWorktree("p1", "main");
    assert.equal(await store.getSession("s1"), null, "legacy null worktree is main");
    assert.ok(await store.getSession("s2"));
  });
});

test("runs, transcripts, subagents and compute jobs round-trip and cascade", async () => {
  await withStore(async (_path, store) => {
    await store.createProject(project());
    await store.addSession(session());
    await store.addSession(session({ id: "s2" }));

    await store.addRun(run());
    await store.addRun(run({ id: "r2", sessionId: "s2" }));
    assert.deepEqual(
      (await store.listRuns("p1")).map((entry) => entry.id),
      ["r1", "r2"],
    );
    // An upsert keeps the row position and replaces the payload.
    await store.addRun(run({ status: "completed", parameters: { totalTokens: 99 }, output: "done" }));
    const persisted = (await store.listRuns("p1"))[0]!;
    assert.deepEqual(persisted.parameters, { totalTokens: 99 });
    assert.equal(persisted.output, "done");

    await store.saveSessionTranscript("s1", { v: 1, status: "idle", messages: [{ role: "user" }] });
    assert.deepEqual((await store.loadSessionTranscript("s1"))?.messages, [{ role: "user" }]);

    await store.upsertSubagent(subagent());
    await store.upsertSubagent(subagent({ status: "aborted", stopReason: "user" }));
    const sub = await store.loadSubagent("sub-1");
    assert.equal(sub?.status, "aborted");
    assert.equal(sub?.stopReason, "user");
    assert.equal((await store.listSubagents("s1")).length, 1);

    await store.upsertComputeJob(job());
    await store.upsertComputeJob(job({ state: "completed", exitCode: 0 }));
    assert.equal((await store.loadComputeJob("job-1"))?.state, "completed");
    assert.equal((await store.listComputeJobs("p1")).length, 1);

    // Deleting a Session removes its Runs, transcript and subagents only.
    await store.deleteSession("s1");
    assert.equal(await store.getSession("s1"), null);
    assert.equal((await store.listRuns("p1")).map((entry) => entry.id).join(","), "r2");
    assert.equal(await store.loadSessionTranscript("s1"), null);
    assert.equal(await store.loadSubagent("sub-1"), null);

    // Deleting the Project cascades everything left under it.
    await store.deleteProject("p1");
    assert.deepEqual(await store.listSessions("p1"), []);
    assert.deepEqual(await store.listRuns("p1"), []);
    assert.deepEqual(await store.listComputeJobs("p1"), []);
    assert.deepEqual(await store.listWorktrees("p1"), []);
  });
});

test("the record survives a reopen (WAL file, same schema version)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gps-sqlite-reopen-"));
  const path = join(dir, "records.db");
  try {
    const first = openSqliteRecordStore(path);
    await first.createProject(project());
    await first.addSession(session());
    await first.addRun(run());
    await first.saveSessionTranscript("s1", { v: 1, status: "idle", messages: [] });
    first.close();
    assert.equal(existsSync(path), true);

    const reopened = openSqliteRecordStore(path);
    try {
      assert.deepEqual(
        (await reopened.listProjects()).map((entry) => entry.id),
        ["p1"],
      );
      assert.equal((await reopened.listRuns("p1"))[0]?.status, "completed");
      assert.deepEqual((await reopened.loadSessionTranscript("s1"))?.messages, []);
      assert.equal((await reopened.listSessions("p1")).length, 1);
    } finally {
      reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the hosted backend keeps the record in SQLite unless explicitly opted out", async () => {
  const { createBackend, createServer } = await import("@gps/transport-service");
  const runWith = async (
    recordStore: string,
    fn: (dir: string, projectId: string) => Promise<void>,
  ): Promise<void> => {
    const dir = await mkdtemp(join(tmpdir(), "gps-sqlite-wire-"));
    const env = {
      ...process.env,
      GPS_ENTERPRISE_MODULE: "@gps/transport-service-enterprise",
      GPS_AUTH_SECRET: "test-secret-0123456789",
      GPS_DATA: dir,
      GPS_IDENTITY_DB: join(dir, "gps.db"),
      RECORD_STORE: recordStore,
      GPS_SANDBOX: "off",
      GPS_BOOTSTRAP_ADMIN_EMAIL: "admin@example.com",
      GPS_BOOTSTRAP_ADMIN_PASSWORD: "admin-password",
      GPS_BOOTSTRAP_ADMIN_NAME: "Admin",
      PROJECT_ROOT: "",
    };
    const app = await createServer(await createBackend(env));
    try {
      const login = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: "admin@example.com", password: "admin-password" },
      });
      assert.equal(login.statusCode, 200, login.body);
      const match = /gps_token=([^;]+)/.exec(String(login.headers["set-cookie"]));
      assert.ok(match);
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        headers: { authorization: `Bearer ${match[1]}` },
        payload: { name: "SQLite project" },
      });
      assert.equal(created.statusCode, 201, created.body);
      await fn(dir, created.json().project.id as string);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  };

  await runWith("sqlite", async (dir, projectId) => {
    // The record file exists beside the identity database and holds the row.
    const path = join(dir, "records.db");
    assert.equal(existsSync(path), true);
    const store = openSqliteRecordStore(path);
    try {
      const projects = (await store.listProjects()).map((entry) => entry.id);
      assert.ok(projects.includes(projectId));
      assert.ok(projects.includes("project-default"), "the bootstrap Project is recorded too");
    } finally {
      store.close();
    }
  });

  await runWith("memory", async (dir) => {
    assert.equal(existsSync(join(dir, "records.db")), false, "memory stays memory");
  });
});
