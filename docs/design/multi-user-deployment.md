# Multi-user deployment — accounts, project sharing, isolation (design spec)

Status: proposed. The decisions this document implements will be frozen as an
ADR alongside the first implementation phase.

Implementation status (2026-12): **slices 1–9 (hosted identity + Project ACL +
sharing + account administration + the dsh sandbox + per-user environments + the
model gateway + model points + BYO keys) are implemented** on `user_system` —
the in-repo module `services/transport-service-enterprise`, the
`Backend.registerRoutes` / `Backend.directory` / `EnterprisePreparation` seams,
Argon2id + HS256 login, the SQLite identity store, the web login gate, the
principal-aware ACL directory, owner-managed members, TWO invitation channels,
a manager-only Settings → Users tab, a top-bar account menu, a bubblewrap
sandbox, per-user environments, a loopback **model gateway** that keeps the
company provider credential in the service, **model points** (daily grant,
company cap, usage ledger, gateway admission/charge, admin usage/allowance UI),
and **BYO keys**: a user stores their own key for an approved, configured
provider in their own harness home; the environment builder then skips the
gateway for that provider, so calls use the user's key and charge no points. The
Settings → Users tab also edits model prices, and the transport route caps
concurrent runs per user (`GPS_MAX_RUNS_PER_USER`, default 2, 429).
**Mid-flight revocation** is wired: member removal, an editor→viewer downgrade,
account disable and an admin password reset abort the affected live runs through
the service's `runRegistry` (the abort goes to the run's own adapter; no
environment is acquired) and release/dispose the affected environments. The
environment cache is also bounded per user (`GPS_MAX_ENVIRONMENTS_PER_USER`,
default 4) with an LRU that never evicts a running turn, and the **audit log**
is append-only (`audit_log`; written by the auth/admin/member/share/invite/
model/BYO routes, read by managers over `GET /api/admin/audit` and rendered in
Settings → Users), and the hosted RECORD store is SQLite (`records.db`).
A per-Project storage quota and the deployment-level egress allowlist remain
follow-ups.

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
| Model credentials | Company pool configured by the administrator; users pick from configured models. A user may also add their own key for an **approved** provider endpoint (BYO), and the administrator tunes each user's daily points. |
| Model billing | Points: a fixed daily grant per user, charged per settled run from the run's recorded token usage; daily reset, no carry-over; a deployment-wide daily cap. |
| Scale | ≤ 20 users, one service process, no resource pool beyond simple quotas. |
| Isolation of agent processes | bubblewrap filesystem namespaces **and** a default-deny network egress allowlist are **required** (not later hardening steps). |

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
   ├── quota policy, model points ledger + loopback model gateway, auto-committer, environment tokens
   └── admin surface (users, allowances, usage, audit)
   │
   ▼  spawn (existing dsh adapter, sandboxed)
