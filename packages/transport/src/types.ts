import type { Id, Run, RunStatus, PersistedTranscript, Subagent } from "@gps/record";
import type { RuntimeBinding } from "./runtime.js";
import type { SkillInfo, SkillInstallInput } from "./skills.js";
import type { Workspace } from "./workspace.js";

/**
 * The normalized session state that a runtime adapter owns and that the
 * transport-service streams to the frontend. This is Generative Protein System's owned
 * state — NOT a runtime transcript — so the frontend converter stays
 * runtime-agnostic (see docs/adr/0002).
 */
export interface SessionState {
  sessionId: Id;
  projectId: Id;
  agentId: Id;
  status: "idle" | "running" | "error";
  messages: Message[];
}

/** A message within the normalized session state. */
export interface Message {
  id: Id;
  role: "user" | "assistant";
  parts: MessagePart[];
}

/**
 * A file handed to the agent alongside a user message.
 *
 * A `workspace` attachment is a REFERENCE to a file the agent can already open
 * (the agent's cwd is the workspace), so no bytes move. An `upload` attachment
 * is one that is not in the workspace yet; the file service writes it, after
 * which it travels as an ordinary `workspace` reference — one code path for
 * both (see docs/design/research-agent-framework.md §6).
 */
export interface AttachmentRef {
  kind: "workspace" | "upload";
  /** Workspace-relative path for `kind: "workspace"`. */
  path?: string;
  name: string;
  mime?: string;
  size?: number;
  /** Base64 payload for `kind: "upload"`. */
  data?: string;
  /**
   * For a workspace reference: whether the path names a directory. A directory
   * mention stays a reference (`@analysis/`) — never expanded into its files.
   */
  entryKind?: "file" | "dir";
}

export type MessagePart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool-call"; id: Id; name: string; args: string; result?: string; isError?: boolean }
  | { type: "artifact"; artifactId: Id; name: string; kind: string }
  /** A file the agent produced or referenced; `path` is workspace-relative. */
  | { type: "file"; path: string; name: string; mime?: string; size?: number; source: "workspace" | "upload" };

/**
 * A whole (not incremental) snapshot of a session's canonical transcript,
 * pushed to standing watchers (the transport-service's `subscribe` sink). This
 * is the client's owned wire shape — `messages` keyed by id — so a frontend
 * can adopt it verbatim via `importExternalState` without folding deltas.
 */
export interface WatchSnapshot {
  status: SessionState["status"];
  messages: Record<string, Message>;
}

/**
 * Incremental updates to a SessionState. A runtime adapter yields these; the
 * transport-service folds them into a state snapshot and streams it out.
 */
export type StateDelta =
  | { type: "session-status"; status: SessionState["status"] }
  | {
      type: "reconcile";
      status: SessionState["status"];
      /** The full authoritative transcript, in canonical order. */
      messages: Message[];
    }
  | { type: "add-message"; message: Message }
  | { type: "update-message"; messageId: Id; patch: Partial<Message> }
  | { type: "add-part"; messageId: Id; part: MessagePart }
  | { type: "append-text"; messageId: Id; text: string }
  | {
      /**
       * A streaming text fragment: append to (or, with `replace`, replace) the
       * message's trailing text part — mirrors the gateway's `chat` `delta`
       * events (`deltaText`), which carry one token chunk per event.
       */
      type: "stream-text";
      messageId: Id;
      text: string;
      replace?: boolean;
    }
  | {
      /**
       * A streaming reasoning fragment: append to (or, with `replace`,
       * replace) the message's trailing reasoning part. The reasoning twin of
       * `stream-text`, kept separate because `stream-text` only grows a `text`
       * part — a cumulative `set-part-text` stream would be O(n²) in the
       * reasoning length (docs/adr/0022).
       */
      type: "stream-reasoning";
      messageId: Id;
      text: string;
      replace?: boolean;
    }
  | {
      /**
       * Replace the text of the part at `partIndex` (only text or reasoning
       * parts carry a `text` field). Collapses high-frequency full-cumulative-
       * text events (e.g. gateway `thinking` streams, ~13 Hz) into one part
       * updated in place instead of a whole-parts-array rewrite per event.
       */
      type: "set-part-text";
      messageId: Id;
      partIndex: number;
      text: string;
    }
  | { type: "approval-required"; approvalId: Id; kind: string; summary: string };

