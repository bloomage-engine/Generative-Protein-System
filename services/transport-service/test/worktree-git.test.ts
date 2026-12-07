import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  branchDelete,
  createGitRunner,
  currentBranch,
  ensureRepo,
  GitError,
  GitUnavailableError,
  isRepo,
  listWorktrees,
  worktreeAdd,
  worktreeRemove,
  type GitRunner,
} from "../src/worktree/git.js";

const git = createGitRunner();

async function tmp(): Promise<string> {
  return mkdtemp(join(tmpdir(), "gps-git-"));
}

test("ensureRepo initializes main, gitignores and commits, idempotently", async () => {
  const dir = await tmp();
  try {
    assert.equal(await isRepo(git, dir), false);
    assert.equal(await ensureRepo(git, dir), true);
    assert.equal(await isRepo(git, dir), true);
    assert.equal(await currentBranch(git, dir), "main");
    const ignore = await readFile(join(dir, ".gitignore"), "utf8");
    assert.match(ignore, /\.worktrees\//);
    assert.match(ignore, /\.gps\//);
    assert.equal(await ensureRepo(git, dir), false); // already a repo
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a directory nested inside another repository is not a repo of its own", async () => {
  const ancestor = await tmp();
  try {
    await ensureRepo(git, ancestor);
    const nested = join(ancestor, "nested-project");
    await mkdir(nested, { recursive: true });

    // Merely being INSIDE the ancestor work tree used to count as "a repo":
    // `worktree add` then operated on the ancestor's refs and checked its
    // contents out into the Project.
    assert.equal(await isRepo(git, nested), false);
    assert.equal(await ensureRepo(git, nested), true, "the Project is initialized in place");
    assert.equal(await isRepo(git, nested), true);
    const top = await git.run(["rev-parse", "--show-toplevel"], { cwd: nested });
    assert.equal(await isRepo(git, top.stdout.trim()), true, "the nested repo IS its own root");
  } finally {
    await rm(ancestor, { recursive: true, force: true });
  }
});

test("worktreeAdd creates a linked checkout and worktreeRemove clears it", async () => {
  const dir = await tmp();
  try {
    await ensureRepo(git, dir);
    const path = join(dir, ".worktrees", "exp-a");
    await worktreeAdd(git, { repoDir: dir, path, branch: "exp-a", base: "main", createBranch: true });
    assert.equal(await currentBranch(git, path), "exp-a");
    const listed = await listWorktrees(git, dir);
    assert.ok(listed.some((w) => w.branch === "exp-a"));
    await worktreeRemove(git, { repoDir: dir, path, force: true });
    await assert.rejects(() => stat(path));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("worktreeAdd on a branch already checked out throws GitError with stderr", async () => {
  const dir = await tmp();
  try {
    await ensureRepo(git, dir);
    await worktreeAdd(git, { repoDir: dir, path: join(dir, ".worktrees", "same"), branch: "same", base: "main", createBranch: true });
    await assert.rejects(
      () => worktreeAdd(git, { repoDir: dir, path: join(dir, ".worktrees", "same-2"), branch: "same", base: "main", createBranch: false }),
      (err: unknown) => err instanceof GitError && /already checked out|already used/i.test(err.stderr),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a missing git binary raises GitUnavailableError, not 'not a repo'", async () => {
  // The runner's `{code:-1, stderr}` contract for a spawn failure is what the
  // real spawner yields when `git` is not on PATH.
  const unavailable: GitRunner = {
    run: async () => ({ code: -1, stdout: "", stderr: "spawn git ENOENT" }),
  };
  await assert.rejects(
    () => isRepo(unavailable, "/tmp/does-not-matter"),
    (err: unknown) => err instanceof GitUnavailableError,
  );
  await assert.rejects(
    () => ensureRepo(unavailable, "/tmp/does-not-matter"),
    (err: unknown) => err instanceof GitUnavailableError,
  );
  await assert.rejects(
    () => listWorktrees(unavailable, "/tmp/does-not-matter"),
    (err: unknown) => err instanceof GitUnavailableError,
  );
});

test("branchDelete lets the same branch be created again", async () => {
  const dir = await tmp();
  try {
    await ensureRepo(git, dir);
    const path = join(dir, ".worktrees", "exp-a");
    await worktreeAdd(git, { repoDir: dir, path, branch: "exp-a", base: "main", createBranch: true });
    await worktreeRemove(git, { repoDir: dir, path, force: true });
    await branchDelete(git, { repoDir: dir, branch: "exp-a" });
    await worktreeAdd(git, { repoDir: dir, path, branch: "exp-a", base: "main", createBranch: true });
    assert.equal(await currentBranch(git, path), "exp-a");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
