"use client";

import { memo, useMemo, type FC } from "react";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import {
  TransportApiProvider,
  WorkspaceApiProvider,
  WorkspaceOpenProvider,
  refreshWorkspaceRoot,
  useTransport,
  useTransportApi,
  useWorkspaceApi,
} from "@gps/transport-client";
import { StudioShell } from "./studio/shell";
import { FrontendBridge } from "./assistant-ui/frontend-bridge";
import { ComposerInsertProvider } from "./assistant-ui/composer-insert";
import { ComposerStopProvider } from "./assistant-ui/composer-stop";
import { useStudioStore, activeStructurePath } from "@/store/studio-store";

/**
 * The service-only view context for one send: the structure file the user is
 * viewing (or `null`). Module-level and store-reading so `Session` (which must
 * never re-render) can pass it without a subscription.
 */
function sendView(): { activeStructure: string | null } {
  return { activeStructure: activeStructurePath(useStudioStore.getState()) };
}

/**
 * One Project's Session: the conversation over the assistant-transport runtime
 * inside the Studio 3-pane workbench (files / tab / panel state all in
 * `useStudioStore`). `projectId`/`worktreeId`/`sessionId` scope every request —
 * they come from the SPA store (home) or the route (deep-link).
 *
 * The scope may be EMPTY (a fresh install, or a Project with no Session yet):
 * the workbench chrome still renders and only the runtime is skipped, because
 * the left pane's Projects view is where the first Project/Session gets created
 * — a chrome-less "nothing is open" page would take away the one control that
 * can fix it.
 */
export const SessionView: FC<{
  projectId: string | null;
  worktreeId: string | null;
  sessionId: string | null;
}> = ({ projectId, worktreeId, sessionId }) => {
  const api = process.env.NEXT_PUBLIC_TRANSPORT_URL ?? "/api/transport";
  const workspaceApi = process.env.NEXT_PUBLIC_WORKSPACE_URL ?? "/api/workspace";

  return (
    <TransportApiProvider api={api} project={projectId} worktree={worktreeId}>
      <WorkspaceApiProvider api={workspaceApi} project={projectId} worktree={worktreeId}>
        {projectId && sessionId ? (
          <Session projectId={projectId} worktreeId={worktreeId} sessionId={sessionId} />
        ) : (
          <StudioShell projectId={projectId} />
        )}
      </WorkspaceApiProvider>
    </TransportApiProvider>
  );
};

/**
 * Owns the session runtime, and nothing else — deliberately state-free and
 * memoized. `useTransport` must not be called by a component that re-renders:
 * assistant-ui rebuilds its internal thread-list adapter on every invocation,
 * and a re-render reads as an adapter swap — it tears the active thread down,
 * wiping the transcript (and the mount-time probe does not re-run). The workbench
 * chrome (view/tab/panel toggles, file selects) lives in `useStudioStore` and a
 * child below, so re-rendering them never reaches the hook.
 */
const Session = memo(function Session({
  projectId,
  worktreeId,
  sessionId,
}: {
  projectId: string;
  worktreeId: string | null;
  sessionId: string;
}) {
  const { api } = useTransportApi();
  const workspace = useWorkspaceApi();
  const runtime = useTransport({
    api,
    scope: { projectId, worktreeId },
    threadId: sessionId,
    view: sendView,
    // The status bar's metrics come from the record; a finished run is the
    // signal to refetch. Read the store imperatively so this component — which
    // must never re-render — takes no store subscription.
    onFinish: () => {
      useStudioStore.getState().bumpRunsRevision();
      // The agent writes into this workspace, so the shared root listing (file
      // tree, availability chip, and the composer's `@` picker) is stale the
      // moment the turn ends — revalidate it without waiting for a reload.
      refreshWorkspaceRoot(workspace.api, { projectId, worktreeId });
    },
  });
  const openFile = useStudioStore((s) => s.openFile);
  // Stable identity: the composer's stop handler reads the scope through this
  // context, and a new object on every render would re-render every consumer.
  const stopScope = useMemo(
    () => ({ api, projectId, worktreeId, threadId: sessionId }),
    [api, projectId, worktreeId, sessionId],
  );

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <FrontendBridge />
      <ComposerStopProvider scope={stopScope}>
        <ComposerInsertProvider>
          <WorkspaceOpenProvider onOpen={(ref) => openFile(ref.workspacePath, ref.name)}>
            <StudioShell projectId={projectId} />
          </WorkspaceOpenProvider>
        </ComposerInsertProvider>
      </ComposerStopProvider>
    </AssistantRuntimeProvider>
  );
});