/**
 * A command from the frontend, adapted from assistant-ui's transport commands
 * and kept decoupled so this package stays React-free.
 */
export type TransportCommand =
  | {
      type: "add-message";
      message: {
        id: Id;
        role: "user" | "assistant";
        content: string;
        /** Files attached to this message (see `AttachmentRef`). */
        attachments?: AttachmentRef[];
      };
    }
  | { type: "add-tool-result"; toolCallId: Id; result: string };

/**
 * A runtime command surfaced to the frontend slash menu. Descriptors are
 * produced by a runtime adapter from its own catalog (for openclaw, the
 * gateway's `commands.list`) and are runtime-agnostic in shape, so the
 * frontend can render a menu without knowing the runtime (see docs/adr/0003).
 */
export interface CommandDescriptor {
  /** Stable command id (e.g. "model"). */
  id: string;
  /** Short human-readable name shown in the menu. */
  label: string;
  /** One-line description of what the command does. */
  description: string;
  /** Optional icon key; the client resolves it against its own icon set. */
  icon?: string;
  /** Optional grouping key for categorizing menu entries. */
  category?: string;
  /**
   * The exact message text that invokes this command (e.g. "/status").
   * Commands are plain "/"-prefixed messages end-to-end; the adapter sends
   * this text to its runtime and never persists a Run for it.
   */
  invocationText: string;
}

/**
 * One delegated (subagent) run as a runtime reports it. Best-effort live
 * state, assembled by the adapter from runtime events — a runtime MAY keep a
 * durable ledger of it (dsh does, per-Session; the ADR 0016 addendum), but it
 * never enters the record: `Run` stays the record's atomic unit
 * (docs/adr/0002, docs/adr/0007).
 */
export interface SubagentRun {
  /** Runtime-assigned child identity (dsh: the child session id). */
  id: string;
  /** The Generative Protein System Session this run was delegated from. */
  parentId: Id;
  /** Best-effort display label (dsh: the child's descriptor label). */
  label?: string;
  /** Spawn mechanism / provider name (dsh: "spawn" | "fork"). */
  provider?: string;
  /** Reuses the record's Run status vocabulary. */
  status: RunStatus;
  /** Richer runtime stop reason when one exists (dsh: max-tokens, refusal, …). */
  stopReason?: string;
  /** ISO timestamps stamped by the adapter (the wire carries none). */
  startedAt: string;
  finishedAt?: string;
}

/**
 * One delegated session's readable record, as a runtime that keeps one serves
 * it (dsh: the harness's own durable child-session log). A `null` answer means
 * "the runtime has no record for this child" — the log is absent, unreadable,
 * or in a format this build does not read.
 */
export interface SubagentTranscript {
  /** The child session id — the same identity as `SubagentRun.id`. */
  id: Id;
  /** The Generative Protein System Session this run was delegated from. */
  parentId: Id;
  /** The child's descriptor label, when one exists. */
  label?: string;
  /** The provider name that established the child (dsh: "spawn" | "fork"). */
  provider?: string;
  /** The child's model routing, when the descriptor recorded it. */
  agentProvider?: string;
  agentModel?: string;
  /** The stored session's creation time, when the log carries one. */
  startedAt?: string;
  /** The last recorded turn-end time, when the log ends one. */
  finishedAt?: string;
  /** The child's terminal outcome, when the recorded log ends one. */
  status?: RunStatus;
  /** The child's stop reason when the ledger recorded one (max-tokens, refusal, …). */
  stopReason?: string;
  /** The child's conversation in the canonical `Message`/`MessagePart` vocabulary. */
  messages: Message[];
}

