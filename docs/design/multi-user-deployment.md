# Multi-user deployment — accounts, project sharing, isolation (design spec)

Status: proposed. The decisions this document implements will be frozen as an
ADR alongside the first implementation phase.

This is the implementation-level contract for running one Generative Protein
System deployment for a team: local accounts, per-user Projects, explicit
sharing, concurrent editing, and hard isolation between users who do not share
a Project. `CONTEXT.md` owns the vocabulary; the architecture rules in
`AGENTS.md` and `docs/architecture.md` still apply.

## 1 Shape

Decisions taken with the product owner (2026-12):

| Question | Decision |
|---|---|
| Where does the code live? | A new module **inside this repository**, loaded through the existing `GPS_ENTERPRISE_MODULE` hook. The single-user product is untouched; the desktop app never sets the hook. |
| Accounts | Local accounts managed by an administrator. No open self-registration. |
| Sharing roles | `owner` / `editor` / `viewer`, one owner per Project. |
| Concurrent editing | Shared workspace + git auto-commits + stale-save detection. No hard locks. |
| Session visibility | Strictly private: each member's Sessions and transcripts are visible only to them. |
| Deployment | Docker Compose on a company intranet, TLS reverse proxy, service loopback-only. |
| Model credentials | Managed by the administrator; users pick from configured models only. |
| Scale | ≤ 20 users, one service process, no resource pool beyond simple quotas. |
| Isolation of agent processes | bubblewrap filesystem namespaces are **required** (not a later hardening step). |

```
Browser (colleague, HTTPS)
   │
   ▼
[Caddy/nginx] ── only 3000 is published
   │
   ▼
apps/web (Next.js, 3000)            login page, user menu, members dialog, admin pages
   │  /api/*  (one relay: lib/service-proxy.ts)
   │  cookie → Authorization: Bearer
   ▼
services/transport-service (Fastify, 3001, 127.0.0.1)
   │  GPS_ENTERPRISE_MODULE=@gps/transport-service-enterprise
   ▼
services/transport-service-enterprise     ← new workspace package
   ├── auth routes + JwtPrincipalResolver
   ├── SqliteRecordStore (RecordStore) + membership/invite/share/audit tables
   ├── principal-aware RecordDirectory (the one ACL choke point)
   ├── PerUserEnvironmentProvider (LRU pool, per-user DSH_HOME, sandbox launcher)
   ├── quota policy, auto-committer, internal environment tokens
   └── admin surface (users, quotas, audit)
   │
   ▼  spawn (existing dsh adapter, sandboxed)
dsh child processes (one per user × project × worktree)
```

One process. The module is not a second server: it implements the `Backend`
contract the service already consumes, so no route, adapter, or web proxy needs
to know which mode it runs in.

## 2 Deployment topology

```
deploy/
├── docker-compose.yml     # web (standalone) + service + caddy
├── Caddyfile              # gps.company.internal → web:3000
├── .env.example           # GPS_AUTH_SECRET, GPS_ENTERPRISE_MODULE, paths
└── scripts/backup.sh      # sqlite .backup + projects/users tar + retention
```

- The service container publishes **no** port; only the web container is
  reachable from the reverse proxy. The service binds `127.0.0.1:3001` inside
  its container and the web proxy reaches it over the compose network.
- `GPS_AUTH_SECRET` comes from the environment / secret file, never from the
  image. Rotating it logs every user out (accepted).
- TLS terminates at the reverse proxy. The deployment is still assumed to be
  inside the company network; a public deployment needs the extra rate-limit
  and audit posture listed in §12.
- The packaged desktop app is single-user and never sets the hook
  (`docs/adr/0013`, `docs/adr/0028`). A desktop user can still open the hosted
  deployment in a browser.

## 3 Identity and authentication

### 3.1 Accounts

```
users(
  id            TEXT PRIMARY KEY,     -- `user-<random>`
  email         TEXT NOT NULL UNIQUE, -- lowercased
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,        -- argon2id
  role          TEXT NOT NULL,        -- 'user' | 'admin'
  disabled      INTEGER NOT NULL DEFAULT 0,
  token_version INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL
)
```

- An administrator creates accounts (email, display name, initial password,
  role). The first login forces a password change. Invitations are an
  alternative path (§5): the invitee sets their own password when accepting.
- No self-registration. If a future deployment wants it, it is an allowlisted
  company domain plus explicit approval — not part of this design.

### 3.2 Tokens

- Login verifies the password and issues an HS256 JWT:
  `sub=userId, name, roles, ver=token_version, exp=now+12h`.
- The JWT is also set as `gps_token`, an **httpOnly, Secure, SameSite=Lax**
  cookie (`Path=/`). Browser JavaScript never holds the token.
