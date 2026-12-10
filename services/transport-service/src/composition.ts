/**
 * The composition root: the ONE place that knows the deployment mode.
 *
 * Single-user (default): a local principal resolver, a per-Project local
 * environment, no enterprise code. Hosted: the private enterprise module named by
 * `GPS_ENTERPRISE_MODULE` supplies the same `Backend` shape (bearer principal,
 * fleet sandboxes, tenant-scoped store). Nothing downstream branches on mode.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import {
  createInMemoryRecordStore,
  createJsonlRecordStore,
  DEFAULT_WORKTREE_ID,
  type Id,
  type RecordStore,
} from "@gps/record";
import { FsWorkspace } from "@gps/workspace";
import {
  DEFAULT_MAX_UPLOAD_BYTES,
  DEFAULT_QUOTA_BYTES,
  LocalEnvironmentProvider,
  LocalPrincipalResolver,
  NullWorkspace,
  WorkspacePathError,
  type EnvironmentProvider,
  type PrincipalResolver,
  type QuotaPolicy,
  type RecordStoreLike,
  type RuntimeCapabilities,
  type RuntimeModelAdmin,
  type RuntimePlugin,
  type RuntimeBinding,
  type Principal,
  type Workspace,
  type WorkspaceLimits,
} from "@gps/transport";
import { DEFAULT_RECORD_DEFAULTS, type RecordDefaults } from "./directory.js";
import { createRecordDirectory, type RecordDirectory } from "./directory.js";
import { isSafeProjectId, WORKTREES_DIR, worktreeRelPath } from "./worktree/paths.js";
import { applySettingsToEnv, loadSettings, resolveSettingsPath } from "./settings.js";

export interface CorsConfig {
  /**
   * `true` reflects any origin (never the transport-service default: this
   * service grants a credential-free manager principal, so a page on any
   * origin could drive it); a string/array locks to the deployment's own web
   * origins. `false` sends no CORS headers at all — correct for every shipped
   * setup, whose browser traffic reaches the service through the server-side
   * `/api` proxy on the web origin.
   */
  origin: boolean | string | string[];
  credentials?: boolean;
}

/** "Does this environment have a run in flight right now?" */
export interface RunActivity {
  isBusy(tenant: string, projectId: Id, worktreeId: Id): boolean;
}

/**
 * One audit row for a lifecycle action the SERVICE CORE owns (Project/Session
 * create, rename, archive, delete). The enterprise module supplies the writer
 * (`Backend.audit`); a single-user deployment has none and nothing is recorded.
 */
export interface AuditEvent {
  actorId: string | null;
  /** A dotted action name, e.g. `project.deleted`. */
  action: string;
  /** The id acted on (the Project id). */
  target: string | null;
  detail?: string | null;
}

export interface Backend {
  principal: PrincipalResolver;
  environments: EnvironmentProvider;
  cors: CorsConfig;
  quota?: QuotaPolicy;
  /**
   * The live-run activity probe the environment cache's LRU consults. The
   * server fills it in once its run registry exists (the registry is a
   * per-process controller, and a provider is built before the server);
   * absent = nothing is ever busy, so the LRU may evict anything idle.
   */
  runActivity?: RunActivity;
  /**
   * The deployment's audit writer (hosted mode). Absent in single-user, where
   * there is no one to audit for. A write failure never fails the action.
   */
  audit?: (event: AuditEvent) => Promise<void> | void;
  /** Upload/quota caps for the workspace file service. */
  workspaceLimits?: WorkspaceLimits;
  /**
   * The authoritative record store. Project/Session identity and the Run rollup
   * come from here (the enterprise module supplies a tenant-scoped one).
   * Defaults to a fresh in-memory store, which is only useful in tests.
   */
  records?: RecordStore;
  /**
   * The enterprise module's principal-aware directory. Absent = the single-user
   * `createRecordDirectory()` over `records` (docs/design/multi-user-deployment.md).
   */
  directory?: import("./directory.js").RecordDirectory;
  /**
   * Extra routes the enterprise module owns (auth, admin, invites). Registered
   * after the service's own routes, so the shared preHandler applies to them.
   */
  registerRoutes?: (app: FastifyInstance) => Promise<void> | void;
  /** The default Project and Agent a Session is filed under when unspecified. */
  recordDefaults?: RecordDefaults;
  /** Declared traits of the selected runtime (drives `/approve`, UI hints). */
  capabilities?: RuntimeCapabilities;
  /**
   * The active runtime's OWN model-configuration surface (Settings → Model).
   * Absent when the runtime has no editable model config.
   */
  models?: RuntimeModelAdmin;
  /**
   * Prepare a NEW Project's workspace with the runtime's own layout (dsh: the
   * research directories + `PROJECT.md`). Called by `POST /api/projects`, so the
   * first message already has files to reference. Absent when the runtime owns
   * no layout.
   */
  prepareProject?: RuntimePlugin["prepareProject"];
  /** The deployment settings file the `/api/settings` routes read and write. */
  settingsPath?: string;
  /**
   * Test seam: replace the SSH runner the HPC surface uses (docs/adr/0024).
   * Absent = the real system-OpenSSH spawner.
   */
  hpcSsh?: import("./hpc/ssh.js").SshRunner;
  /** Test seam: the host-side project root git worktrees live under (default `PROJECT_ROOT`). */
  projectRoot?: string;
  /** Test seam: the git runner (defaults to the real system-git spawner). */
  git?: import("./worktree/git.js").GitRunner;
  /** Test seam: the MCP connectivity probe (defaults to the real SDK probe). */
  mcpProbe?: import("./mcp/probe.js").McpProber;
}

