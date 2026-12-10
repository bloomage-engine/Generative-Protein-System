import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LocalEnvironmentProvider,
  NullWorkspace,
  type Principal,
  type RuntimeAdapter,
} from "../src/index.js";

const adapter = (): RuntimeAdapter =>
  ({ runtime: "fake", init: async () => {}, run: async function* () {}, abort: () => {} }) as RuntimeAdapter;
const principal: Principal = { id: "u", tenant: "t", displayName: "U", roles: [], local: true };

test("environments are cached per principal and (project, worktree)", async () => {
  const built: string[] = [];
  const provider = new LocalEnvironmentProvider({
    environmentFor: async (_principal, projectId, worktreeId) => {
      built.push(`${projectId}/${worktreeId}`);
      return { adapter: adapter(), workspace: new NullWorkspace() };
    },
  });
  const a = await provider.acquire(principal, "p1", "main");
  const b = await provider.acquire(principal, "p1", "main");
  const c = await provider.acquire(principal, "p1", "exp-a");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(a.worktreeId, "main");
  assert.equal(c.worktreeId, "exp-a");
  assert.deepEqual(built, ["p1/main", "p1/exp-a"]);
});

test("two principals never share an environment", async () => {
  const seen: string[] = [];
  const provider = new LocalEnvironmentProvider({
    environmentFor: async (who, projectId, worktreeId) => {
      seen.push(`${who.tenant}/${projectId}/${worktreeId}`);
      return { adapter: adapter(), workspace: new NullWorkspace() };
    },
  });
  const other: Principal = { ...principal, id: "u2", tenant: "t2", local: false };
  const a = await provider.acquire(principal, "p1", "main");
  const b = await provider.acquire(other, "p1", "main");
  assert.notEqual(a, b);
  assert.equal(await provider.acquire(principal, "p1", "main"), a);
  assert.deepEqual(seen, ["t/p1/main", "t2/p1/main"]);
});

test("release without a worktree releases every child of the project", async () => {
  let calls = 0;
  const provider = new LocalEnvironmentProvider({
    environmentFor: async () => {
      calls += 1;
      return { adapter: adapter(), workspace: new NullWorkspace() };
    },
  });
  await provider.acquire(principal, "p1", "main");
  await provider.acquire(principal, "p1", "exp-a");
  await provider.acquire(principal, "p2", "main");
  await provider.release?.(principal, "p1");
  await provider.acquire(principal, "p1", "main");
  await provider.acquire(principal, "p1", "exp-a");
  assert.equal(calls, 5); // 3 initial + 2 rebuilt
});

test("release with a worktree drops only that one", async () => {
  const provider = new LocalEnvironmentProvider({
    environmentFor: async () => ({ adapter: adapter(), workspace: new NullWorkspace() }),
  });
  const first = await provider.acquire(principal, "p1", "exp-a");
  await provider.acquire(principal, "p1", "main");
  await provider.release?.(principal, "p1", "exp-a");
  const rebuilt = await provider.acquire(principal, "p1", "exp-a");
  assert.notEqual(first, rebuilt);
});

test("release disposes the cached adapter", async () => {
  let disposed = 0;
  const disposeAdapter = (): RuntimeAdapter => ({
    runtime: "fake",
    init: async () => {},
    run: async function* () {},
    abort: () => {},
    dispose: async () => {
      disposed += 1;
    },
  });
  const provider = new LocalEnvironmentProvider({
    environmentFor: async () => ({ adapter: disposeAdapter(), workspace: new NullWorkspace() }),
  });
  await provider.acquire(principal, "p1", "main");
  await provider.release?.(principal, "p1");
  assert.equal(disposed, 1);
  await provider.acquire(principal, "p1", "main");
  await provider.dispose(principal);
  assert.equal(disposed, 2);
});

test("release during an in-flight acquire prevents re-caching", async () => {
  let resolveBuild!: () => void;
  const gate = new Promise<void>((resolve) => { resolveBuild = resolve; });
  let calls = 0;
  const provider = new LocalEnvironmentProvider({
    environmentFor: async () => {
      calls += 1;
      await gate;
      return { adapter: adapter(), workspace: new NullWorkspace() };
    },
  });
  const first = provider.acquire(principal, "p1", "main");
  const released = provider.release?.(principal, "p1", "main");
  resolveBuild();
  await first;
  await released;
  const rebuilt = await provider.acquire(principal, "p1", "main");
  assert.equal(calls, 2);
  assert.notEqual(await first, rebuilt);
});

/** Disposal of an evicted environment is fire-and-forget; let it run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("the cache is bounded per principal, evicting the least recently used idle environment", async () => {
  const disposed: string[] = [];
  let built = 0;
  const provider = new LocalEnvironmentProvider({
    environmentFor: async (_principal, projectId, worktreeId) => {
      built += 1;
      const base = adapter();
      return {
        adapter: {
          ...base,
          dispose: async () => {
            disposed.push(`${projectId}/${worktreeId}`);
          },
        },
        workspace: new NullWorkspace(),
      };
    },
    eviction: { maxPerPrincipal: 2 },
  });

  const first = await provider.acquire(principal, "p1", "main");
  await provider.acquire(principal, "p2", "main");
  // A cache hit refreshes the entry: p1 is now newer than p2.
  assert.equal(await provider.acquire(principal, "p1", "main"), first);
  await provider.acquire(principal, "p3", "main");
  await settle();
  assert.deepEqual(disposed, ["p2/main"], "the least recently used idle entry goes");
  assert.equal(built, 3);

  // An evicted environment is rebuilt, never served stale.
  const rebuilt = await provider.acquire(principal, "p2", "main");
  assert.notEqual(rebuilt, first);
  await settle();
  assert.deepEqual(disposed, ["p2/main", "p1/main"]);
});

test("a busy environment is never evicted, even above the cap", async () => {
  const disposed: string[] = [];
  const provider = new LocalEnvironmentProvider({
    environmentFor: async (_principal, projectId) => ({
      adapter: {
        ...adapter(),
        dispose: async () => {
          disposed.push(projectId);
        },
      },
      workspace: new NullWorkspace(),
    }),
    eviction: {
      maxPerPrincipal: 1,
      isBusy: (_principal, projectId) => projectId === "p1",
    },
  });
  const busy = await provider.acquire(principal, "p1", "main");
  await provider.acquire(principal, "p2", "main");
  await settle();
  assert.deepEqual(disposed, [], "the running turn is not cut to honour the cap");
  // p1 is still cached; the cap is exceeded rather than dropping a live answer.
  assert.equal(await provider.acquire(principal, "p1", "main"), busy);
});

test("the cap is per principal: one user's eviction never touches another's", async () => {
  const disposed: string[] = [];
  const provider = new LocalEnvironmentProvider({
    environmentFor: async (_principal, projectId) => ({
      adapter: {
        ...adapter(),
        dispose: async () => {
          disposed.push(projectId);
        },
      },
      workspace: new NullWorkspace(),
    }),
    eviction: { maxPerPrincipal: 1 },
  });
  const other: Principal = { ...principal, id: "u2", tenant: "t2", local: false };
  const theirs = await provider.acquire(other, "q1", "main");
  await provider.acquire(principal, "p1", "main");
  await provider.acquire(principal, "p2", "main");
  await settle();
  assert.deepEqual(disposed, ["p1"]);
  assert.equal(await provider.acquire(other, "q1", "main"), theirs);
});