- `JwtPrincipalResolver` (the enterprise `PrincipalResolver`) verifies the
  signature, expiry, and `ver` against the user row on every request. Changing
  a password, disabling a user, or deleting one bumps `token_version` or
  flips `disabled`, so revocation is immediate — no token blocklist needed.
- `Principal` is the existing seam shape and gains no fields:
  `{ id: userId, tenant: userId, displayName, roles: ['researcher'|'manager'],
  local: false }`. `tenant === id` is already the run-key namespace
  (`${principal.tenant}:${sessionId}` in `server.ts`).
- Login is rate-limited per IP and per account (5 failures → 15-minute
  lockout), and every failure is audited.
- CSRF: state-changing calls are POST + SameSite=Lax, CORS stays
  `origin: false`, and the service checks `Origin`/`Referer` against the
  configured web origin when present.

### 3.3 Web proxy

`apps/web/lib/service-proxy.ts` already forwards the caller's `Authorization`
header (`forwardedAuth`). Add one helper:

```ts
export function serviceAuth(request: Request): Record<string, string> {
  const explicit = request.headers.get("authorization");
  if (explicit) return { authorization: explicit };
  const cookie = readCookie(request, "gps_token"); // httpOnly, server-side read
  return cookie ? { authorization: `Bearer ${cookie}` } : {};
}
```

Every hop uses it instead of `forwardedAuth`. The service only ever sees
`Bearer` — one authentication path, and a future CLI client can use the same
token without a cookie.

New public hops live under `apps/web/app/api/auth` and `apps/web/app/api/admin`
(direct relays through `proxyToService`, like every other hop). No hop may
implement authentication itself.

### 3.4 Roles

| System role | `Principal.roles` | Additional capability |
|---|---|---|
| user | `["researcher"]` | create Projects, run agents, act on Projects where they are a member |
| admin | `["researcher","manager"]` | create/disable accounts, edit deployment settings, MCP catalog, HPC endpoints, model providers, view audit; list every Project's metadata and administer its membership/lifecycle. Reading a Project's content still requires joining it (audited). |

`manager` alone never grants Project file access; Project access comes from
membership (§4). An admin who needs to inspect a Project adds themselves as a
member (audited) — except for the read-only admin listing described in §4.5.

## 4 Storage and data model

### 4.1 SQLite is the record store

The enterprise module implements the existing `RecordStore` interface on
SQLite with `node:sqlite` (the repository's Node 24 toolchain ships it; no
native addon to compile). WAL mode, one writer at a time, `busy_timeout` set.
This is the store the record seam was designed to be swapped for.

Tables mirror the record vocabulary one-to-one — `projects`, `worktrees`,
`sessions`, `runs`, `session_transcripts`, `subagents`, `compute_jobs` — with
JSON columns for opaque payloads (`Run.parameters`, `PersistedTranscript`,
`Subagent`). `PRAGMA user_version` drives migrations, applied in one
transaction at startup.

### 4.2 Enterprise tables

```sql
project_members(
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id)    ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('owner','editor','viewer')),
  added_by   TEXT,
  added_at   TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);
-- exactly one owner per Project
CREATE UNIQUE INDEX project_one_owner
  ON project_members(project_id) WHERE role = 'owner';

session_owners(
  session_id TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  created_at TEXT NOT NULL
);

invites(
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  email      TEXT,                    -- NULL = link invite
  role       TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,    -- the plaintext token is shown once
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  accepted_by TEXT,
  accepted_at TEXT,
  revoked_at  TEXT
);

share_links(
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role       TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT
);

file_touches(                          -- the "who touched this file last" ledger
  project_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  path        TEXT NOT NULL,
  etag        TEXT NOT NULL,
  actor_kind  TEXT NOT NULL CHECK (actor_kind IN ('user','agent')),
  actor_id    TEXT,                    -- user id, or run id
  session_id  TEXT,
  at          TEXT NOT NULL,
  PRIMARY KEY (project_id, worktree_id, path)
);

audit(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  actor_id TEXT,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT
);
```

`session_owners` is a separate table on purpose: `packages/record`'s `Session`
type does not change, so the JSONL and in-memory stores (and the OSS tests)
stay valid. Only the enterprise directory writes this table, and it is the
only creator of Sessions.

### 4.3 Disk layout

```
GPS_DATA/
├── gps.db                      # SQLite (WAL) — record + identity + ACL
├── projects/<projectId>/       # shared Project workspace (a git repository)
│   ├── .git/                   # history written by the auto-committer and agents
│   ├── .worktrees/<id>/        # linked worktrees (docs/adr/0025)
│   ├── PROJECT.md
│   └── ... research files
├── users/<userId>/
│   ├── dsh/                    # per-user DSH_HOME: settings, credentials, history
│   └── transcript/             # per-user session transcript mirror
└── recycle/                    # deleted Project workspaces (recoverable bytes)
```

