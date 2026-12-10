/**
 * The runtime-plurality seam: HOW a concrete agent runtime plugs in.
 *
 * The shared seam never names a launch surface (`url`, `token`, a child handle,
 * an API key). A runtime package owns its own binding shape and exports a
 * factory; the composition root registers factories from configuration, so
 * `transport-service` carries no static import of a runtime package.
 *
 * Adding a runtime = adding a package + registering a factory. No core package
 * changes (enforced by CI, see docs/design/implementation-plan.md §5).
 */
import type { Id } from "@gps/record";
import type { RuntimeAdapter } from "./types.js";

/**
 * Opaque connection material produced by a sandbox provider for ONE runtime.
 * `config`'s shape is private to the runtime's adapter and factory.
 */
export interface RuntimeBinding {
  readonly runtime: string;
  readonly config: Readonly<Record<string, unknown>>;
}

/** Constructs (but does not `init()`) an adapter for one binding. Must be sync. */
export interface RuntimeFactory {
  readonly runtime: string;
  /** Declared traits of this runtime product (see `RuntimeCapabilities`). */
  readonly capabilities: RuntimeCapabilities;
  create(binding: RuntimeBinding): RuntimeAdapter;
}

/**
 * The single export a runtime package publishes so the composition root can use
 * it WITHOUT importing the package statically. Convention: a runtime module
 * exports `runtimePlugins: RuntimePlugin[]`; the service dynamically imports the
 * module specifiers named by configuration.
 */
export interface RuntimePlugin {
  readonly runtime: string;
  readonly factory: RuntimeFactory;
  /**
   * Build this runtime's single-user binding from the deployment env slice —
   * the `LocalSandboxProvider` role, kept in the runtime package so the core
   * never learns a launch surface.
   */
  localBinding(env: Readonly<Record<string, string | undefined>>): RuntimeBinding;
  /**
   * The runtime's OWN model-configuration editor surface. Implementation-
   * specific: dsh reads/writes `settings.yaml` + `.credentials.yaml` and its
   * provider catalog. A runtime whose models are not editable omits this.
   */
  models?(env: Readonly<Record<string, string | undefined>>): RuntimeModelAdmin;
  /**
   * Resolve a provider's UPSTREAM (base URL + credential value) for the hosted
   * model gateway. The runtime owns this shape; absent = no gateway support.
   * The credential is returned to the SERVICE, never to a child.
   */
  modelRoute?(
    env: Readonly<Record<string, string | undefined>>,
    provider: string,
  ): Promise<{ baseURL: string; apiKey?: string } | null>;
  /**
   * Prepare a NEW Project's Workspace with the runtime's own layout — dsh lays
   * down the research directories and the `PROJECT.md` brief (docs/adr/0012).
   *
   * The service calls this right after `POST /api/projects` so the very FIRST
   * message can `@`-reference those files: the child plugin only scaffolds at
   * `agent/session-start`, i.e. after the first turn, which left a brand-new
   * Project with an empty workspace and an empty file picker. Idempotent and
   * create-only (a second call over an existing layout changes nothing). A
   * runtime that owns no layout simply omits it.
   */
  prepareProject?(input: RuntimeProjectInit): Promise<void> | void;
}

/** A Project a runtime prepares a fresh Workspace for (identity from the record). */
export interface RuntimeProjectInit {
  readonly project: { readonly id: Id; readonly name: string; readonly createdAt: string };
  /** The Project's `main` Workspace root, as the agent sees it (empty = none). */
  readonly root: string;
}

/** A user-correctable model-configuration refusal (the HTTP route maps it to 400). */
export class RuntimeModelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeModelError";
  }
}

/** One selectable model inside a provider. */
export interface RuntimeModelOption {
  id: string;
  name: string;
}

/**
 * One provider row in the runtime's model configuration. `configured` means a
 * profile exists (or, for the runtime's first-party provider, its credential
 * is stored); `models` is the effective catalog either way, so the editor can
 * show what selecting the provider would offer.
 */
export interface RuntimeModelProvider {
  /** Provider route key (dsh: `llm-pi-ai.providers.<id>` or `deepseek-official`). */
  id: string;
  name: string;
  /** `official` = the runtime's first-party route; `catalog` = a shipped provider; `custom` = hand-declared. */
  kind: "official" | "catalog" | "custom";
  configured: boolean;
  apiKeyConfigured: boolean;
  /** How the route authenticates: a stored key, provider-native auth, or nothing yet. */
  auth?: "key" | "native" | "missing";
  baseURL?: string;
  /** Wire protocol (a hand-declared route carries one; a catalog route does not). */
  api?: string;
  models: RuntimeModelOption[];
}

