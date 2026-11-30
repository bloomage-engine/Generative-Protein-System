# Deployment settings are service-owned and model configuration is runtime-owned

The workbench needs an in-product surface for deployment facts (subagent
window, thread window, HPC endpoints, MCP servers) and for the model route.
Before this, the only editor was the desktop `Settings` window writing
`<userData>/config.env` (ADR-0013), which the browser dev workbench could not
reach and which the workbench itself could not edit — the same route was
configured in two places with no shared truth.

We add a **deployment settings** layer, distinct from the record layer.

**Settings are deployment configuration, not record rows.** The record remains
authoritative for `Project`/`Session`/`Run` identity (ADR-0002, ADR-0007);
settings describe the host's runtime provision and are never scoped to a
Project or a tenant user. The service owns them, so every browser and both
server entrypoints read one value.

**The service keeps one settings file.** `SS_SETTINGS_PATH` names it
(`<userData>/settings.json` on desktop, else
`$XDG_DATA_HOME/science-studio/settings.json`). It is written `0600` with a
unique temp file plus `rename` (atomic). A malformed or absent file logs once
and yields empty settings, so the service still boots and every route works.

## Model configuration belongs to the runtime

**There is exactly one model configuration: the runtime's own.** A
project-side model list (`.env` `MODEL_*`, `settings.json` profiles, an
`activeModelId`) made "where do I change the model?" a three-way question and
drifted from what dsh actually used. We removed every project-side model
source:

- `.env` carries no `MODEL_*`;
- `settings.json` carries no model section;
- the service never exports `DSH_PROVIDER`/`DSH_MODEL` (a deployment override
  is stripped before the binding is built).

For dsh, model state lives where dsh itself puts it:

- `<DSH_HOME>/settings.yaml`
  - `llm-pi-ai.providers.<route>` — catalog and hand-declared pi-ai routes;
  - `llm-deepseek` — the first-party DeepSeek route;
  - `agent-default-model` — the model new agents use.
- `<DSH_HOME>/.credentials.yaml` — `refs.<NAME>: <key>`, the same writable
  store dsh's own Models page uses.

**The editor is a UI over that state, not a second source.** Settings → Model
reads the runtime's provider catalog (the shipped providers/models come from
`@earendil-works/pi-ai`, the same package dsh uses), shows the configured
providers and their models, and writes:

- a provider profile (`llm-pi-ai.providers.<route>` or `llm-deepseek`);
- the key into `.credentials.yaml` (`apiKeyEnv` only names the reference);
- the selected default into `agent-default-model`.

The surface is the runtime's optional `RuntimeModelAdmin` seam, exposed over
`/api/models*`; the service never hardcodes a provider. Writes use dsh's own
cross-process lock and atomic replace, and preserve comments/unknown fields.
The key is write-only over HTTP and never returned.

**The UI is provider-first.** The Model tab lists the CONFIGURED providers;
clicking one expands its models and a radio selects the default. A collapsed
**`+ Add model provider`** form lists the shipped providers plus a custom
OpenAI-compatible route (endpoint, protocol, models — fetched from `/models`
or entered by hand). A provider that owns the active model cannot be removed
before switching.

**Applying a model change is live.** Selecting a default releases every
Project's cached `Environment` (disposing the old dsh child); the next
acquisition builds a fresh child, whose adapter reads `agent-default-model`
(settings layer first, else the composed profile tree via
`dsh --profile <profile> --dump-config`). A change while a run is active is
refused with `409` instead of interrupting it. A default changed outside the
workbench is noticed on the next `/api/models` read and applied when no run is
active. Other settings that ride the binding (the MCP catalog) follow the same
release-and-rebuild rule.

**The workbench dialog is the one editor.** A gear at the far left of the
status bar opens a tabbed dialog. Model is the runtime-config editor above;
Plugins and Agent are reserved empty states; Subagents/Thread/HPC/MCP edit the
service-owned sections. The web app reaches every route through the same single
`service-proxy` hop as every other `/api` call, so the caller's `Authorization`
is forwarded and the upstream status/body relayed verbatim.

**The dsh adapter still supports an explicit launch override.** An example or
test that constructs its own binding may name `provider`/`model` (and an
endpoint/key) directly; the adapter applies that pair before asking dsh. The
SERVICE never sets those fields — the workbench is the editor.

**Desktop `config.env` is narrowed to paths.** The standalone Settings window is
retired; `config.env` carries only path/extra vars, and `buildChildEnv` sets
`SS_SETTINGS_PATH`. The workbench dialog is the sole editor in both dev and
packaged builds.

**Hosted writes require a manager.** `PUT /api/settings` and every writing
`/api/models` route are rejected with `403` unless the request's `Principal` is
`local` or has the `manager` role, so a hosted researcher cannot overwrite the
shared configuration. `GET` stays available to any authenticated principal (it
contains no secret). `LocalPrincipalResolver` sets `local: true`, so
single-user installs are unaffected.

- **Status**: accepted
- **Considered options**:
  - *Store settings as record rows* — rejected: they are deployment/host facts,
    not per-Project research state, and the record's authority is
    Project/Session/Run (ADR-0007).
  - *Keep `config.env` as the route editor and add only a browser UI* — rejected:
    the desktop window would still be a second editor of the same route, and the
    browser dev pair needs the override to take effect too.
  - *Keep a project-side model list and mirror it into dsh* — rejected: it
    drifts, forces a precedence rule between two sources, and cannot represent
    dsh's provider catalog (a provider → many models).
  - *Hot-apply a model save* — accepted with a release: dispose the cached
    `Environment`s and refuse the write with `409` while a run is active, so a
    live turn is never interrupted.
  - *Return the key masked instead of a flag* — rejected: write-only is the
    simplest contract that makes leaking it impossible by construction.
- **Consequences**: `packages/transport` gains the type-only settings contract
  and the optional `RuntimeModelAdmin` surface; `transport-service` gains the
  settings store, `/api/settings`, and `/api/models*`; `transport-client` gains
  `fetchSettings`/`updateSettings`; the web app gains the proxy hops and the
  provider-first Model tab; `transport-dsh` gains the model-config writer, the
  harness default-model probe, and the shipped-provider catalog. A saved model
  change takes effect on the next turn.
