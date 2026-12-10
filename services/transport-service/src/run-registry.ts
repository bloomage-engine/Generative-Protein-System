/**
 * The in-flight run registry: who is running what, right now.
 *
 * The transport route already needs this set — one in-flight run per Session
 * (409) and a per-user concurrency cap (429) — but a Set of opaque
 * `${tenant}:${sessionId}` keys cannot be acted on. The enterprise module needs
 * the opposite question answered: "stop everything this account is running",
 * for a removed Project member or a disabled account (docs/design/
 * multi-user-deployment.md §10.4). That cannot be answered by acquiring an
 * environment: acquisition BUILDS one (for dsh, a harness child), so looking
 * for a run would spawn the very child it is looking for. The registry
 * therefore keeps each live run's own already-built adapter and aborts through
 * it directly.
 *
 * Aborting ends the client flow (the kit's `abortSession` does), so the run
 * stream terminates and the route's `finally` releases both the cap slot and
 * this entry.
 */
import type { Id } from "@gps/record";
import type { RuntimeAdapter } from "@gps/transport";

declare module "fastify" {
  interface FastifyInstance {
    /** Every live conversation run, for revocation and the run caps. */
    runRegistry: RunRegistry;
  }
}

/** One live run, as the route started it. */
export interface ActiveRunEntry {
  /** The Project the run is filed under (an id, never a claim spelling). */
  projectId: Id;
  worktreeId: Id;
  /** The runtime session key, which IS the record Session id. */
  sessionId: string;
  /** The caller's tenant — the account id in hosted mode. */
  tenant: string;
  /** The adapter the run is actually streaming from. */
  adapter: RuntimeAdapter;
}

/** A revocation selector; omitted fields do not filter. */
export interface RunRevokeSelector {
  projectId?: Id;
  tenant?: string;
}

export interface RunRegistry {
  /** The `tenant:sessionId` keys — the same lock the cron scheduler shares. */
  readonly activeRuns: Set<string>;
  /** Register a run that is about to stream. */
  add(entry: ActiveRunEntry): void;
  /** Forget a settled run. */
  remove(runKey: string): void;
  /**
   * Whether this environment has a run in flight. The environment cache's LRU
   * consults it so an idle child can be dropped but a streaming one never is.
   */
  isBusy(tenant: string, projectId: Id, worktreeId: Id): boolean;
  /**
   * Abort every live run matching the selector and return how many were
   * aborted. Best-effort per run: a runtime that cannot cancel is disposed of
   * by the caller's environment release instead.
   */
  revoke(selector: RunRevokeSelector): number;
}

export function runKeyOf(tenant: string, sessionId: string): string {
  return `${tenant}:${sessionId}`;
}

export function createRunRegistry(): RunRegistry {
  const runs = new Map<string, ActiveRunEntry>();
  return {
    activeRuns: new Set<string>(),
    add(entry) {
      const key = runKeyOf(entry.tenant, entry.sessionId);
      runs.set(key, entry);
      this.activeRuns.add(key);
    },
    remove(runKey) {
      runs.delete(runKey);
      this.activeRuns.delete(runKey);
    },
    isBusy(tenant, projectId, worktreeId) {
      for (const run of runs.values()) {
        if (run.tenant !== tenant) continue;
        if (run.projectId !== projectId) continue;
        if (run.worktreeId === worktreeId) return true;
      }
      return false;
    },
    revoke(selector) {
      let aborted = 0;
      for (const [key, run] of runs) {
        if (selector.projectId !== undefined && run.projectId !== selector.projectId) continue;
        if (selector.tenant !== undefined && run.tenant !== selector.tenant) continue;
        try {
          // The Session, never the whole environment: an adapter is shared by
          // every Session of a worktree, so an environment-wide abort would
          // also cancel an unrelated conversation. The stream ends because the
          // kit's `abort` ends the accepted flow.
          if (typeof run.adapter.abortSession === "function") {
            run.adapter.abortSession(run.sessionId, "access revoked");
          } else {
            run.adapter.abort("access revoked");
          }
          aborted += 1;
        } catch (err) {
          console.error(`[transport-service] abort of run ${key} failed`, err);
        }
      }
      return aborted;
    },
  };
}
