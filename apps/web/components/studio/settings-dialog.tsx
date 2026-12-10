"use client";

import * as React from "react";
import { Loader2, Settings as SettingsIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  DEFAULT_SETTINGS_API,
  fetchCurrentUser,
  fetchSettings,
  updateSettings,
  type CurrentUser,
  type RuntimeSettingsPatch,
} from "@gps/transport-client";
import { useStudioStore } from "@/store/studio-store";
import { HpcTab } from "@/components/studio/hpc-tab";
import { McpTab } from "@/components/studio/mcp-tab";
import { ModelSettings } from "@/components/studio/model-settings";
import { SkillsTab } from "@/components/studio/skills-tab";
import { UsersTab } from "@/components/studio/users-tab";

export const SETTINGS_API = process.env.NEXT_PUBLIC_SETTINGS_URL ?? DEFAULT_SETTINGS_API;

type Status = "idle" | "loading" | "saving" | "saved" | "error";

export function SettingsDialog() {
  const open = useStudioStore((s) => s.settingsOpen);
  const closeSettings = useStudioStore((s) => s.closeSettings);
  const projectId = useStudioStore((s) => s.projectId);
  const worktreeId = useStudioStore((s) => s.activeWorktreeId);
  const [subagentsWindow, setSubagentsWindow] = React.useState("");
  const [subagentsWindowCleared, setSubagentsWindowCleared] = React.useState(false);
  const [threadVisibleCount, setThreadVisibleCount] = React.useState("");
  const [threadVisibleCountCleared, setThreadVisibleCountCleared] = React.useState(false);
  const [me, setMe] = React.useState<CurrentUser | null>(null);
  const [status, setStatus] = React.useState<Status>("idle");
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) return;
    let active = true;
    // Hosted deployments know the signed-in account; a single-user install
    // answers 404 and simply has no Users tab.
    fetchCurrentUser()
      .then((user) => {
        if (active) setMe(user);
      })
      .catch(() => {
        if (active) setMe(null);
      });
    return () => {
      active = false;
    };
  }, [open]);

  React.useEffect(() => {
    if (!open) return;
    let active = true;
    setStatus("loading");
    setError(null);
    fetchSettings(SETTINGS_API)
      .then((next) => {
        if (!active) return;
        const n = next.subagents?.visibleWindowHours;
        setSubagentsWindow(n === undefined ? "" : String(n));
        setSubagentsWindowCleared(false);
        const t = next.thread?.visibleMessageCount;
        setThreadVisibleCount(t === undefined ? "" : String(t));
        setThreadVisibleCountCleared(false);
        setStatus("idle");
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
        setStatus("error");
      });
    return () => {
      active = false;
    };
  }, [open]);

  const save = async (): Promise<void> => {
    setStatus("saving");
    setError(null);
    const patch: RuntimeSettingsPatch = {};
    // Blank + not an explicit reset = leave the stored subagents window untouched.
    if (!(subagentsWindow === "" && !subagentsWindowCleared)) {
      patch.subagents = {
        visibleWindowHours: subagentsWindow === "" ? null : Number(subagentsWindow),
      };
    }
    // Blank + not an explicit reset = leave the stored thread count untouched.
    if (!(threadVisibleCount === "" && !threadVisibleCountCleared)) {
      patch.thread = {
        visibleMessageCount: threadVisibleCount === "" ? null : Number(threadVisibleCount),
      };
    }
    try {
      await updateSettings(SETTINGS_API, patch);
      setStatus("saved");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStatus("error");
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) return;
        closeSettings();
      }}
    >
      <DialogContent className="flex max-h-[85vh] min-h-[20rem] flex-col sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <SettingsIcon className="size-4" />
            Settings
          </DialogTitle>
          <DialogDescription>
            Deployment configuration. A model change applies to the next turn automatically.
          </DialogDescription>
        </DialogHeader>
        <Tabs defaultValue="model" orientation="vertical" className="min-h-0 flex-1">
          <TabsList className="h-fit w-40 shrink-0">
            <TabsTrigger value="model">Model</TabsTrigger>
            <TabsTrigger value="plugins">Plugins</TabsTrigger>
            <TabsTrigger value="agent">Agent</TabsTrigger>
            <TabsTrigger value="subagents">Subagents</TabsTrigger>
            <TabsTrigger value="thread">Thread</TabsTrigger>
            <TabsTrigger value="skills">Skills</TabsTrigger>
            {me?.role === "admin" ? <TabsTrigger value="users">Users</TabsTrigger> : null}
            <TabsTrigger value="hpc">HPC</TabsTrigger>
            <TabsTrigger value="mcp">MCP</TabsTrigger>
          </TabsList>
          <TabsContent value="model" className="min-h-0 overflow-y-auto pr-1">
            <ModelSettings />
          </TabsContent>
          <TabsContent value="plugins" className="min-h-0 overflow-y-auto pr-1">
            <EmptySection title="Plugins" body="Plugin configuration is coming soon." />
          </TabsContent>
          <TabsContent value="agent" className="min-h-0 overflow-y-auto pr-1">
            <EmptySection title="Agent" body="Agent configuration is coming soon." />
          </TabsContent>
          <TabsContent value="subagents" className="min-h-0 space-y-6 overflow-y-auto pr-1">
            {status === "loading" ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                Loading…
              </p>
            ) : (
              <>
                <section className="space-y-3">
                  <h3 className="text-sm font-semibold">Subagents</h3>
                  <p className="text-xs text-muted-foreground">
                    How long a finished subagent stays in the default (non-history) view.
                  </p>
                  <label className="grid gap-1 text-xs">
                    <span className="text-muted-foreground">Window (hours, 1–720; default 24)</span>
                    <Input
                      type="number"
                      min={1}
                      max={720}
                      value={subagentsWindow}
                      placeholder="24"
                      onChange={(e) => {
                        setSubagentsWindow(e.target.value.trim());
                        setSubagentsWindowCleared(false);
                      }}
                    />
                  </label>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setSubagentsWindow("");
                      setSubagentsWindowCleared(true);
                    }}
                  >
                    Reset to default (24h)
                  </Button>
                </section>
                <div className="flex items-center gap-3">
                  <Button type="button" onClick={() => void save()} disabled={status === "saving"}>
                    {status === "saving" ? <Loader2 className="size-4 animate-spin" /> : null}
                    Save
                  </Button>
                  {status === "saved" ? (
                    <span className="text-xs text-muted-foreground">Saved.</span>
                  ) : null}
                  {error ? <span className="text-xs text-destructive">{error}</span> : null}
                </div>
              </>
            )}
          </TabsContent>
          <TabsContent value="thread" className="min-h-0 space-y-6 overflow-y-auto pr-1">
            {status === "loading" ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                Loading…
              </p>
            ) : (
              <>
                <section className="space-y-3">
                  <h3 className="text-sm font-semibold">Thread</h3>
                  <p className="text-xs text-muted-foreground">
                    Number of messages to show by default in the conversation view.
                  </p>
                  <label className="grid gap-1 text-xs">
                    <span className="text-muted-foreground">Visible messages (10–100; default 20)</span>
                    <Input
                      type="number"
                      min={10}
                      max={100}
                      value={threadVisibleCount}
                      placeholder="20"
                      onChange={(e) => {
                        setThreadVisibleCount(e.target.value.trim());
                        setThreadVisibleCountCleared(false);
                      }}
                    />
                  </label>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setThreadVisibleCount("");
                      setThreadVisibleCountCleared(true);
                    }}
                  >
                    Reset to default (20)
                  </Button>
                </section>
                <div className="flex items-center gap-3">
                  <Button type="button" onClick={() => void save()} disabled={status === "saving"}>
                    {status === "saving" ? <Loader2 className="size-4 animate-spin" /> : null}
                    Save
                  </Button>
                  {status === "saved" ? (
                    <span className="text-xs text-muted-foreground">Saved.</span>
                  ) : null}
                  {error ? <span className="text-xs text-destructive">{error}</span> : null}
                </div>
              </>
            )}
          </TabsContent>
          <TabsContent value="skills" className="min-h-0 overflow-y-auto pr-1">
            <SkillsTab projectId={projectId} />
          </TabsContent>
          {me?.role === "admin" ? (
            <TabsContent value="users" className="min-h-0 overflow-y-auto pr-1">
              <UsersTab selfId={me.id} />
            </TabsContent>
          ) : null}
          <TabsContent value="hpc" className="min-h-0 overflow-y-auto pr-1">
            <HpcTab projectId={projectId} />
          </TabsContent>
          <TabsContent value="mcp" className="min-h-0 overflow-y-auto pr-1">
            <McpTab open={open} projectId={projectId} worktreeId={worktreeId} />
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

function EmptySection({ title, body }: { title: string; body: string }) {
  return (
    <section className="space-y-1">
      <h3 className="text-sm font-semibold">{title}</h3>
      <p className="text-xs text-muted-foreground">{body}</p>
    </section>
  );
}