dsh child processes (one per user × project × worktree)
```

Agent network egress is default-deny at the container boundary (§2), so a
sandboxed child can reach only the configured model endpoints and the internal
service.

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
- **Egress is default-deny.** The service container's outbound traffic is
  constrained by the host firewall / an egress proxy (`deploy/egress.conf`):
  DNS, the configured model endpoints, and (only if email is enabled) the mail
  relay are allowed; everything else is dropped. Every dsh child inherits that
  policy, so a prompt-injected agent cannot upload a Project file to an
  arbitrary host. A BYO key is accepted only for an endpoint on this list —
  "bring your own key", not "bring your own endpoint" (§10.6).
- The **model gateway** (§10.6) is a loopback listener inside the service
  container; it holds the company provider key and is never published.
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
  alternative path (§6.1): the invitee sets their own password when accepting.
- No self-registration. If a future deployment wants it, it is an allowlisted
  company domain plus explicit approval — not part of this design.
- An account's email is immutable: a changed email is a new account (created
  and audited by an administrator), never a field edit, so history and
  ownership cannot silently transfer between people.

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
- Login answers the same generic `invalid credentials` (same status and
  timing) whether or not the email exists, so it cannot be used to discover
  accounts. It is rate-limited per IP and per account (5 failures →
  15-minute lockout), and every failure is audited.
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
| user | `["researcher"]` | create Projects, run agents, act on Projects where they are a member; use the company model pool or their own key (BYO) |
| admin | `["researcher","manager"]` | create/disable accounts, edit deployment settings, MCP catalog, HPC endpoints, model providers and prices, set daily points and view usage, view audit; list every Project's metadata and administer its membership/lifecycle. Reading a Project's content still requires joining it (audited). |

`manager` alone never grants Project file access; Project access comes from
membership (§4). An admin who needs to inspect a Project adds themselves as a
member (audited) — the all-Project metadata listing is the only admin-wide
read (§5.2).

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

> Implementation note (2026-12): `SqliteRecordStore` IS implemented
> (`services/transport-service-enterprise/src/record-store.ts`) and is the
> hosted default. It is chosen BEFORE the base backend is built, through
> `EnterprisePreparation.recordStore`: the environment provider captures the
> adapter's view of that exact instance, so replacing `records` afterwards would
> split the record (Runs into the old file, identity into the new). Listing
> order is insertion order (`rowid`), an upsert keeps its position, cascades are
> explicit deletes inside one transaction, and a legacy Session with no
> `worktreeId` is deleted with `main`. The record lives in its OWN file,
> `records.db` beside `gps.db` (two connections, no shared transaction — the
> record never participates in an identity write); `RECORD_DB` overrides the
> path. `RECORD_STORE=memory` (tests) and `RECORD_STORE=jsonl` (an explicit
> opt-out) keep the base deployment's store.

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
  detail TEXT                          -- IDs and outcomes only, never payloads
);

model_prices(                          -- current points per 1k tokens (admin)
  provider TEXT NOT NULL,
  model    TEXT NOT NULL,
  input_points_per_1k  INTEGER NOT NULL,
  output_points_per_1k INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (provider, model)
);

user_allowances(                       -- per-user daily model allowance
  user_id      TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  daily_points INTEGER NOT NULL DEFAULT 100,  -- 0 = company pool disabled
  updated_by   TEXT,
  updated_at   TEXT NOT NULL
);

user_byo_providers(                    -- "use my key for this provider"
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider   TEXT NOT NULL,
  enabled_at TEXT NOT NULL,
  PRIMARY KEY (user_id, provider)
);

usage_ledger(                          -- one row per settled run
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       TEXT NOT NULL,
  day           TEXT NOT NULL,         -- YYYY-MM-DD, deployment timezone
  session_id    TEXT,
  run_id        TEXT,
  provider      TEXT NOT NULL,
  model         TEXT NOT NULL,
  input_tokens       INTEGER NOT NULL DEFAULT 0,  -- uncached input
  cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens      INTEGER NOT NULL DEFAULT 0,
  points        INTEGER NOT NULL,      -- charged (snapshot: prices may change)
  channel       TEXT NOT NULL CHECK (channel IN ('pool','byok')),
  at            TEXT NOT NULL
);
CREATE INDEX usage_ledger_day      ON usage_ledger(day);
CREATE INDEX usage_ledger_user_day ON usage_ledger(user_id, day);
```

`session_owners` is a separate table on purpose: `packages/record`'s `Session`
type does not change, so the JSONL and in-memory stores (and the OSS tests)
stay valid. Only the enterprise directory writes this table, and it is the
only creator of Sessions.

### 4.3 Disk layout