**Projects are flat, not nested under their creator.** A Project is a shared
object: when it is shared, it must not live inside one member's directory,
because (a) another member's agent would be handed a path that exposes the
owner's private home, and (b) making a second copy creates two sources of
truth. This mirrors every git host: repositories live in one storage tree and
the service decides who may open which one. Ownership is a row in
`project_members`, not a directory prefix, which also makes transfer and
delete checksum-free. `users/` holds only data that is **never** shared.

`PROJECT_ROOT` points at `GPS_DATA/projects`; `PROJECT_AGENT_ROOT` points at the
same tree. Per-user paths are composed by the enterprise environment provider;
they are not new record fields.

## 5 Access control

### 5.1 The choke point

Every HTTP route that touches a Project, Session, Run, workspace file, subagent
ledger, cron task, or Compute Job already resolves its scope through
`RecordDirectory` and/or `ProjectScopes` (`services/transport-service/src/
project-scope.ts`). These two become the authorization boundary:

1. **`RecordDirectory` becomes principal-aware.** Its methods take the caller
   as their first argument: `listProjects(principal, …)`,
   `createProject(principal, …)`, `listSessions(principal, projectId, …)`, and
   so on. The single-user implementation ignores the argument, so its behavior
   is byte-identical.
2. **`ProjectScopes` enforces the workspace side.** `acquire()` checks that the
   principal is at least a `viewer` before returning an `Environment`;
   mutating workspace routes (upload, delete, skill install/remove) call
   `requireWrite()` / `requireManage()`.

The enterprise `RecordDirectory` also exposes the membership lookup the scope
uses (`roleOn(principal, projectId)`). The single-user directory omits it,
which means "allow" — single-user has no membership.

The service acquires the directory through one additive `Backend` field:

```ts
export interface Backend {
  // …existing fields unchanged
  /** Enterprise: the principal-aware directory. Absent = createRecordDirectory(). */
  directory?: RecordDirectory;
}
```

and `server.ts` keeps the current `createRecordDirectory(...)` as the fallback.
Nothing else branches on deployment mode.

### 5.2 Role matrix

Everything is deny-by-default. A non-member sees a Project as **404**, not 403
(no existence oracle). An insufficient role is 403 only when the caller is a
member.

| Surface | viewer | editor | owner | admin |
|---|---|---|---|---|
| Project list / read, file list/read, session list (own only), runs (own only) | ✓ | ✓ | ✓ | via membership only |
| Run agent, abort, approve, create own Session | | ✓ | ✓ | via membership only |
| Upload / save / delete files, edit project skills, create/delete worktrees | | ✓ | ✓ | via membership only |
| Cron task create/edit/delete/run | | ✓ | ✓ | via membership only |
| HPC submit/logs/files, cancel a job | | ✓ | ✓ | via membership only |
| Rename/archive Project, member management, share links, transfer ownership | | | ✓ | ✓ |
| Delete Project | | | ✓ | ✓ |
| All-Project metadata list (name, owner, members), audit | | | | ✓ |
| Deployment settings, model providers/credentials, MCP catalog, HPC endpoints, user management | | | | ✓ |
| Personal default model selection | ✓ (own home) | ✓ | ✓ | ✓ |

The bootstrap `project-default` special case (cannot rename/archive/delete)
stays: in multi-user mode it is the admin-owned shared scratch Project, or the
implicit default is disabled (`PROJECT_ID` unset) so a request that names no
Project is refused (§5.6).

### 5.3 Deny-by-default at registration

In enterprise mode the service installs a Fastify `onRoute` hook. Every route
must declare exactly one access class in its route config:

```ts
app.get("/api/projects", { config: { access: "user" } }, handler);
// access: 'public' | 'user' | 'manager' | 'internal'
```

An undeclared route **fails at startup** (the process refuses to boot), which
is stronger than a runtime 403 and catches new routes in tests. `public` is
allowlisted to the login endpoint and static assets; `internal` is the
loopback-only environment surface (§8.3). The hook and the route-iteration test
live in the enterprise module; single-user installs register no hook.

Authentication itself is unchanged: the existing global `preHandler` resolves
the principal, and `null` is 401.

### 5.4 Project-scoped writes beyond the workspace

The same `requireWrite`/`requireManage` checks wrap:

- `POST /api/cron/task` + delete + run (task files are Project state — they
  also live under `.gps/cron/`, reachable through the sandbox);
- every `/api/hpc/*` mutating route (binding writes stay manager-only);
- `/api/worktrees*` creation and deletion;
- `/api/skills/install` and `/api/skills/remove` for the **Project's own**
  skills. Deployment-global skills stay read-only for non-managers.