/** What a multi-user backend module can prepare BEFORE the base backend exists. */
export interface EnterprisePreparation {
  /**
   * Choose the authoritative record store BEFORE the base backend is built.
   * The hosted module supplies its SQLite store this way; the provider that
   * captures the store for adapters is built afterwards, so swapping it later
   * would leave Runs written to a different file. Absent = the deployment
   * default (`RECORD_STORE`, else the JSONL store; `memory` in tests).
   */
  recordStore?: () => Promise<RecordStore>;
  /**
   * Rewrite each runtime binding before its adapter is created. The sandbox uses
   * it to point `dshBin` at the bwrap launcher for the base provider's children.
   */
  transformBinding?: (binding: RuntimeBinding) => RuntimeBinding;
  /**
   * The per-principal launch environment (hosted: a per-user DSH_HOME). The
   * base provider calls it once per principal + worktree; the returned env is
   * fed to the runtime's own `localBinding`, so the runtime still translates
   * its own variables.
   */
  environmentEnv?: (
    principal: Principal,
    projectId: Id,
    worktreeId: Id,
  ) => Promise<NodeJS.ProcessEnv> | NodeJS.ProcessEnv;
}

/** The contract a multi-user backend module implements (in-repo or out of tree). */
export interface EnterpriseModule {
  /** Synchronous preparation (a sandbox probe + a binding transform). */
  prepare?(env: NodeJS.ProcessEnv): EnterprisePreparation;
  createBackend(
    env: NodeJS.ProcessEnv,
    plugins?: readonly RuntimePlugin[],
    context?: EnterpriseContext,
  ): Promise<Backend>;
}

/**
 * What the service hands the enterprise module: the ALREADY COMPOSED single-user
 * backend plus a directory factory. Passing it in (instead of the module
 * importing `@gps/transport-service`) is what avoids an ESM cycle: the service
 * dynamically imports the module while its own entry point is still awaiting,
 * so a value import back into the service would deadlock.
 */
export interface EnterpriseContext {
  /** The complete single-user backend (records, environments, settings). */
  base: Backend;
  /** The single-user record directory over `base.records`. */
  createDirectory: () => RecordDirectory;
}

const DEFAULT_RUNTIME = "dsh";
/** Per-user cap on cached worktree environments (each is a live runtime child). */
export const DEFAULT_MAX_ENVIRONMENTS_PER_USER = 4;

/**
 * The runtime modules the DEFAULT single-user install loads, read from this
 * service's own `package.json` (`gps.runtimeModules`). They are
 * imported DYNAMICALLY by specifier, so no core *code* names a runtime product
 * and adding one is a data change (docs/design/implementation-plan.md §5).
 * `GPS_RUNTIME_MODULES` overrides the list entirely.
 */
export function defaultRuntimeModules(): string[] {
  try {
    // `src/../package.json` in dev (tsx) and `dist/../package.json` when built:
    // both resolve to the service root.
    const pkg = JSON.parse(
      readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
    ) as { gps?: { runtimeModules?: unknown } };
    const modules = pkg.gps?.runtimeModules;
    if (Array.isArray(modules) && modules.every((m) => typeof m === "string" && m.length > 0)) {
      return modules as string[];
    }
  } catch {
    // An unreadable/renamed package.json surfaces as "no runtime plugin
    // registered" from the caller, which names the actual remedy.
  }
  return [];
}

