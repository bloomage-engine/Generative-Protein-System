import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SessionRuntime,
  SkillNotFoundError,
  WorkspaceUnavailableError,
  isCommandText,
  type CommandDescriptor,
  type RecordStoreLike,
  type RuntimeAdapter,
  type RuntimeFactory,
  type RuntimeInitOptions,
  type SessionState,
  type SkillInfo,
  type SkillInstallInput,
  type StateDelta,
  type SubagentRun,
  type SubagentTranscript,
  type TransportCommand,
  type WatchSnapshot,
  type Workspace,
} from "@gps/transport";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import type { HarnessNotification } from "@deepseek-ai/dsh-sdk-client";
import { createDshTurnClient, type DshClientLaunchOptions, type DshTurnClient } from "./client.js";
import {
  DSH_CAPABILITIES,
  DSH_DEFAULT_PROFILE,
  parseDshBinding,
  type DshBinding,
} from "./binding.js";
import {
  DSH_COMMAND_DESCRIPTORS,
  DSH_HARNESS_FALLBACK_DESCRIPTORS,
  mergeCommandDescriptors,
  type DshHarnessCommands,
  type HarnessCommandOutcome,
} from "./commands.js";
import {
  bridgeSocketPath,
  createCommandBridge,
  writeBridgePatch,
  writeCronPatch,
  writeHpcPatch,
  writeProjectPatch,
  writeSubagentPatch,
  writeWorktreePatch,
  type DshCommandBridge,
} from "./bridge.js";
import { createDshBehavior, type DshBehavior } from "./behavior.js";
import { applyRouteSettings } from "./route-settings.js";
import {
  readHarnessDefaultModel,
  type HarnessModelProbeOptions,
  type HarnessModelProbeResult,
} from "./harness-model.js";
import { MCP_CONFIG_ENV, dshMcpConfigs, writeMcpPatch } from "./mcp-patch.js";
import { readChildTranscript } from "./child-transcript.js";
import {
  PROJECT_SKILL_DIR,
  discoverSkills,
  installProjectSkill,
  readSkillBundle,
  removeProjectSkill,
  serializeSkill,
  type ProjectSkillInstall,
} from "./skills.js";
import { RESTORED_WIRE_PREFIX, SubagentRegistry } from "./subagents.js";

/** Freshness window for the cached HARNESS command catalog (`listCommands`). */
const COMMAND_CATALOG_TTL_MS = 60_000;

/**
 * assistant-ui's in-memory thread list mints a per-page LOCAL thread id when
 * the app never declares a real remote session, and sends carry that id while
 * the mount probe sends none. Both must land on the SAME canonical session,
 * so local-mint ids resolve to the configured default session.
 */
const ASSISTANT_UI_LOCAL_THREAD_PREFIX = "__LOCALID_";

export interface DshRuntimeAdapterOptions {
  /**
   * Test seam: inject the turn-client factory (defaults to the real SDK
   * client, which spawns `dsh --profile sdk`). Lets a harness drive `run()`
   * against a scripted runtime, mirroring the openclaw adapter's
   * `createGateway` seam.
   */
  createClient?: (options: DshClientLaunchOptions) => DshTurnClient;
  /**
   * Retained config — RETIRED for durability: the record store (docs/adr/0019)
   * is now the durable session-transcript home, so this no longer feeds an
   * adapter-owned mirror. Kept as a valid (stored, not-yet-consumed) option for
   * config/binding/desktop/test compat; its full retirement (the desktop config
   * surface + `binding.transcriptDir`) is a follow-on.
   */
  transcriptDir?: string;
  /**
   * The child-side bridge plugin this adapter's launch patch mounts. Defaults to
   * this package's own build output (`dist/bridge-plugin.js`), so the child
   * loads the plugin from the SAME release as the adapter that wrote the patch.
   */
  bridgePluginPath?: string;
  /**
   * The child-side project plugin this adapter's launch patch mounts — the
   * research scaffold and the Project Brief (docs/adr/0012). Defaults to this
   * package's own build output, so the child runs the SAME release as the
   * adapter that wrote the patch.
   */
  projectPluginPath?: string;
  /**
   * The child-side cron plugin this adapter's launch patch mounts — the
   * scheduled-task tools. Defaults to this package's own build output.
   */
  cronPluginPath?: string;
  /**
   * The child-side parent-reporting plugin this adapter's launch patch mounts
   * — the host-scope section that steers the MAIN agent to report each
   * delegated subagent's result (see `subagent-plugin.ts`). Defaults to this
   * package's own build output.
   */
  subagentPluginPath?: string;
  /**
   * The child-side HPC plugin this adapter's launch patch mounts — the five
   * `hpc_*` tools whose every call fetches the service's `/api/hpc/*`
   * (docs/adr/0024). Defaults to this package's own build output.
   */
  hpcPluginPath?: string;
  /**
   * The child-side worktree plugin this adapter's launch patch mounts — the
   * `worktree_*` tools, `/worktree` and the prompt section (docs/adr/0025).
   * Defaults to this package's own build output.
   */
  worktreePluginPath?: string;
  /** Where the socket and its launch patch live (default under the temp dir). */
  bridgeDir?: string;
  /** Test seam: inject the bridge client (defaults to the real socket client). */
  createBridge?: (endpoint: string) => DshCommandBridge;
  /** Test seam: deterministic timestamps for the subagent registry. */
  now?: () => string;
  /** Test seam: the harness home (`dshHome`) for child-session transcript reads. */
  bindingDshHome?: string;
  /** Test seam: resolve the harness's own default model (defaults to the real probe). */
  readDefaultModel?: (
    options: HarnessModelProbeOptions,
  ) => Promise<HarnessModelProbeResult>;
}

