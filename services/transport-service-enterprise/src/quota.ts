/**
 * Per-user storage quota (docs/design/multi-user-deployment.md §10.3).
 *
 * The existing `QuotaPolicy` seam is consulted when an upload starts; this
 * implementation answers "would these bytes push the user's ACCESSIBLE
 * workspace footprint over the limit?" and throws (the route answers 507).
 *
 * Why a directory walk: the agent writes files through its own bash tools, not
 * only through the upload route, so no counter maintained by the route can be
 * trusted. The truth is on disk. The walk is per user (not per Project) and
 * cached for a minute, and a passing check RESERVES the declared bytes, so a
 * burst of declared uploads cannot each pass against the same cached total; the
 * worst case is a fail-safe over-count for one cache lifetime.
 *
 * Shared Projects count toward every member's footprint (they really do occupy
 * disk for each of them to use). The limit therefore bounds one person's
 * accessible footprint, not the deployment's total.
 */
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Principal, QuotaPolicy } from "@gps/transport";
import type { IdentityStore } from "./identity.js";

/** The default per-user footprint (5 GiB). */
export const DEFAULT_USER_STORAGE_BYTES = 5 * 1024 * 1024 * 1024;

export interface WorkspaceQuotaOptions {
  identity: IdentityStore;
  /** The host-side parent of every Project directory (`PROJECT_ROOT`). */
  projectRoot: string;
  limitBytes: number;
  /** How long a measured footprint is trusted (default 60 s). */
  ttlMs?: number;
  /** Injectable clock (ms), for tests. */
  now?: () => number;
  /** Test seam: measure one directory. */
  measure?: (dir: string) => Promise<number>;
}

export function createWorkspaceQuota(options: WorkspaceQuotaOptions): QuotaPolicy {
  const cache = new Map<string, { at: number; bytes: number }>();
  const ttlMs = options.ttlMs ?? 60_000;
  const now = options.now ?? (() => Date.now());
  const measure = options.measure ?? directorySize;

  const footprint = async (principal: Principal): Promise<{ at: number; bytes: number }> => {
    const cached = cache.get(principal.tenant);
    if (cached && now() - cached.at < ttlMs) return cached;
    let bytes = 0;
    for (const projectId of await options.identity.listProjectIds(principal.id)) {
      // A Project whose directory does not exist yet (created but never used)
      // costs nothing; an unreadable one is treated the same way rather than
      // failing every upload.
      bytes += await measure(join(options.projectRoot, projectId)).catch(() => 0);
    }
    const entry = { at: now(), bytes };
    cache.set(principal.tenant, entry);
    return entry;
  };

  return {
    async check(principal, additionalBytes) {
      const entry = await footprint(principal);
      const requested = Math.max(0, Math.trunc(additionalBytes));
      if (entry.bytes + requested > options.limitBytes) {
        throw new Error(
          `storage quota exceeded: accessible workspaces use ${entry.bytes} of ${options.limitBytes} bytes` +
            (requested > 0 ? `; this upload adds ${requested}` : "") +
            ". Delete files or ask an administrator to raise the limit.",
        );
      }
      // Reserve the declared bytes (the write may use less; the next measurement
      // corrects it). Without this, N concurrent declared uploads would all pass.
      entry.bytes += requested;
      entry.at = now();
    },
  };
}

/**
 * The on-disk size of one directory tree. Symlinks are NOT followed: they can
 * point outside the Project (or loop), and the quota bounds real storage.
 */
export async function directorySize(root: string): Promise<number> {
  let total = 0;
  const stack: string[] = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
      } else if (entry.isFile()) {
        try {
          total += (await lstat(path)).size;
        } catch {
          // Deleted between readdir and stat: it costs nothing.
        }
      }
    }
  }
  return total;
}