/** Resolve the configured runtime modules and load their plugins. */
export async function resolveRuntimePlugins(
  env: NodeJS.ProcessEnv = process.env,
): Promise<RuntimePlugin[]> {
  const modules = (env.GPS_RUNTIME_MODULES ?? defaultRuntimeModules().join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return loadRuntimePlugins(modules);
}

/** Dynamically import each module and collect its `runtimePlugins` export. */
export async function loadRuntimePlugins(specifiers: readonly string[]): Promise<RuntimePlugin[]> {
  const plugins: RuntimePlugin[] = [];
  for (const specifier of specifiers) {
    try {
      const mod = (await import(specifier)) as { runtimePlugins?: RuntimePlugin[] };
      if (Array.isArray(mod.runtimePlugins)) plugins.push(...mod.runtimePlugins);
    } catch (err) {
      console.error(`[transport-service] failed to load runtime module "${specifier}"`, err);
    }
  }
  return plugins;
}

/**
 * The single-user workspace for ONE Project's Worktree: an `FsWorkspace` rooted
 * at `<PROJECT_ROOT>/<projectId>/` for `main` (the Project root) or
 * `<PROJECT_ROOT>/<projectId>/.worktrees/<worktreeId>/` for a linked worktree
 * (agent side likewise under `PROJECT_AGENT_ROOT`), or a `NullWorkspace` when no
 * `PROJECT_ROOT` is configured. Callers see one seam either way, which is what
 * lets the multi-user module swap in a cell's bind-mount without touching them.
 */
export function localWorkspace(env: NodeJS.ProcessEnv, projectId: Id, worktreeId: Id): Workspace {
  // Belt-and-braces: `project-scope` already rejects an unsafe claim with a 400,
  // but this is the ONE place that joins the id into a filesystem path, so a
  // future caller that bypasses the scope can never read/write outside the root.
  if (!isSafeProjectId(projectId)) {
    throw new WorkspacePathError(`unsafe project id: ${projectId}`);
  }
  const root = env.PROJECT_ROOT;
  if (!root) return new NullWorkspace();
  const agentRoot = env.PROJECT_AGENT_ROOT ?? root;
  const maxInlineRaw = env.WORKSPACE_MAX_INLINE_BYTES;
  const maxInlineBytes = maxInlineRaw && /^\d+$/.test(maxInlineRaw) ? Number(maxInlineRaw) : undefined;
  const rel = worktreeRelPath(worktreeId);
  return new FsWorkspace(join(root, projectId, rel), {
    agentRoot: join(agentRoot, projectId, rel),
    hiddenEntries: [".git", WORKTREES_DIR],
    ...(maxInlineBytes !== undefined ? { maxInlineBytes } : {}),
  });
}

/**
 * The record store the single-user service uses: the dependency-free JSONL store
 * at `RECORD_STORE_PATH` (default `$XDG_DATA_HOME/gps/record.jsonl`),
 * or an in-memory one when `RECORD_STORE=memory` (tests/examples).
 */
export async function localRecordStore(env: NodeJS.ProcessEnv): Promise<RecordStore> {
  if (env.RECORD_STORE === "memory") return createInMemoryRecordStore();
  const base = env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
  return createJsonlRecordStore(env.RECORD_STORE_PATH ?? join(base, "gps", "record.jsonl"));
}

/**
 * Narrow the authoritative record store to the runtime-agnostic adapter seam.
 * The view FORWARDS the record's durable extensions — the session transcript and
 * the subagent rows (docs/adr/0019) — as well as `addRun`: the dsh adapter owns
 * their shape and writes/reads them through THIS view, so dropping them here
 * makes every turn ephemeral (the "messages lost after restart" bug).
 */
export function toRecordStoreLike(store: RecordStore): RecordStoreLike {
  return {
    addRun: async (run) => {
      await store.addRun(run);
    },
    saveSessionTranscript: (sessionId, doc) => store.saveSessionTranscript(sessionId, doc),
    loadSessionTranscript: (sessionId) => store.loadSessionTranscript(sessionId),
    upsertSubagent: (subagent) => store.upsertSubagent(subagent),
    loadSubagent: (id) => store.loadSubagent(id),
    listSubagents: (parentSessionId) => store.listSubagents(parentSessionId),
  };
}

/**
 * Resolve the backend: the enterprise module when configured, otherwise the
 * complete single-user default. Returning here (and only here) is what makes
 * "single-user is unaffected by the absence of multi-user" true.
 */
export async function createBackend(
  env: NodeJS.ProcessEnv = process.env,
  plugins?: readonly RuntimePlugin[],
): Promise<Backend> {
  const specifier = env.GPS_ENTERPRISE_MODULE;
  // Resolve the runtime plugins ONCE, before either path: the enterprise module
  // needs them (its model gateway asks the runtime for its model route), and the
  // base backend must be built from the same list.
  const resolved = plugins && plugins.length > 0 ? plugins : await resolveRuntimePlugins(env);
  if (specifier) {
    // Import the module BEFORE building the base: `prepare` supplies the
    // binding transform (the sandbox launcher) that the base provider must apply.
    // The module must not import this package at runtime (ESM cycle).
    const mod = (await import(specifier)) as EnterpriseModule;
    const preparation = mod.prepare?.(env) ?? {};
    const base = await localBackend(env, resolved, preparation);
    const context: EnterpriseContext = {
      base,
      createDirectory: () => {
        if (!base.records) {
          throw new Error("the local backend has no record store; hosted mode needs one");
        }
        return createRecordDirectory({
          store: base.records,
          ...(base.recordDefaults ? { defaults: base.recordDefaults } : {}),
        });
      },
    };
    return mod.createBackend(env, resolved, context);
  }
  return localBackend(env, resolved);
}

/**
 * The complete single-user backend. Exported so the in-repo enterprise module
 * can COMPOSE it (records, environments, settings) and override only identity
 * and routes, instead of re-implementing the runtime wiring.
 */
export async function createLocalBackend(
  env: NodeJS.ProcessEnv = process.env,
  preloaded?: readonly RuntimePlugin[],
  preparation?: EnterprisePreparation,
): Promise<Backend> {
  return localBackend(env, preloaded, preparation);
}

async function localBackend(
  env: NodeJS.ProcessEnv,
  preloaded?: readonly RuntimePlugin[],
  preparation?: EnterprisePreparation,
): Promise<Backend> {
  const plugins = preloaded && preloaded.length > 0 ? [...preloaded] : await resolveRuntimePlugins(env);

  const runtime = env.TRANSPORT_RUNTIME ?? DEFAULT_RUNTIME;
  const plugin = plugins.find((p) => p.runtime === runtime);
  if (!plugin) {
    const known = plugins.map((p) => p.runtime).join(", ") || "none";
    throw new Error(`no runtime plugin registered for "${runtime}" (available: ${known})`);
  }

  const settingsPath = env.GPS_SETTINGS_PATH ?? resolveSettingsPath(env);
  // One authoritative store: the adapter persists Runs through the narrowed view
  // of it, and the service resolves Project/Session identity from it.
  // The hosted module may supply its own store (SQLite). It must be chosen
  // HERE: the environment provider below captures the adapter's view of this
  // exact instance, so replacing `records` later would split the record.
  const records = preparation?.recordStore
    ? await preparation.recordStore()
    : await localRecordStore(env);
  const recordDefaults: RecordDefaults = {
    projectId: env.PROJECT_ID ?? DEFAULT_RECORD_DEFAULTS.projectId,
    projectName: env.PROJECT_NAME ?? DEFAULT_RECORD_DEFAULTS.projectName,
    agentId: env.AGENT_ID ?? DEFAULT_RECORD_DEFAULTS.agentId,
  };
  // A configured root must "just work": ensure the default Project exists.
  if (!(await records.getProject(recordDefaults.projectId))) {
    await records.createProject({
      id: recordDefaults.projectId,
      name: recordDefaults.projectName,
      createdAt: new Date().toISOString(),
    });
  }

  // One environment per Project WORKTREE, built lazily by the provider below:
  // an adapter's workspace-derived launch surface is fixed at `init` (for dsh
  // the harness child's cwd IS `workspace.toAgentPath("")`, and both runtimes map
  // a workspace attachment through the same object), so a shared adapter could
  // only ever serve ONE directory — the default Project's main worktree — and
  // every other worktree would run in the wrong place (docs/adr/0008, 0025). A
  // worktree's Sessions share the adapter built for it (and, for dsh, one
  // harness child with that cwd).
  const recordStore = toRecordStoreLike(records);
  // The cache's LRU asks "does this environment have a run in flight?" — a
  // question only the server's run registry can answer, and the provider is
  // built before the server. The holder is shared: the server assigns the real
  // probe onto THIS object, and the provider reads it per eviction.
  const runActivity: RunActivity = { isBusy: () => false };
  const environments = new LocalEnvironmentProvider({
    environmentFor: async (principal, projectId, worktreeId) => {
      const workspace = localWorkspace(env, projectId, worktreeId);
      // Build the launch binding from the CURRENT settings, not once at boot.
      // A settings PUT releases this Project's cached environment; the next
      // acquisition must see the new model (and the new MCP catalog), or the
      // "applies to the next turn" promise is false. The read is one JSON file
      // per environment build — environments are cached, not per request.
      const settings = await loadSettings(settingsPath);
      // Hosted mode supplies the principal's own launch env (a per-user harness
      // home); single-user uses the deployment env unchanged.
      const launchEnv = preparation?.environmentEnv
        ? await preparation.environmentEnv(principal, projectId, worktreeId)
        : env;
      const binding = plugin.localBinding(applySettingsToEnv(launchEnv, settings));
      // The enterprise sandbox rewrites `dshBin` here (before the adapter exists).
      const launchBinding = preparation?.transformBinding
        ? preparation.transformBinding(binding)
        : binding;
      const adapter = plugin.factory.create(launchBinding);
      // The record owns Project identity; the adapter gets a read-only copy so a
      // dsh child can render it into the Project Brief (docs/adr/0012). A
      // Project with no row (an arbitrary session key's first use) simply has
      // none. This lookup is cheap; the runtime launch below is not.
      const project = await records.getProject(projectId).catch(() => null);
      // The record likewise owns the Worktree identity; the adapter renders it
      // into the worktree plugin's system prompt (docs/adr/0025). An environment
      // is only acquired for a worktree the record validated, but a store
      // without the row (or a NullWorkspace test double) still initializes.
      const worktree = await records.getWorktree(projectId, worktreeId).catch(() => null);
      // The Project's `main` root, as the agent sees it. Scheduled runs are
      // MAIN-only (docs/adr/0025), so the dsh child's cron plugin is pointed here
      // regardless of which worktree the child runs in; an empty answer (a
      // NullWorkspace deployment) is not a path, so it is omitted and the
      // adapter falls back to its own cwd.
      const projectRoot = localWorkspace(env, projectId, DEFAULT_WORKTREE_ID).toAgentPath("");
      // Init runs in the BACKGROUND, exactly like the pre-seam service: a slow
      // or unreachable runtime must not delay the request that first names the
      // Project. Every adapter's own entry points WAIT for it (openclaw on its
      // gateway handshake, dsh on the initialization it completes last — see
      // `awaitInit`), so a request arriving during init waits rather than fails.
      void adapter
        .init({
          binding: launchBinding,
          recordStore,
          workspace,
          // The generic adapter env is the ORIGINAL launch env: a runtime's
          // credential reaches it through its own binding (dsh: `DshBinding`),
          // so the plaintext key must not ride along in a broadly-read object.
          env: { ...env },
          ...(project === null
            ? {}
            : { project: { id: project.id, name: project.name, createdAt: project.createdAt } }),
          ...(worktree === null
            ? {}
            : {
                worktree: {
                  id: worktree.id,
                  name: worktree.name,
                  branch: worktree.branch,
                  root: workspace.toAgentPath(""),
                },
              }),
          ...(projectRoot ? { projectRoot } : {}),
        })
        .catch((err) =>
          console.error(
            `[transport-service] adapter init failed for project "${projectId}" worktree "${worktreeId}"`,
            err,
          ),
        );
      return { adapter, workspace };
    },
    // A cached environment is a live runtime child, so the cache is bounded per
    // principal (docs/design/multi-user-deployment.md §10.3). An idle child is
    // dropped LRU-first; a child with a run in flight is never dropped.
    eviction: {
      maxPerPrincipal: positiveInt(env.GPS_MAX_ENVIRONMENTS_PER_USER) ?? DEFAULT_MAX_ENVIRONMENTS_PER_USER,
      isBusy: (principal, projectId, worktreeId) =>
        runActivity.isBusy(principal.tenant, projectId, worktreeId),
    },
  });

  return {
    principal: new LocalPrincipalResolver(),
    environments,
    runActivity,
    // No browser ever talks to the service directly (every hop is the web
    // app's server-side proxy), so no origin needs reflecting. Reflecting any
    // origin would let a malicious page drive the credential-free local
    // administrator through the user's browser.
    cors: { origin: false },
    records,
    recordDefaults,
    workspaceLimits: {
      maxUploadBytes: positiveInt(env.WORKSPACE_MAX_UPLOAD_BYTES) ?? DEFAULT_MAX_UPLOAD_BYTES,
      quotaBytes: positiveInt(env.WORKSPACE_QUOTA_BYTES) ?? DEFAULT_QUOTA_BYTES,
    },
    capabilities: plugin.factory.capabilities,
    ...(plugin.models === undefined ? {} : { models: plugin.models(env) }),
    ...(plugin.prepareProject === undefined ? {} : { prepareProject: plugin.prepareProject }),
    settingsPath,
  };
}

/** A positive integer from an env var, or undefined when unset/malformed. */
function positiveInt(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return value > 0 ? value : undefined;
}
