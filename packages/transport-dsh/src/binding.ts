/**
 * The dsh runtime's OWN launch surface. NOT part of the shared seam: dsh is a
 * locally spawned harness child, not a url/token pair, and only this module
 * knows its shape.
 */
import {
  RuntimeBindingError,
  bindingOptionalString,
  type McpServerSettings,
  type RuntimeBinding,
  type RuntimeCapabilities,
} from "@gps/transport";

/** The private config shape of a dsh `RuntimeBinding`. */
export interface DshBinding {
  /** Harness profile (default "sdk"). */
  profile?: string;
  /** The dsh entry point the SDK launches with `node` (sandbox shim, `@deepseek-ai/dsh/lib/bin.js` default). */
  dshBin?: string;
  /** Harness home directory (default: the harness default, ~/.dsh). */
  home?: string;
  /** The agent's working directory (default: process.cwd()). */
  workspace?: string;
  provider?: string;
  model?: string;
  /** The provider route's base URL (service settings; harness-route override). */
  endpoint?: string;
  /** The route's credential VALUE. Held only for this launch, never persisted. */
  apiKey?: string;
  maxTokens?: number;
  /** Where the adapter persists its own transcript mirror. */
  transcriptDir?: string;
  /** Canonical session for client thread ids the framework mints locally. */
  defaultSession?: string;
  /** Reference to the API key in a secret store (`apiKeyRef`, never the key). */
  apiKeyRef?: string;
  /** Deployment MCP catalog, filtered per Project by the adapter (docs/adr/0026). */
  mcpServers?: McpServerSettings[];
}

/** The profile the SDK protocol is served by (dsh ships it as `sdk`). */
export const DSH_DEFAULT_PROFILE = "sdk";

/** Validate an opaque binding against the dsh shape, or throw. */
export function parseDshBinding(binding: RuntimeBinding): DshBinding {
  if (binding.runtime !== "dsh") {
    throw new RuntimeBindingError(binding.runtime, 'expected runtime "dsh"');
  }
  const maxTokens = binding.config["maxTokens"];
  return {
    profile: bindingOptionalString(binding, "profile"),
    dshBin: bindingOptionalString(binding, "dshBin"),
    home: bindingOptionalString(binding, "home"),
    workspace: bindingOptionalString(binding, "workspace"),
    provider: bindingOptionalString(binding, "provider"),
    model: bindingOptionalString(binding, "model"),
    endpoint: bindingOptionalString(binding, "endpoint"),
    apiKey: bindingOptionalString(binding, "apiKey"),
    maxTokens: typeof maxTokens === "number" && Number.isFinite(maxTokens) ? maxTokens : undefined,
    transcriptDir: bindingOptionalString(binding, "transcriptDir"),
    defaultSession: bindingOptionalString(binding, "defaultSession"),
    apiKeyRef: bindingOptionalString(binding, "apiKeyRef"),
    mcpServers: Array.isArray(binding.config["mcpServers"])
      ? (binding.config["mcpServers"] as McpServerSettings[])
      : undefined,
  };
}

/** Build a dsh binding (used by the local composition and tests). */
export function dshBinding(config: Omit<DshBinding, never> = {}): RuntimeBinding {
  return { runtime: "dsh", config: { ...config } };
}

/**
 * Single-user binding from the deployment env — the `LocalSandboxProvider` role
 * for dsh, kept here so no core package names a `DSH_*` key.
 */
export function dshLocalBinding(
  env: Readonly<Record<string, string | undefined>>,
): RuntimeBinding {
  const config: Record<string, unknown> = {};
  const copy = (key: keyof DshBinding, envKey: string): void => {
    const value = env[envKey];
    if (value) config[key] = value;
  };
  copy("profile", "DSH_PROFILE");
  copy("dshBin", "GPS_DSH_BIN");
  copy("home", "DSH_HOME");
  copy("workspace", "DSH_WORKSPACE");
  copy("provider", "DSH_PROVIDER");
  copy("model", "DSH_MODEL");
  copy("endpoint", "GPS_MODEL_ENDPOINT");
  copy("apiKey", "GPS_MODEL_API_KEY");
  // The hosted model gateway: the service supplies a loopback URL and a
  // per-environment token; the company credential never enters this env.
  copy("endpoint", "GPS_MODEL_GATEWAY_URL");
  copy("apiKey", "GPS_MODEL_GATEWAY_TOKEN");
  copy("transcriptDir", "DSH_TRANSCRIPT_DIR");
  copy("defaultSession", "DSH_DEFAULT_SESSION");
  const maxTokens = env["DSH_MAX_TOKENS"];
  if (maxTokens && /^\d+$/.test(maxTokens)) config["maxTokens"] = Number(maxTokens);
  const mcpRaw = env["GPS_MCP_SECRET_CONFIG"];
  if (mcpRaw) {
    try {
      const parsed = JSON.parse(mcpRaw);
      if (Array.isArray(parsed)) config["mcpServers"] = parsed;
    } catch {
      // The service serializes this; a malformed value means no MCP tools.
    }
  }
  return { runtime: "dsh", config };
}

export const DSH_CAPABILITIES: RuntimeCapabilities = {
  /** The adapter publishes a catalog of commands it answers itself (docs/adr/0010). */
  commandCatalog: true,
  remoteSettleWatch: true,
  /** Committed log events, not tokens: replies are step-granular. */
  tokenStreaming: false,
  /** No approval surface in the sdk profile (docs/adr/0004). */
  approvals: false,
  hostedSandbox: true,
  /** The adapter spawns the child and sets its cwd. */
  perSessionCwd: true,
  subagents: true,
  /** Child-session record reads are implemented (docs/adr/0016 addendum). */
  subagentTranscript: true,
  /** The adapter injects deployment MCP servers into the child (docs/adr/0026). */
  mcp: true,
};
