#!/usr/bin/env node
/**
 * The dsh sandbox launcher.
 *
 * The SDK starts this file with `node <this> --profile sdk …` (its `dshBin`
 * option). We re-exec the REAL dsh entry inside a bubblewrap namespace whose
 * only writable Project tree is the current workspace:
 *
 *   workspace        rw   (the agent's cwd)
 *   DSH_HOME         rw   (the harness's own settings/history)
 *   patch dirs       rw   (bridge socket + per-launch patch files)
 *   install root     ro   (node_modules: the dsh entry and its plugins)
 *   system paths     ro   (/usr, /lib, /bin, /etc, …)
 *
 * Everything else — sibling Projects, the record store, other homes — does not
 * exist in the mount table. `ls ..` sees an empty directory, not a permission
 * error. The network namespace stays SHARED because the harness must reach the
 * model endpoint and the loopback service; the deployment's egress allowlist
 * (deploy/egress.conf) bounds the network, not this launcher.
 *
 * This file has NO dependencies: it must run before any sandbox exists and must
 * resolve the installed dsh from whatever node_modules tree contains it.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

const args = process.argv.slice(2);
const bwrap = process.env.GPS_SANDBOX_BWRAP || "bwrap";
const workspace = resolve(process.cwd());
const dshHome = resolve(process.env.DSH_HOME || join(homedir(), ".dsh"));

function fail(message, code = 1) {
  process.stderr.write(`[gps-sandbox] ${message}\n`);
  process.exit(code);
}

/** The real dsh entry the SDK would have launched itself. */
function resolveDshEntry() {
  const configured = process.env.GPS_DSH_REAL_BIN;
  if (configured && existsSync(configured)) return resolve(configured);
  try {
    const require = createRequire(import.meta.url);
    return require.resolve("@deepseek-ai/dsh/lib/bin.js");
  } catch {
    return null;
  }
}

const dshEntry = resolveDshEntry();
if (!dshEntry) {
  fail(
    "cannot resolve the dsh entry; set GPS_DSH_REAL_BIN to the installed @deepseek-ai/dsh/lib/bin.js",
  );
}

/** The directory containing the OUTERMOST node_modules (the read-only install tree). */
function installRootFor(entry) {
  // `…/node_modules/@deepseek-ai/dsh/lib/bin.js` → `…`; the hoisted deps live
  // in that same node_modules, while a nested one only holds a few packages.
  const marker = `${sep}node_modules${sep}`;
  const at = entry.indexOf(marker);
  if (at > 0) return entry.slice(0, at) || sep;
  let current = dirname(entry);
  for (;;) {
    if (current === dirname(current)) return null;
    if (existsSync(join(current, "node_modules"))) return current;
    current = dirname(current);
  }
}
const installRoot = process.env.GPS_SANDBOX_INSTALL_DIR || installRootFor(dshEntry);

/** One `--patch <path>` pair per launch; their directories hold sockets too. */
const patchDirs = new Set();
for (let index = 0; index < args.length; index += 1) {
  if (args[index] !== "--patch") continue;
  const patch = args[index + 1];
  if (patch) patchDirs.add(dirname(resolve(patch)));
}

if (!existsSync(workspace)) fail(`workspace does not exist: ${workspace}`);
mkdirSync(dshHome, { recursive: true });

const mounts = [];
const ro = (path) => {
  if (existsSync(path)) mounts.push("--ro-bind", path, path);
};
const rw = (path) => mounts.push("--bind", path, path);

for (const path of ["/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc", "/opt", "/run"]) {
  ro(path);
}
// A node installed outside /usr (nvm, fnm, a container image) must stay
// reachable; the directory is read-only.
const nodeDir = dirname(process.execPath);
if (!nodeDir.startsWith("/usr/") && nodeDir !== "/usr") ro(nodeDir);
if (installRoot) ro(installRoot);

// The tmpfs must come BEFORE any bind below /tmp (a dev/test workspace may
// live there): a later tmpfs would shadow those mounts.
mounts.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");
rw(workspace);
rw(dshHome);
// Patch/socket dirs may live under /tmp too; bind them AFTER the tmpfs.
for (const dir of patchDirs) rw(dir);

const bwrapArgs = [
  "--die-with-parent",
  "--new-session",
  "--unshare-user",
  "--unshare-pid",
  "--unshare-ipc",
  "--unshare-uts",
  "--unshare-cgroup-try",
  ...mounts,
  "--chdir",
  workspace,
  "--",
];

const launch = (command, commandArgs) =>
  spawn(command, commandArgs, { stdio: "inherit", env: process.env });

if (process.env.GPS_SANDBOX === "off") {
  // Explicit escape hatch for local debugging; the enterprise module warns.
  const child = launch(process.execPath, [dshEntry, ...args]);
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
} else {
  const child = launch(bwrap, [...bwrapArgs, process.execPath, dshEntry, ...args]);
  const forward = (signal) => {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  };
  process.on("SIGTERM", () => forward("SIGTERM"));
  process.on("SIGINT", () => forward("SIGINT"));
  process.on("SIGHUP", () => forward("SIGHUP"));
  child.on("error", (err) => {
    fail(`failed to start ${bwrap}: ${err.message}`);
  });
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
}