/**
 * dsh (DeepSeek Harness) runtime adapter. Unlike the openclaw adapter — which
 * connects to a remote gateway — this adapter drives a LOCAL harness spawned
 * by `@deepseek-ai/dsh-sdk-client` (a `dsh --profile sdk` child speaking stdio
 * JSON-RPC; see docs/adr/0004). Mapping summary:
 *
 * - One `run()` prompt = one Harness turn = one persisted `Run`, for EVERY
 *   terminal `turn/end` reason (failed turns are recorded too — a deliberate
 *   deviation from openclaw, which only persists settled runs).
 * - Content arrives as committed per-step `assistant/message` events (no token
 *   stream on the SDK wire), so deltas are message/step-granular.
 * - The SDK has no approval/ask-user surface and no command PLANE: `approve()`
 *   is absent, and `listCommands()` merges the small catalog THIS adapter
 *   answers itself (`/status`, `/new` — see commands.ts and docs/adr/0010) with
 *   the harness's OWN registry, which the child-side bridge plugin exposes over
 *   a private socket mounted by a per-launch profile patch (docs/adr/0011).
 * - Cold start restores each session's canonical transcript from the RECORD
 *   STORE (its durable home — docs/adr/0019), not dsh's internal session log
 *   (docs/adr/0004).
 *
 * The run lifecycle lives in the shared kit `SessionRuntime` (docs/adr/0005);
 * this adapter holds one runtime per session and supplies the dsh behavior.
 */
export class DshRuntimeAdapter implements RuntimeAdapter {
  runtime = "dsh";
  private readonly createClient: (options: DshClientLaunchOptions) => DshTurnClient;
  private readonly transcriptDir: string;
  private client: DshTurnClient | null = null;
  private dshHome: string | undefined = undefined;
  private launchCwd: string | undefined = undefined;
  private workspace: Workspace | null = null;
  private recordStore: RecordStoreLike | null = null;
  private ready: Promise<void> | null = null;
  /** This adapter's parsed launch surface (private to the dsh binding). */
  private binding: DshBinding = {};
  /** One shared run lifecycle per Session (docs/adr/0005). */
  private runtimes = new Map<string, SessionRuntime<SessionEvent>>();
  private behavior: DshBehavior | null = null;
  /**
   * Generative Protein System session key → the harness session id this child generation
   * created for it. Ids are generation-scoped (a previous harness process can
   * never hand its session over — docs/adr/0004), so this map is what keeps
   * every turn of THIS child on the same harness conversation.
   */
  private harnessSessions = new Map<string, string>();
  /** Resolved at `init`; `/status` says so until then. */
  private provider = "unresolved";
  private model = "unresolved";
  private readonly readDefaultModel: (
    options: HarnessModelProbeOptions,
  ) => Promise<HarnessModelProbeResult>;
  private readonly bridgePluginPath: string;
  private readonly projectPluginPath: string;
  private readonly cronPluginPath: string;
  private readonly subagentPluginPath: string;
  private readonly hpcPluginPath: string;
  private readonly worktreePluginPath: string;
  private readonly bridgeDir: string;
  private readonly createBridge: (endpoint: string) => DshCommandBridge;
  /** This child generation's command bridge, or `null` when it could not be set up. */
  private bridge: DshCommandBridge | null = null;
  /** Cached HARNESS catalog (see `listHarnessCommands`). */
  private harnessCatalog: { fetchedAt: number; descriptors: CommandDescriptor[] } | null = null;
  private harnessCatalogInflight: Promise<CommandDescriptor[]> | null = null;
  /**
   * Settles when `init` RETURNED — success or failure. The composition builds a
   * Project's Environment lazily and starts `init` in the BACKGROUND
   * (docs/adr/0008), so the request that first names a Project can beat it;
   * every entry point that needs the behavior waits here instead of failing.
   */
  private readonly initialized: Promise<void>;
  private markInitialized!: () => void;
  /** Why {@link init} failed, re-thrown to the requests that waited for it. */
  private initFailure: unknown = null;
  private readonly subagentRegistry: SubagentRegistry;
  private subagentWatchAttached = false;
  private assistantStreamAttached = false;
  /** The live assistant-frame watch's close handle for this child generation. */
  private assistantStreamClose: (() => void) | null = null;

  constructor(options: DshRuntimeAdapterOptions = {}) {
    this.dshHome = options.bindingDshHome;
    this.createClient = options.createClient ?? createDshTurnClient;
    this.transcriptDir = options.transcriptDir ?? "";
    this.bridgePluginPath =
      options.bridgePluginPath ?? fileURLToPath(new URL("./bridge-plugin.js", import.meta.url));
    this.projectPluginPath =
      options.projectPluginPath ?? fileURLToPath(new URL("./project-plugin.js", import.meta.url));
    this.cronPluginPath =
      options.cronPluginPath ?? fileURLToPath(new URL("./cron-plugin.js", import.meta.url));
    this.subagentPluginPath =
      options.subagentPluginPath ?? fileURLToPath(new URL("./subagent-plugin.js", import.meta.url));
    this.hpcPluginPath =
      options.hpcPluginPath ?? fileURLToPath(new URL("./hpc-plugin.js", import.meta.url));
    this.worktreePluginPath =
      options.worktreePluginPath ?? fileURLToPath(new URL("./worktree-plugin.js", import.meta.url));
    this.bridgeDir = options.bridgeDir ?? join(tmpdir(), "gps", "dsh-bridge");
    this.createBridge = options.createBridge ?? createCommandBridge;
    this.readDefaultModel = options.readDefaultModel ?? readHarnessDefaultModel;
    this.subagentRegistry = new SubagentRegistry(
      (harnessId) => this.sessionKeyForHarnessId(harnessId),
      options.now,
    );
    this.initialized = new Promise<void>((resolve) => {
      this.markInitialized = resolve;
    });
  }

