#!/usr/bin/env node
/**
 * Start the COMPANY SERVER pair: the transport service and the production web
 * app, in one terminal, with one Ctrl+C.
 *
 * This is deliberately different from the personal flow (`npm run dev`, or the
 * desktop app): a server deployment runs the BUILT artifacts, reads the
 * service's `.env` (the multi-user section), and serves the workbench on the
 * web port behind a TLS reverse proxy.
 *
 *   npm run build:server     # once (or after an update)
 *   npm run start:server     # service :3001 (loopback) + web :3000
 *
 * The service's `.env` is loaded HERE too, so the ports and the bind address
 * live with the deployment's other settings:
 *
 *   PORT=3001                    # service (loopback)
 *   WEB_PORT=3000                # web app
 *   HOST=127.0.0.1               # web bind address (0.0.0.0 = expose)
 *   TRANSPORT_SERVICE_URL=...    # where the web /api proxy finds the service
 *
 * A variable set in the shell still wins over the file (Node's env-file
 * precedence), which keeps `WEB_PORT=3010 npm run start:server` working.
 *
 * The service must bind loopback: the web app is the only public surface and
 * reaches the service through its same-origin `/api` proxy.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const serviceDir = join(root, "services", "transport-service");
const serviceEntry = join(serviceDir, "dist", "index.js");
const webEntry = join(root, "scripts", "start-web.mjs");
const webBuild = join(root, "apps", "web", ".next", "BUILD_ID");

// The deployment's one settings file. Loading it before reading the ports lets
// `.env` carry WEB_PORT/HOST/PORT/TRANSPORT_SERVICE_URL; both children inherit
// the merged environment (the service loads it again — harmless, and it keeps
// reading `.env` when started on its own).
const envPath = join(serviceDir, ".env");
if (existsSync(envPath)) loadEnvFile(envPath);

const port = String(process.env.WEB_PORT ?? "3000");
const host = process.env.HOST ?? "127.0.0.1";

if (!existsSync(serviceEntry) || !existsSync(webBuild)) {
  console.error(
    "[start:server] the production build is missing. Run `npm run build:server` first.",
  );
  process.exit(1);
}

const children = [];
let stopping = false;

function run(name, command, args, cwd) {
  const child = spawn(command, args, {
    cwd,
    stdio: "inherit",
    env: process.env,
    // Its own group: one signal reaches the whole tree (including the
    // `next-server` child and the dsh grandchildren).
    detached: true,
  });
  child.on("error", (err) => {
    console.error(`[start:server] ${name} failed to start: ${err.message}`);
    stop("SIGTERM");
    process.exitCode = 1;
  });
  child.on("exit", (code, signal) => {
    if (stopping) return;
    console.error(
      `[start:server] ${name} exited (${signal ?? code}); stopping the other process.`,
    );
    process.exitCode = code ?? 1;
    stop("SIGTERM");
  });
  children.push({ name, child });
}

function stop(signal) {
  if (stopping) return;
  stopping = true;
  for (const { child } of children) {
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        /* already gone */
      }
    }
  }
  // Give the group a moment, then make sure the launcher itself exits.
  setTimeout(() => process.exit(process.exitCode ?? 0), 4000).unref();
}

process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));

console.log(`[start:server] web http://${host}:${port} (put a TLS proxy in front)`);
console.log("[start:server] service on loopback; the web /api proxy reaches it");
run("service", process.execPath, [serviceEntry], serviceDir);
run("web", process.execPath, [webEntry, port], root);
