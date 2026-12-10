/**
 * The hosted sandbox: bubblewrap around every dsh child.
 *
 * The launcher (`sandbox/dsh-sandbox.mjs`) re-execs the real dsh entry inside a
 * mount namespace whose only writable Project tree is the child's cwd. This
 * module supplies the two things the service needs BEFORE it builds the base
 * backend:
 *
 *   1. a startup PROBE — hosted mode refuses to boot when bubblewrap cannot
 *      create a user namespace (fail closed, not "silently unsandboxed");
 *   2. a binding TRANSFORM — `dshBin` points at the launcher, so every adapter
 *      the base provider builds spawns through it.
 *
 * `GPS_SANDBOX=off` is the explicit, loud evaluation-only escape hatch.
 * `GPS_EGRESS_ENFORCED=1` is the deployment's attestation that the outbound
 * allowlist (docs/design/multi-user-deployment.md §2) is configured; the
 * launcher keeps the network namespace shared, so this code cannot enforce it.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { RuntimeBinding } from "@gps/transport";
import type { EnterprisePreparation } from "@gps/transport-service";

/** The repo/packaged launcher, resolved from this module (src or dist). */
export function sandboxLauncherPath(): string {
  return fileURLToPath(new URL("../sandbox/dsh-sandbox.mjs", import.meta.url));
}

export function prepareSandbox(env: NodeJS.ProcessEnv): EnterprisePreparation {
  if (env.GPS_SANDBOX === "off") {
    console.warn(
      "[enterprise] GPS_SANDBOX=off: agents run WITHOUT filesystem isolation. " +
        "This is an evaluation-only setting.",
    );
    return {};
  }

  const bwrap = env.GPS_SANDBOX_BWRAP || "bwrap";
  assertBubblewrapWorks(bwrap);

  const launcher = sandboxLauncherPath();
  if (!existsSync(launcher)) {
    throw new Error(`the sandbox launcher is missing: ${launcher}`);
  }
  if (env.GPS_EGRESS_ENFORCED !== "1") {
    console.warn(
      "[enterprise] sandbox is on, but the deployment-level egress allowlist is not " +
        "verified (GPS_EGRESS_ENFORCED != 1). Configure deploy/egress.conf before " +
        "exposing the deployment to untrusted users.",
    );
  }
  console.log(`[enterprise] dsh sandbox enabled (bubblewrap: ${bwrap})`);

  return {
    transformBinding: (binding: RuntimeBinding): RuntimeBinding =>
      binding.runtime === "dsh"
        ? { runtime: binding.runtime, config: { ...binding.config, dshBin: launcher } }
        : binding,
  };
}

/**
 * A real namespace spawn, not just `bwrap --version`: Ubuntu 23.10+ restricts
 * unprivileged user namespaces by default, and a version string would pass while
 * every child fails. Fail closed with the actual stderr.
 */
function assertBubblewrapWorks(bwrap: string): void {
  const trueBin = existsSync("/bin/true") ? "/bin/true" : "/usr/bin/true";
  const args = [
    "--die-with-parent",
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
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
    trueBin,
  ];
  const result = spawnSync(bwrap, args, { timeout: 5000, encoding: "utf8" });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    throw new Error(
      `hosted mode requires bubblewrap (${bwrap}): ${result.error.message}` +
        (code === "ENOENT"
          ? " — install it (apt install bubblewrap) or set GPS_SANDBOX=off for evaluation only"
          : ""),
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `bubblewrap cannot create a user namespace (exit ${result.status}): ` +
        `${(result.stderr || "").trim() || "no stderr"} — on Ubuntu 23.10+ see ` +
        "kernel.apparmor_restrict_unprivileged_userns or a bwrap AppArmor profile; " +
        "GPS_SANDBOX=off is evaluation-only",
    );
  }
}