  /**
   * The harness's own commands as the behavior sees them: the bridge, cached,
   * with readiness. `list()` never starts a child; `execute()` does, because a
   * user-issued command is a deliberate request to use the runtime — and a
   * session with no agent yet is handed back as `cold` so the behavior can
   * drive the line as that session's first prompt (docs/adr/0011).
   */
  private readonly harnessCommands: DshHarnessCommands = {
    list: () => this.listHarnessCommands(),
    execute: (sessionId, line) => this.executeHarnessCommand(sessionId, line),
    interrupt: (harnessSessionId) => this.interruptHarnessSession(harnessSessionId),
  };

  async init(opts: RuntimeInitOptions): Promise<void> {
    try {
      await this.initialize(opts);
    } catch (err) {
      // A failed init is remembered: the requests that waited for it get the
      // real reason instead of "not initialized".
      this.initFailure = err;
      throw err;
    } finally {
      this.markInitialized();
    }
  }

  /** The body of {@link init}; the wrapper settles every waiter either way. */
  private async initialize(opts: RuntimeInitOptions): Promise<void> {
    this.recordStore = opts.recordStore;
    this.workspace = opts.workspace ?? null;
    const binding = parseDshBinding(opts.binding);
    this.binding = binding;

    // The binding is the launch surface; process.env is a single-user fallback
    // for keys the binding leaves unset.
    const env = (key: string): string | undefined => process.env[key];
    const profile = binding.profile ?? env("DSH_PROFILE") ?? DSH_DEFAULT_PROFILE;
    const dshHome = binding.home ?? env("DSH_HOME");
    // The agent's working directory MUST be the active Project's workspace —
    // the SAME place the Files browser lists (composition's
    // `localWorkspace` → `FsWorkspace` rooted at `<PROJECT_ROOT>/<projectId>`).
    // Deriving it from the workspace seam (`toAgentPath("")`) is what keeps
    // "where the agent writes" == "where the browser lists" per Project.
    // `binding.workspace`/`DSH_WORKSPACE` is a standalone override for callers
    // who pass no workspace (the dsh example app), and `process.cwd()` the
    // last resort. Using the raw env var here was the foot-gun: it pointed at
    // the Project PARENT, so the agent wrote into `<PROJECT_ROOT>` while the
    // browser listed the (empty) `<PROJECT_ROOT>/<projectId>` subdir.
    //
    // A `NullWorkspace` (no `PROJECT_ROOT` configured) has no agent view — it
    // answers `""` — and an empty answer is NOT a launchable cwd, so it falls
    // through to the standalone chain rather than winning it.
    const agentCwd = opts.workspace?.toAgentPath("");
    const cwd =
      (agentCwd ? agentCwd : undefined) ??
      binding.workspace ??
      env("DSH_WORKSPACE") ??
      process.cwd();
    // The harness home the child's session logs live under, kept for the
    // child-transcript reads: an explicit binding/env home wins, then the
    // constructor seam (tests), then the harness default directory.
    this.dshHome = dshHome ?? this.dshHome ?? join(homedir(), ".dsh");
    // Provider/model is a LAUNCH fact, and dsh owns its default. An explicit
    // binding pair (the service's selected profile or .env) wins; otherwise ask
    // the harness (settings.yaml -> composed profiles). There is deliberately
    // no built-in provider fallback: a hardcoded DeepSeek pair would silently
    // override whatever the user configured in dsh.
    let provider = binding.provider;
    let model = binding.model;
    if (provider === undefined || model === undefined) {
      if (provider !== undefined || model !== undefined) {
        console.warn("[dsh] ignoring a partial provider/model binding pair");
      }
      const probe = await this.readDefaultModel({
        home: this.dshHome,
        profile,
        env: process.env,
      });
      if (probe.selection === undefined) {
        const detail =
          probe.diagnostics.length > 0
            ? probe.diagnostics.join("; ")
            : "no default model was reported";
        throw new Error(
          `dsh has no effective model: ${detail}. Choose a model in Settings → Model, ` +
            `set MODEL_PROVIDER / MODEL_NAME in .env, or configure agent-default-model in ` +
            `${this.dshHome}/settings.yaml.`,
        );
      }
      provider = probe.selection.provider;
      model = probe.selection.model;
    }
    const maxTokens = binding.maxTokens;
    // The session transcript's durable home is the record store (bound above),
    // not an adapter-owned file (docs/adr/0019). `transcriptDir` remains a
    // retained (retired-for-durability) config surface for compat.
    this.launchCwd = cwd;

    // The command bridge is a launch-artifact PAIR: a socket path and the
    // profile patch that mounts the plugin listening on it. Both are
    // best-effort — if either fails (an unwritable temp dir, a socket path the
    // platform rejects) the child simply has no bridge, the adapter publishes
    // only its own two commands, and everything else behaves exactly as before.
    const patches: string[] = [];
    try {
      const socket = bridgeSocketPath(this.bridgeDir);
      patches.push(await writeBridgePatch({ dir: this.bridgeDir, pluginPath: this.bridgePluginPath, socket }));
      this.bridge = this.createBridge(socket);
    } catch (err) {
      this.bridge = null;
      console.warn("[dsh] command bridge unavailable", err);
    }
    // The parent-reporting plugin rides its own launch patch (unconditional,
    // like the bridge): it steers the MAIN agent to report each delegated
    // subagent's result — in a real Project and in `project-default` alike.
    // Best-effort: if the write fails the child simply has no instruction.
    try {
      patches.push(await writeSubagentPatch({ dir: this.bridgeDir, pluginPath: this.subagentPluginPath }));
    } catch (err) {
      console.warn("[dsh] subagent-reporting plugin unavailable", err);
    }
    // The Project plugin rides a SECOND launch patch, best-effort like the
    // bridge: it lays down the research layout and keeps the Project Brief,
    // and without a record-owned Project there is nothing to manage.
    if (opts.project) {
      try {
        patches.push(
          await writeProjectPatch({
            dir: this.bridgeDir,
            pluginPath: this.projectPluginPath,
            config: { project: opts.project, root: cwd },
          }),
        );
      } catch (err) {
        console.warn("[dsh] project plugin unavailable", err);
      }
    }
    // The cron plugin rides a THIRD launch patch, best-effort like the others:
    // it adds the scheduled-task tools and `/cron`. Scheduled runs are MAIN-only
    // (docs/adr/0025), and the service always reads/writes tasks under the
    // Project's `main` root, so the plugin is pinned there — `cwd` is the ACTIVE
    // worktree, and a task authored from a linked checkout would otherwise land
    // in `.worktrees/<id>/.gps/cron/` where the service never looks.
    if (opts.project) {
      const cronRoot = opts.projectRoot ?? cwd;
      try {
        patches.push(
          await writeCronPatch({
            dir: this.bridgeDir,
            pluginPath: this.cronPluginPath,
            config: { project: opts.project, root: cronRoot },
          }),
        );
      } catch (err) {
        console.warn("[dsh] cron plugin unavailable", err);
      }
    }
    // The HPC plugin rides a FOURTH launch patch (docs/adr/0024): the five
    // `hpc_*` tools for this Project. It is a pure channel to the service's
    // `/api/hpc/*` — the service owns SSH — so its config carries only the
    // Project identity (the tools' scope) and, when the launch env declared
    // one, the service base URL the tools fetch.
    if (opts.project) {
      try {
        const service = process.env.GPS_SERVICE_URL;
        patches.push(
          await writeHpcPatch({
            dir: this.bridgeDir,
            pluginPath: this.hpcPluginPath,
            config: {
              project: opts.project,
              ...(service ? { service } : {}),
            },
          }),
        );
      } catch (err) {
        console.warn("[dsh] hpc plugin unavailable", err);
      }
    }
    // The worktree plugin rides a FIFTH launch patch (docs/adr/0025): the
    // `worktree_*` tools, `/worktree` and a prompt section naming the worktree.
    // A thin channel to the service's `/api/worktrees*` (the service owns git),
    // so its config carries the Project identity, the worktree context the
    // service passed in, and the service base URL when the launch env declared
    // one.
    if (opts.project) {
      try {
        const service = process.env.GPS_SERVICE_URL;
        patches.push(
          await writeWorktreePatch({
            dir: this.bridgeDir,
            pluginPath: this.worktreePluginPath,
            config: {
              project: opts.project,
              ...(opts.worktree ? { worktree: opts.worktree } : {}),
              ...(service ? { service } : {}),
            },
          }),
        );
      } catch (err) {
        console.warn("[dsh] worktree plugin unavailable", err);
      }
    }

    // Deployment MCP servers (docs/adr/0026): the binding carries the whole
    // catalog; this child gets only the global rows plus ITS Project's rows.
    // The plugin config is read from the child env (never from the patch file).
    const mcpServers = (binding.mcpServers ?? []).filter(
      (server) =>
        server.enabled &&
        (server.scope === "global" ||
          (opts.project !== undefined && server.projectId === opts.project.id)),
    );
    let mcpEnv: NodeJS.ProcessEnv | undefined;
    if (mcpServers.length > 0) {
      try {
        const configs = dshMcpConfigs(mcpServers);
        patches.push(await writeMcpPatch({ dir: this.bridgeDir, configs }));
        // The patch reads this exact array by index; it carries only the dsh
        // plugin config (never the catalog's scope/projectId bookkeeping).
        mcpEnv = { [MCP_CONFIG_ENV]: JSON.stringify(configs) };
      } catch (err) {
        console.warn("[dsh] MCP plugin unavailable", err);
      }
    }

    let routeEnv: NodeJS.ProcessEnv | undefined;
    if (binding.endpoint || binding.apiKey) {
      try {
        const route = await applyRouteSettings({
          home: this.dshHome!,
          provider,
          ...(model === undefined ? {} : { model }),
          ...(binding.endpoint === undefined ? {} : { endpoint: binding.endpoint }),
          ...(binding.apiKey === undefined ? {} : { apiKey: binding.apiKey }),
        });
        if (route) routeEnv = { ...route.env };
      } catch (err) {
        console.warn("[dsh] route settings unavailable", err);
      }
    }

    this.client = this.createClient({
      profile,
      ...(binding.dshBin === undefined ? {} : { dshBin: binding.dshBin }),
      dshHome: this.dshHome,
      cwd,
      provider,
      model,
      maxTokens,
      ...(routeEnv === undefined && mcpEnv === undefined
        ? {}
        : { env: { ...process.env, ...routeEnv, ...mcpEnv } }),
      ...(patches.length > 0 ? { patches } : {}),
    });
    // The subagent ledger is DURABLE through the record (docs/adr/0019): each
    // run is a record `Subagent` row keyed by its stable id, so a restart
    // restores the session's finished runs + their transcripts instead of
    // emptying the panel (docs/adr/0016 addendum). The record store (set at
    // `this.recordStore = opts.recordStore` above) is the dsh adapter's durable.
    if (this.recordStore !== null) this.subagentRegistry.bindStore(this.recordStore);
    this.provider = provider;
    this.model = model;
    this.behavior = createDshBehavior({
      client: this.client,
      recordStore: this.recordStore,
      harnessSessions: this.harnessSessions,
      profile,
      provider,
      model,
      cwd,
      workspace: opts.workspace ?? null,
      harnessCommands: this.harnessCommands,
      commandCatalog: () => this.listCommands(),
      // The prompt's readiness gate (see `DshBehaviorDeps.ensureReady`). The
      // adapter's own `run()` kicks this off in the background BEFORE the
      // first frames stream, so a cold start delays the model — not the
      // client's message and working state.
      ensureReady: () => this.ensureStarted(),
    });
  }

