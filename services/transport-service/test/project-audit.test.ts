import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createInMemoryRecordStore, type Project, type Session } from "@gps/record";
import {
  LocalEnvironmentProvider,
  LocalPrincipalResolver,
  NullWorkspace,
  type RuntimeAdapter,
} from "@gps/transport";
import type { AuditEvent, Backend } from "../src/composition.js";
import { createTransportService } from "../src/index.js";

/**
 * The record lifecycle is SERVICE-owned, so the service core records it and the
 * enterprise module supplies the writer (`Backend.audit`). This pins the exact
 * actions and their targets; the enterprise side is tested in its own suite.
 */

const json = { "content-type": "application/json" };

function fakeAdapter(): RuntimeAdapter {
  return { runtime: "fake", init: async () => {}, run: async function* () {}, abort: () => {} };
}

async function withServer(
  backend: Backend,
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const app = await createTransportService({ backend });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    app.server.closeAllConnections?.();
    await app.close();
  }
}

test("Project and Session lifecycle actions reach the audit hook", async () => {
  const events: AuditEvent[] = [];
  const backend: Backend = {
    principal: new LocalPrincipalResolver(),
    environments: new LocalEnvironmentProvider({
      environmentFor: async () => ({ adapter: fakeAdapter(), workspace: new NullWorkspace() }),
    }),
    cors: { origin: true },
    records: createInMemoryRecordStore(),
    audit: (event) => {
      events.push(event);
    },
  };

  await withServer(backend, async (base) => {
    const post = (path: string, body: unknown = {}) =>
      fetch(`${base}${path}`, { method: "POST", headers: json, body: JSON.stringify(body) });

    const created = (await (await post("/api/projects", { name: "Audited" })).json()) as {
      project: Project;
    };
    const projectId = created.project.id;

    await post(`/api/projects/${projectId}/rename`, { name: "Renamed" });
    await post(`/api/projects/${projectId}/archive`);
    await post(`/api/projects/${projectId}/unarchive`);

    const session = (await (await post(`/api/projects/${projectId}/sessions`, { title: "S" })).json()) as {
      session: Session;
    };
    await post(`/api/projects/${projectId}/sessions/${session.session.id}/rename`, { title: "S2" });
    await post(`/api/projects/${projectId}/sessions/${session.session.id}/archive`);
    await post(`/api/projects/${projectId}/sessions/${session.session.id}/unarchive`);
    await post(`/api/projects/${projectId}/sessions/${session.session.id}/delete`);

    await post(`/api/projects/${projectId}/delete`);

    assert.deepEqual(
      events.map((event) => event.action),
      [
        "project.created",
        "project.renamed",
        "project.archived",
        "project.unarchived",
        "session.created",
        "session.renamed",
        "session.archived",
        "session.unarchived",
        "session.deleted",
        "project.deleted",
      ],
    );
    for (const event of events) {
      assert.equal(event.actorId, "local");
      assert.equal(event.target, projectId);
    }
    assert.equal(events[0]?.detail, "name=Audited");
    assert.equal(events[1]?.detail, "name=Renamed");
    assert.equal(events[4]?.detail, `session=${session.session.id}`);

    // A refused action records nothing.
    const before = events.length;
    const refused = await post("/api/projects/project-default/rename", { name: "nope" });
    assert.equal(refused.status, 403);
    assert.equal(events.length, before);
  });
});

test("a missing or failing writer never fails the action", async () => {
  let calls = 0;
  const backend: Backend = {
    principal: new LocalPrincipalResolver(),
    environments: new LocalEnvironmentProvider({
      environmentFor: async () => ({ adapter: fakeAdapter(), workspace: new NullWorkspace() }),
    }),
    cors: { origin: true },
    records: createInMemoryRecordStore(),
    audit: () => {
      calls += 1;
      throw new Error("audit store is down");
    },
  };
  await withServer(backend, async (base) => {
    const created = await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ name: "Still works" }),
    });
    assert.equal(created.status, 201);
    assert.equal(calls, 1);
  });
});
