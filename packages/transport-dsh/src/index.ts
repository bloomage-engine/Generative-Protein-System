import { homedir } from "node:os";
import { join } from "node:path";
import type { RuntimeDefaultModel, RuntimePlugin } from "@gps/transport";
import { createDshRuntimeFactory } from "./adapter.js";
import { DSH_DEFAULT_PROFILE, dshLocalBinding } from "./binding.js";
import { readHarnessDefaultModel } from "./harness-model.js";

export { DshRuntimeAdapter, createDshRuntimeFactory } from "./adapter.js";
export type { DshRuntimeAdapterOptions } from "./adapter.js";
export {
  DSH_CAPABILITIES,
  DSH_DEFAULT_PROFILE,
  dshBinding,
  dshLocalBinding,
  parseDshBinding,
} from "./binding.js";
export type { DshBinding } from "./binding.js";
export { createDshTurnClient } from "./client.js";
export type { DshTurnClient, DshClientLaunchOptions } from "./client.js";
export { readHarnessDefaultModel, clearHarnessModelCache } from "./harness-model.js";
export type {
  HarnessDumpInput,
  HarnessModelOrigin,
  HarnessModelProbeOptions,
  HarnessModelProbeResult,
  HarnessModelSelection,
} from "./harness-model.js";
export type { SubagentDescriptorInfo, SubagentFinishedInfo } from "./subagents.js";
export { projectKey, readChildTranscript } from "./child-transcript.js";
export type { ChildTranscriptSource } from "./child-transcript.js";
export { applyRouteSettings } from "./route-settings.js";
export type { RouteSettingsInput } from "./route-settings.js";

/**
 * The runtime's own effective default, as a read-only Settings row. The
 * runtime package owns the launch surface, so only it knows where that default
 * lives (dsh: the settings-file layer, then the composed profile dump).
 */
async function defaultModel(
  env: Readonly<Record<string, string | undefined>>,
): Promise<RuntimeDefaultModel> {
  const config = dshLocalBinding(env).config;
  const home = typeof config.home === "string" ? config.home : join(homedir(), ".dsh");
  const profile =
    typeof config.profile === "string" ? config.profile : DSH_DEFAULT_PROFILE;
  const result = await readHarnessDefaultModel({ home, profile, env: { ...env } });
  if (result.selection !== undefined) {
    return {
      provider: result.selection.provider,
      model: result.selection.model,
      ...(result.diagnostics.length > 0 ? { diagnostics: result.diagnostics } : {}),
    };
  }
  return {
    diagnostics:
      result.diagnostics.length > 0
        ? result.diagnostics
        : ["dsh did not report a default model"],
  };
}

/**
 * The package's plugin export. The service dynamically imports runtime modules
 * (by specifier) and collects `runtimePlugins` — no static dependency on this
 * package, so adding/replacing a runtime never edits a core package.
 */
export const runtimePlugins: RuntimePlugin[] = [
  {
    runtime: "dsh",
    factory: createDshRuntimeFactory(),
    localBinding: dshLocalBinding,
    defaultModel,
  },
];