  /**
   * The runtime's command catalog for the frontend slash menu (docs/adr/0003).
   * Two layers under one menu: the adapter's own commands — answered from its
   * own state, available before the harness child has ever started, so the menu
   * and `/status` work even where the harness could not launch (docs/adr/0010) —
   * followed by the harness's own registry, read from the child's bridge once
   * that child is warm (docs/adr/0011). A local name wins a collision.
   *
   * The harness layer is the LIVE catalog when it answers with anything, and a
   * curated list of the pinned profile's own commands otherwise
   * ({@link DSH_HARNESS_FALLBACK_DESCRIPTORS}): the registry is agent-scoped, so
   * a cold runtime has no way to enumerate it at all — without the fallback the
   * menu would look wrong until the user had already sent a message, and again
   * after every service restart.
   *
   * The behavior is handed THIS method as its `commandCatalog`, so the menu and
   * the unknown-command reply can never disagree.
   */
  async listCommands(): Promise<CommandDescriptor[]> {
    // A menu request can beat the background `init` (docs/adr/0008). It waits
    // for it either way: a FAILED init is not an error here, it simply leaves no
    // bridge — which is the cold curation this layer already serves.
    await this.initialized;
    const live = await this.listHarnessCommands();
    const harness = live.length > 0 ? live : DSH_HARNESS_FALLBACK_DESCRIPTORS;
    return mergeCommandDescriptors(harness, DSH_COMMAND_DESCRIPTORS);
  }