### 5.5 Session privacy

- `session_owners` is written whenever a Session is created (explicitly or by
  first use). `listSessions` / `listRuns` filter to the caller's own Sessions.
- Every route that takes a Session id (including the subagent listing and
  `GET /api/transport/subagents/:childId/transcript`) resolves the Session and
  checks ownership first; a foreign id is 404.
- The watch stream is already Session-scoped; the enterprise directory
  resolves the Session before attaching.
- Compute Jobs are the deliberate exception: the ledger belongs to the
  Project, so members see each other's jobs (viewer read-only), because remote
  compute is shared infrastructure. The submitting Session id stays metadata.

### 5.6 The default Project

`project-default` is auto-ensured today so a request that names no Project
works. In multi-user mode an implicit global default would let every user see
one shared workspace — the opposite of privacy. Two supported answers:

- **Recommended:** leave `PROJECT_ID` set to `project-default` but make it
  admin-owned; the web app always creates/selects a real Project, so it is
  effectively unused.
- **Strict:** unset `PROJECT_ID`; a request that names no Project is then 400
  on every scoped route. The transport mount probe always arrives scoped from
  the workbench, so the app keeps working.

The design assumes the strict form for the hosted module, with a config flag
for the first.

### 5.7 Process-wide state must become per-user

`active-structure` (the "file the user is viewing" context) is currently a
process-wide map keyed by `(projectId, worktreeId)`, with an unscoped
"newest view" fallback for the agent-side tool. In a shared deployment that
leaks one user's open file to another user's agent and lets two users in the
same Project overwrite each other's context. The key becomes
`(principal.tenant, projectId, worktreeId)`; the agent-side tool's unscoped
read is resolved from its environment token (§8.3), never from a global
newest report. The same audit applies to any future in-memory UI context.

## 6 Sharing

### 6.1 Invite by email

`POST /api/projects/:id/invites { email, role }` (owner) creates an `invites`
row and returns a one-time link `https://<host>/?join=<token>` plus the
plaintext token **once**. If SMTP is configured it is emailed; otherwise the
owner copies the link — the same artifact either way.

The invitee (already authenticated, or after logging in/accepting the account
invitation) sees pending invites in the workbench and accepts or declines:
`GET /api/invites`, `POST /api/invites/:inviteId/accept`,
`POST /api/invites/:inviteId/decline`. Acceptance inserts `project_members`
with the invite's role (an existing membership is never downgraded), marks the
row accepted, and audits it.

### 6.2 Share links

`POST /api/projects/:id/share-links { role, expiresAt? }` (owner) issues a
token whose **hash** is stored; the link is `https://<host>/?join=<token>`.
`POST /api/invites/accept-link { token }` (authenticated) joins the caller with
the link's role. A revoked or expired link is 404. Links never grant anonymous
access: an unauthenticated visitor is sent to login first, and the token is
consumed after login.

Link defaults: `viewer`, 7-day expiry. The members dialog can create an
`editor` link, but the UI warns that anyone with the link can edit. Owner-only
links are not offered.

### 6.3 Member lifecycle

- `PATCH /api/projects/:id/members/:userId { role }` (owner) changes a role.
- `DELETE /api/projects/:id/members/:userId` (owner) removes a member; the
  member's own Sessions stay in the Project but become invisible to everyone
  (they are owned by the departed user) unless the user is re-added. An admin
  can purge them explicitly.
- `POST /api/projects/:id/leave` — a member leaves; an owner must transfer
  first.
- `POST /api/projects/:id/transfer { userId }` — transactional: the old owner
  becomes `editor`, the target becomes `owner`.
