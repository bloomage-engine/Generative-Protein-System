#!/usr/bin/env node
/**
 * Start the web app so that Ctrl+C actually stops it.
 *
 * `npm start -w @gps/web -- -p 3010` wraps the server in npm → sh → `next
 * start` → `next-server`. Ctrl+C reaches the foreground group only, and the
 * HTTP server is spawned as a child of the CLI — so the terminal looks stuck
 * and the port stays bound (the next start then fails with EADDRINUSE).
 *
 * This launcher puts the server in its OWN process group and forwards the
 * signal to the whole group, then escalates if it does not exit: SIGINT, then
 * SIGKILL after a grace period, then a port-based sweep for a `next-server`
 * that detached itself.
 *
 * Usage: npm run start:web -- 3010        (default port 3010)
 *
 * The server binds LOOPBACK by default: in single-user mode every caller is a
 * credential-free administrator, so exposing the web port to a network would
 * hand that privilege to anyone who can reach it. `HOST=0.0.0.0` is the
 * deliberate opt-in for external access (authenticate first, or use the
 * enterprise module).
 */
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const webDir = join(root, "apps", "web");
const port = String(process.argv[2] ?? process.env.PORT ?? "3010");
const host = process.env.HOST ?? "127.0.0.1";
const nextBin = require.resolve("next/dist/bin/next");

const child = spawn(process.execPath, [nextBin, "start", "-p", port, "-H", host], {
  cwd: webDir,
  stdio: "inherit",
  // Its own group: the terminal's Ctrl+C must not be the only way to reach it,
  // and one signal can then take down the CLI AND the next-server it spawns.
  detached: true,
});

let stopping = false;

const killGroup = (signal) => {
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  }
};

const stop = (signal) => {
  if (stopping) return;
  stopping = true;
  killGroup(signal);
  const escalate = setTimeout(() => {
    killGroup("SIGKILL");
    // `next start` re-spawns the actual HTTP server as `next-server`, and that
    // child can outlive its CLI in ANOTHER process group. Free the PORT, which
    // is what makes a restart fail and the terminal look wedged.
    for (const command of [
      `fuser -k ${port}/tcp 2>/dev/null`,
      `lsof -ti tcp:${port} 2>/dev/null | xargs -r kill -9`,
    ]) {
      try {
        execFileSync("sh", ["-c", `${command} || true`], { stdio: "ignore" });
      } catch {
        /* nothing left */
      }
    }
    process.exit(0);
  }, 5_000);
  escalate.unref();
};

process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));

child.on("exit", (code, signal) => {
  if (!stopping) {
    // The server died on its own (port taken, build missing): report it.
    process.exit(code ?? (signal ? 1 : 0));
  }
});
