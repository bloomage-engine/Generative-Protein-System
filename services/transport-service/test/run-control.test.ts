import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import {
  LocalEnvironmentProvider,
  LocalPrincipalResolver,
  NullWorkspace,
  type RuntimeAdapter,
  type StateDelta,
} from "@gps/transport";
import type { Backend } from "../src/composition.js";
import { createTransportService } from "../src/index.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function withServer(
  adapter: RuntimeAdapter,
  fn: (base: string, app: FastifyInstance) => Promise<void>,
): Promise<void> {
  const backend: Backend = {
    principal: new LocalPrincipalResolver(),
    environments: new LocalEnvironmentProvider({
      environmentFor: async () => ({ adapter, workspace: new NullWorkspace() }),
    }),
    cors: { origin: true },
  };
  const app = await createTransportService({ backend });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${addr.port}`, app);
  } finally {
    app.server.closeAllConnections?.();
    await app.close();
  }
}

function post(base: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const PROBE = { commands: [], state: { status: "idle", messages: {} } };

test("a second run for the same session is refused with 409", async () => {  const entered = deferred();
  const release = deferred();
  const adapter: RuntimeAdapter = {
    runtime: "fake",
    init: async () => {},
    run: async function* (): AsyncIterable<StateDelta> {
      entered.resolve();
      await release.promise;
    },
    abort: () => {},
  };

  await withServer(adapter, async (base) => {
    const first = post(base, "/api/transport", PROBE);
    await entered.promise; // the first run is now in flight

    const second = await post(base, "/api/transport", PROBE);
    assert.equal(second.status, 409);
    const body = (await second.json()) as { error: string };
    assert.match(body.error, /already in flight/);

    release.resolve();
    const firstResponse = await first;
    assert.equal(firstResponse.status, 200);
    const stream = await firstResponse.text();
    assert.match(stream, /\[DONE\]/, "the first run must still terminate normally");

    // The lock is released, so a later run is admitted.
    const third = await post(base, "/api/transport", PROBE);
    assert.equal(third.status, 200);
    await third.text();
  });
});

test("a per-user concurrency cap refuses another session with 429", async () => {
  const entered = deferred();
  const release = deferred();
  const adapter: RuntimeAdapter = {
    runtime: "fake",
    init: async () => {},
    run: async function* (): AsyncIterable<StateDelta> {
      entered.resolve();
      await release.promise;
    },
    abort: () => {},
  };
  const previous = process.env.GPS_MAX_RUNS_PER_USER;
  process.env.GPS_MAX_RUNS_PER_USER = "1";
  try {
    await withServer(adapter, async (base) => {
      const first = post(base, "/api/transport", { ...PROBE, threadId: "s1" });
      await entered.promise;
      const second = await post(base, "/api/transport", { ...PROBE, threadId: "s2" });
      assert.equal(second.status, 429);
      assert.match(((await second.json()) as { error: string }).error, /too many concurrent/);
      release.resolve();
      const firstResponse = await first;
      assert.equal(firstResponse.status, 200);
      await firstResponse.text();
    });
  } finally {
    if (previous === undefined) delete process.env.GPS_MAX_RUNS_PER_USER;
    else process.env.GPS_MAX_RUNS_PER_USER = previous;
  }
});

test("POST /api/transport/abort reaches the adapter", async () => {  const seen: { reason?: string } = {};
  const adapter: RuntimeAdapter = {
    runtime: "fake",
    init: async () => {},
    run: async function* () {},
    abort: (reason?: string) => {
      seen.reason = reason;
    },
  };

  await withServer(adapter, async (base) => {
    const res = await post(base, "/api/transport/abort", { reason: "user cancelled" });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { ok: boolean }).ok, true);
    assert.equal(seen.reason, "user cancelled");
  });
});

test("POST /api/transport/abort targets the claimed session when supported", async () => {
  const seen: { reason?: string; sessionKey?: string } = {};
  let fallbackCalls = 0;
  const adapter: RuntimeAdapter = {
    runtime: "fake",
    init: async () => {},
    run: async function* () {},
    abort: () => {
      fallbackCalls += 1;
    },
    abortSession: (sessionKey: string, reason?: string) => {
      seen.sessionKey = sessionKey;
      seen.reason = reason;
    },
  };

  await withServer(adapter, async (base) => {
    const res = await post(base, "/api/transport/abort?threadId=sess-1", {
      reason: "user cancelled",
    });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, { sessionKey: "sess-1", reason: "user cancelled" });
    assert.equal(fallbackCalls, 0, "the environment-wide abort must not be used");
  });
});

test("POST /api/transport/abort falls back to the environment-wide abort", async () => {
  const seen: { reason?: string } = {};
  const adapter: RuntimeAdapter = {
    runtime: "fake",
    init: async () => {},
    run: async function* () {},
    abort: (reason?: string) => {
      seen.reason = reason;
    },
  };

  await withServer(adapter, async (base) => {
    const res = await post(base, "/api/transport/abort?threadId=sess-1", {
      reason: "user cancelled",
    });
    assert.equal(res.status, 200);
    assert.equal(seen.reason, "user cancelled");
  });
});

test("POST /api/transport/approve reaches an adapter that supports approvals", async () => {
  const seen: { id?: string; decision?: string } = {};
  const adapter: RuntimeAdapter = {
    runtime: "fake",
    init: async () => {},
    run: async function* () {},
    abort: () => {},
    approve: (id: string, decision: "approve" | "reject") => {
      seen.id = id;
      seen.decision = decision;
    },
  };

  await withServer(adapter, async (base) => {
    const res = await post(base, "/api/transport/approve", {
      approvalId: "ap-1",
      decision: "reject",
    });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, { id: "ap-1", decision: "reject" });
  });
});

test("approve answers 501 for a runtime with no approval surface, 400 for a bad body", async () => {
  const adapter: RuntimeAdapter = {
    runtime: "fake",
    init: async () => {},
    run: async function* () {},
    abort: () => {},
  };

  await withServer(adapter, async (base) => {
    const unsupported = await post(base, "/api/transport/approve", {
      approvalId: "ap-1",
      decision: "approve",
    });
    assert.equal(unsupported.status, 501);

    const bad = await post(base, "/api/transport/approve", { approvalId: "ap-1" });
    assert.equal(bad.status, 400);
  });
});

test("the run registry aborts a live run for a revoked tenant and frees the slot", async () => {
  const entered = [deferred(), deferred()];
  const gates: Array<() => void> = [];
  let started = 0;
  let abortedSession: string | undefined;
  const adapter: RuntimeAdapter = {
    runtime: "fake",
    init: async () => {},
    run: async function* (): AsyncIterable<StateDelta> {
      const index = started;
      started += 1;
      await new Promise<void>((resolve) => {
        gates.push(resolve);
        entered[index]?.resolve();
      });
    },
    abort: () => {},
    abortSession: (sessionKey: string) => {
      abortedSession = sessionKey;
      // End every live turn, exactly as the kit's session abort does.
      for (const release of gates.splice(0)) release();
    },
  };

  await withServer(adapter, async (base, app) => {
    const response = post(base, "/api/transport", { ...PROBE, threadId: "s-revoke" });
    await entered[0]!.promise;

    // A foreign tenant's revocation must not touch this run.
    assert.equal(app.runRegistry.revoke({ tenant: "someone-else" }), 0);
    assert.equal(app.runRegistry.activeRuns.size, 1);
    // The environment cache's LRU asks this before dropping an idle child.
    assert.equal(app.runRegistry.isBusy("local", "project-default", "main"), true);
    assert.equal(app.runRegistry.isBusy("local", "project-default", "exp-a"), false);

    // The run's own tenant, in the record's Project id.
    assert.equal(app.runRegistry.revoke({ projectId: "project-default" }), 1);
    assert.equal(abortedSession, "s-revoke");

    const finished = await response;
    assert.equal(finished.status, 200);
    assert.match(await finished.text(), /\[DONE\]/);
    // The stream ended, so the cap slot is released and a later run is admitted.
    assert.equal(app.runRegistry.activeRuns.size, 0);
    assert.equal(app.runRegistry.isBusy("local", "project-default", "main"), false);

    const again = post(base, "/api/transport", { ...PROBE, threadId: "s-revoke" });
    await entered[1]!.promise;
    assert.equal(app.runRegistry.revoke({}), 1);
    const second = await again;
    assert.equal(second.status, 200);
    await second.text();
    assert.equal(app.runRegistry.activeRuns.size, 0);
  });
});