- Every change writes an `audit` row and bumps nothing else — sessions,
  environments and running agents of the Project are unaffected (a removed
  member's cached environment is released on the next acquire).

## 7 Concurrent editing

### 7.1 Three writers, two policies

| Writers | Mechanism | Guarantee |
|---|---|---|
| human ↔ human (editor / upload) | ETag optimistic concurrency | the later saver cannot overwrite unknowingly |
| human ↔ agent | ETag on save + git auto-commit | the human is told; both versions are in history |
| agent ↔ agent | git auto-commit, last-write-wins per file | both versions are recoverable; no row-level merge |

Agents write through their own bash tools, not the upload route, so no runtime
lock can cover them. That is why history, not locking, is the backstop.

### 7.2 ETag protocol

`GET /api/workspace/stat` (and `file`) answer a weak validator:

```
ETag: W/"<size>-<mtimeMs>"
```

The preview/editor records it. Save is `POST /api/workspace/upload?path=…`
with `If-Match: <etag>`:

1. The route takes a per-path in-process mutex (single service process).
2. It stats the current file and compares the validator.
3. Match → write via temp file + rename, update `file_touches`, enqueue an
   auto-commit, return the new ETag.
4. Mismatch → `409` with
   `{ current: { etag, modifiedAt, lastActor } }`; no write happens.

The web upload proxy must forward `if-match` **request** headers and the
`etag` **response** header (`DEFAULT_FORWARD` gains `etag`), or the protocol is
silently defeated at the proxy hop.

The editor renders a 409 as a dialog: **Overwrite / Save as copy / Discard**.
"Overwrite" re-sends with the new ETag; "Save as copy" writes
`<name>.copy-<ts>.<ext>`; "Discard" reloads. Creating a new file and the
first save of an editor buffer use `If-None-Match: *`.

`file_touches` supplies "last modified by Jane / agent run abc (session s1)".
The auto-committer refreshes it for every file a commit touched, so agent
writes are attributed even though they bypass the upload route. A missing row
degrades to "unknown".

### 7.3 Auto-commit

`AutoCommitter` runs in the service process with the existing `GitRunner`:

- trigger after every settled run and every upload/save, debounced ~30 s per
  Project;
- one serialized queue per Project (`git add -A`, skip empty commits);
- author is the actor: `Jane <jane@company>` or
  `agent <runId> · session <sessionId>`;
- a denylist of secret-looking names (`.env*`, `credentials*`, `*.pem`,
  `*.key`) is never staged.

Agents may commit themselves; the committer only adds a commit when the tree is
dirty, so history stays readable. Branching is out of scope for this phase:
every member works on `main` in the Project's main worktree; the existing
per-user worktree option remains available as an escape hatch (§15).

### 7.4 What is explicitly not provided

- Row-level or semantic merge. Two agents that rewrite the same region keep
  the later version; git history holds both commits.
- Hard locks (deadlock on a closed browser tab).
- Realtime co-editing (CRDT). Not planned.

## 8 Isolation

### 8.1 Threat model

A user is a colleague, not an attacker with server login. But their **agent**
executes arbitrary shell commands, and a prompt-injected file can make it
destructive. The design must make cross-Project reads/writes impossible by
construction, not by policy alone.

### 8.2 API layer

All HTTP surfaces are ACL-checked (§5). Agent-side tools call the service over
loopback with an environment token; the token is project-bound, so even a
compromised tool cannot address another Project. It does not protect the
filesystem: `ls ..` / `rm -rf` do not use the API.

### 8.3 Filesystem sandbox — bubblewrap

Each environment's dsh child is spawned inside its own mount + PID + IPC + UTS
namespace, keeping the **network namespace shared** (the harness needs the LLM
endpoint and the service):

```
bwrap --die-with-parent \
      --unshare-user --unshare-pid --unshare-ipc --unshare-uts --unshare-cgroup-try \
      --share-net \
      --bind   <GPS_DATA>/projects/<projectId>   <GPS_DATA>/projects/<projectId>  \
      --bind   <GPS_DATA>/users/<userId>         <GPS_DATA>/users/<userId>        \
      --ro-bind <service-install-dir>/node_modules <service-install-dir>/node_modules \
      --ro-bind /usr /usr --ro-bind /lib /lib --ro-bind /lib64 /lib64 \
      --ro-bind /etc /etc --proc /proc --dev /dev --tmpfs /tmp \
      --chdir  <worktree dir> \
      -- node <dsh executable> --profile sdk …
```

Consequences:

- the only writable Project tree is the caller's own Project (all of its
  worktrees: they are inside the Project directory, and a linked worktree's
  git metadata points into the same tree);
- other Projects' directories, other users' homes, and the database do not
  exist in that mount table — `ls ..`, `rm -rf ../*` are no-ops on a view that
  contains no siblings;
- the user's own `DSH_HOME` (credentials, history) is writable; nobody else's
  is visible.

The launcher is a root-owned wrapper script; the enterprise environment
provider points `DshBinding.config.dshBin` at it (§9.3). The wrapper is the
only place that knows the mount list. Every bind uses the **same path on both
sides**, so an absolute path the agent prints (or the client `@`-mentions)
resolves identically in the service process — attachment mapping, the MolQL
file lookup, and the file tree keep working without translation.

Deployment checks: the module probes `bwrap` at startup (a trivial
namespace spawn). If the probe fails, hosted mode **refuses to start** with a
diagnostic. `GPS_SANDBOX=off` is an explicit, loud evaluation-only escape
hatch that logs a warning on every boot. On Ubuntu 23.10+ the host may need
`kernel.apparmor_restrict_unprivileged_userns=0` or a bwrap AppArmor profile;
this is documented in `deploy/README.md`.

Uid separation (`--unshare-user --uid <per-user number>`) is a second layer:
if a namespace escape is ever found, filesystem permissions still do not grant
access to another Project's files (the Project tree is owned by the service
user and not world-readable). It is part of the same wrapper, not a separate
phase.