/** The whole model-configuration projection the Settings editor renders. */
export interface RuntimeModelConfig {
  providers: RuntimeModelProvider[];
  /** The effective default model (`agent-default-model`, else the composed default). */
  active?: {
    provider: string;
    model: string;
  };
  /** Wire protocols a hand-declared provider may name (runtime-owned list). */
  protocols?: string[];
  /** Why a runtime/configuration read failed (rendered, never thrown away). */
  diagnostics: string[];
}

/** A provider create/update body. Omitted = keep; `null` clears the field. */
export interface RuntimeProviderDraft {
  /** Route key; a new custom provider chooses it once and keeps it. */
  provider: string;
  displayName?: string;
  /** Write-only; `null` removes the managed credential. */
  apiKey?: string | null;
  /** Endpoint override. `null` clears it (a catalog provider falls back to its shipped URL). */
  baseURL?: string | null;
  /** Wire protocol (custom providers; defaults to `openai-completions`). */
  api?: string;
  /** Models for a custom route. `null` restores a catalog provider's shipped list. */
  models?: string[] | null;
}

/** The default-model selection. */
export interface RuntimeModelSelection {
  provider: string;
  model: string;
}

/** Endpoint facts for a draft-model discovery (before a route exists). */
export interface RuntimeModelDiscoveryRequest {
  provider?: string;
  baseURL?: string;
  api?: string;
  apiKey?: string;
}

/**
 * The runtime-owned model configuration surface (dsh: its settings file, its
 * credential store, and its shipped provider catalog). Every mutation returns
 * the refreshed projection, so the editor never guesses at server state.
 */
export interface RuntimeModelAdmin {
  config(): Promise<RuntimeModelConfig>;
  saveProvider(draft: RuntimeProviderDraft): Promise<RuntimeModelConfig>;
  removeProvider(provider: string): Promise<RuntimeModelConfig>;
  selectModel(selection: RuntimeModelSelection): Promise<RuntimeModelConfig>;
  discoverModels(request: RuntimeModelDiscoveryRequest): Promise<RuntimeModelOption[]>;
}

/**
 * Traits consumers must know UP FRONT (the service exposes `/approve` only when
 * `approvals`; the UI renders a token-streaming caret only when `tokenStreaming`;
 * the workspace policy partitions per session only when `perSessionCwd`).
 *
 * Keep this set small: a field earns its place only when a consumer would
 * otherwise hardcode the runtime's name.
 */
export interface RuntimeCapabilities {
  /** `RuntimeAdapter.listCommands()` is available. */
  commandCatalog: boolean;
  /** `RuntimeAdapter.subscribe()` is available (remote settles are observable). */
  remoteSettleWatch: boolean;
  /** Replies stream token-by-token; false means step-granular whole-message sets. */
  tokenStreaming: boolean;
  /** The runtime has an approval surface (`RuntimeAdapter.approve`). */
  approvals: boolean;
  /** The runtime can be provisioned server-side as a per-tenant sandbox. */
  hostedSandbox: boolean;
  /** The runtime can pin a session's working directory (dsh: true, openclaw: false). */
  perSessionCwd: boolean;
  /** `RuntimeAdapter.subagents()` is available (live subagent activity). */
  subagents: boolean;
  /** `RuntimeAdapter.subagentTranscript()` is available (a child-session record read). */
  subagentTranscript: boolean;
  /** The runtime consumes the deployment MCP server catalog (dsh: true). */
  mcp: boolean;
}

/** Thrown when a binding does not match the runtime's expected shape. */
export class RuntimeBindingError extends Error {
  constructor(runtime: string, detail: string) {
    super(`invalid ${runtime} binding: ${detail}`);
    this.name = "RuntimeBindingError";
  }
}

/** Read a required string field from a binding's private config. */
export function bindingString(binding: RuntimeBinding, key: string): string {
  const value = binding.config[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new RuntimeBindingError(binding.runtime, `missing string field "${key}"`);
  }
  return value;
}

/** Read an optional string field from a binding's private config. */
export function bindingOptionalString(binding: RuntimeBinding, key: string): string | undefined {
  const value = binding.config[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