/**
 * The runtime-agnostic boundary. A concrete runtime (openclaw, codex, …)
 * implements this interface; the transport-service drives it, and the frontend
 * only ever speaks the assistant-ui transport protocol.
 */
export interface RuntimeAdapter {
  /** Human-readable runtime identifier, e.g. "openclaw". */
  runtime: string;
  /** Lifecycle: called once when the adapter is registered. */
  init(opts: RuntimeInitOptions): Promise<void>;
  /**
   * Drive the runtime for a batch of commands, yielding state deltas that
   * advance the supplied session state.
   */
  run(session: SessionState, commands: TransportCommand[]): AsyncIterable<StateDelta>;
  /**
   * Abort EVERY in-flight run in this environment. This is the whole-adapter
   * form; callers with a target session should prefer {@link abortSession}.
   */
  abort(reason?: string): void;
  /**
   * Abort ONE session's in-flight run, leaving every other session alone — the
   * workbench's stop button is per conversation, and a scheduled run shares the
   * same Worktree adapter. OPTIONAL: the service falls back to `abort` only
   * when a runtime has no per-session control.
   */
  abortSession?(sessionKey: string, reason?: string): void;
  /**
   * Release runtime resources when this environment is evicted (e.g. a live
   * model switch). OPTIONAL: the service calls it through the environment
   * provider before dropping the cached adapter.
   */
  dispose?(): Promise<void> | void;
  /**
   * Resolve a pending approval. OPTIONAL: gate on `capabilities.approvals`
   * (see `RuntimeCapabilities`) rather than forcing every non-approving runtime
   * to write a no-op.
   */
  approve?(approvalId: string, decision: "approve" | "reject"): void;
  /**
   * Command catalog for the frontend slash menu, adapted from the runtime's
   * own command list (for openclaw, the gateway's `commands.list`) into
   * runtime-agnostic `CommandDescriptor`s. Executing a command is NOT a
   * `Run`: adapters treat "/"-prefixed user text as a runtime command and
   * never persist a Run for it (see docs/adr/0003).
   * Optional — adapters without a command surface omit it.
   */
  listCommands?(): Promise<CommandDescriptor[]>;
  /**
   * Subagent runs delegated from one canonical session key. OPTIONAL: gate on
   * `capabilities.subagents` rather than forcing a no-op on every runtime.
   * The list is best-effort live state, not a persisted record — a runtime MAY
   * remember it durably (dsh does; never a record).
   */
  subagents?(sessionKey: string): Promise<SubagentRun[]>;
  /**
   * One delegated session's readable record. OPTIONAL: gate on
   * `capabilities.subagentTranscript`. Resolves to `null` — never throws —
   * when the runtime has no record for this child (absent, unreadable, or an
   * unrecognized format).
   */
  subagentTranscript?(sessionKey: string, childId: string): Promise<SubagentTranscript | null>;
  /**
   * The skills the runtime discovers for this Project and globally, as
   * best-effort live state. OPTIONAL: a runtime without a skill system omits it
   * and the caller treats the whole skill surface as unavailable
   * (docs/adr/0020, the same optional-surface pattern as `subagents?`). A
   * discovery read must NOT start or wake a backing process.
   */
  skills?(): Promise<SkillInfo[]>;
  /**
   * Install (or, with `overwrite`, replace) one Project skill. OPTIONAL; pairs
   * with `skills?`. Implementations throw `SkillNameInvalidError`,
   * `SkillExistsError`, or the workspace seam's `WorkspaceUnavailableError`.
   */
  installSkill?(input: SkillInstallInput): Promise<SkillInfo>;
  /**
   * Remove one Project skill. OPTIONAL; pairs with `skills?`. Throws
   * `SkillNameInvalidError` or `SkillNotFoundError`.
   */
  removeSkill?(name: string): Promise<void>;
  /**
   * The canonical session key a client `threadId` targets. Runtimes whose
   * session namespace differs from raw client thread ids implement this and
   * keep that knowledge out of the runtime-agnostic transport-service:
   * assistant-ui mints a per-page local `__LOCALID_*` id that must NOT become
   * the canonical session, and gateway-style runtimes namespace their sessions
   * (openclaw: `agent:…`). `null` means the client claimed no session (the
   * mount probe). Default when omitted: the threadId itself when non-empty,
   * else `"default"`.
   * Optional — plain runtimes that accept any client-chosen id verbatim
   * omit it.
   */
  resolveSessionKey?(threadId: string | null): string;
  /**
   * Standing watch: keep pushing the session's canonical `WatchSnapshot`
   * whenever its transcript settles (e.g. a reply that arrived from another
   * channel — the openclaw TUI/UI — with no client-driven run in flight from
   * us). Called once immediately on attach (baseline) and again on each
   * coalesced settle. Return an unsubscribe to detach the sink.
   * Optional — adapters that can't observe remote activity omit it.
   */
  subscribe?(
    sessionId: string,
    sink: (snapshot: WatchSnapshot) => void,
  ): () => void;
}