### 8.4 Internal environment token

Agent-side tools (`hpc_*`, `computeInteraction`, `measurements`, the active
structure probe) are HTTP clients of this service. Today they call it without
credentials, which the hosted resolver would reject and which is unsafe on its
own. Every environment receives a short-lived signed token:

```
{ sub: userId, pid: projectId, wid: worktreeId, aud: "env", exp: … }
```

in `GPS_SERVICE_TOKEN`. The resolver maps it to the owning user's `Principal`
and rejects it when the request's claimed Project/Worktree differs from the
token's, so it cannot be replayed against another Project. Because the service
is loopback-only, the token never crosses the network boundary. It is visible
to the agent (it is its own environment), but it confers exactly the owning
user's own permissions — no escalation.

### 8.5 Residual risks (stated, not hidden)

- An `editor` can destroy **their own shared Project's** files; that is the
  permission they were granted. Git history, the recycle bin, and audit rows
  are the recovery path.
- The per-user dsh child can read its own credentials (inherent to running a
  model harness).
- A malicious agent can consume CPU/disk inside its own quota; quotas and the
  LRU cap in §10 bound it, but there is no per-process cgroup yet.
- Multi-replica deployments are not supported: locks, environment caches, and
  the scheduler are in-process. One service process is the contract for this
  scale.

## 9 Runtime integration (dsh)

### 9.1 The seam, restated

`RuntimePlugin` is the single export every runtime package publishes
(`packages/transport/src/runtime.ts`): a name, a `RuntimeFactory`
(`create(binding) → RuntimeAdapter`), `localBinding(env) → RuntimeBinding`,
and optional `models` / `prepareProject`. The service loads it dynamically
(`GPS_RUNTIME_MODULES` → `gps.runtimeModules` in `package.json`), so no core
code names dsh. A binding is opaque: only the dsh package knows what its
`config` means.

### 9.2 How the enterprise module plugs into dsh

```
composition.ts
  ├─ resolveRuntimePlugins(env)                 → RuntimePlugin[] (unchanged)
  └─ createBackend(env, plugins)                → enterprise module (signature extended)
        └─ PerUserEnvironmentProvider
              ├─ perUserEnv = deployment env + DSH_HOME, DSH_TRANSCRIPT_DIR,
              │                                  GPS_SERVICE_TOKEN, model/MCP values
              ├─ binding = dshPlugin.localBinding(perUserEnv)   ← dsh translates its own env
              ├─ binding.config.dshBin = "/opt/gps/bin/dsh-sandbox"
              ├─ adapter = dshPlugin.factory.create(binding)
              └─ adapter.init({ binding, recordStore, workspace, env, project, worktree })
```

From the first `run()` onward, the path is byte-identical to single-user: the
shared `SessionRuntime` loop, the adapter's harness child, streaming, tools,
subagents, and the watch. The enterprise module chooses **which environment**
a user gets; it never speaks the dsh protocol.

### 9.3 The three additive changes

| Change | Where | Note |
|---|---|---|
| `DshBinding.dshBin?: string`, forwarded to the SDK launch options | `packages/transport-dsh` | the SDK already supports a caller-provided executable; the adapter simply exposes it. Unset → existing behavior. |
| `EnterpriseModule.createBackend(env, plugins?)` | `services/transport-service/src/composition.ts` | lets the module reuse the loaded runtime plugins instead of importing `@gps/transport-dsh` statically. |
| Absolute per-user paths (home, transcript, sandbox wrapper) must be allowed in `DshBinding` | `packages/transport-dsh` | already strings; only the hosted module fills them. |

The dsh child plugins (`bridge`, `project`, `cron`, `hpc`, `worktree`, MCP
patch) are unchanged. The mount list must include their patch/socket
directories (the adapter creates them under a per-launch temp dir); this is a
P1 verification item, not a code change to the plugins.

### 9.4 What must not be reused

`LocalEnvironmentProvider` keys environments by `(projectId, worktreeId)` and
ignores the principal. In a shared deployment that would hand two users the
same dsh child — same DSH_HOME, same credentials, same in-memory session
state. `PerUserEnvironmentProvider` keys by
`(principal.tenant, projectId, worktreeId)` and is the only provider the
enterprise module returns. The single-user class stays untouched.

## 10 Environments, quotas, background work

### 10.1 Per-user environments and the LRU

- Cap: 3 live environments per user, 12 deployment-wide (configurable).
- Idle timeout: 30 minutes without a run; eviction calls
  `adapter.abort`/`dispose` gracefully, then kills the child.
- An evicted environment is rebuilt on demand (a harness cold start is
  seconds). LRU state is in memory; a restart starts empty.