```
GPS_DATA/
├── gps.db                      # SQLite (WAL) — identity + ACL + audit
├── records.db                  # SQLite (WAL) — the research record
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
  /** Enterprise: routes the module owns (auth, admin, invites). */
  registerRoutes?: (app: FastifyInstance) => Promise<void> | void;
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
| Deployment settings, model providers/credentials and prices, MCP catalog, HPC endpoints, user management | | | | ✓ |
| Set daily points, grant bonus points, view usage reports, company cap | | | | ✓ |
| Use the company model pool (points) | ✓ | ✓ | ✓ | ✓ |
| Add a personal key for an approved provider (BYO) | ✓ | ✓ | ✓ | ✓ |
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
loopback-only environment surface (§8.4). The hook and the route-iteration test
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
read is resolved from its environment token (§8.4), never from a global
newest report. The same audit applies to any future in-memory UI context.

### 5.8 Revocation takes effect mid-flight

> Implementation note (2026-12): the run-revocation half IS wired. The service
> decorates a `runRegistry` (`services/transport-service/src/run-registry.ts`)
> that holds each live run's own adapter — the same registry whose key set is
> the one-in-flight-run lock and the per-user concurrency cap. A revocation
> never acquires an environment to find a run (acquisition BUILDS an adapter,
> so it would spawn the child it means to stop); it aborts through the live
> adapter's `abortSession`, which ends the stream and settles the Run `aborted`.
> Member removal and an editor→viewer downgrade abort that user's runs IN that
> Project and release the Project's environment; disabling an account and an
> administrator password reset abort ALL of that account's runs and dispose its
> environments. Each route reports how many runs it stopped (`abortedRuns`).
> NOT implemented: the settle-pipeline membership re-check and an explicit
> "close the revoked user's watch streams" step (the aborted run's stream ends,
> and the watch's next canonical snapshot is read through the ACL).

Removing a member, downgrading a role, disabling an account, or deleting one
must not wait for the next request:

- New requests are refused immediately: the resolver rejects a bumped
  `token_version`, and the directory's `roleOn` returns `null`.
- Active runs of the affected user in that Project are aborted through the
  existing Session-scoped abort; the Run settles `aborted`.
- The settle pipeline re-checks membership before notifying watchers, so a
  late chunk from a removed user cannot reach the UI; the Run is persisted as
  `aborted`.
- The user's open watch streams for that Project are closed; the workbench
  shows the Project as unavailable.
- The cached environment is released (and its dsh child stopped).
- Scheduled tasks authored by the user are skipped at dispatch (§10.4).
- Downloads already completed cannot be recalled; existing copies stay with
  their recipients (stated, not solvable).

## 6 Sharing

### 6.1 Invite by email

**Current release:** the owner enters an email and a role. An EXISTING account
is added directly (`POST /api/projects/:id/members`). An unknown email creates
an email-bound invite (`POST /api/projects/:id/invites`) whose one-time link the
owner copies (`/join?token=…`); the invite is also listed in the invitee's
Projects-pane inbox after they sign in with that address, and only that address
can accept it (`GET /api/invites`, `POST /api/invites/:id/{accept,decline}`).
Accepting is idempotent for the same account. SMTP delivery is not wired — the
link is copied, and the inbox is the in-app channel.

The email-invitation rows (`invites`) store a **hash** of a high-entropy token,
the target email, role, creator, expiry (7 days), and accept/decline timestamps.
A link whose invite is already accepted by the SAME account resolves to the same
membership; any other account gets 404.

The invitee (already authenticated, or after logging in/accepting the account
invitation) sees pending invites in the workbench and accepts or declines:
`GET /api/invites`, `POST /api/invites/:inviteId/accept`,
`POST /api/invites/:inviteId/decline`. Acceptance inserts `project_members`
with the invite's role (an existing membership is never downgraded), marks the
row accepted, and audits it. The whole redemption is one transaction that
re-checks status, expiry, role, and remaining uses, and it is idempotent —
accepting twice returns the same membership instead of duplicating or failing.
An email invite is bound to the verified email; any other account sees it as
not found.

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
- Every change writes an `audit` row. Removing or downgrading a member also
  cancels that user's runs and closes their streams (§5.8); other members'
  Sessions and environments are unaffected.

> Implementation note (2026-12): the audit table and viewer ARE built.
> `audit_log(id, at, actor_id, actor_email, action, target, detail)` is
> append-only (no write/delete route) and lives in the identity SQLite store;
> `audit.ts`'s `auditAction` is called by the enterprise routes for auth (login
> success/failure with the reason, password change), admin (user created/
> disabled/enabled, password reset, role changed), members (added / role
> changed / removed, with the aborted-run count), share links (created/
> revoked — the row id, never the token), invites (created / accepted /
> declined / link accepted), model quota (allowance and price changes) and BYO
> switches (the provider, never the key). The store's `audit` never throws, so
> a failed audit write cannot fail the action it records.
> `GET /api/admin/audit` (manager-only) reads newest-first with `action`/
> `actorId` filters and a capped `limit`; Settings → Users renders the latest
> 100. Project/Session lifecycle is audited too: those routes live in the
> service CORE, so it calls `Backend.audit` (`project.created`/`renamed`/
> `archived`/`unarchived`/`deleted`, `session.created`/`renamed`/`archived`/
> `unarchived`/`deleted`) and the enterprise module supplies the writer as
> `auditAction`. Worktree lifecycle (`worktree.created`/`renamed`/`deleted`) is
> NOT audited yet.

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
namespace. The network namespace stays shared (the harness needs the model
endpoint and the loopback service), but outbound traffic is constrained by the
deployment's default-deny egress allowlist (§2): the namespace hides the
filesystem, the egress policy bounds the network.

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
token's, so it cannot be replayed against another Project. The same token
authenticates the child to the loopback model gateway (§10.6). Because the
service is loopback-only, the token never crosses the network boundary. It is
visible to the agent (it is its own environment), but it confers exactly the
owning user's permissions — no escalation.

### 8.5 Residual risks (stated, not hidden)

- An `editor` can destroy **their own shared Project's** files; that is the
  permission they were granted. Git history, the recycle bin, and audit rows
  are the recovery path.
- The per-user dsh child can read its own BYO key (inherent when a user brings
  one); company provider keys are never in that environment.
- A malicious agent can consume CPU/disk inside its own quota; quotas and the
  LRU cap in §10 bound it, but there is no per-process cgroup yet.
- Egress is allowlisted, not per-process: a company-pool agent can reach only
  the loopback gateway, and a BYO agent can also reach the approved endpoint.
  A compromised agent can still send Project data to those destinations (it
  must, to call a model); it cannot reach arbitrary hosts.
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
  ├─ localBackend(env, plugins)                 → the complete single-user Backend
  └─ module.createBackend(env, plugins, context)
        context = { base, createDirectory() }   ← passed IN, never imported back
        └─ PerUserEnvironmentProvider
              ├─ perUserEnv = deployment env + DSH_HOME, DSH_TRANSCRIPT_DIR,
              │                                  GPS_SERVICE_TOKEN, model/MCP values
              ├─ binding = dshPlugin.localBinding(perUserEnv)   ← dsh translates its own env
              ├─ binding.config.dshBin = "/opt/gps/bin/dsh-sandbox"
              ├─ adapter = dshPlugin.factory.create(binding)
              └─ adapter.init({ binding, recordStore, workspace, env, project, worktree })
```

