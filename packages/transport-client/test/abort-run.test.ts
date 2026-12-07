import { test } from "node:test";
import assert from "node:assert/strict";
import { abortRun } from "../src/use-transport.js";

/** Swap the global fetch for the duration of `fn`, restoring it afterwards. */
async function withFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response>,
  fn: () => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = ((url: string, init?: RequestInit) =>
    handler(String(url), init)) as typeof globalThis.fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}

/**
 * The stop button is the ONE affordance that must always reach the service: a
 * thread can be `running` from a probe/watch snapshot with no local run request
 * in this tab, and assistant-ui's own cancel then does nothing at all. The
 * handler therefore posts the abort itself — and the hook's `onCancel` posts the
 * same click on the local-run path, so the two must dedupe.
 */
test("two stop signals for one click post ONE abort", async () => {
  const seen: string[] = [];
  await withFetch(
    async (url) => {
      seen.push(url);
      return new Response("{}", { status: 200 });
    },
    async () => {
      const scope = { projectId: "p1", worktreeId: "main", threadId: "s1" };
      // The button calls both `cancelRun()` (→ onCancel → abortRun) and
      // `abortRun` directly; they arrive in the same tick.
      const first = abortRun("/api/transport", scope);
      const second = abortRun("/api/transport", scope);
      await Promise.all([first, second]);
      assert.equal(seen.length, 1, `expected one abort, saw ${seen.length}`);
      assert.equal(seen[0], "/api/transport/abort?projectId=p1&worktreeId=main&threadId=s1");
    },
  );
});

test("a different Session's stop is never deduped away by a neighbour's", async () => {
  const seen: string[] = [];
  await withFetch(
    async (url) => {
      seen.push(url);
      return new Response("{}", { status: 200 });
    },
    async () => {
      await abortRun("/api/transport", { projectId: "p1", threadId: "s1" });
      await abortRun("/api/transport", { projectId: "p1", threadId: "s2" });
      assert.equal(seen.length, 2);
    },
  );
});

test("a refused abort is reported, so the UI can say the stop did not land", async () => {
  await withFetch(
    async () => new Response('{"error":"nope"}', { status: 409 }),
    async () => {
      await assert.rejects(
        abortRun("/api/transport", { projectId: "p-409", threadId: "s-409" }),
        /abort answered 409/,
      );
    },
  );
});