  async *run(session: SessionState, commands: TransportCommand[]): AsyncIterable<StateDelta> {
    // The composition starts this Project's `init` in the background and returns
    // its Environment at once (docs/adr/0008), so the first request can beat it;
    // waiting is what makes that request work instead of failing.
    await this.awaitInit();
    // A batch that drives no model turn — the mount probe, or commands only —
    // is served entirely by this process (reconcile, record/transcript restore,
    // and the adapter's own replies), so it must not pay for a harness child:
    // `/status` answers even where the harness could not start at all. A batch
    // that DOES drive a turn KICKS the child off in the background instead of
    // holding the run behind it: the first frames (reconcile, the user's own
    // row, the running status) acknowledge the client and need none of it, and
    // a COLD start — spawning `dsh --profile sdk` plus the `initialize`
    // handshake, a couple of seconds of wall time — must not delay the message
    // or the working state. The turn itself waits for the SAME memoized start
    // before its prompt reaches the wire (the behavior's `ensureReady`, and the
    // SDK's own `session(...).run` handshake), and a failed start surfaces on
    // the run stream as the turn's error instead of pre-empting the frames.
    if (commands.some((c) => c.type === "add-message" && !isCommandText(c.message.content))) {
      void this.ensureStarted().catch(() => {
        // The dispatch path re-awaits this and reports the failure on the run
        // stream; this only keeps the fire-and-forget rejection quiet (the
        // failure itself is already logged inside `ensureStarted`).
      });
    }
    yield* this.runtimeFor(session.sessionId).run(session, commands);
  }

  /**
   * Abort in-flight runs. This is a REAL mid-turn cancel: each Session's
   * behavior calls the harness's own `agent.cancel` through the child bridge
   * (`{ kind: "user" }, { keepInbox: true }`), which aborts the running turn
   * while preserving queued work — a follow-up prompt runs as soon as the
   * aborted activity converges to idle, instead of waiting out a long turn.
   * The SDK wire has no cancel method, so the bridge is the only route
   * (docs/adr/0004). The kit also ends the local client flow immediately; a
   * turn that still settles is recorded.
   */
  abort(reason?: string): void {
    for (const runtime of this.runtimes.values()) runtime.abort(reason);
  }

  /**
   * Abort ONE session's in-flight turn — the workbench's stop button is per
   * conversation, and a scheduled run in another Session of the same Worktree
   * must keep going. An unknown key is a no-op (there is nothing in flight).
   */
  abortSession(sessionKey: string, reason?: string): void {
    this.runtimes.get(sessionKey)?.abort(reason);
  }

  /**
   * Drop this adapter's child generation when its cached Environment is
   * evicted (a live model switch). In-flight runs are aborted; the next
   * acquisition builds a new child with the newly selected route.
   */
  async dispose(): Promise<void> {
    for (const runtime of this.runtimes.values()) runtime.abort("environment released");
    this.runtimes.clear();
    this.closeAssistantStream();
    this.assistantStreamAttached = false;
    this.subagentWatchAttached = false;
    const client = this.client;
    this.client = null;
    this.ready = null;
    this.behavior = null;
    if (client) await client.close();
  }

  /**
   * Cancel the child's active turn for one harness session. Best-effort: no
   * bridge (a child that could not set one up) or no live agent is a no-op, and
   * a failed call is logged rather than thrown into the run teardown. Every
   * outcome is logged with the harness id so a cancel that silently does
   * nothing is visible instead of looking like a wedged UI.
   */
  private async interruptHarnessSession(harnessSessionId: string): Promise<void> {
    const bridge = this.bridge;
    if (!bridge) {
      console.warn(`[dsh] mid-turn cancel for "${harnessSessionId}": no command bridge`);
      return;
    }
    try {
      const outcome = await bridge.interrupt(harnessSessionId);
      console.warn(`[dsh] mid-turn cancel for "${harnessSessionId}": ${outcome}`);
    } catch (err) {
      console.warn(`[dsh] mid-turn cancel failed for "${harnessSessionId}"`, err);
    }
  }

  /**
   * The canonical session key a client `threadId` targets. Any stable id the
   * client chose passes through (the SDK lazily creates the session); ids the
   * assistant-ui framework mints locally (`__LOCALID_*`) and an absent id
   * (mount probe) fall back to the configured default session so probes and
   * sends converge (see the seam doc on `RuntimeAdapter.resolveSessionKey`).
   */
  resolveSessionKey(threadId: string | null): string {
    if (threadId !== null && !threadId.startsWith(ASSISTANT_UI_LOCAL_THREAD_PREFIX)) return threadId;
    return this.binding.defaultSession ?? process.env.DSH_DEFAULT_SESSION ?? "default";
  }

