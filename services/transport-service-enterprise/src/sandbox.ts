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
import { chmod, copyFile, mkdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Principal, RuntimeBinding } from "@gps/transport";
import type { EnterprisePreparation } from "@gps/transport-service";
import { signModelToken } from "./model-gateway.js";

/**
 * The BYO state the enterprise backend installs: which providers a user runs on
 * their own key. When the ACTIVE provider is in that list, the environment skips
 * the model gateway (no pool charge); the user's key lives in their own home.
 */
export interface ByoState {
  enabled(userId: string): Promise<string[]>;
  activeProvider(): Promise<string | null>;
}

let byoState: ByoState | null = null;

export function setByoState(state: ByoState | null): void {
  byoState = state;
}

/** The repo/packaged launcher, resolved from this module (src or dist). */
export function sandboxLauncherPath(): string {
  return fileURLToPath(new URL("../sandbox/dsh-sandbox.mjs", import.meta.url));
}

export function prepareSandbox(env: NodeJS.ProcessEnv): EnterprisePreparation {
  const environmentEnv = perUserEnvironment(env);
  if (env.GPS_SANDBOX === "off") {
    console.warn(
      "[enterprise] GPS_SANDBOX=off: agents run WITHOUT filesystem isolation. " +
        "This is an evaluation-only setting.",
    );
    return { environmentEnv };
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
    environmentEnv,
  };
}

/**
 * Per-principal launch environment: a private harness home + transcript mirror
 * under `GPS_DATA/users/<userId>/`.
 *
 * The harness home is seeded ONCE from the deployment's global DSH_HOME
 * (`settings.yaml` + `.credentials.yaml`), because the harness model route is
 * declared there. This keeps the existing model configuration working while
 * isolating each user's harness history and default model. It is a bridge until
 * the model gateway lands: the company credential is still readable by the
 * user's own agent (it was readable from the shared home before), but never by
 * another user's sandbox (only this user's home is mounted).
 */
function perUserEnvironment(
  env: NodeJS.ProcessEnv,
): NonNullable<EnterprisePreparation["environmentEnv"]> {
  const dataRoot =
    env.GPS_DATA ??
    join(env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "gps");
  const globalHome = env.DSH_HOME ?? join(homedir(), ".dsh");
  return async (principal: Principal, projectId: string, worktreeId: string) => {
    const userId = principal.tenant.replace(/[^A-Za-z0-9._-]/g, "_");
    const userRoot = join(dataRoot, "users", userId);
    const home = join(userRoot, "dsh");
    const transcript = join(userRoot, "transcript");
    await mkdir(home, { recursive: true });
    await mkdir(transcript, { recursive: true });
    const gatewayUrl = env.GPS_MODEL_GATEWAY_URL;
    const enabledByo = byoState ? await byoState.enabled(principal.id) : [];
    const activeProvider = byoState ? await byoState.activeProvider() : null;
    const byo = activeProvider !== null && enabledByo.includes(activeProvider);
    const viaGateway = Boolean(gatewayUrl) && !byo;
    await seedHarnessConfig(globalHome, home, viaGateway);
    const launchEnv: NodeJS.ProcessEnv = {
      ...env,
      DSH_HOME: home,
      DSH_TRANSCRIPT_DIR: transcript,
    };
    if (viaGateway && gatewayUrl) {
      if (!env.GPS_AUTH_SECRET) {
        throw new Error("GPS_AUTH_SECRET is required to mint model-gateway tokens");
      }
      // The child sees a per-environment token, never the company credential.
      launchEnv.GPS_MODEL_GATEWAY_URL = gatewayUrl;
      launchEnv.GPS_MODEL_GATEWAY_TOKEN = signModelToken(
        { sub: principal.id, pid: projectId, wid: worktreeId },
        env.GPS_AUTH_SECRET,
      );
    } else if (byo) {
      // BYO: no gateway vars; the child uses the provider route + the user's own
      // credential in this home (never the company pool).
      delete launchEnv.GPS_MODEL_GATEWAY_URL;
      delete launchEnv.GPS_MODEL_GATEWAY_TOKEN;
    }
    return launchEnv;
  };
}

/**
 * Copy the deployment's harness model config into a fresh user home (once).
 *
 * With the model gateway available the credential file is NOT copied (and any
 * earlier copy is removed): the child reaches the provider through the gateway
 * with a per-environment token. Without a gateway (a runtime with no model-route
 * surface) this falls back to copying both files, which is the pre-gateway
 * behavior.
 */
async function seedHarnessConfig(
  globalHome: string,
  home: string,
  viaGateway: boolean,
): Promise<void> {
  const files = viaGateway ? ["settings.yaml"] : ["settings.yaml", ".credentials.yaml"];
  if (viaGateway) {
    await unlink(join(home, ".credentials.yaml")).catch(() => {});
  }
  for (const name of files) {
    const source = join(globalHome, name);
    const target = join(home, name);
    if (!existsSync(source) || existsSync(target)) continue;
    try {
      await copyFile(source, target);
      await chmod(target, 0o600);
    } catch (err) {
      console.warn(`[enterprise] could not seed ${name} into a user harness home`, err);
    }
  }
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