/**
 * The record-owned Project an adapter serves, when it serves one — a read-only
 * view an adapter may render into its Project Workspace files (docs/adr/0012).
 * It is a convenience copy, never a replacement for the record as the authority.
 */
export interface ProjectContext {
  id: string;
  name: string;
  createdAt: string;
}

/**
 * The record-owned Worktree an adapter serves (docs/adr/0025) — a read-only
 * view an adapter may render into its tools/system prompt. `root` is the
 * worktree's directory as the AGENT sees it.
 */
export interface WorktreeContext {
  id: string;
  name: string;
  branch: string;
  root: string;
}

export interface RuntimeInitOptions {
  /**
   * Opaque connection material for THIS adapter, produced by a sandbox provider
   * (see `RuntimeBinding`). The shared seam never names a launch surface; the
   * adapter validates `binding.config` against its own type.
   */
  binding: RuntimeBinding;
  recordStore: RecordStoreLike;
  /**
   * The Project this adapter serves, when the deployment has one. A dsh child
   * renders it into the Project Workspace's Project Brief (docs/adr/0012).
   */
  project?: ProjectContext;
  /**
   * The Worktree this adapter serves, when the deployment has one. A dsh child
   * names it in the worktree plugin's system prompt (docs/adr/0025).
   */
  worktree?: WorktreeContext;
  /**
   * The Project's `main` worktree root as the AGENT sees it, when the
   * deployment has one. Used by surfaces that are Project- (not worktree-)
   * scoped: scheduled tasks are MAIN-only (docs/adr/0025), so the dsh child
   * points its cron plugin at this root and a task authored from any worktree
   * lands where the SERVICE reads it, instead of under the linked checkout.
   */
  projectRoot?: string;
  /**
   * Optional deployment env slice, generic to every runtime. A FALLBACK only —
   * a runtime's launch surface belongs in its binding, not here.
   */
  env?: Record<string, string | undefined>;
  /** The session's workspace, for attachment refs and file-part mapping. */
  workspace?: Workspace;
}

/** Narrow view of the record store an adapter uses to persist Runs. */
export interface RecordStoreLike {
  addRun(run: Run): Promise<void>;
  /** The runtime's canonical transcript (durable, keyed by stable Session id). dsh only. */
  saveSessionTranscript?(sessionId: Id, doc: PersistedTranscript): Promise<void>;
  /** The runtime's canonical transcript (durable, keyed by stable Session id). dsh only. */
  loadSessionTranscript?(sessionId: Id): Promise<PersistedTranscript | null>;
  /** A durable, stably-identified subagent (docs/adr/0019). dsh only. */
  upsertSubagent?(subagent: Subagent): Promise<void>;
  /** A durable, stably-identified subagent (docs/adr/0019). dsh only. */
  loadSubagent?(id: Id): Promise<Subagent | null>;
  /** A durable, stably-identified subagent (docs/adr/0019). dsh only. */
  listSubagents?(parentSessionId: Id): Promise<Subagent[]>;
}