  /**
   * Standing watch: dsh sessions have a single writer (this adapter), so there
   * are no REMOTE settles to observe — but the canonical transcript can still
   * change after a watcher attached (a run settling here or on another client),
   * so the sink gets a baseline and then one push per settled run.
   */
  subscribe(sessionKey: string, sink: (snapshot: WatchSnapshot) => void): () => void {
    // Ready adapters attach synchronously, as the kit documents (the baseline is
    // pushed on subscribe). A watcher that arrives while the background `init`
    // is still running (docs/adr/0008) binds as soon as the behavior exists
    // instead of throwing away the watch.
    if (this.behavior) return this.runtimeFor(sessionKey).subscribe(sink);
    let off: (() => void) | null = null;
    let cancelled = false;
    void this.initialized.then(() => {
      if (cancelled || this.initFailure !== null) return;
      try {
        off = this.runtimeFor(sessionKey).subscribe(sink);
      } catch (err) {
        console.error("[dsh] watch attach failed", err);
      }
    });
    return () => {
      cancelled = true;
      off?.();
    };
  }

  // No `approve()`: the SDK runtime has no approval surface (docs/adr/0004), so
  // the optional method is simply absent and `capabilities.approvals` is false.

  /** Wait for the background `init`, re-throwing the reason it failed. */
  private async awaitInit(): Promise<void> {
    await this.initialized;
    if (this.initFailure !== null) throw this.initFailure;
  }

  /**
   * Ensure the harness child is up (lazily, on first use). A failed start is
   * forgotten so the NEXT run retries with a fresh spawn instead of wedging
   * the adapter.
   */
  private ensureStarted(): Promise<void> {
    if (!this.client) return Promise.reject(new Error("dsh adapter not initialized"));
    if (!this.ready) {
      this.ready = (async () => {
        try {
          await this.client!.start();
          this.attachSubagents();
          this.attachAssistantStream();
        } catch (err) {
          this.ready = null;
          this.subagentWatchAttached = false;
          this.assistantStreamAttached = false;
          this.closeAssistantStream();
          console.error("[dsh] runtime start failed (check DSH_HOME/DSH_PROFILE and the LLM credentials)", err);
          throw new Error(`dsh runtime not ready: ${String(err)}`);
        }
      })();
    }
    return this.ready;
  }

  /** The Generative Protein System session key a harness session id belongs to, if known. */
  private sessionKeyForHarnessId(harnessId: string): string | undefined {
    for (const [key, id] of this.harnessSessions) if (id === harnessId) return key;
    return undefined;
  }

  /** Attach the child-wide notification subscription ONCE per child generation.
   *  The method is optional, so a client without it simply reports nothing. */
  private attachSubagents(): void {
    const client = this.client;
    if (this.subagentWatchAttached || !client || typeof client.subscribeNotifications !== "function") return;
    this.subagentWatchAttached = true;
    client.subscribeNotifications((notification) => this.captureSubagent(notification));
  }

  /**
   * Attach the child-wide live assistant-frame watch ONCE per child generation.
   * Both surfaces are optional, so a client or bridge without them simply
   * reports nothing; the watch is best-effort and silently degrades to
   * step-granular rendering (docs/adr/0022).
   */
  private attachAssistantStream(): void {
    const bridge = this.bridge;
    const behavior = this.behavior;
    if (
      this.assistantStreamAttached ||
      bridge === null ||
      behavior === null ||
      typeof bridge.subscribeAssistantStream !== "function"
    ) {
      return;
    }
    this.assistantStreamAttached = true;
    // Close a previous generation's handle before (re)subscribing, so its
    // reconnect loop cannot retry against a dead socket.
    this.closeAssistantStream();
    this.assistantStreamClose = bridge.subscribeAssistantStream((message) =>
      behavior.ingestAssistantStream(message),
    );
  }

  /** Close the live assistant-frame watch if one is attached. */
  private closeAssistantStream(): void {
    const close = this.assistantStreamClose;
    this.assistantStreamClose = null;
    try {
      close?.();
    } catch {
      // already closed
    }
  }

  /**
   * Fold one harness notification into the registry. Structural and total: an
   * unrecognized shape is ignored, never thrown — this listener sits beside the
   * run stream and must not break a turn.
   */
  private captureSubagent(notification: HarnessNotification): void {
    const params = (notification.params ?? {}) as Record<string, unknown>;
    if (notification.method === "subagent.started") {
      const parent = params["parentSessionId"];
      const child = params["childSessionId"];
      if (typeof parent === "string" && typeof child === "string") {
        this.subagentRegistry.noteStarted(parent, child);
      }
      return;
    }
    if (notification.method === "subagent.finished") {
      const child = params["childSessionId"];
      if (typeof child !== "string") return;
      const parent = typeof params["parentSessionId"] === "string" ? params["parentSessionId"] : undefined;
      this.subagentRegistry.noteFinished(child, {
        status: params["status"] === "error" ? "error" : "ok",
        ...(typeof params["provider"] === "string" ? { provider: params["provider"] } : {}),
        ...(typeof params["stopReason"] === "string" ? { stopReason: params["stopReason"] } : {}),
        ...(parent === undefined ? {} : { parentSessionId: parent }),
      });
      // Gap-1 (docs/adr/0019): settle is the moment to capture the child's OWN
      // transcript into the record — the PRODUCTION caller of the registry's
      // `noteTranscript` (previously only the test called it), which is the copy
      // the restored drill-in serves after a restart. Fire-and-forget: this
      // listener is a SYNC `subscribeNotifications` callback (attachSubagents),
      // but the harness-home read is async; a capture failure must never break a
      // turn, so it is logged, not surfaced.
      void this.captureSubagentTranscript(parent ?? child, child).catch((err) => {
        console.warn("[dsh] subagent transcript capture failed", err);
      });
      return;
    }
    if (notification.method !== "session.event") return;
    const child = params["sessionId"];
    const event = params["event"] as { type?: unknown; data?: unknown } | undefined;
    if (typeof child !== "string" || event?.type !== "subagent/descriptor") return;
    const data = (event.data ?? {}) as Record<string, unknown>;
    this.subagentRegistry.noteDescriptor(child, {
      ...(typeof data["label"] === "string" ? { label: data["label"] } : {}),
      ...(typeof data["provider"] === "string" ? { provider: data["provider"] } : {}),
    });
  }

