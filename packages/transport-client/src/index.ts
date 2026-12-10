"use client";

export { abortRun, useTransport, type UseTransportOptions } from "./use-transport.js";
export {
  scopeBody,
  scopeQuery,
  scopedUrl,
  withScope,
  type ClientScope,
  type ScopeQueryParams,
} from "./scope.js";
export {
  fetchCommandCatalog,
  TransportApiProvider,
  useRuntimeCommands,
  useTransportApi,
} from "./catalog.js";
export { slashMenuEnabled, useRuntimeSlashMenu, type RuntimeSlashMenu } from "./slash-menu.js";
export {
  buildReasoningTrace,
  useMessageReasoningTrace,
  type ReasoningStep,
  type ReasoningTrace,
} from "./reasoning.js";
export {
  MarkdownText,
  type MarkdownComponents,
  type MarkdownTextProps,
} from "./markdown.js";
export {
  resolveFileReference,
  type FileRef,
  type FileReferenceContext,
} from "./file-reference.js";
export {
  resolveInlineFileReference,
  useWorkspaceFileLink,
  type WorkspaceFileLinkState,
} from "./workspace-file-link.js";
export {
  DEFAULT_WORKSPACE_API,
  WorkspaceApiProvider,
  refreshWorkspaceRoot,
  useWorkspaceApi,
  WorkspaceRequestError,
  isWorkspaceUnavailable,
  WORKSPACE_UNAVAILABLE_REASON,
  fetchWorkspaceEntries,
  fetchWorkspaceStat,
  workspaceFileUrl,
  uploadWorkspaceFile,
  deleteWorkspaceEntry,
  useWorkspaceBrowser,
  type WorkspaceBrowser,
  useWorkspaceRoot,
  type WorkspaceRoot,
  useWorkspaceAvailability,
  type WorkspaceAvailability,
  useWorkspaceFile,
  type WorkspaceFilePreview,
  WorkspaceOpenProvider,
  useWorkspaceOpen,
  type WorkspaceOpenHandler,
  workspaceParentPath,
} from "./workspace.js";
export type { DirListing, Entry, FileStat } from "./workspace.js";
export { useWorkspaceMentions, type WorkspaceMentions } from "./mentions.js";
export {
  DEFAULT_PROJECTS_API,
  RecordRequestError,
  fetchProjects,
  fetchProjectsOverview,
  createProject,
  renameProject,
  archiveProject,
  unarchiveProject,
  deleteProject,
  fetchProjectSessions,
  createSession,
  renameSession,
  archiveSession,
  unarchiveSession,
  deleteSession,
  fetchProjectRuns,
  fetchSessionRuns,
  type Project,
  type Run,
  type Session,
} from "./projects.js";
export {
  DEFAULT_INVITES_API,
  acceptInvite,
  acceptShareLink,
  addMember,
  createInvite,
  createShareLink,
  declineInvite,
  fetchInvites,
  fetchMembers,
  fetchShareLinks,
  removeMember,
  revokeShareLink,
  setMemberRole,
  type MemberRole,
  type PendingInvite,
  type ProjectMember,
  type ShareLink,
} from "./members.js";
export {
  DEFAULT_ADMIN_USERS_API,
  DEFAULT_AUTH_LOGOUT_API,
  DEFAULT_AUTH_ME_API,
  DEFAULT_AUTH_PASSWORD_API,
  changePassword,
  createAdminUser,
  fetchAdminUsers,
  fetchCurrentUser,
  logout,
  resetAdminUserPassword,
  setAdminUserDisabled,
  setAdminUserRole,
  type AdminRole,
  type AdminUser,
  type CurrentUser,
} from "./admin.js";
export {
  DEFAULT_WORKTREES_API,
  DEFAULT_WORKTREE_ID,
  fetchWorktrees,
  createWorktree,
  renameWorktree,
  archiveWorktree,
  unarchiveWorktree,
  deleteWorktree,
  type Worktree,
} from "./worktrees.js";
export {
  formatTokens,
  promptTokens,
  runTotal,
  summarizeSessionRuns,
  type SessionMetrics,
  type TokenUsage,
} from "./session-metrics.js";
export { useSessionMetrics, type UseSessionMetricsOptions } from "./use-session-metrics.js";
export {
  DEFAULT_SETTINGS_API,
  SettingsRequestError,
  fetchSettings,
  subagentWindowFromView,
  useSubagentsWindow,
  updateSettings,
} from "./settings.js";
export type {
  McpScope,
  McpServerDraft,
  McpServerSettings,
  McpServerView,
  McpSettings,
  RuntimeModelAdmin,
  RuntimeModelConfig,
  RuntimeModelDiscoveryRequest,
  RuntimeModelOption,
  RuntimeModelProvider,
  RuntimeModelSelection,
  RuntimeProviderDraft,
  RuntimeSettings,
  RuntimeSettingsView,
  RuntimeSettingsPatch,
} from "@gps/transport";
export {
  DEFAULT_MCP_API,
  McpRequestError,
  createMcpServer,
  deleteMcpServer,
  fetchMcpServers,
  probeMcpServer,
  updateMcpServer,
} from "./mcp.js";
export type {
  McpProbeInput,
  McpProbeResult,
  McpProbeTool,
  McpServerResponse,
  McpServersView,
} from "./mcp.js";
export {
  DEFAULT_SKILLS_API,
  SkillsRequestError,
  fetchSkills,
  installSkill,
  removeSkill,
  type SkillsApiOptions,
  type SkillsView,
} from "./skills.js";
export type {
  SkillInfo,
  SkillInstallInput,
  SkillInvocationPolicy,
  SkillScope,
} from "@gps/transport";
export {
  DEFAULT_TRANSPORT_API,
  fetchSubagents,
  useSubagents,
  fetchSubagentTranscript,
  useSubagentTranscript,
  type UseSubagentsOptions,
  type UseSubagentTranscriptOptions,
} from "./subagents.js";
export {
  CRON_DIR,
  DEFAULT_CRON_API,
  SCHEDULE_PRESETS,
  createCronTask,
  cronLogPath,
  cronTaskPath,
  deleteCronTask,
  describeSchedule,
  fetchCronTask,
  fetchCronTasks,
  isCronTaskPath,
  isValidSchedule,
  parseLogEntries,
  presetToExpression,
  runCronTask,
  saveCronTask,
  taskIdFromPath,
  useCronTasks,
  type CronInvalidFile,
  type CronLogEntry,
  type CronRunStatus,
  type CronTask,
  type CronTaskInput,
  type CronTaskSummary,
  type CronTasksState,
  type SchedulePreset,
  type UseCronTasksOptions,
} from "./cron.js";
export {
  DEFAULT_HPC_API,
  HpcRequestError,
  cancelHpcJob,
  fetchHpcBinding,
  fetchHpcEndpoints,
  fetchHpcJob,
  fetchHpcJobLogs,
  listHpcJobs,
  probeHpcEndpoint,
  refreshHpcJobs,
  saveHpcBinding,
  useHpcJobs,
  type HpcBindingView,
  type HpcProbeResult,
  type UseHpcJobsOptions,
} from "./hpc.js";
export type { ComputeJob, ComputeJobState } from "@gps/record";
export { isOpenComputeJobState } from "./hpc.js";
export type { HpcEndpointSettings, HpcSettings, HpcSettingsPatch } from "@gps/transport";