The context is an ESM-cycle guard, not a convenience: the service dynamically
imports the module while its own entry point is still awaiting, so a VALUE
import of `@gps/transport-service` from the module would deadlock the boot. The
module imports only TYPES from the service; the base backend and the directory
factory arrive as arguments. Its own error classes carry `statusCode` instead
of importing the service's classes.

From the first `run()` onward, the path is byte-identical to single-user: the
shared `SessionRuntime` loop, the adapter's harness child, streaming, tools,
subagents, and the watch. The enterprise module chooses **which environment**
a user gets; it never speaks the dsh protocol.

### 9.3 The three additive changes

| Change | Where | Note |
|---|---|---|
| `DshBinding.dshBin?: string`, forwarded to the SDK launch options | `packages/transport-dsh` | the SDK already supports a caller-provided executable; the adapter simply exposes it. Unset → existing behavior. |
| `EnterpriseModule.createBackend(env, plugins?, context?)` + `EnterpriseContext { base, createDirectory }` | `services/transport-service/src/composition.ts` | the module receives the composed single-user backend and a directory factory; it must not import the service at runtime (ESM cycle). |
| Absolute per-user paths (home, transcript, sandbox wrapper) must be allowed in `DshBinding` | `packages/transport-dsh` | already strings; only the hosted module fills them. |

The dsh child plugins (`bridge`, `project`, `cron`, `hpc`, `worktree`, MCP
patch) are unchanged. The mount list must include their patch/socket
directories (the adapter creates them under a per-launch temp dir); this is a
P1 verification item, not a code change to the plugins.

### 9.4 What must not be reused

The base `LocalEnvironmentProvider` now keys environments by
`(principal.tenant, projectId, worktreeId)`: a single-user install has one
constant principal, so its cache is still per worktree, while a hosted install
gets one adapter per user and worktree. The base provider calls the enterprise
`environmentEnv(principal, projectId, worktreeId)` before `localBinding`, which
is where the per-user `DSH_HOME` and transcript dir enter the runtime's own
variable vocabulary — the runtime still translates them. The sandbox then mounts
only that user's home. An LRU cap for the per-user children is a later slice
(they stay warm for now).

