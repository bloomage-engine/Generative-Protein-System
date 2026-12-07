import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, basename, dirname } from "node:path";
import {
  FileTooLargeError,
  FsWorkspace,
  WorkspaceEscapeError,
  WorkspaceNotFoundError,
  WorkspacePathError,
  normalizeAgentRoot,
} from "../src/index.js";

const AGENT_ROOT = "/home/node/.openclaw/workspace";

async function makeRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), "gps-workspace-"));
}

/** A root with: `analysis/` (containing `notes.md`), `data.csv`, `README.txt`. */
async function makeFixture(): Promise<{ root: string; dispose: () => Promise<void> }> {
  const root = await makeRoot();
  await mkdir(join(root, "analysis"));
  await writeFile(join(root, "analysis", "notes.md"), "# notes\nsecond line\n");
  await writeFile(join(root, "data.csv"), "a,b\n1,2\n");
  await writeFile(join(root, "README.txt"), "hello");
  return { root, dispose: () => rm(root, { recursive: true, force: true }) };
}

const workspaceFor = (root: string, extra: { maxInlineBytes?: number } = {}) =>
  new FsWorkspace(root, { agentRoot: AGENT_ROOT, ...extra });

test("list returns directories first, then files, with size and mime", async () => {
  const { root, dispose } = await makeFixture();
  try {
    const listing = await workspaceFor(root).list();
    assert.equal(listing.path, "");
    assert.deepEqual(
      listing.entries.map((e) => e.path),
      ["analysis", "data.csv", "README.txt"],
    );
    const dir = listing.entries[0]!;
    assert.equal(dir.kind, "dir");
    assert.equal(dir.size, undefined);
    const csv = listing.entries.find((e) => e.name === "data.csv")!;
    assert.equal(csv.kind, "file");
    assert.equal(csv.size, 8);
    assert.equal(csv.mime, "text/csv");
  } finally {
    await dispose();
  }
});

test("list descends into a subdirectory and returns workspace-relative paths", async () => {
  const { root, dispose } = await makeFixture();
  try {
    const listing = await workspaceFor(root).list("analysis");
    assert.equal(listing.path, "analysis");
    assert.deepEqual(listing.entries.map((e) => e.path), ["analysis/notes.md"]);
  } finally {
    await dispose();
  }
});

test("stat describes files and directories", async () => {
  const { root, dispose } = await makeFixture();
  try {
    const ws = workspaceFor(root);
    const file = await ws.stat("data.csv");
    assert.equal(file.kind, "file");
    assert.equal(file.name, "data.csv");
    assert.equal(file.size, 8);
    assert.equal(file.mime, "text/csv");
    assert.ok(file.modifiedAt, "modifiedAt must be present");

    const dir = await ws.stat("analysis");
    assert.equal(dir.kind, "dir");
    assert.equal(dir.size, undefined);
  } finally {
    await dispose();
  }
});

test("open streams the content with its size and mime", async () => {
  const { root, dispose } = await makeFixture();
  try {
    const content = await workspaceFor(root).open("analysis/notes.md");
    assert.equal(content.size, "# notes\nsecond line\n".length);
    assert.equal(content.mime, "text/markdown");
    assert.equal(await new Response(content.body).text(), "# notes\nsecond line\n");
  } finally {
    await dispose();
  }
});

test("malformed paths are rejected before any filesystem access", async () => {
  const ws = workspaceFor("/nonexistent-root");
  const bad = ["/etc/passwd", "../outside", "a/../../outside", "a\\b", "nul\0byte"];
  for (const path of bad) {
    await assert.rejects(() => ws.stat(path), WorkspacePathError, `stat(${path})`);
    await assert.rejects(() => ws.open(path), WorkspacePathError, `open(${path})`);
    await assert.rejects(() => ws.list(path), WorkspacePathError, `list(${path})`);
  }
});

test("a symlink target is refused", async () => {
  const { root, dispose } = await makeFixture();
  try {
    await symlink(join(root, "data.csv"), join(root, "link.csv"));
    const ws = workspaceFor(root);
    await assert.rejects(() => ws.stat("link.csv"), WorkspaceEscapeError);
    await assert.rejects(() => ws.open("link.csv"), WorkspaceEscapeError);
  } finally {
    await dispose();
  }
});

test("symlink entries are omitted from listings", async () => {
  const { root, dispose } = await makeFixture();
  try {
    await symlink(join(root, "data.csv"), join(root, "link.csv"));
    const listing = await workspaceFor(root).list();
    assert.ok(!listing.entries.some((e) => e.name === "link.csv"));
  } finally {
    await dispose();
  }
});