- `release(principal, projectId)` still works (project deletion/archive) and
  drops every environment of that Project.

### 10.2 Per-user DSH_HOME

`GPS_DATA/users/<userId>/dsh/` holds `settings.yaml`, `.credentials.yaml`,
history and skill caches. The administrator's provider credentials are copied
into each user's home when created and re-synced when the deployment's
providers change; user changes to the default model write only their own home.
Files are `0600`, owned by the service user.

### 10.3 Quotas

Through the existing `QuotaPolicy` seam plus transport counters:

| Limit | Default | Answer |
|---|---|---|
| concurrent runs per user | 2 | 429 |
| upload size / per-user workspace bytes | 100 MB / 5 GB | 413 / 507 |
| per-Project workspace bytes | 20 GB | 507 |
| live environments (per user / total) | 3 / 12 | LRU eviction |

The in-flight run lock stays per Session (409), unchanged.

### 10.4 Cron

`.gps/cron/<id>.md` remains the task document (docs/adr/0017) and stays
Project-visible (editor can edit, viewer can read). The frontmatter gains an
optional `author` (user id), written by the cron plugin from the environment
identity. The scheduler resolves the **author's** principal per task and runs
in the author's environment/quota; a task whose author left the Project is
skipped and logged. Legacy tasks with no author fall back to the Project owner.
This replaces today's single `cronPrincipal` (which resolves to `null` in
hosted mode, making the scheduler a no-op).

### 10.5 HPC

Endpoints/SSH credentials are deployment resources (manager-only). Submitting,
canceling, logs and staging are Project writes (editor+). The job ledger is
Project-shared; the poller is unchanged. `hpc_*` tools authenticate with the
environment token and the route's ACL does the rest.

## 11 Workbench surface

| Location | Change |
|---|---|
| `app/login/page.tsx` | email + password; redirect back to `?next=` after login |
| top bar | user menu: name, role, password change, logout |
| Projects pane | sections "My Projects" / "Shared with me", role badge; create button |
| members dialog (owner) | invite by email, role select, remove, transfer ownership, share-link create/revoke, leave Project |
| invite inbox | pending invites (accept/decline), and `?join=` consumption |
| Settings → Model | user sees their own default model; providers/credentials are admin-only |
| Settings → MCP/HPC | admin-only tabs; project binding still owner-editable if it needs no credentials |
| Settings → Skills | project skills installed by editor+; global roots read-only |
| file editor | ETag save, 409 dialog (overwrite / save as copy / discard), "last modified by" |
| admin pages | user management, quota view, audit log |
| `lib/service-proxy.ts` | cookie→Bearer helper, `etag` in forwarded response headers |

A failed call with 401 anywhere sends the user to login with the current
scope preserved. 403/404 render the usual not-found/permission copy without
revealing which Project exists.

## 12 Operations and security checklist

1. **Auth**: argon2id; JWT verified on every request with `token_version`
   revocation; login rate-limit and lockout; audit of failures.
2. **Authorization**: one principal-aware directory + one scoped workspace
   boundary; deny-by-default route declarations that fail at startup; 404 for
   non-members; route-iteration test.
3. **Privacy**: session/run/subagent reads filtered by owner; per-user
   environment keys; active-structure per user; per-user `DSH_HOME` 0600.
4. **Filesystem**: bwrap per environment; startup probe required; no sibling
   Projects in the mount table; per-user uid as defense in depth.
5. **Transport**: every hop through `service-proxy.ts`; cookie→Bearer in one
   helper; `if-match`/`etag` relayed; service never exposed beyond loopback.
6. **Secrets**: `GPS_AUTH_SECRET` from the environment; provider keys only in
   the administrator's settings and copied per user; never logged, never in
   the image.
7. **Abuse**: run/upload/storage quotas; LRU environment cap; cron author
   binding; manager-only deployment settings.
8. **Audit**: login, invite/share changes, membership changes, Project delete,
   settings changes, admin actions.
9. **Backup/restore**: nightly `sqlite3 .backup`, `tar` of `projects/` and
   `users/`, retention doc, and a restore drill in `deploy/README.md`.
10. **Upgrades**: image tags; migrations on startup in one transaction; the
    compose stack is restarted as a unit. One service replica.

## 13 Phases

