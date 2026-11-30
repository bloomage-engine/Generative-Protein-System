import type { RuntimePlugin } from "@gps/transport";
import { createDshRuntimeFactory } from "./adapter.js";
import { dshLocalBinding } from "./binding.js";
import { dshModelAdmin } from "./model-config.js";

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
export { dshModelAdmin } from "./model-config.js";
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
 * The package's plugin export. The service dynamically imports runtime modules
 * (by specifier) and collects `runtimePlugins` — no static dependency on this
 * package, so adding/replacing a runtime never edits a core package.
 */
export const runtimePlugins: RuntimePlugin[] = [
  {
    runtime: "dsh",
    factory: createDshRuntimeFactory(),
    localBinding: dshLocalBinding,
    models: dshModelAdmin,
  },
];