## 10 Environments, quotas, background work

### 10.1 Per-user environments and the LRU

> Implementation note (2026-12): the per-user cache exists (one adapter per
> principal + worktree); the LRU caps and idle timeout below are NOT implemented
> yet — a child stays warm until it is released (project delete/archive) or the
> service restarts.

- Cap: 3 live environments per user, 12 deployment-wide (configurable).
- Idle timeout: 30 minutes without a run; eviction calls
  `adapter.abort`/`dispose` gracefully, then kills the child.
- An evicted environment is rebuilt on demand (a harness cold start is
  seconds). LRU state is in memory; a restart starts empty.
- `release(principal, projectId)` still works (project deletion/archive) and
  drops every environment of that Project.

### 10.2 Per-user DSH_HOME

`GPS_DATA/users/<userId>/dsh/` holds `settings.yaml`, `.credentials.yaml`,
history and skill caches. **Company provider credentials are never written
here.** The service keeps them and exposes a loopback model gateway (§10.6);
the user's settings point the company route at that gateway. The home holds
only the user's default-model choice and, when BYO is enabled, their own key
(in the harness home or the child's environment). Files are `0600`, owned by
the service user.

> Implementation note (2026-12): the model gateway IS built. With a runtime that
> exposes the `modelRoute` seam (dsh does), a fresh user home receives only
> `settings.yaml`; `.credentials.yaml` is neither copied nor kept (an earlier
> copy is removed), and the child's route points at the loopback gateway with a
> per-environment token. A runtime without that seam falls back to the
> pre-gateway copy of both files.

### 10.3 Quotas

> Implementation note (2026-12): the per-user concurrent-run cap IS enforced in
> the transport route (`GPS_MAX_RUNS_PER_USER`, default 2; another session gets
> 429), and the environment cache IS bounded per user
> (`GPS_MAX_ENVIRONMENTS_PER_USER`, default 4). Eviction is LRU within one
> principal and skips any environment with a live run — the cache never cuts a
> streaming answer to honour the cap (it may be exceeded by the busy set).
> The **per-user storage quota** IS enforced at upload admission
> (`GPS_USER_STORAGE_BYTES`, default 5 GiB): `createWorkspaceQuota` sums the
> on-disk size of every Project the user can reach (the agent writes through its
> own tools, so only a directory walk tells the truth), caches it for 60 s, and
> RESERVES each declared upload so a burst cannot each pass against one cached
> total; over-limit answers 507. A streamed upload without `Content-Length` is
> charged the upload cap, so a chunked body cannot step around it. The 100 MB
> per-upload cap remains deployment-global; a per-Project quota is NOT
> implemented.

Through the existing `QuotaPolicy` seam plus transport counters:

| Limit | Default | Answer |
|---|---|---|
| concurrent runs per user | 2 | 429 |
| upload size / per-user workspace bytes | 100 MB / 5 GB ✅ | 413 / 507 |
| per-Project workspace bytes | 20 GB | 507 |
| live environments (per user / total) | 3 / 12 | LRU eviction |

The in-flight run lock stays per Session (409), unchanged.

### 10.4 Cron

`.gps/cron/<id>.md` remains the task document (docs/adr/0017) and stays
Project-visible (editor can edit, viewer can read). The frontmatter gains an
optional `author` (user id), written by the cron plugin from the environment
identity. The scheduler resolves the **author's** principal per task and runs
in the author's environment/quota; the run's model usage is charged to the
author's daily points (§10.6). A task whose author left the Project is skipped
and logged. Legacy tasks with no author fall back to the Project owner.
This replaces today's single `cronPrincipal` (which resolves to `null` in
hosted mode, making the scheduler a no-op).

### 10.5 HPC

Endpoints/SSH credentials are deployment resources (manager-only). Submitting,
canceling, logs and staging are Project writes (editor+). The job ledger is
Project-shared; the poller is unchanged. `hpc_*` tools authenticate with the
environment token and the route's ACL does the rest.

### 10.6 Model quota management — points, BYO keys, company cap