test("a symlink pointing OUTSIDE the root can never be read", async () => {
  const { root, dispose } = await makeFixture();
  const outside = await makeRoot();
  try {
    await writeFile(join(outside, "secret.txt"), "top secret");
    await symlink(join(outside, "secret.txt"), join(root, "escape.txt"));
    const ws = workspaceFor(root);
    await assert.rejects(() => ws.open("escape.txt"), WorkspaceEscapeError);
  } finally {
    await dispose();
    await rm(outside, { recursive: true, force: true });
  }
});

test("open enforces the byte cap (stream it as a download instead)", async () => {
  const { root, dispose } = await makeFixture();
  try {
    const ws = workspaceFor(root, { maxInlineBytes: 4 });
    await assert.rejects(() => ws.open("data.csv"), FileTooLargeError);
    // An explicit higher cap still succeeds.
    const content = await ws.open("data.csv", { maxBytes: 1024 });
    assert.equal(content.size, 8);
  } finally {
    await dispose();
  }
});

test("a missing path raises WorkspaceNotFoundError", async () => {
  const { root, dispose } = await makeFixture();
  try {
    const ws = workspaceFor(root);
    await assert.rejects(() => ws.stat("nope.txt"), WorkspaceNotFoundError);
    await assert.rejects(() => ws.list("nope/"), WorkspaceNotFoundError);
  } finally {
    await dispose();
  }
});

test("toAgentPath / toWorkspacePath round-trip and refuse paths outside the root", () => {
  const ws = workspaceFor("/tmp/ignored");
  assert.equal(ws.toAgentPath(""), AGENT_ROOT);
  assert.equal(ws.toAgentPath("analysis/notes.md"), `${AGENT_ROOT}/analysis/notes.md`);

  assert.equal(ws.toWorkspacePath(AGENT_ROOT), "");
  assert.equal(ws.toWorkspacePath(`${AGENT_ROOT}/analysis/notes.md`), "analysis/notes.md");
  assert.equal(ws.toWorkspacePath("/etc/passwd"), null);
  assert.equal(ws.toWorkspacePath(`${AGENT_ROOT}-sibling/x`), null);
  assert.equal(ws.toWorkspacePath(""), null);
});

test("a Windows drive agent root stays a launchable Windows path", () => {
  assert.equal(normalizeAgentRoot("C:\\projects\\alpha\\"), "C:/projects/alpha");
  assert.equal(normalizeAgentRoot("C:\\"), "C:/");

  const ws = new FsWorkspace("C:\\projects\\alpha", { agentRoot: "C:\\projects\\alpha" });
  assert.equal(ws.toAgentPath(""), "C:/projects/alpha");
  assert.equal(ws.toAgentPath("analysis/notes.md"), "C:/projects/alpha/analysis/notes.md");
  assert.equal(ws.toWorkspacePath("C:/projects/alpha/analysis/notes.md"), "analysis/notes.md");
  assert.equal(ws.toWorkspacePath("/C:/projects/alpha/analysis/notes.md"), null);
});

test("write stores bytes (creating parents) and returns the new stat", async () => {
const { root, dispose } = await makeFixture();
try {
  const ws = workspaceFor(root);
  const bytes = new TextEncoder().encode("hello upload\n");
  const stat = await ws.write("uploads/2026/new.txt", bytes);
  assert.equal(stat.kind, "file");
  assert.equal(stat.size, bytes.byteLength);
  const content = await ws.open("uploads/2026/new.txt");
  assert.equal(await new Response(content.body).text(), "hello upload\n");
} finally {
  await dispose();
}
});

test("write streams bytes", async () => {
const { root, dispose } = await makeFixture();
try {
  const ws = workspaceFor(root);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("chunk one "));
      controller.enqueue(new TextEncoder().encode("chunk two"));
      controller.close();
    },
  });
  await ws.write("streamed.txt", stream);
  assert.equal(await new Response((await ws.open("streamed.txt")).body).text(), "chunk one chunk two");
} finally {
  await dispose();
}
});

test("an over-cap write is refused and never truncates the existing file", async () => {
const { root, dispose } = await makeFixture();
try {
  const ws = workspaceFor(root);
  await ws.write("data.csv", new TextEncoder().encode("keep me"));

  const oversized = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(64));
      controller.close();
    },
  });
  await assert.rejects(() => ws.write("data.csv", oversized, { maxBytes: 8 }), FileTooLargeError);

  assert.equal(await new Response((await ws.open("data.csv")).body).text(), "keep me");
  const listing = await ws.list();
  assert.ok(
    !listing.entries.some((entry) => entry.name.includes(".upload-")),
    "a failed upload must leave no temporary file behind",
  );
} finally {
  await dispose();
}
});

