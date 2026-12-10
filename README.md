# Generative Protein System

> 中文: [README.zh.md](./README.zh.md)

## Overview

Generative Protein System is an agentic research workbench for protein design. It brings structure and sequence analysis, scientific tools, remote computation, and research records into a shared project environment. Researchers can conduct analyses through conversation, inspect evidence in structure and sequence views, and retain files and analytical histories for subsequent work.

It supports browser access and desktop clients for Windows, macOS, and Linux.

## Installation and quick start

### Prerequisites

- Node.js 22.12+
- npm and Git
- `dsh` installed and available on PATH

Model provider, model, endpoint, and credentials are configured in the
workbench **Settings → Model** after the application starts.

### Web application

Install dependencies and build the packages, service, and web app:

```bash
npm install
npm run build
npm run build -w @gps/web
```

Create `services/transport-service/.env` from the
[configuration example](./services/transport-service/.env.example):

```dotenv
PROJECT_ROOT=/absolute/path/to/projects
```

All model configuration lives in **Settings → Model**: add a provider
(DeepSeek, a built-in provider, or a custom OpenAI-compatible endpoint), enter
its API key, then pick one of that provider's models. This writes dsh's own
model configuration, so dsh and the workbench always agree. A model change
applies to the next turn; wait for active runs to finish before switching.

Start the service and web app in separate terminals:

```bash
npm start -w @gps/transport-service
npm start -w @gps/web
```

Open <http://127.0.0.1:3000>. If no model provider is configured yet, open
**Settings → Model** and add one.

Natural-language structure analysis also requires the
[MolQL tool plugin](./packages/plugins/molql-tool-dsh/README.md). External
scientific services and remote computation are configured in the workbench's
MCP and HPC settings.

### Company server (multi-user)

To host one deployment for a team, enable the in-repo multi-user module. Each
person signs in from a browser; Projects are private by default and shared
through members or invite links; every agent process runs inside a bubblewrap
sandbox.

```bash
npm install
npm run build:server   # packages, service, and the production web build
cp services/transport-service/.env.example services/transport-service/.env
# fill in the "Company server" sections: GPS_ENTERPRISE_MODULE,
# GPS_AUTH_SECRET, GPS_BOOTSTRAP_ADMIN_EMAIL/PASSWORD, GPS_SANDBOX=on
npm run start:server   # service on loopback + web on :3000
```

Ports live in the same `.env`: `PORT` (service), `WEB_PORT` (web, default 3000),
`HOST` (web bind address, `127.0.0.1` by default), and `TRANSPORT_SERVICE_URL`
(where the web `/api` proxy finds the service). `npm run start:server` loads
that file, so no shell prefix is needed; an exported variable still wins, e.g.
`WEB_PORT=3010 npm run start:server`.

Open `http://<server>:3000` and sign in with the bootstrap administrator, then
create accounts in **Settings → Users** (manager only). The service port stays
loopback-only — put a TLS reverse proxy in front of the web port for a real
deployment. Linux needs `bubblewrap`; the service refuses to boot without a
working user namespace (`GPS_SANDBOX=off` is evaluation-only). The outbound
allowlist is configured at the deployment boundary; set `GPS_EGRESS_ENFORCED=1`
once it is in place.

The model provider key stays in the server's **Settings → Model** (dsh
configuration), not in `.env`: each user's agent calls a loopback model gateway
that injects the company credential, so a colleague never receives it.

The personal flow (`npm run dev` or the desktop app) is unchanged and never
loads the multi-user module.

### Desktop client

The desktop client requires Git for worktrees. It starts its own local service
and web server.

Build the installer on the target operating system:

```bash
npm install
npm run pack -w @gps/desktop
```

The installer is written to `apps/desktop/release` (Windows NSIS, macOS DMG,
Linux AppImage or DEB). Install and open it; no further terminal command is
needed. On first use, add a provider in **Settings → Model** if none is
configured.

## Features

### Research dashboard

The workbench brings agent conversations, file viewing, and research activities into one interface. Central tabs display molecular structures, sequence alignments, and analysis files, while the side panel provides access to project files, subagents, scheduled tasks, and Compute Jobs. Researchers can inspect data, track execution progress, and review results alongside the conversation.

![Research dashboard with conversation, sequence alignment, and activity panels](./images/fig-dashboard.png)

*Figure 1. Research dashboard with the agent conversation on the left, a sequence alignment in the centre, and project files and research activities on the right.*

### Projects and research records

Each project brings together data, scripts, analytical outputs, and sessions. Worktrees separate alternative analyses into independent checkouts; sessions in the same worktree use a common working directory.

Sessions preserve messages and tool calls, subagent records retain delegated activities and results, and remote Compute Jobs are stored at the project level. The agent can also maintain a `PROJECT.md` brief with research objectives, progress, findings, and open questions to support continuity across sessions.

### Structure and sequence analysis

The integrated Mol* structure viewer supports natural-language selection, highlighting, and focusing. For example, ask the agent to show residues within 4 Å of a ligand or analyse non-covalent interactions involving a selected region.

![Natural-language requests and the MolQL structure analysis workflow](./images/figure-molql.png)

*Figure 2. MolQL interaction workflow: the agent translates natural-language requests into selection expressions for structure visualisation and geometric measurements.*

You can also select residues or atoms directly in the 3D view, insert their references into the conversation, and request distance, angle, or dihedral measurements. Results appear in both the conversation and the structure view.

![Selecting residues in the structure viewer and measuring their distance](./images/fig-molql.png)

*Figure 3. Interactive distance measurement: residues selected in the structure viewer are referenced in a request, with the result shown in both the conversation and the 3D view.*

The multiple-sequence-alignment viewer supports formats including Clustal, Stockholm, FASTA, and A3M. It displays conservation and gap patterns and lets you reference sequence positions in the conversation for analysis alongside structural evidence. These statistics describe sequence variation in the alignment and do not directly predict mutation tolerance.

### Skills and MCP

Skills provide reusable procedural guidance for tasks such as input preparation, tool use, and result checking. Global Skills can be shared across projects, while project Skills retain conventions for a particular investigation.

![Retrieving the SMILES representation of UDP-glucose with a PubChem search Skill](./images/fig-skill.png)

*Figure 4. Skill example: the agent follows PubChem search guidance to retrieve the SMILES representation of UDP-glucose and save the results.*

MCP connects external tools and data services, such as literature search, database queries, and prediction services. Available capabilities depend on the configured servers. Both Skills and MCP can be managed through the workbench settings.

![Retrieving glycosyltransferase literature through an MCP service](./images/fig-mcp.png)

*Figure 5. MCP example: the agent calls a literature search service to retrieve publications related to glycosyltransferases.*

### Remote computation

Generative Protein System connects to Slurm clusters and remote Linux hosts. The agent can submit scripts or commands, inspect execution status and logs, request cancellation, and transfer input and output files as needed. Scientific software must be prepared on the remote system.

Each submission creates a persistent Compute Job record containing the submitted computation, remote identifier, and execution state. Researchers can inspect jobs in the workbench after the initiating session has ended.

![Remote Boltz structure prediction with job records, logs, and results](./images/fig2d.png)

*Figure 6. Remote computation example: a Boltz structure prediction with its Compute Job record, execution logs, and retrieved output files.*

## License

Generative Protein System is licensed under the [Apache License 2.0](./LICENSE). Third-party dependencies retain their respective licenses.
