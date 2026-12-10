"use client";

/**
 * Settings → Model: a UI over the runtime's OWN model configuration.
 *
 * There is no project-side model list here. dsh owns the providers, the
 * credential store, and `agent-default-model`; this panel reads that state,
 * lets the user add/edit a provider, and selects one model as the default.
 * Adding a provider is collapsed behind "+ Add model provider" so the normal
 * view is just "configured providers + their models".
 */
import * as React from "react";
import { ChevronDown, ChevronRight, Loader2, Plus, RefreshCw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  DEFAULT_MODELS_API,
  disableByoProvider,
  discoverModels,
  fetchByoProviders,
  fetchModelConfig,
  removeModelProvider,
  saveByoProvider,
  saveModelProvider,
  selectModel,
} from "@/lib/models-api";
import type {
  RuntimeModelConfig,
  RuntimeModelOption,
  RuntimeModelProvider,
  RuntimeProviderDraft,
} from "@gps/transport";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseModels(value: string): string[] {
  return value
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

interface ProviderFormProps {
  api: string;
  mode: "add" | "edit";
  provider?: RuntimeModelProvider;
  providers: RuntimeModelProvider[];
  protocols: string[];
  onSaved: (config: RuntimeModelConfig, provider: string) => void;
  onCancel: () => void;
}

function ProviderForm(props: ProviderFormProps): React.ReactNode {
  const { api, mode, provider, providers, protocols, onSaved, onCancel } = props;
  const [choice, setChoice] = React.useState(mode === "edit" ? (provider?.id ?? "") : "");
  const [customId, setCustomId] = React.useState(mode === "edit" ? (provider?.id ?? "") : "");
  const [displayName, setDisplayName] = React.useState(
    mode === "edit" && provider?.kind === "custom" ? provider.name : "",
  );
  const [apiKey, setApiKey] = React.useState("");
  const [clearKey, setClearKey] = React.useState(false);
  const [baseURL, setBaseURL] = React.useState(provider?.baseURL ?? "");
  const [protocol, setProtocol] = React.useState(provider?.api ?? "openai-completions");
  const [modelsText, setModelsText] = React.useState(
    mode === "edit" && provider?.kind === "custom"
      ? provider.models.map((model) => model.id).join("\n")
      : "",
  );
  const [busy, setBusy] = React.useState(false);
  const [discovering, setDiscovering] = React.useState(false);
  const [preview, setPreview] = React.useState<RuntimeModelOption[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const custom = mode === "edit" ? provider?.kind === "custom" : choice === "custom";
  const previewNeeded = mode === "add" && !custom && choice !== "";
  const catalogModels = custom
    ? []
    : mode === "edit"
      ? (provider?.models ?? [])
      : (preview ?? []);
  const initialBaseURL = provider?.baseURL ?? "";

  // An unconfigured catalog provider ships no model list in the initial
  // payload; fetch it when the add form selects that provider.
  React.useEffect(() => {
    if (!previewNeeded) {
      setPreview(null);
      return;
    }
    let active = true;
    setPreview(null);
    void discoverModels(api, { provider: choice })
      .then((models) => {
        if (active) setPreview(models);
      })
      .catch((err: unknown) => {
        if (active) {
          setPreview([]);
          setError(errorMessage(err));
        }
      });
    return () => {
      active = false;
    };
  }, [api, choice, previewNeeded]);

  const submit = async (): Promise<void> => {
    const providerId = mode === "edit" ? (provider?.id ?? "") : choice === "custom" ? customId.trim() : choice;
    if (providerId === "") {
      setError("Choose a provider first.");
      return;
    }
    const draft: RuntimeProviderDraft = { provider: providerId };
    if (apiKey.trim() !== "") draft.apiKey = apiKey.trim();
    else if (clearKey) draft.apiKey = null;
    if (baseURL.trim() !== "") draft.baseURL = baseURL.trim();
    else if (mode === "edit" && initialBaseURL !== "") draft.baseURL = null;
    if (custom) {
      if (baseURL.trim() === "") {
        setError("A custom provider needs a base URL.");
        return;
      }
      const models = parseModels(modelsText);
      if (models.length === 0) {
        setError("Add at least one model id.");
        return;
      }
      draft.displayName = displayName.trim() === "" ? providerId : displayName.trim();
      draft.api = protocol.trim() === "" ? "openai-completions" : protocol.trim();
      draft.models = models;
    }
    setBusy(true);
    setError(null);
    try {
      onSaved(await saveModelProvider(api, draft), providerId);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const discover = async (): Promise<void> => {
    if (baseURL.trim() === "") {
      setError("Enter the base URL before fetching models.");
      return;
    }
    setDiscovering(true);
    setError(null);
    try {
      const found = await discoverModels(api, {
        ...(mode === "edit" && provider !== undefined ? { provider: provider.id } : {}),
        baseURL: baseURL.trim(),
        ...(protocol.trim() === "" ? {} : { api: protocol.trim() }),
        ...(apiKey.trim() === "" ? {} : { apiKey: apiKey.trim() }),
      });
      if (found.length === 0) {
        setError("The endpoint reported no models.");
        return;
      }
      setModelsText(found.map((model) => model.id).join("\n"));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setDiscovering(false);
    }
  };

  const choices = providers.filter((entry) => !entry.configured);
  return (
    <div className="space-y-3 rounded-md border border-dashed p-3">
      <div className="grid gap-3 sm:grid-cols-2">
        {mode === "add" ? (
          <label className="grid gap-1 text-xs">
            <span className="text-muted-foreground">Provider</span>
            <select
              aria-label="Provider"
              className="h-9 rounded-md border bg-background px-2 text-sm"
              value={choice}
              onChange={(event) => {
                setChoice(event.target.value);
                setError(null);
              }}
            >
              <option value="">Select a provider…</option>
              {choices.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
              <option value="custom">Custom provider…</option>
            </select>
          </label>
        ) : (
          <div className="grid gap-1 text-xs">
            <span className="text-muted-foreground">Provider</span>
            <p className="text-sm">{provider?.name ?? provider?.id}</p>
          </div>
        )}
        {custom ? (
          <>
            {mode === "add" ? (
              <label className="grid gap-1 text-xs">
                <span className="text-muted-foreground">Provider ID</span>
                <Input
                  aria-label="Provider ID"
                  value={customId}
                  onChange={(event) => setCustomId(event.target.value)}
                  placeholder="e.g. lab-gateway"
                />
              </label>
            ) : null}
            <label className="grid gap-1 text-xs">
              <span className="text-muted-foreground">Display name · optional</span>
              <Input
                aria-label="Display name"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                placeholder="e.g. Lab Gateway"
              />
            </label>
          </>
        ) : null}
        <label className="grid gap-1 text-xs">
          <span className="text-muted-foreground">API key · write-only</span>
          <Input
            aria-label="API key"
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(event) => {
              setApiKey(event.target.value);
              setClearKey(false);
            }}
            placeholder={mode === "edit" ? "Leave blank to keep the stored key" : "Leave blank for no auth"}
          />
        </label>
        <label className="grid gap-1 text-xs">
          <span className="text-muted-foreground">
            Base URL {custom ? "· required" : "· optional"}
          </span>
          <Input
            aria-label="Base URL"
            value={baseURL}
            onChange={(event) => setBaseURL(event.target.value)}
            placeholder={custom ? "https://gateway.example/v1" : "Use the provider's default endpoint"}
          />
        </label>
        {custom ? (
          <label className="grid gap-1 text-xs">
            <span className="text-muted-foreground">Protocol</span>
            <select
              aria-label="Protocol"
              className="h-9 rounded-md border bg-background px-2 text-sm"
              value={protocol}
              onChange={(event) => setProtocol(event.target.value)}
            >
              {protocols.map((entry) => (
                <option key={entry} value={entry}>
                  {entry}
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </div>

      {custom ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">Models · one id per line</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void discover()}
              disabled={discovering || busy}
            >
              {discovering ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
              Fetch models
            </Button>
          </div>
          <Textarea
            aria-label="Models"
            value={modelsText}
            onChange={(event) => setModelsText(event.target.value)}
            placeholder={"qwen3.8:latest\nqwen3.8:14b"}
            rows={3}
          />
        </div>
      ) : (
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">
            Models · from the provider catalog ({catalogModels.length})
          </p>
          <p className="max-h-24 overflow-y-auto text-xs text-muted-foreground">
            {previewNeeded && preview === null
              ? "Loading the provider catalog…"
              : catalogModels.map((model) => model.id).join(", ") ||
                "This provider reports no models."}
          </p>
        </div>
      )}

      {mode === "edit" && provider?.auth === "key" ? (
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={clearKey}
            onChange={(event) => {
              setClearKey(event.target.checked);
              if (event.target.checked) setApiKey("");
            }}
          />
          Remove the stored key
        </label>
      ) : null}

      {error !== null ? <p className="text-xs text-destructive">{error}</p> : null}
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" onClick={() => void submit()} disabled={busy}>
          {busy ? <Loader2 className="size-3.5 animate-spin" /> : null}
          {mode === "add" ? "Add provider" : "Save provider"}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

interface ModelSettingsProps {
  api?: string;
}

export function ModelSettings({ api = DEFAULT_MODELS_API }: ModelSettingsProps): React.ReactNode {
  const [config, setConfig] = React.useState<RuntimeModelConfig | null>(null);
  const [status, setStatus] = React.useState<"loading" | "idle" | "busy" | "error">("loading");
  const [error, setError] = React.useState<string | null>(null);
  const [expanded, setExpanded] = React.useState<string | null>(null);
  const [form, setForm] = React.useState<{ mode: "add" | "edit"; provider?: RuntimeModelProvider } | null>(null);
  const [pendingRemove, setPendingRemove] = React.useState<string | null>(null);
  const [byo, setByo] = React.useState<string[]>([]);
  const [byoAvailable, setByoAvailable] = React.useState<boolean | null>(null);
  const [byoProvider, setByoProvider] = React.useState("");
  const [byoKey, setByoKey] = React.useState("");
  const [byoBusy, setByoBusy] = React.useState(false);
  const [byoError, setByoError] = React.useState<string | null>(null);
  const [byoNotice, setByoNotice] = React.useState<string | null>(null);

  const load = React.useCallback(async (): Promise<void> => {
    setStatus("loading");
    setError(null);
    try {
      const next = await fetchModelConfig(api);
      setConfig(next);
      setExpanded(
        (current) =>
          current ??
          next.active?.provider ??
          next.providers.find((provider) => provider.configured)?.id ??
          null,
      );
      setStatus("idle");
    } catch (err) {
      setError(errorMessage(err));
      setStatus("error");
    }
  }, [api]);

  React.useEffect(() => {
    void load();
  }, [load]);

  React.useEffect(() => {
    let active = true;
    fetchByoProviders(api)
      .then((providers) => {
        if (!active) return;
        setByo(providers);
        setByoAvailable(true);
      })
      .catch(() => {
        // A single-user install has no BYO route: hide the section.
        if (active) setByoAvailable(false);
      });
    return () => {
      active = false;
    };
  }, [api]);

  const saveByo = async (): Promise<void> => {
    if (!byoProvider || !byoKey.trim()) return;
    setByoBusy(true);
    setByoError(null);
    setByoNotice(null);
    try {
      await saveByoProvider(api, byoProvider, byoKey.trim());
      setByo(await fetchByoProviders(api));
      setByoKey("");
      setByoNotice("已启用自带密钥：该供应商的调用不再占用公司积分。");
    } catch (err) {
      setByoError(errorMessage(err));
    } finally {
      setByoBusy(false);
    }
  };

  const disableByo = async (provider: string): Promise<void> => {
    setByoBusy(true);
    setByoError(null);
    setByoNotice(null);
    try {
      await disableByoProvider(api, provider);
      setByo(await fetchByoProviders(api));
      setByoNotice("已切回公司积分池。");
    } catch (err) {
      setByoError(errorMessage(err));
    } finally {
      setByoBusy(false);
    }
  };

  const apply = async (fn: () => Promise<RuntimeModelConfig>, nextExpanded?: string): Promise<void> => {
    setStatus("busy");
    setError(null);
    try {
      const next = await fn();
      setConfig(next);
      if (nextExpanded !== undefined) setExpanded(nextExpanded);
      setStatus("idle");
    } catch (err) {
      setError(errorMessage(err));
      setStatus("error");
    }
  };

  const select = async (provider: RuntimeModelProvider, model: string): Promise<void> => {
    await apply(() => selectModel(api, { provider: provider.id, model }), provider.id);
  };

  const remove = async (provider: RuntimeModelProvider): Promise<void> => {
    if (pendingRemove !== provider.id) {
      setPendingRemove(provider.id);
      return;
    }
    setPendingRemove(null);
    await apply(() => removeModelProvider(api, provider.id));
  };

  const providers = (config?.providers ?? []).filter(
    (provider) => provider.configured || config?.active?.provider === provider.id,
  );
  const activeName =
    config?.active === undefined
      ? undefined
      : (config.providers.find((provider) => provider.id === config.active!.provider)?.name ??
        config.active.provider);
  const configuredProviders = (config?.providers ?? []).filter((provider) => provider.configured);
  const providerName = (id: string): string =>
    config?.providers.find((provider) => provider.id === id)?.name ?? id;

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 className="text-sm font-semibold">Models</h3>
          <p className="text-xs text-muted-foreground">
            {config?.active === undefined
              ? "No default model selected."
              : `Default: ${activeName} / ${config.active.model}`}
          </p>
          <p className="text-xs text-muted-foreground">
            This writes the runtime&apos;s own model configuration (dsh&apos;s providers, credentials, and
            default). It applies to the next turn.
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void load()}
          disabled={status === "loading" || status === "busy"}
        >
          {status === "loading" ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <RefreshCw className="size-3.5" />
          )}
          Refresh
        </Button>
      </div>

      {byoAvailable ? (
        <section className="space-y-2 rounded-md border p-3">
          <h4 className="text-sm font-semibold">自带密钥（BYO）</h4>
          <p className="text-xs text-muted-foreground">
            用你自己的密钥调用已批准、且管理员已配置的供应商；不占公司积分，密钥只保存在你自己的运行目录里。
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <select
              className="border-input bg-background h-8 rounded-md border px-2 text-xs"
              value={byoProvider}
              onChange={(event) => setByoProvider(event.target.value)}
              disabled={byoBusy}
            >
              <option value="">选择已配置的供应商</option>
              {configuredProviders.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.name}
                </option>
              ))}
            </select>
            <Input
              type="password"
              autoComplete="off"
              placeholder="你的 API Key"
              value={byoKey}
              onChange={(event) => setByoKey(event.target.value)}
              className="h-8 max-w-64 text-xs"
              disabled={byoBusy}
            />
            <Button
              type="button"
              size="sm"
              className="h-8"
              disabled={byoBusy || !byoProvider || !byoKey.trim()}
              onClick={() => void saveByo()}
            >
              保存并使用
            </Button>
          </div>
          {byo.length > 0 ? (
            <ul className="text-muted-foreground space-y-1 text-xs">
              {byo.map((provider) => (
                <li key={provider} className="flex items-center justify-between gap-2">
                  <span>{providerName(provider)} · 使用我的密钥</span>
                  <button
                    type="button"
                    className="text-destructive underline-offset-2 hover:underline"
                    disabled={byoBusy}
                    onClick={() => void disableByo(provider)}
                  >
                    切回公司池
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {byoNotice ? <p className="text-primary text-xs">{byoNotice}</p> : null}
          {byoError ? <p className="text-destructive text-xs">{byoError}</p> : null}
        </section>
      ) : null}

      {config !== null && config.diagnostics.length > 0 ? (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
          <p className="font-medium">Runtime model diagnostics</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
            {config.diagnostics.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {status === "loading" && config === null ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Loading…
        </p>
      ) : null}

      {providers.length === 0 && status !== "loading" ? (
        <p className="text-sm text-muted-foreground">
          No model provider is configured yet. Add one below.
        </p>
      ) : null}

      <ul className="space-y-2">
        {providers.map((provider) => {
          const open = expanded === provider.id;
          const active = config?.active?.provider === provider.id;
          const models = [...provider.models];
          if (active && config?.active !== undefined && !models.some((model) => model.id === config.active!.model)) {
            models.push({ id: config.active.model, name: config.active.model });
          }
          return (
            <li key={provider.id} className="rounded-md border">
              <div className="flex items-start gap-2 p-3">
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-start gap-2 text-left"
                  onClick={() => setExpanded(open ? null : provider.id)}
                  aria-expanded={open}
                >
                  {open ? (
                    <ChevronDown className="mt-0.5 size-4 shrink-0" />
                  ) : (
                    <ChevronRight className="mt-0.5 size-4 shrink-0" />
                  )}
                  <span className="min-w-0 flex-1 space-y-1">
                    <span className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-medium">{provider.name}</span>
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">
                        {provider.kind}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {provider.models.length} models
                      </span>
                    </span>
                    {provider.baseURL ? (
                      <span className="block truncate text-xs text-muted-foreground">{provider.baseURL}</span>
                    ) : null}
                    <span className="block text-xs text-muted-foreground">
                      {provider.auth === "native"
                        ? "Provider-native auth"
                        : provider.apiKeyConfigured
                          ? "API key configured"
                          : "No API key"}
                    </span>
                  </span>
                </button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setExpanded(provider.id);
                    setForm({ mode: "edit", provider });
                  }}
                  disabled={status === "busy"}
                >
                  Edit
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void remove(provider)}
                  disabled={status === "busy" || active}
                  title={active ? "Select another model before removing this provider" : undefined}
                >
                  {pendingRemove === provider.id ? "Confirm" : <Trash2 className="size-3.5" />}
                </Button>
              </div>
              {open ? (
                <div className="border-t px-3 py-2">
                  {models.length === 0 ? (
                    <p className="text-xs text-muted-foreground">This provider reports no models.</p>
                  ) : (
                    <ul className="space-y-1">
                      {models.map((model) => (
                        <li key={model.id}>
                          <label className="flex items-center gap-2 rounded px-1 py-1 text-sm hover:bg-muted/50">
                            <input
                              type="radio"
                              name="active-model"
                              checked={active && config?.active?.model === model.id}
                              onChange={() => void select(provider, model.id)}
                              disabled={status === "busy"}
                              aria-label={`Use ${provider.name} / ${model.id}`}
                            />
                            <span>{model.name}</span>
                            <span className="text-xs text-muted-foreground">{model.id}</span>
                          </label>
                        </li>
                      ))}
                    </ul>
                  )}
                  {form?.mode === "edit" && form.provider?.id === provider.id ? (
                    <div className="mt-3">
                      <ProviderForm
                        api={api}
                        mode="edit"
                        provider={provider}
                        providers={config?.providers ?? []}
                        protocols={config?.protocols ?? ["openai-completions"]}
                        onSaved={(next, providerId) => {
                          setConfig(next);
                          setForm(null);
                          setExpanded(providerId);
                          setStatus("idle");
                        }}
                        onCancel={() => setForm(null)}
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>

      {form?.mode === "add" ? (
        <ProviderForm
          api={api}
          mode="add"
          providers={config?.providers ?? []}
          protocols={config?.protocols ?? ["openai-completions"]}
          onSaved={(next, providerId) => {
            setConfig(next);
            setForm(null);
            setExpanded(providerId);
            setStatus("idle");
          }}
          onCancel={() => setForm(null)}
        />
      ) : (
        <Button
          type="button"
          variant="outline"
          onClick={() => setForm({ mode: "add" })}
          disabled={status === "busy"}
        >
          <Plus className="size-4" />
          Add model provider
        </Button>
      )}

      {error !== null ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}
