import { test } from "node:test";
import assert from "node:assert/strict";
import { refreshWorkspaceRoot } from "../src/workspace.js";

/**
 * A finished run can create files, and the picker / tree / availability chip
 * read ONE cached root listing. Buttons and hooks call `refresh()` from React;
 * the run's `onFinish` is not inside that hook, so the module-level refresh is
 * what keeps `@` from listing the pre-run snapshot until a reload.
 */
async function withFetch(
  handler: (url: string) => Promise<Response>,
  fn: () => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = ((url: string) => handler(String(url))) as typeof globalThis.fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}

const listing = (entries: string[]): Response =>
  new Response(
    JSON.stringify({ path: "", entries: entries.map((name) => ({ name, path: name, kind: "file", size: 1 })) }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

test("refreshWorkspaceRoot re-fetches the root outside React", async () => {
  const urls: string[] = [];
  let call = 0;
  await withFetch(
    async (url) => {
      urls.push(url);
      call += 1;
      return listing(call === 1 ? ["before.txt"] : ["before.txt", "after.txt"]);
    },
    async () => {
      const scope = { projectId: "p-refresh", worktreeId: "main" };
      refreshWorkspaceRoot("/api/workspace", scope);
      await settle();
      assert.equal(urls.length, 1);
      assert.match(urls[0]!, /\/api\/workspace\/entries\?/);
      assert.match(urls[0]!, /projectId=p-refresh/);

      refreshWorkspaceRoot("/api/workspace", scope);
      await settle();
      assert.equal(urls.length, 2, "the second refresh must hit the server again");
    },
  );
});
