import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareSandbox, sandboxLauncherPath, setByoState } from "../src/sandbox.js";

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

test("GPS_SANDBOX=off disables the sandbox but still isolates harness homes", () => {
  const prep = prepareSandbox({ GPS_SANDBOX: "off" });
  assert.equal(prep.transformBinding, undefined);
  assert.equal(typeof prep.environmentEnv, "function");
});

test("the launch environment is a per-user harness home seeded from the deployment config", async () => {  const root = await mkdtemp(join(tmpdir(), "gps-user-home-"));
  const globalHome = join(root, "global");
  const data = join(root, "data");
  await mkdir(globalHome, { recursive: true });
  await writeFile(join(globalHome, "settings.yaml"), "agent-default-model:\n  provider: x\n");
  await writeFile(join(globalHome, ".credentials.yaml"), "refs:\n  KEY: secret\n");
  try {
    const prep = prepareSandbox({ GPS_SANDBOX: "off", DSH_HOME: globalHome, GPS_DATA: data });
    const alice = await prep.environmentEnv!(
      { id: "user-1", tenant: "user-1", displayName: "Alice", roles: ["researcher"], local: false },
      "p1",
      "main",
    );
    const home = join(data, "users", "user-1", "dsh");
    assert.equal(alice.DSH_HOME, home);
    assert.equal(existsSync(join(home, "settings.yaml")), true);
    assert.equal(existsSync(join(home, ".credentials.yaml")), true);
    assert.equal(existsSync(join(data, "users", "user-1", "transcript")), true);

    const bob = await prep.environmentEnv!(
      { id: "user-2", tenant: "user-2", displayName: "Bob", roles: ["researcher"], local: false },
      "p1",
      "main",
    );
    assert.notEqual(bob.DSH_HOME, alice.DSH_HOME);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("with the model gateway, a user home never receives the credential file", async () => {  const root = await mkdtemp(join(tmpdir(), "gps-user-gateway-"));
  const globalHome = join(root, "global");
  const data = join(root, "data");
  await mkdir(globalHome, { recursive: true });
  await writeFile(join(globalHome, "settings.yaml"), "agent-default-model:\n  provider: x\n");
  await writeFile(join(globalHome, ".credentials.yaml"), "refs:\n  KEY: secret\n");
  try {
    const prep = prepareSandbox({
      GPS_SANDBOX: "off",
      DSH_HOME: globalHome,
      GPS_DATA: data,
      GPS_MODEL_GATEWAY_URL: "http://127.0.0.1:12345",
      GPS_AUTH_SECRET: "gateway-secret-0123456789",
    });
    const env = await prep.environmentEnv!(
      { id: "user-1", tenant: "user-1", displayName: "Alice", roles: ["researcher"], local: false },
      "p1",
      "main",
    );
    const home = join(data, "users", "user-1", "dsh");
    assert.equal(env.GPS_MODEL_GATEWAY_URL, "http://127.0.0.1:12345");
    assert.ok(env.GPS_MODEL_GATEWAY_TOKEN);
    assert.equal(existsSync(join(home, "settings.yaml")), true);
    assert.equal(existsSync(join(home, ".credentials.yaml")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("BYO for the active provider skips the gateway and keeps the user's key", async () => {
  const root = await mkdtemp(join(tmpdir(), "gps-user-byo-"));
  const globalHome = join(root, "global");
  const data = join(root, "data");
  await mkdir(globalHome, { recursive: true });
  await writeFile(join(globalHome, "settings.yaml"), "agent-default-model:\n  provider: active\n");
  await writeFile(join(globalHome, ".credentials.yaml"), "refs:\n  KEY: company\n");
  setByoState({
    enabled: async () => ["active"],
    activeProvider: async () => "active",
  });
  try {
    const prep = prepareSandbox({
      GPS_SANDBOX: "off",
      DSH_HOME: globalHome,
      GPS_DATA: data,
      GPS_MODEL_GATEWAY_URL: "http://127.0.0.1:12345",
      GPS_AUTH_SECRET: "gateway-secret-0123456789",
    });
    const env = await prep.environmentEnv!(
      { id: "user-1", tenant: "user-1", displayName: "Alice", roles: ["researcher"], local: false },
      "p1",
      "main",
    );
    assert.equal(env.GPS_MODEL_GATEWAY_URL, undefined);
    assert.equal(env.GPS_MODEL_GATEWAY_TOKEN, undefined);
    // The user's own key comes from their home, not the company pool.
    assert.equal(
      existsSync(join(data, "users", "user-1", "dsh", ".credentials.yaml")),
      true,
    );
  } finally {
    setByoState(null);
    await rm(root, { recursive: true, force: true });
  }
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
