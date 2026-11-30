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
  fetchSettings,
  updateSettings,
  type ModelProfilePatch,
  type RuntimeSettingsPatch,
  type RuntimeSettingsView,
} from "@gps/transport-client";
import { useStudioStore } from "@/store/studio-store";
import { desktopBridge } from "@/lib/desktop-bridge";
import { HpcTab } from "@/components/studio/hpc-tab";
import { McpTab } from "@/components/studio/mcp-tab";
import { SkillsTab } from "@/components/studio/skills-tab";

export const SETTINGS_API = process.env.NEXT_PUBLIC_SETTINGS_URL ?? DEFAULT_SETTINGS_API;

type Status = "idle" | "loading" | "saving" | "saved" | "error";

export function SettingsDialog() {
  const open = useStudioStore((s) => s.settingsOpen);
  const closeSettings = useStudioStore((s) => s.closeSettings);
  const projectId = useStudioStore((s) => s.projectId);
  const worktreeId = useStudioStore((s) => s.activeWorktreeId);
  const [view, setView] = React.useState<RuntimeSettingsView | null>(null);
  const [activeModelId, setActiveModelId] = React.useState<string | null>(null);
  const [draftProfiles, setDraftProfiles] = React.useState<ModelProfilePatch[]>([]);
  const [newProvider, setNewProvider] = React.useState("");
  const [newModel, setNewModel] = React.useState("");
  const [newEndpoint, setNewEndpoint] = React.useState("");
  const [newApiKey, setNewApiKey] = React.useState("");
  const [subagentsWindow, setSubagentsWindow] = React.useState("");
  const [subagentsWindowCleared, setSubagentsWindowCleared] = React.useState(false);
  const [threadVisibleCount, setThreadVisibleCount] = React.useState("");
  const [threadVisibleCountCleared, setThreadVisibleCountCleared] = React.useState(false);
  const [status, setStatus] = React.useState<Status>("idle");
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) return;
    let active = true;
    setStatus("loading");
    setError(null);
    fetchSettings(SETTINGS_API)
      .then((next) => {
        if (!active) return;
        setView(next);
        setActiveModelId(next.activeModelId ?? null);
        setDraftProfiles(
          (next.models ?? [])
            .filter((entry) => entry.source === "settings")
            .map((entry) => ({
              id: entry.id.replace(/^settings:/, ""),
              provider: entry.provider,
              model: entry.model,
              ...(entry.endpoint === undefined ? {} : { endpoint: entry.endpoint }),
            })),
        );
        setNewProvider("");
        setNewModel("");
        setNewEndpoint("");
        setNewApiKey("");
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
    const patch: RuntimeSettingsPatch = {
      modelProfiles: draftProfiles,
      activeModelId,
    };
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
      const next = await updateSettings(SETTINGS_API, patch);
      setView(next);
      setActiveModelId(next.activeModelId ?? null);
      setNewProvider("");
      setNewModel("");
      setNewEndpoint("");
      setNewApiKey("");
      setStatus("saved");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStatus("error");
    }
  };

  const canRestart = Boolean(desktopBridge()?.restartHost);

  const addProfile = (): void => {
    const provider = newProvider.trim();
    const model = newModel.trim();
    if (!provider || !model) return;
    const id = `model-${Date.now().toString(36)}`;
    const endpoint = newEndpoint.trim();
    setDraftProfiles((profiles) => [
      ...profiles,
      {
        id,
        provider,
        model,
        ...(endpoint === "" ? {} : { endpoint }),
        ...(newApiKey === "" ? {} : { apiKey: newApiKey }),
      },
    ]);
    setActiveModelId(`settings:${id}`);
    setNewProvider("");
    setNewModel("");
    setNewEndpoint("");
    setNewApiKey("");
  };
  const removeProfile = (id: string): void => {
    setDraftProfiles((profiles) => profiles.filter((profile) => profile.id !== id));
    if (activeModelId === `settings:${id}`) setActiveModelId(null);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) return;
        // Escape/backdrop/Close: drop any typed plaintext key so it cannot
        // linger in memory until the dialog is reopened.
        setNewApiKey("");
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
            <TabsTrigger value="hpc">HPC</TabsTrigger>
            <TabsTrigger value="mcp">MCP</TabsTrigger>
          </TabsList>
          <TabsContent value="model" className="min-h-0 space-y-6 overflow-y-auto pr-1">
            {status === "loading" ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                Loading…
              </p>
            ) : (
              <>
                {view && view.runtime !== "dsh" ? (
                  <p className="text-xs text-muted-foreground">
                    The active runtime is <span className="font-medium">{view.runtime}</span>; the
                    model route applies to dsh.
                  </p>
                ) : null}
                <section className="space-y-3">
                  <h3 className="text-sm font-semibold">Models</h3>
                  {view && (view.modelDiagnostics ?? []).length > 0 ? (
                    <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
                      <p className="font-medium">Runtime model diagnostics</p>
                      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                        {(view.modelDiagnostics ?? []).map((line) => (
                          <li key={line}>{line}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {view && (view.models ?? []).length > 0 ? (
                    <ul className="space-y-2">
                      {(view.models ?? []).map((entry) => (
                        <li key={entry.id} className="flex items-start gap-3 rounded-md border p-3">
                          <input
                            type="radio"
                            name="active-model"
                            className="mt-1"
                            checked={activeModelId === entry.id}
                            onChange={() => setActiveModelId(entry.id)}
                            aria-label={`Use ${entry.provider}/${entry.model}`}
                          />
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-2 text-sm">
                              <span className="font-medium">{entry.provider}</span>
                              <span className="text-muted-foreground">/</span>
                              <span>{entry.model}</span>
                              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">
                                {entry.source}
                              </span>
                            </div>
                            {entry.endpoint ? (
                              <p className="truncate text-xs text-muted-foreground">{entry.endpoint}</p>
                            ) : null}
                            <p className="text-xs text-muted-foreground">
                              {entry.source === "dsh"
                                ? "Configured in dsh"
                                : entry.apiKeyConfigured
                                  ? "API key configured"
                                  : "No API key"}
                            </p>
                          </div>
                          {entry.source === "settings" ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => removeProfile(entry.id.replace(/^settings:/, ""))}
                            >
                              Remove
                            </Button>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      No model configured. Add one below, or configure dsh / .env.
                    </p>
                  )}
                </section>
                <section className="space-y-3">
                  <h3 className="text-sm font-semibold">Add model</h3>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="grid gap-1 text-xs">
                      <span className="text-muted-foreground">Provider</span>
                      <Input
                        value={newProvider}
                        onChange={(e) => setNewProvider(e.target.value)}
                        placeholder="e.g. ollama-local"
                      />
                    </label>
                    <label className="grid gap-1 text-xs">
                      <span className="text-muted-foreground">Model</span>
                      <Input
                        value={newModel}
                        onChange={(e) => setNewModel(e.target.value)}
                        placeholder="e.g. qwen3.8:latest"
                      />
                    </label>
                    <label className="grid gap-1 text-xs">
                      <span className="text-muted-foreground">Endpoint · optional</span>
                      <Input
                        value={newEndpoint}
                        onChange={(e) => setNewEndpoint(e.target.value)}
                        placeholder="http://localhost:11434/v1"
                      />
                    </label>
                    <label className="grid gap-1 text-xs">
                      <span className="text-muted-foreground">API key · optional</span>
                      <Input
                        type="password"
                        autoComplete="off"
                        value={newApiKey}
                        onChange={(e) => setNewApiKey(e.target.value)}
                        placeholder="leave blank if not required"
                      />
                    </label>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      addProfile();
                      setStatus("idle");
                    }}
                    disabled={!newProvider.trim() || !newModel.trim()}
                  >
                    Add
                  </Button>
                </section>
                <div className="flex items-center gap-3">
                  <Button type="button" onClick={() => void save()} disabled={status === "saving"}>
                    {status === "saving" ? <Loader2 className="size-4 animate-spin" /> : null}
                    Save
                  </Button>
                  {canRestart ? (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void desktopBridge()?.restartHost?.()}
                    >
                      Restart service
                    </Button>
                  ) : null}
                  {status === "saved" ? (
                    <span className="text-xs text-muted-foreground">
                      Saved — the next turn uses the selected model.
                    </span>
                  ) : null}
                  {error ? <span className="text-xs text-destructive">{error}</span> : null}
                </div>
              </>
            )}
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
