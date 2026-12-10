import "dotenv/config";
import { isMainModule } from "./main-module.js";

/**
 * Backend assistant-transport service.
 *
 * Speaks assistant-ui's `useAssistantTransportRuntime` wire protocol to the
 * frontend (command-in / state-snapshot-out) and delegates execution to a
 * registered `RuntimeAdapter`. The frontend never changes when the runtime
 * swaps (docs/adr/0001); the runtime is selected by configuration through the
 * factory registry, so no core package statically imports a runtime.
 *
 * Deployment mode is answered ONLY in `createBackend()` (composition.ts):
 * single-user by default, or a private enterprise module when configured.
 */
import type { FastifyInstance } from "fastify";
import { createInMemoryRecordStore, DEFAULT_WORKTREE_ID, type RecordStore } from "@gps/record";
import {
  LocalEnvironmentProvider,
  LocalPrincipalResolver,
  type RuntimeAdapter,
  type RuntimeBinding,
  type RuntimePlugin,
} from "@gps/transport";
import {
  createBackend,
  localWorkspace,
  resolveRuntimePlugins,
  toRecordStoreLike,
  type Backend,
  type CorsConfig,
} from "./composition.js";
import { DEFAULT_RECORD_DEFAULTS } from "./directory.js";
import { createServer } from "./server.js";
import { applySettingsToEnv, loadSettings, resolveSettingsPath } from "./settings.js";

export { createBackend, createLocalBackend, loadRuntimePlugins, localWorkspace, resolveRuntimePlugins, toRecordStoreLike } from "./composition.js";
export type {
  AuditEvent,
  Backend,
  CorsConfig,
  EnterpriseContext,
  EnterpriseModule,
  EnterprisePreparation,
  RunActivity,
} from "./composition.js";
export {
  createRecordDirectory,
  ProjectAccessError,
  SessionScopeMismatchError,
} from "./directory.js";
export type { ProjectRole, RecordDefaults, RecordDirectory } from "./directory.js";
export { createServer } from "./server.js";
// Re-exported so the `FastifyInstance.cronScheduler` decorator's module
// augmentation is loaded by out-of-process embedders (the desktop host), which
// import only this package root and must `start()` the controller themselves.
// Same for the HPC poller (docs/adr/0024).
export type { CronScheduler } from "./cron/scheduler.js";
export type { HpcJobPoller } from "./hpc/poller.js";
// Loaded for its `FastifyInstance.runRegistry` augmentation (the enterprise
// module revokes a removed member's / disabled account's live runs).
export type { ActiveRunEntry, RunRegistry, RunRevokeSelector } from "./run-registry.js";

export interface TransportServiceOptions {
  /** A ready backend (production path). */
  backend?: Backend;
  /**
   * Example/test seam: launch with these already-constructed adapters, which
   * the service initializes using each runtime's local binding. Prefer
   * `backend` or `createBackend()` in new code.
   */
  adapters?: RuntimeAdapter[];
  /**
   * Runtime plugins used to build the adapters' launch bindings. Defaults to
   * the service's configured modules; an example that injects a non-default
   * runtime must pass its own package's `runtimePlugins` (the production
   * default is dsh-only).
   */
  plugins?: readonly RuntimePlugin[];
  /**
   * Explicit launch binding for the injected adapters. The compat path
   * normally derives it from the deployment settings; an example with
   * launch-only env knobs (the dsh example's HARNESS_*) passes its own.
   */
  binding?: RuntimeBinding;
  recordStore?: RecordStore;
  cors?: CorsConfig;
}

/**
 * Build the Fastify app. Kept as the single entry point so the examples and the
 * service tests share exactly the wiring production uses.
 */
export async function createTransportService(
  options: TransportServiceOptions = {},
): Promise<FastifyInstance> {
  const backend = options.backend ?? (await backendFromAdapters(options));
  return createServer(backend);
}

/** Compatibility path: wrap caller-supplied adapters in a local backend. */
async function backendFromAdapters(options: TransportServiceOptions): Promise<Backend> {
  const adapters = options.adapters ?? [];
  const first = adapters[0];
  if (!first) {
    throw new Error("createTransportService: pass a `backend`, or at least one adapter");
  }

  const env = process.env;
  const plugins = options.plugins ?? (await resolveRuntimePlugins(env));
  // One authoritative store: the adapter persists Runs through its narrowed view
  // of it, and the service resolves Session identity from the same instance.
  const records = options.recordStore ?? createInMemoryRecordStore();
  const recordStore = toRecordStoreLike(records);
  const workspace = localWorkspace(env, DEFAULT_RECORD_DEFAULTS.projectId, DEFAULT_WORKTREE_ID);
  const settingsPath = env.GPS_SETTINGS_PATH ?? resolveSettingsPath(env);
  const runtimeEnv = applySettingsToEnv(env, await loadSettings(settingsPath));
  const capabilities = plugins.find((p) => p.runtime === first.runtime)?.factory.capabilities;

  for (const adapter of adapters) {
    const plugin = plugins.find((p) => p.runtime === adapter.runtime);
    // No plugin for this runtime: an empty binding is still valid for test
    // doubles, whose init() ignores it.
    const binding =
      options.binding ??
      (plugin ? plugin.localBinding(runtimeEnv) : { runtime: adapter.runtime, config: {} });
    try {
      // As in `localBackend`: the generic env stays the original launch env; a
      // runtime's credential travels in its binding, not this shared object.
      await adapter.init({ binding, recordStore, workspace, env: { ...env } });
    } catch (err) {
      console.error("[transport-service] adapter init failed", err);
    }
  }

  return {
    principal: new LocalPrincipalResolver(),
    // The compat path is single-Project by construction: the caller brought ONE
    // pre-built adapter, which was initialized with the default Project's
    // workspace, so every Project id resolves to it (the examples and the
    // service tests, which never switch Projects). It is the ONLY place that
    // shares one adapter across Project ids — `localBackend` builds one per
    // Project (docs/adr/0008).
    environments: new LocalEnvironmentProvider({
      environmentFor: async () => ({ adapter: first, workspace }),
    }),
    cors: options.cors ?? { origin: false },
    records,
    capabilities,
    settingsPath,
  };
}

// Start when run directly (npm run dev / start).
if (isMainModule(process.argv[1], import.meta.url)) {
  const port = Number(process.env.PORT ?? 3001);
  const host = process.env.HOST ?? "127.0.0.1";
  const backend = await createBackend();
  const app = await createServer(backend);
  app.cronScheduler.start();
  app.hpcPoller.start();
  await app.listen({ port, host });
  console.log(`[transport-service] listening on http://localhost:${port}/api/transport`);
}
