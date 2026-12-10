import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareSandbox, sandboxLauncherPath } from "../src/sandbox.js";

/**
 * The sandbox contract: the service's preparation points every dsh binding at
 * the launcher, and the launcher's namespace contains ONLY the workspace (plus
 * its DSH_HOME and the read-only install tree). A sibling Project directory must
 * not exist inside the child. Tests skip where bubblewrap is unavailable.
 */
function bwrapWorks(): boolean {
  const result = spawnSync(
    "bwrap",
    [
      "--unshare-user",
      "--unshare-pid",
      "--ro-bind",
      "/usr",
      "/usr",
      ...(existsSync("/lib") ? ["--ro-bind", "/lib", "/lib"] : []),
      ...(existsSync("/lib64") ? ["--ro-bind", "/lib64", "/lib64"] : []),
      ...(existsSync("/bin") ? ["--ro-bind", "/bin", "/bin"] : []),
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--",
      existsSync("/bin/true") ? "/bin/true" : "/usr/bin/true",
    ],
    { timeout: 5000 },
  );
  return result.status === 0;
}

const sandboxAvailable = bwrapWorks();

test("prepare points dsh bindings at the launcher and leaves other runtimes alone", { skip: !sandboxAvailable }, () => {
  const prep = prepareSandbox({ GPS_SANDBOX: "on", GPS_EGRESS_ENFORCED: "1" });
  const dsh = prep.transformBinding?.({ runtime: "dsh", config: { profile: "sdk" } });
  assert.equal(dsh?.runtime, "dsh");
  assert.equal((dsh?.config as { dshBin?: string }).dshBin, sandboxLauncherPath());
  assert.equal((dsh?.config as { profile?: string }).profile, "sdk");
  const other = prep.transformBinding?.({ runtime: "other", config: { x: 1 } });
  assert.deepEqual(other, { runtime: "other", config: { x: 1 } });
});

test("GPS_SANDBOX=off is an explicit no-op", () => {
  assert.deepEqual(prepareSandbox({ GPS_SANDBOX: "off" }), {});
});

test("the launcher hides a sibling Project from the child", { skip: !sandboxAvailable }, async () => {
  const root = await mkdtemp(join(tmpdir(), "gps-sandbox-test-"));
  const project = join(root, "project-a");
  const sibling = join(root, "project-b");
  const home = join(root, "dsh-home");
  await mkdir(project, { recursive: true });
  await mkdir(sibling, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(sibling, "secret.txt"), "secret");
  await writeFile(
    join(project, "probe.mjs"),
    `import { existsSync, readdirSync } from "node:fs";
console.log(JSON.stringify({
  cwd: process.cwd(),
  parent: readdirSync(".."),
  sibling: existsSync(process.env.GPS_SANDBOX_PROBE_SIBLING),
}));`,
  );
  try {
    const result = spawnSync(process.execPath, [sandboxLauncherPath(), "--profile", "sdk"], {
      cwd: project,
      env: {
        ...process.env,
        DSH_HOME: home,
        GPS_DSH_REAL_BIN: join(project, "probe.mjs"),
        GPS_SANDBOX_PROBE_SIBLING: join(sibling, "secret.txt"),
      },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const line = result.stdout.trim().split("\n").pop();
    assert.ok(line, `no probe output: ${result.stdout} ${result.stderr}`);
    const probe = JSON.parse(line) as { cwd: string; parent: string[]; sibling: boolean };
    assert.equal(probe.sibling, false);
    assert.equal(probe.parent.includes("project-b"), false);
    assert.equal(probe.cwd, project);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