| Phase | Scope | Acceptance |
|---|---|---|
| **P1 foundation** | enterprise package + SQLite store; auth routes/login page; JWT resolver; principal-aware directory; scoped workspace ACL; deny-by-default guard; per-user DSH_HOME; environment tokens; active-structure per user; **bwrap sandbox + startup probe** | user A cannot read/list/use B's Project or session through any route; an agent's `ls ..` sees no other Project; the single-user suite stays green |
| **P2 sharing** | invites, email-less invite links, share links, members dialog, inbox, roles, transfer/leave, audit | viewer has no write affordance or route; a revoked link is 404; role changes audited |
| **P3 collaboration** | Project git init, auto-committer, ETag + 409 dialog, touch ledger, save-as-copy | two concurrent saves: the second gets 409 with attribution; history can restore either version |
| **P4 quotas & admin** | run/upload/storage quotas, LRU eviction, admin pages, audit viewer | over-quota requests answer 429/507; a long idle period leaves no orphan child |
| **P5 deployment hardening** | compose + Caddy + backup/restore drill, AppArmor/userns notes, bwrap uid layer, release | intranet URL works end to end; restore drill documented and executed |

P1 is the first deployable demo; P2 must land before real colleagues share a
server, because it is what makes sharing safe.

## 14 Test strategy

- The existing single-user suites are the regression gate and must stay green
  with the hook unset.
- New enterprise suites (mirroring `@gps/contract-tests` style):
  - auth: login/logout/expiry/disabled/token_version/rate-limit;
  - ACL matrix: every route × {non-member, viewer, editor, owner, admin};
  - session privacy: foreign session id → 404 on every read;
  - route declaration: iterating the Fastify route table, every route has a
    declared access class;
  - store conformance: the enterprise `RecordStore` runs the same contract
    tests as the memory/JSONL stores;
  - ETag: match, mismatch, `If-None-Match`, concurrent save;
  - sandbox: a probe child cannot see a sibling Project directory (Linux CI
    job, skipped where bwrap is unavailable);
  - environment provider: two users in one Project get two adapters; LRU caps
    hold; release drops the right children;
  - quota: 429/507 paths;
  - migration: a fresh database and an upgraded one both boot.

## 15 Open decisions

1. Share-link default role: `viewer` proposed; `editor` links are allowed with
   a warning. Confirm.
2. Admin read access to a Project without joining: currently "join (audited)"
   only. A read-only admin view is possible but expands the privacy surface.
3. Per-user worktree/branch mode as an opt-in Project setting: the worktree
   infrastructure exists (docs/adr/0025); the cost is the merge UI. Proposed
   after P3 only if agent↔agent collisions are frequent.
4. SMTP for email invitations: not required (links can be copied); add only
   if the team wants automatic delivery.
5. Second factor for admin accounts: out of scope for ≤ 20 users on an
   intranet; revisit if the deployment becomes externally reachable.

## Appendix A — terms used in this document

- **ACL** — access control list: who may do what to a resource. Here: the
  `project_members` rows plus the role matrix.
- **Choke point** — the single code path every request must pass before it can
  reach a resource (`RecordDirectory` for records, `ProjectScopes` for
  workspaces). One place to audit instead of one check per route.
- **Deny-by-default** — a route/resource with no explicit grant is refused;
  an undeclared route fails startup.
- **ETag** — an opaque file fingerprint returned with a read and echoed on a
  write. A mismatch means "someone changed it since you read it" and the save
  is refused with 409.
- **Optimistic concurrency** — no locks; conflicts are detected at write time
  and resolved by a human decision.
- **Namespace / bwrap** — Linux isolation primitives. bubblewrap builds a
  per-process filesystem view: only the mounts listed at launch exist inside
  it. `ls ..` cannot reveal a directory that was never mounted.
- **Environment token** — a short-lived signed identity injected into an
  agent's process so its service calls are authenticated and Project-bound.
- **RuntimePlugin** — the runtime seam's registration record: name, factory,
  `localBinding(env)`, optional model/Project hooks. The service uses it
  without importing the runtime package.

## Appendix B — change list

| File / package | Change |
|---|---|
| `services/transport-service-enterprise` (new) | auth, SQLite store, directory, ACL, environment provider, sandbox wrapper integration, quotas, auto-committer, admin routes |
| `services/transport-service/src/directory.ts` | `RecordDirectory` methods take `Principal`; optional `roleOn` |
| `services/transport-service/src/composition.ts` | `Backend.directory?`, `createBackend(env, plugins?)`, sandbox probe hook |
| `services/transport-service/src/project-scope.ts` | membership enforcement on acquire; `requireWrite`/`requireManage` |
| `services/transport-service/src/server.ts` | route access declarations; skills gate; cron per-author principal; active-structure keying |
| `packages/cron` (codec) | optional `author` frontmatter field |
| `packages/transport-dsh/src/binding.ts` | `dshBin` field |
| `apps/web/lib/service-proxy.ts` | cookie→Bearer helper; `etag` forwarding |
| `apps/web` (new pages/components) | login, user menu, members dialog, invite inbox, admin pages, 409 dialog |
| `deploy/` (new) | compose, Caddyfile, env example, backup/restore docs |
| tests | enterprise ACL/auth/store/sandbox suites; route-iteration test |