test("recycle moves the workspace into a sibling .recycle bin", async () => {
  const parent = await mkdtemp(join(tmpdir(), "gps-recycle-"));
  const root = join(parent, "metabolism");
  try {
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "data.csv"), "a,b\n1,2\n");
    const ws = new FsWorkspace(root, { agentRoot: "/agent/metabolism" });
    await ws.recycle();

    assert.ok(!(await readdir(parent)).includes("metabolism"), "the workspace root is gone");
    const bin = join(parent, ".recycle");
    const moved = await readdir(bin);
    assert.equal(moved.length, 1);
    assert.ok(moved[0]!.startsWith("metabolism-"));
    assert.equal(await readFile(join(bin, moved[0]!, "data.csv"), "utf8"), "a,b\n1,2\n");
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("recycle of a never-created root is a no-op", async () => {
  const parent = await makeRoot();
  try {
    const ws = new FsWorkspace(join(parent, "absent"), { agentRoot: "/agent/absent" });
    await ws.recycle();
    assert.deepEqual(await readdir(parent), []);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("delete removes a single file", async () => {
  const { root, dispose } = await makeFixture();
  try {
    const ws = workspaceFor(root);
    await ws.delete("data.csv");
    await assert.rejects(() => ws.stat("data.csv"), WorkspaceNotFoundError);
    const listing = await ws.list();
    assert.ok(!listing.entries.some((e) => e.name === "data.csv"));
  } finally {
    await dispose();
  }
});

test("delete removes a whole directory tree", async () => {
  const { root, dispose } = await makeFixture();
  try {
    const ws = workspaceFor(root);
    await ws.delete("analysis");
    await assert.rejects(() => ws.stat("analysis"), WorkspaceNotFoundError);
    await assert.rejects(() => ws.stat("analysis/notes.md"), WorkspaceNotFoundError);
    const listing = await ws.list();
    assert.ok(!listing.entries.some((e) => e.name === "analysis"));
  } finally {
    await dispose();
  }
});

test("delete refuses escaping paths, the root, and symlinks", async () => {
  const { root, dispose } = await makeFixture();
  try {
    const ws = workspaceFor(root);
    await assert.rejects(() => ws.delete("../evil"), WorkspacePathError);
    await assert.rejects(() => ws.delete("/abs"), WorkspacePathError);
    await assert.rejects(() => ws.delete(""), WorkspacePathError);

    await symlink(join(root, "data.csv"), join(root, "link.csv"));
    await assert.rejects(() => ws.delete("link.csv"), WorkspaceEscapeError);
  } finally {
    await dispose();
  }
});

/**
 * Regression for the workspace-root deletion hole: an INTERMEDIATE symlink to
 * the root's parent (`up -> <parent>`) plus the spelling `up/<rootName>`
 * resolved to the root itself. Containment used to accept the root equality
 * (`targetReal === rootReal`), and `rm` re-walked the alias, recursively
 * deleting every file in the workspace (including `.git`) and bypassing the
 * recycle bin. `delete` must refuse it, `stat` must not alias the root either,
 * and the workspace contents must stay untouched.
 */
test("delete refuses a non-empty path that resolves to the workspace root", async () => {
  const { root, dispose } = await makeFixture();
  try {
    const ws = workspaceFor(root);
    await symlink(dirname(root), join(root, "up"), "dir");
    const alias = `up/${basename(root)}`;

    await assert.rejects(() => ws.delete(alias), WorkspacePathError);
    await assert.rejects(() => ws.stat(alias), WorkspacePathError);

    // Nothing was removed: the workspace still lists its real content.
    const listing = await ws.list();
    assert.deepEqual(
      listing.entries.map((e) => e.path),
      ["analysis", "data.csv", "README.txt"],
    );
    assert.equal(await new Response((await ws.open("data.csv")).body).text(), "a,b\n1,2\n");
    assert.equal(await new Response((await ws.open("analysis/notes.md")).body).text(), "# notes\nsecond line\n");
  } finally {
    await dispose();
  }
});

test("write refuses escaping paths, the root itself, and overwrite:false", async () => {
const { root, dispose } = await makeFixture();
try {
  const ws = workspaceFor(root);
  await assert.rejects(() => ws.write("../evil.txt", new Uint8Array([1])), WorkspacePathError);
  await assert.rejects(() => ws.write("/abs.txt", new Uint8Array([1])), WorkspacePathError);
  await assert.rejects(() => ws.write("", new Uint8Array([1])), WorkspacePathError);

  await ws.write("once.txt", new TextEncoder().encode("first"));
  await assert.rejects(
    () => ws.write("once.txt", new TextEncoder().encode("second"), { overwrite: false }),
    WorkspacePathError,
  );
  assert.equal(await new Response((await ws.open("once.txt")).body).text(), "first");
} finally {
  await dispose();
}
});