  /**
   * Capture one delegated child's own settled transcript into its record row
   * (docs/adr/0019, Gap-1). The read is the LIVE branch — the harness's own
   * durable child log, identical to `subagentTranscript`'s live path — and the
   * captured copy is what the RESTORED branch serves once the harness child is
   * gone (a service restart). `childId` is the WIRE (harness child) id the
   * `subagent.finished` notification carries: both `readChildTranscript` (the
   * log's directory key) and the registry's `noteTranscript` (its `wire→stable`
   * bridge) resolve on that same identity, so it travels unchanged from the
   * call site. `sessionKey` is only the read's `parentId` label (discarded here).
   *
   * Fail-soft end to end (a capture never throws into the sync notification
   * listener): no `dshHome`/`launchCwd`, a restored/unknown child, or an absent
   * log all resolve to a no-op.
   */
  private async captureSubagentTranscript(sessionKey: string, childId: string): Promise<void> {
    if (this.dshHome === undefined || this.launchCwd === undefined) return;
    if (childId.startsWith(RESTORED_WIRE_PREFIX)) return; // a restored entry has no harness log to read
    const transcript = await readChildTranscript({ home: this.dshHome, cwd: this.launchCwd, sessionKey, childId });
    if (transcript === null) return;
    this.subagentRegistry.noteTranscript(childId, {
      v: 1,
      // A log with no `turn/end` row is a killed/aborted child — the conservative
      // label (the served status always uses the row's own `status`, so this is a
      // stored-field label only; the live row's `noteFinished` carried the real one).
      status: transcript.status ?? "aborted",
      messages: transcript.messages,
    });
  }

  async subagents(sessionKey: string): Promise<SubagentRun[]> {
    // No init wait: the registry is constructor-owned and empty before init, so
    // a read is always answerable (the seam read must not hang a cold adapter).
    // It DOES seed THIS session from the record (idempotent per key), so a first
    // read right after a restart lists the previous generation's finished runs +
    // their transcripts instead of emptying the panel (docs/adr/0019).
    await this.subagentRegistry.restore(sessionKey);
    return this.subagentRegistry.list(sessionKey);
  }

  /**
   * One delegated session's readable record. `childId` is the STABLE id the
   * panel lists (the record's key) — the membership gate is "one of this
   * Session's runs". The read is fail-soft (absent/unreadable sources are
   * `null`, never a throw), and the source depends on the entry's generation:
   *
   * - A LIVE entry is served from the harness's own durable child log
   *   (docs/adr/0016 addendum) through the stable→wire bridge.
   * - A RESTORED entry (docs/adr/0019) carries the `"restored-<id>"`
   *   placeholder as its wire key: its harness child died with the previous
   *   process, so there is no child log to read — the RECORD row holds the
   *   child's own captured transcript, and that is the authoritative read.
   */
  async subagentTranscript(sessionKey: string, childId: string): Promise<SubagentTranscript | null> {
    const runs = await this.subagents(sessionKey);
    const run = runs.find((r) => r.id === childId);
    if (run === undefined) return null;
    // The stable id is the panel's identity; the WIRE id (the harness child
    // session id) is what the harness's own durable log is keyed by.
    const wireId = this.subagentRegistry.harnessIdFor(childId);
    if (wireId === undefined) return null;
    if (wireId.startsWith(RESTORED_WIRE_PREFIX)) {
      const row = await this.recordStore?.loadSubagent?.(childId);
      const transcript = row?.transcript;
      if (transcript === undefined) return null;
      return {
        id: run.id,
        parentId: sessionKey,
        ...(run.label === undefined ? {} : { label: run.label }),
        ...(run.provider === undefined ? {} : { provider: run.provider }),
        status: run.status,
        ...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
        ...(run.startedAt === undefined ? {} : { startedAt: run.startedAt }),
        ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
        messages: transcript.messages as SubagentTranscript["messages"],
      };
    }
    if (this.dshHome === undefined || this.launchCwd === undefined) return null;
    const transcript = await readChildTranscript({ home: this.dshHome, cwd: this.launchCwd, sessionKey, childId: wireId });
    if (transcript === null) return null;
    return {
      ...transcript,
      id: run.id,
      parentId: sessionKey,
      ...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
    };
  }

  /**
   * The skills the harness would discover for this Project and globally
   * (docs/adr/0020). A filesystem scan only — it never starts or wakes the
   * harness child, so a catalog read is cheap and answers while cold. Global
   * entries carry a host path; project entries a workspace-relative path.
   */
  async skills(): Promise<SkillInfo[]> {
    await this.initialized;
    if (this.launchCwd === undefined || this.dshHome === undefined) return [];
    return discoverSkills({
      cwd: this.launchCwd,
      dshHome: this.dshHome,
      agentsHome: this.agentsHome(),
    });
  }

  /** Install (or, with `overwrite`, replace) one Project skill. */
  async installSkill(input: SkillInstallInput): Promise<SkillInfo> {
    await this.initialized;
    if (this.workspace === null) throw new WorkspaceUnavailableError(PROJECT_SKILL_DIR);
    return installProjectSkill(this.workspace, await this.resolveInstall(input));
  }