> Implementation note (2026-12): **channels 1 and 2 are implemented.** Channel 1
> (company pool) checks the user's remaining daily points and the company cap
> before forwarding, and charges the response's usage into `usage_ledger`
> (`ceil(tokens/1000) * price`, default 1/1 point per 1k, tables
> `user_allowances` / `model_prices`). Channel 2 (BYO) stores the user's key in
> their own harness home through the runtime model admin (`user_byo_providers`
> records the switch); when the ACTIVE provider is BYO, the environment builder
> skips the gateway, so the call uses the user's key and charges no points.
> The admin Settings → Users tab shows today's used/remaining, edits the daily
> grant, and edits model prices; the per-user concurrent-run cap is enforced by
> the transport route. The gateway charges after the response, so a call that
> crosses zero still completes (a bounded overshoot); later calls are 429.

Three channels, one ledger:

1. **Company pool (points).** Company provider credentials stay in the
   service. A loopback **model gateway** (part of the enterprise module, not a
   second deployment) injects the provider key: each child is configured with
   the gateway URL and its environment token, never the real key. The gateway
   checks the user's remaining points and the company cap at every model call,
   forwards to the approved endpoint, and refuses when the pool is exhausted.
   The administrator sets a daily grant per user (default 100; a missing row
   uses the deployment default) and a price per 1k input/output tokens per
   model (`model_prices`). After a run settles, the service reads `provider`,
   `model` and `usage` from the run's `parameters` (`usage` carries
   `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`,
   already written by the dsh adapter) and charges
   `ceil((inputTokens + cacheReadTokens + cacheWriteTokens)/1000)*inPrice +
   ceil(outputTokens/1000)*outPrice`; prompt traffic is charged at the input
   price even when cached (conservative; the ledger keeps the buckets). The
   charge is written in the SAME transaction as the Run row (the enterprise
   store's `addRun`). Points reset at midnight in the deployment timezone and
   do not carry over. For v1 the gateway speaks the OpenAI-compatible endpoints
   the deployment uses; another protocol is a gateway adapter, not a core
   change.
2. **BYO key.** A user may enable their own key for an **approved** provider
   endpoint in their own settings — a per-user, per-provider switch recorded in
   `user_byo_providers`: once enabled, that user's runs on that provider use
   their key and are not charged to the pool. The key lives only in that user's
   private harness home (0600) or the child's environment, never in the
   database or audit log; the administrator cannot read it through the UI.
   Usage is recorded in the ledger with `channel='byok'`. The egress allowlist
   still applies: BYO means "my key for the company's approved endpoint", not
   "my endpoint".
3. **Administrator controls.** Adjust a user's daily points, grant a one-off
   bonus, disable the company pool for a user (BYO only), and view per-user
   usage. A deployment-wide daily cap (sum of pool charges) protects the
   company's key budget; when it is exhausted, new pool calls are refused and
   the message names the company pool, not the user's grant.

Honest limits (v1): enforcement is per model call, so the call that crosses
zero still completes and is charged (a bounded overshoot); later calls are
refused and the run ends with a quota error. A mid-run abort charges the usage
reported so far. A runtime that reports no usage (openclaw today) cannot be
metered: its runs are recorded with zero points and flagged for the
administrator. A BYO run is not throttled by the gateway (it is the user's own
key), only recorded.

## 11 Workbench surface

| Location | Change |
|---|---|
| `app/login/page.tsx` | email + password; redirect back to `?next=` after login |
| top bar | user menu: name, role, password change, logout |
| Projects pane | sections "My Projects" / "Shared with me", role badge; create button |
| members dialog (owner) | invite by email, role select, remove, transfer ownership, share-link create/revoke, leave Project |
| invite inbox | pending invites (accept/decline), and `?join=` consumption |
| Settings → Model | user sees today's remaining points, model prices, their default model, and a BYO key field (approved endpoints only); company providers/credentials and prices are admin-only |
| model selector | shows remaining daily points; refuses a pool run when the grant or company cap is exhausted |
| Settings → MCP/HPC | admin-only tabs; project binding still owner-editable if it needs no credentials |
| Settings → Skills | project skills installed by editor+; global roots read-only |
| Settings → Users | manager-only: create an account, disable/enable, change role, reset password |
| top bar → account menu | signed-in name/role, change password, log out (hosted only) |
| file editor | ETag save, 409 dialog (overwrite / save as copy / discard), "last modified by" |
| admin pages | usage reports, company cap, audit log (model quota slice) |
| `lib/service-proxy.ts` | cookie→Bearer helper, `etag` in forwarded response headers |

A failed call with 401 anywhere sends the user to login with the current
scope preserved. 403/404 render the usual not-found/permission copy without
revealing which Project exists.

## 12 Operations and security checklist

1. **Auth**: argon2id; JWT verified on every request with `token_version`
   revocation; generic login failures; rate-limit and lockout; audit of
   failures. No credentials or conversation content in audit rows.
2. **Authorization**: one principal-aware directory + one scoped workspace
   boundary; deny-by-default route declarations that fail at startup; 404 for
   non-members; route-iteration test; revocation takes effect mid-flight
   (§5.8).
3. **Privacy**: session/run/subagent reads filtered by owner; per-user
   environment keys; active-structure per user; per-user `DSH_HOME` 0600.
4. **Filesystem**: bwrap per environment; startup probe required; no sibling
   Projects in the mount table; per-user uid as defense in depth.
5. **Network**: default-deny egress allowlist (approved model endpoints +
   internal service); BYO keys restricted to approved endpoints; no arbitrary
   outbound access from an agent.
6. **Transport**: every hop through `service-proxy.ts`; cookie→Bearer in one
   helper; `if-match`/`etag` relayed; `Set-Cookie` relayed as a LIST (Node's
   array-valued header — a string-only copy drops the session cookie and loops
   the login back); service never exposed beyond loopback.
7. **Secrets**: `GPS_AUTH_SECRET` from the environment; company provider keys
   only in the service (injected by the loopback model gateway, never copied
   into a user's home); BYO keys only in the owning user's home, never in the
   database or audit log; never logged, never in the image.
8. **Abuse**: run/upload/storage quotas; model points ledger with a
   deployment-wide daily cap; LRU environment cap; cron author binding;
   manager-only deployment settings.
9. **Audit**: login, invite/share changes, membership changes, Project delete,
   settings changes, allowance changes, admin actions — IDs and outcomes
   only.
10. **Backup/restore**: nightly `sqlite3 .backup`, `tar` of `projects/` and
    `users/`, retention doc, and a restore drill in `deploy/README.md`.
11. **Upgrades**: image tags; migrations on startup in one transaction; the
    compose stack is restarted as a unit. One service replica.

## 13 Phases

| Phase | Scope | Acceptance |
|---|---|---|
| **P1 foundation** | enterprise package + SQLite store; auth routes/login page; JWT resolver; principal-aware directory; scoped workspace ACL; deny-by-default guard; per-user DSH_HOME; environment tokens; active-structure per user; **bwrap sandbox + egress allowlist + startup probes** | user A cannot read/list/use B's Project or session through any route; an agent's `ls ..` sees no other Project and an arbitrary outbound host is unreachable; the single-user suite stays green |
| **P2 sharing** | invites, email-less invite links, share links, members dialog, inbox, roles, transfer/leave, **mid-flight revocation**, audit | viewer has no write affordance or route; a revoked link is 404; removing a member stops their running turn and closes their stream; role changes audited |
| **P3 collaboration** | Project git init, auto-committer, ETag + 409 dialog, touch ledger, save-as-copy | two concurrent saves: the second gets 409 with attribution; history can restore either version |
| **P4 quotas & admin** | run/upload/storage quotas, LRU eviction, **loopback model gateway, model points ledger, daily grants, BYO keys, company cap**, admin pages, usage reports, audit viewer | over-quota requests answer 429/507; a long idle period leaves no orphan child; the gateway refuses a pool call after the grant is exhausted; a BYO key bypasses the gateway and the pool; the company cap refuses new pool calls; the daily reset is verified; company keys are absent from every user home |
| **P5 deployment hardening** | compose + Caddy + backup/restore drill, AppArmor/userns notes, bwrap uid layer, egress config packaging, release | intranet URL works end to end; restore drill documented and executed |

P1 is the first deployable demo; P2 must land before real colleagues share a
server, because it is what makes sharing safe.

### 13.1 Migrating an existing single-user installation (skip for a new deployment)

1. Back up the JSONL record (`RECORD_STORE_PATH`) and `PROJECT_ROOT` first;
   keep the originals untouched until verification passes (rollback is
   pointing the old deployment back at them).
2. Create the accounts before importing, so ownership can be assigned to a
   real user. The administrator assigns every existing Project an owner;
   Projects that cannot be assigned yet are owned by the administrator until
   claimed, so no row is left without a member.
3. Import Projects, Sessions, Runs and transcripts preserving ids and
   `createdAt`. Set `session_owners` to the assigned owner (or the
   administrator for unassigned rows), so the privacy rules apply from the
   first login.
4. Copy each workspace into `GPS_DATA/projects/<projectId>/`; run `git init`
   and the first commit when it is not already a repository (the
   auto-committer's baseline).
5. Verify record counts, ownership, and a sample of file checksums; log in as
   two users and confirm each sees only their own and shared Projects.
6. Rehearse the whole import and a database + file-store restore together on
   a copy before the production cutover.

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
  - points: charge from `Run.parameters.usage`, daily reset, company cap,
    BYO bypass, disabled pool, bounded overshoot charged;
  - model gateway: refuses a pool call when the grant is exhausted; company
    keys are absent from user homes; BYO calls bypass the gateway;
  - revocation: member removed mid-run → run aborted, late output rejected,
    watch stream closed, scheduled task skipped;
  - invites: idempotent acceptance, wrong email, expired/revoked/concurrent
    redemption;
  - sandbox: a probe child cannot see a sibling Project directory, and an
    arbitrary outbound host is unreachable (Linux CI job, skipped where bwrap
    is unavailable);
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
6. Default daily points (100) and per-model prices are placeholders; confirm
   them against the company's provider contract and typical run costs before
   the first real deployment.
7. BYO keys: confirm compliance permits them, and fix the approved endpoint
   list — the egress allowlist depends on it.
8. Usage-ledger retention: keep rows forever (small) or roll up after N
   months; the admin report only needs per-day totals.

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
- **Points** — the company pool's unit. A daily grant per user; each model has
  a price in points per 1k tokens; a settled run is charged from its recorded
  usage.
- **BYO key** — a user's own provider key for an approved endpoint. Stored in
  that user's private home, never charged to the company pool, never visible
  to others.
- **Model gateway** — a loopback listener inside the service that holds the
  company provider key, authenticates the child by its environment token,
  checks the remaining points, and forwards model calls. The key never enters
  a user's home.
- **Egress allowlist** — the deployment's default-deny outbound network
  policy: only approved model endpoints and the internal service are
  reachable from the service container (and therefore from every agent).
- **RuntimePlugin** — the runtime seam's registration record: name, factory,
  `localBinding(env)`, optional model/Project hooks. The service uses it
  without importing the runtime package.

## Appendix B — change list

| File / package | Change |
|---|---|
| `services/transport-service-enterprise` (new) | auth, SQLite store, directory, ACL, environment provider, sandbox wrapper integration, loopback model gateway, quotas, model points ledger/allowances, auto-committer, admin routes |
| `services/transport-service/src/directory.ts` | `RecordDirectory` methods take `Principal`; optional `roleOn` |
| `services/transport-service/src/composition.ts` | `Backend.directory?`, `createBackend(env, plugins?)`, sandbox/egress probe hooks |
| `services/transport-service/src/project-scope.ts` | membership enforcement on acquire; `requireWrite`/`requireManage`; revocation checks |
| `services/transport-service/src/server.ts` | route access declarations; skills gate; cron per-author principal; active-structure keying; points pre-check and settle charge; allowance/admin routes |
| `packages/cron` (codec) | optional `author` frontmatter field |
| `packages/transport-dsh/src/binding.ts` | `dshBin` field |
| `apps/web/lib/service-proxy.ts` | cookie→Bearer helper; `etag` forwarding |
| `apps/web` (new pages/components) | login, user menu, members dialog, invite inbox, admin pages, model points/usage settings, 409 dialog |
| `deploy/` (new) | compose, Caddyfile, `egress.conf`, env example, backup/restore docs |
| tests | enterprise ACL/auth/store/sandbox/points/revocation suites; route-iteration test |
