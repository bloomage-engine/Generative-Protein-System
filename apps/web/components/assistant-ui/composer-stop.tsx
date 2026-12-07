"use client";

/**
 * The stop-button seam: a click must ALWAYS reach the service.
 *
 * assistant-ui's own `ThreadRuntime.cancelRun()` only aborts the run request its
 * `useRunManager` opened in THIS component (`runManager.cancel()` is a no-op
 * when `abortController` is null). The workbench, however, renders `running`
 * from the WIRE state (`converter` → `isRunning: status === "running"`), so a
 * thread can show a live stop button with no local stream behind it:
 *
 * - a page reload while a turn is still running server-side (the mount probe
 *   imports `running`),
 * - a remount after a scope switch,
 * - a stream that ended early (an aborted run sends no terminal frame) while a
 *   watch snapshot still says `running`.
 *
 * In those cases the old affordance (`ComposerPrimitive.Cancel` alone) did
 * nothing at all — the harness kept working and the icon stayed up. This seam
 * posts the run-control abort itself, and keeps calling the library cancel so a
 * local stream (when there is one) is torn down immediately.
 *
 * Same shape as `ComposerInsertProvider`: the scope lives in the app, the
 * composer element only consumes it, and a consumer outside a session gets
 * `null` (then it falls back to the library's cancel alone).
 */

import { createContext, useCallback, useContext, useMemo, type FC, type PropsWithChildren } from "react";
import { useAui } from "@assistant-ui/react";
import { abortRun } from "@gps/transport-client";

export interface ComposerStopScope {
  /** The transport api base (`/api/transport`). */
  api: string;
  projectId: string | null;
  worktreeId: string | null;
  threadId: string | null;
}

const ComposerStopContext = createContext<ComposerStopScope | null>(null);

export const ComposerStopProvider: FC<PropsWithChildren<{ scope: ComposerStopScope }>> = ({
  scope,
  children,
}) => {
  const value = useMemo(
    () => ({
      api: scope.api,
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      threadId: scope.threadId,
    }),
    [scope.api, scope.projectId, scope.worktreeId, scope.threadId],
  );
  return <ComposerStopContext.Provider value={value}>{children}</ComposerStopContext.Provider>;
};

/**
 * Stop the running turn. Always tells the service (the click's one reliable
 * signal); also cancels the local stream when this tab owns one. `abortRun`
 * dedupes the two paths, so a local cancel cannot post twice.
 */
export function useComposerStop(): () => void {
  const scope = useContext(ComposerStopContext);
  const aui = useAui();
  return useCallback(() => {
    try {
      // Local teardown (no-op when this tab holds no run request). When it DOES
      // hold one this also fires `onCancel`, which sets the wire status idle.
      aui.thread.cancelRun();
    } catch {
      // A thread without a cancel surface must not swallow the service abort.
    }
    if (scope === null) return;
    void abortRun(scope.api, {
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      threadId: scope.threadId,
    }).catch((err: unknown) => {
      console.warn("[composer-stop] abort request failed", err);
    });
  }, [aui, scope]);
}