  /** Remove one Project skill. */
  async removeSkill(name: string): Promise<void> {
    await this.initialized;
    if (this.workspace === null) throw new WorkspaceUnavailableError(PROJECT_SKILL_DIR);
    await removeProjectSkill(this.workspace, name);
  }

  /** The shared agents home whose `skills/` is the user-agents root. */
  private agentsHome(): string {
    return process.env.DSH_AGENTS_HOME ?? join(homedir(), ".agents");
  }

  /**
   * Turn the structured install input into the bundle to write: the form fields
   * serialized, or a global skill's files copied verbatim.
   */
  private async resolveInstall(input: SkillInstallInput): Promise<ProjectSkillInstall> {
    const overwrite = input.overwrite === true;
    if (input.copyFrom) {
      const source = (await this.skills()).find(
        (skill) =>
          skill.name === input.copyFrom?.name && skill.scope === "global" && skill.shadowed !== true,
      );
      if (source === undefined) throw new SkillNotFoundError(input.copyFrom.name);
      const bundle = await readSkillBundle(source.path);
      if (bundle === null) throw new SkillNotFoundError(input.copyFrom.name);
      return { skill: bundle.skill, files: bundle.files, ...(overwrite ? { overwrite } : {}) };
    }
    const skill = serializeSkill({
      name: input.name ?? "",
      description: input.description ?? "",
      body: input.body ?? "",
      ...(input.invocation ? { invocation: input.invocation } : {}),
    });
    return { skill, ...(overwrite ? { overwrite } : {}) };
  }

  /** Quiesce in-flight ledger saves (tests and graceful shutdown). */
  async flushSubagents(): Promise<void> {
    await this.subagentRegistry.flush();
  }

  private runtimeFor(sessionKey: string): SessionRuntime<SessionEvent> {
    if (!this.behavior) throw new Error("dsh adapter not initialized");
    let runtime = this.runtimes.get(sessionKey);
    if (!runtime) {
      runtime = new SessionRuntime<SessionEvent>(sessionKey, this.behavior, {
        ...(this.recordStore ? { recordStore: this.recordStore } : {}),
      });
      this.runtimes.set(sessionKey, runtime);
    }
    return runtime;
  }

  /**
   * The harness's catalog for this Project's child, TTL-cached with one inflight
   * refresh and stale-on-failure — the openclaw adapter's catalog policy.
   *
   * A CATALOG request must never boot a child: with none ever started for this
   * Project there is no registry to read, so the answer is `[]` immediately.
   * Once a child is being (or has been) started, the request waits for that same
   * readiness rather than reporting an empty catalog for a warming runtime.
   */
  private async listHarnessCommands(): Promise<CommandDescriptor[]> {
    if (this.ready === null || this.bridge === null) return this.harnessCatalog?.descriptors ?? [];
    if (this.harnessCatalog && Date.now() - this.harnessCatalog.fetchedAt < COMMAND_CATALOG_TTL_MS) {
      return this.harnessCatalog.descriptors;
    }
    if (!this.harnessCatalogInflight) this.harnessCatalogInflight = this.refreshHarnessCatalog();
    return this.harnessCatalogInflight;
  }

  private async refreshHarnessCatalog(): Promise<CommandDescriptor[]> {
    try {
      await this.ready;
      const entries = await this.bridge!.list();
      const descriptors: CommandDescriptor[] = entries.map((entry) => ({
        id: entry.name,
        label: `/${entry.name}`,
        description: entry.description,
        invocationText: `/${entry.name}`,
      }));
      this.harnessCatalog = { fetchedAt: Date.now(), descriptors };
      return descriptors;
    } catch (err) {
      console.warn("[dsh] harness command catalog failed; serving stale/empty", err);
      if (this.harnessCatalog) {
        // Serve the stale catalog, and defer the next attempt so a child that
        // lost its bridge doesn't re-hit it on every request.
        this.harnessCatalog = { fetchedAt: Date.now(), descriptors: this.harnessCatalog.descriptors };
        return this.harnessCatalog.descriptors;
      }
      return [];
    } finally {
      this.harnessCatalogInflight = null;
    }
  }

  /**
   * Resolve one harness command for one Generative Protein System session. Never throws:
   * every failure is an {@link HarnessCommandOutcome} the behavior turns into a
   * reply row, so a bridge problem can never break the run stream.
   *
   * The child IS started here (unlike the catalog read): a user-issued command
   * is a deliberate request to use the runtime. A session this child generation
   * has no agent for (it has not prompted yet, or `/new` dropped its
   * conversation) is the `cold` handoff, not an answer: the behavior drives the
   * line as that session's FIRST prompt — the only thing that creates an agent
   * — and the child's bridge plugin runs it through the registry instead of the
   * model (docs/adr/0011). Without a bridge there is no interception to keep
   * that line away from the model, so the harness is `unavailable` there.
   */
  private async executeHarnessCommand(
    sessionId: string | null,
    line: string,
  ): Promise<HarnessCommandOutcome> {
    if (!this.bridge) return { status: "unavailable", message: "the command bridge is not available" };
    try {
      await this.ensureStarted();
    } catch (err) {
      return { status: "unavailable", message: err instanceof Error ? err.message : String(err) };
    }
    if (sessionId === null) return { status: "cold" };
    try {
      return await this.bridge.execute(sessionId, line);
    } catch (err) {
      return { status: "unavailable", message: err instanceof Error ? err.message : String(err) };
    }
  }
}

/**
 * The dsh runtime factory — the ONLY registration surface the service needs.
 * Adding or replacing a runtime never edits a core package: the service
 * registers factories from configuration (docs/design/implementation-plan.md §5).
 */
export function createDshRuntimeFactory(): RuntimeFactory {
  return {
    runtime: "dsh",
    capabilities: DSH_CAPABILITIES,
    create: () => new DshRuntimeAdapter(),
  };
}
