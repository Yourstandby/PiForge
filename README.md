<div align="center">

<img src="./public/logo.svg" width="96" alt="PiForge" />

# PiForge

**A quiet three-column workbench for the Pi coding agent**
*Local-first desktop workbench for the Pi coding agent — multi-session, multi-agent, collaborative, cache-aware.*

**English** · [简体中文](./README.zh-CN.md)

[![Release](https://img.shields.io/github/v/release/Yourstandby/PiForge?sort=semver)](https://github.com/Yourstandby/PiForge/releases)
[![CI](https://github.com/Yourstandby/PiForge/actions/workflows/ci.yml/badge.svg)](https://github.com/Yourstandby/PiForge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Pi Core](https://img.shields.io/badge/pi--coding--agent-1.8.0-111)](https://github.com/earendil-works/pi)

v0.14.0 · Windows / macOS / Linux · Pi Coding Agent bundled, nothing else to install

</div>

---

## What is this

Agents work fine in a terminal — until you have three projects open, want to see exactly how many tokens are burning, want to stop a write mid-flight, or want the agent to spin up two read-only researchers on its own. That is where a terminal starts to pinch.

PiForge moves the whole loop into a native window:

- **Left column**: projects grouped by working directory, plus their session history
- **Center**: multi-tab conversations, live streaming, queued follow-ups
- **Right column**: file tree and viewer, built-in browser, terminal, Git, agent fleet, orchestrator, collab board, plugins

The main agent writes code; sub-agents only read and research, each with an isolated context. Inference, file access and session logs all stay on your machine.

---

## Features

### Sessions and workbench

| Feature | What it does |
|---|---|
| **Multi-tab chat** | Run several sessions against one project in parallel — switch, close and restore tabs |
| **Projects you control** | Projects are grouped by CWD automatically; rename or hide them from the sidebar. Only local preferences change — no session is deleted, no directory is touched |
| **Two kinds of branching** | Physical fork (a separate session file) and in-session rewind, with a branch navigator to compare different attempts |
| **Session export** | Export any session to HTML or Markdown for archiving and sharing |
| **Checkpoints and bundles** | `npm run checkpoint` pins the workspace (tracked + untracked) to `refs/piforge/checkpoints/*` without touching your index; `npm run session:bundle` writes one JSON file — transcript, patch, environment, reproduce commands, secrets redacted, per-item sha256 — and `npm run grants` prints what that session was allowed to do |
| **Right-hand workspace** | File tree / viewer, built-in browser with per-domain permissions, terminal, Git panel (worktrees, branch clones), fleet, orchestrator, plugins, MCP resources |
| **Native shell** | Lives in the system tray, asks before closing (minimize to tray or quit, choice remembered), checks for updates |
| **Appearance and language** | Light / dark / Glacier themes, Chinese / English UI (follow-system supported). Every visible string — chat, panels, settings, watchdog, badges, host-side conclusions — goes through one dictionary, so switching language leaves nothing behind (v0.12.4) |

### Context and cost

- **Cache-friendly plan mode**: the tool declaration is decided by the preset alone, and the plan section is injected as a trailing `display:false` message — flipping between plan and execute keeps the request prefix byte-identical, so history is never resent wholesale (v0.12.1).
- **Context visibility and compaction**: a ring gauge for occupancy plus a four-part summary; the compaction summary is always Chinese and by default only takes over the body.
- **Token ledger**: sums only real `usage`, isolated per session; during streaming, no number is shown until there is one. Values are exact below 1000 and abbreviated to one decimal at or above (`2.9K` / `69.8K`).
- **No-progress watchdog**: lights up only after 90 seconds without meaningful progress (presets 90 / 120 / 300 / 600 s), so long jobs are no longer killed by mistake.
- **Measurable budgets**: `npm run measure:prefix` / `measure:long-session` / `measure:increment` report prefix hit rate and per-turn increment; numbers are archived in `docs/measurements/`.

### Modes and safety boundaries

- **plan / ask / full**: plan can only read — writes are rejected during execution (reason `Plan mode: planning only`); ask confirms sensitive tools first; full runs unrestricted. The mode persists with the session.
- **Tool presets**: `none` / `default` / `full`, deciding which tools the model can even see.
- **File authorization chain**: scope is validated against authorized roots plus a path policy, and "file does not exist" is reported separately from "outside the sandbox".
- **codemode defaults to `only`**: scripts run inside a sandboxed worker; full capability is not granted by default.
- **Native bridge for extension UI**: extension confirm / select / input / editor / notify render as native dialogs instead of falling back to the terminal.

### Multi-agent

- **Sub-agents**: `spawn_agent` creates read-only researchers with their own context; results are tagged with whether test/build evidence exists, so unverified output is never presented as verified.
- **Persistent fleet**: `herdr_*` tools manage long-lived agents, each with its own session and state.
- **Orchestration**: parallel workers run in isolated Git worktrees and report back with their changed files. A worker gets **no shell unless the spawner passes `allowBash`** (a worktree is a working directory, not a sandbox), and `orchestrator_merge_back` / the host `orchestrator.merge` channel brings finished work home: `--no-ff`, automatic `merge --abort` on conflict, finished workers only.
- **Collab workspace**: flip a session to "collab" and the right pane becomes a task flow — Director / Coder / UI / QA / Ops, each showing what it is actually doing — while the gate decides deliverability from facts. Mechanics, defaults and the board protocol are in [Collaboration](#collaboration) below.
- **Observability**: badges for running tools, tool-call statistics, and stream health hints (reconnect and handshake failures are reported separately). A stream that dies silently (no pending `agent_end`, 90 s without progress) is aborted and the message retried instead of blocking every later prompt; incremental events from an abandoned round are dropped for 3 s so they cannot splice into the new bubble.

### Extension ecosystem

- **MCP**: two config levels — global `~/.pi/agent/mcp.json` and per-project `<cwd>/.pi/mcp.json` — with visual add/remove and resource browsing.
- **Skills / Extensions / Plugins**: one UI for enabling, diagnostics and installation.
- **Models and providers**: switch models at any time, auxiliary models for small chores, automatic routing, custom OpenAI-compatible providers.
- **Swappable Pi core**: the three `@earendil-works/pi-*` packages are pinned to exactly 1.8.0, and versions can be inspected and switched from the UI.

---

## Collaboration

A terminal gives you one agent and one conversation. PiForge lets a session be a small crew — and,
more importantly, a place where the crew's facts agree with each other.

| Concept | What it is |
|---|---|
| **Seats** | Director / Coder / UI / QA / Ops. Each seat has a card (`seat-config.json`: name, system prompt, tool allow-list), its own session and a state badge. A seat is a persistent fleet agent or a temporary sub-agent |
| **Blackboard** | An append-only board (`note / claim / question / answer / artifact / task / grant`) that people, the main agent and every sub-agent write to. It is the collaboration record — not the transcript |
| **Dispatch** | An `assign` on the board starts a real agent. Decided on the host side, so it works with the panel closed; idempotent per `(seq, seat)` |
| **Gates** | Admission, artifact, command, delegate and human-approval gates. They answer "is this deliverable" from facts, not from prose |
| **Loop** | `loop_run` plans, dispatches, verifies and merges on an `integration/<id>` branch, and stops for exactly five reasons |

### Ground truth is a board, not a chat

- **One `seq`, one authority**: the host numbers entries. Sub-agents and fleet agents write locally;
  agents outside the host process go through the remote channel, so two writers cannot allocate the
  same number and break the cursor.
- **Scope folds to the spawner**: a sub-agent's writes land on the session that spawned it while keeping
  its own author identity. Without this, four workers each own a board and nobody sees anybody.
- **Claims are leases**: a claim holds a file range, `-` releases it, an expired lease can be taken
  over. Grants (`cap:<agentId>:<skill|mcp>:<id>`) become the capability table handed out at dispatch
  time — the panel and the runtime read the same records, so "granted" and "allowed" cannot diverge.

### Small work is queued, not spawned

`serial-change` jobs (changing one line is one of them) go into a per-seat serial queue instead of
paying an agent cold start every time. When a job exceeds its budget it is marked `stalled` and
reported; the queue **does not open the next job on its own** — two writers on one checkout mix files
together in a way you cannot roll back.

### Gates decide from facts — and the default is "do nothing"

| Gate | Question | Default |
|---|---|---|
| Admission | Every sub-agent carries verification evidence, the board holds a deliverable, no open question, nothing still running | on in collab |
| Artifact | The contract's files exist — a green `verify` never proves a file was written | on |
| Command | The verify command actually passed | on |
| Delegate | This turn crossed two top-level directories without dispatching anyone. Bypassed, it still leaves a solo-audit entry on the board | **off** (`solo:<reason>` in refs is the way out) |
| Human approval | Someone has to say yes | persisted to disk |

The approval gate is a **recoverable state**, not a pause button: a restart, another session or a
person returning ten minutes later all find the same pending approval.

### The loop runs unattended, and stops on purpose

`loop_run` never touches your branch — it merges into `integration/<projectId>`. It defaults to
`dryRun` (schedule and trace, write nothing) and stops only for `complete`, `awaiting-approval`,
`stalled`, `budget-exhausted` or `integration-verify-failed`. `replan --apply` is a preview until
applied.

### The workspace shows conclusions

- The middle pane unfolds each turn's **first paragraph** and folds the rest — a turn that is still
  streaming or that contains a tool failure is never folded.
- The left stream collapses one agent's consecutive calls into a **turn segment** (180 s window: first
  tool, count, failures, elapsed); failures are expanded by default.
- Plan progress rides on the composer ("step 3 / 7 — what it is doing"), admission checks list only the
  stuck rows, and every collab colour comes from a token.

**Try it**: switch a session to collab → state a goal ("move the auth check into middleware") → the
dispatcher assigns it to a seat, or write `assign` on the board yourself. Nothing spawns until you do.

---

## Latest release v0.14.0

Theme: **a session can be a crew — seats, one blackboard, and gates that decide from facts.** Everything is opt-in: a session that never enters collab behaves exactly as it did before.

- **Seats**: Director / Coder / UI / QA / Ops, each with a configurable card, its own session and a state badge; `serial-change` jobs are consumed by a per-seat serial queue, and a stuck job is marked `stalled` instead of being replaced.
- **Blackboard as the only ground truth**: append-only `note / claim / question / answer / artifact / task / grant`, one `seq` authority in the host, sub-agent writes folded to the spawning session, claims as leases, grants as the capability table actually handed out.
- **Deterministic dispatch**: an `assign` becomes a real agent, decided host-side (works with the panel closed), idempotent per `(seq, seat)`.
- **Five gates**: admission, artifact, command, delegate (off by default, `solo:<reason>` to pass) and a human-approval gate that is persisted rather than an in-memory pause.
- **Unattended loop**: `dryRun` by default, merges into `integration/<id>`, stops for exactly five reasons.
- **Conclusions, not chatter**: turns folded to their first paragraph (failures and live turns never folded), turn segments in the left stream, plan progress on the composer.
- **One send path**, "not delivered" instead of a forever-spinning "sending…", cold-start replies renamed `dispatched`, one settings shell, raw hex values turned into tokens.

Full changes: [CHANGELOG.md](./CHANGELOG.md) · [docs/releases/v0.14.0.md](./docs/releases/v0.14.0.md)

---

## Install

Download the installer for your platform from [Releases](https://github.com/Yourstandby/PiForge/releases):

| Platform | Artifact | First run |
|---|---|---|
| Windows | `PiForge-Setup-x.y.z.exe` (installer) / `PiForge-x.y.z-win-x64.zip` (portable) | If SmartScreen blocks it, choose "More info → Run anyway" |
| macOS | `PiForge-x.y.z-mac-universal.dmg` / `.zip` (Universal, Intel + Apple Silicon) | Right-click → Open, or `xattr -dr com.apple.quarantine /Applications/PiForge.app` |
| Linux | `PiForge-x.y.z-linux-amd64.deb` | The deb is unsigned and needs `sudo dpkg -i`; auto-update goes through `latest-linux.yml` |

> The installers are not code-signed yet, so the OS will block them — this is expected. Use the steps above to trust them manually.

## Run from source

Requires **Node 24** (same as CI) and npm. Windows / macOS / Linux all work.

```bash
git clone git@github.com:Yourstandby/PiForge.git
cd PiForge
npm install

npm run dev                 # browser mode: http://localhost:30141 (HMR)
npm run dev:electron:hot    # Electron window + HMR (reuses a running next dev)
npm run dev:electron        # Electron window against the out/ static export
npm run setup:hooks    # one-time: pre-commit gate (verify --precommit)
```

> `dev:electron` loads the static export in `out/`. If `out/` is older than `app/ components/ lib/ hooks/ public/`, a pre-flight guard fails loudly and tells you to run `npm run build:static` first — otherwise you would keep debugging against a stale UI.
> To warn without blocking: `PIFORGE_SKIP_STATIC_FRESHNESS=1`.
> For save-and-see UI work use `dev:electron:hot`: the window attaches to the **same** `next dev` (`next dev` holds a single-instance `.next/dev/lock`, so a second one always fails to start) and HMR works inside the desktop shell. The script also strips `ELECTRON_RUN_AS_NODE` / `PIFORGE_AGENT_*` inherited from PiForge's built-in terminal (`PIFORGE_DEV_KEEP_HOST_ENV=1` to keep them).
> Editing `agent-host/*.ts` under `npm run dev` rebuilds and restarts the host automatically; the renderer reconnects.

Common scripts:

| Script | Purpose |
|---|---|
| `npm run dev` / `dev:electron:hot` / `dev:electron` | Browser / desktop (HMR) / desktop (static export) dev mode |
| `npm run build:static` | Next static export into `out/` |
| `npm run build:agent-host` / `build:electron` | Build the host / main process |
| `npm run dist` | Full build (static export + host + Electron + installers + smoke) |
| `npm run verify` | Single verification entry (`--changed` by default, `--full` as the merge gate) |
| `npm run setup:hooks` | Install the pre-commit gate (`verify --precommit`) |
| `npm run checkpoint` | Pin the workspace (tracked + untracked) to `refs/piforge/checkpoints/*`; branch off it with `git worktree` |
| `npm run session:bundle` | One-file session bundle: transcript + patch + env + reproduce commands (secrets redacted) |
| `npm run grants -- <bundle>` | Print what that session was allowed to do (paths, hosts, credentials, desktop) |
| `npm run smoke:agent-host` | Host startup and RPC smoke test |
| `npm run measure:prefix` | Prefix cache hit-rate measurement |

---

## Architecture

**Three processes, one pipe, no internal ports.**

<pre><code>
┌──────────────┐   preload RPC    ┌──────────────┐   named pipe   ┌────────────────┐
│  Renderer    │ ◀──────────────▶ │ Electron     │ ◀───────────▶ │  Agent Host    │
│  (Next.js)   │                  │ Main         │               │  Pi SDK / tools │
└──────────────┘                  └──────────────┘               └────────────────┘
       ▲                                  │
       └──── piforge://app (static export) ┘
</code></pre>

| Process | Responsibility | Must not |
|---|---|---|
| **Renderer** (Next.js) | Render the UI, handle interaction, send RPC over the preload bridge | Import the Pi SDK, spawn processes, read or write `~/.pi/agent/` |
| **Electron Main** | Windows, tray, updates, `piforge://` protocol forwarding | Hold business logic, bypass the host to read or write sessions |
| **Agent Host** | AgentSession, tool execution, managed processes, LTM, file authorization, sub-agents, MCP | Render UI, depend on the Next runtime |

- In a packaged build the renderer loads static assets from `piforge://app/`, and `/api/**` is forwarded by the main process to the host over a named pipe — there is no localhost port to connect to, and the CSP needs no port exception.
- The host starts by default as an `ELECTRON_RUN_AS_NODE` child process (`PIFORGE_HOST_TRANSPORT=utility` switches to Electron UtilityProcess); heap limits, env isolation and exit semantics are covered by unit tests.
- The boundary contract and the reasoning behind it live in [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

---

## Quality and verification

```bash
npm run verify          # one entry; --changed by default, --precommit before a commit
npm run verify --full   # merge gate: heap-guarded lint + typecheck + full test suite + host smoke + prefix guards
npm run verify --ci     # exactly what CI runs (same step definitions, same file)
```

`scripts/lib/verify-steps.mjs` is the only place steps are defined, so local and CI cannot drift; each run appends to `docs/measurements/verify-trend.csv`. Because the pi host hands child processes `NODE_OPTIONS=--max-old-space-size=192`, a heap floor is held in three layers (repo `.npmrc`, `scripts/lib/node-env.mjs`, `npm run check:node-env`), so `tsc` / `next build` / `node --test` no longer die locally while staying green in CI. `npm run lint`, `npx tsc --noEmit` and `npm test` still work on their own.

The repository also ships smoke scripts that need no human watching: `smoke:static-fresh`, `smoke:packaged-static`, `smoke:packaged-layout`, `smoke:agent-isolation`, `smoke:extension-ui`, `smoke:host-reconnect`. Startup time, process memory and incremental tokens each have measurement scripts, and the history is kept in `docs/measurements/`.

## Repository layout

| Directory | Contents |
|---|---|
| `app/` `components/` `hooks/` | Next.js renderer: three-column shell, chat, panels and settings |
| `lib/` | Logic shared across processes: modes and tool policy, path authorization, session model, formatting |
| `agent-host/` | Agent host: Pi SDK adapter, tools, MCP, sub-agents, LTM, watchdog |
| `electron/` | Main process: windows, tray, `piforge://` protocol, named-pipe bridge, updates |
| `contract/` | Typed protocol between the main process and the host |
| `scripts/` | Build, smoke, measurement and release scripts |
| `docs/` | Architecture contract, release notes, measurement and research records |
| `bench/` | Startup and resource benchmarks |

## Documentation

- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) — three-process boundaries and the communication contract
- [CHANGELOG.md](./CHANGELOG.md) — per-release "what changed / did any default change"
- [docs/releases/](./docs/releases) — release notes and install tips for each version; every note exists in English and 简体中文 ([index](./docs/releases/README.md))
- [docs/measurements/](./docs/measurements) — prefix cache, increment, startup and memory data
- [CONTRIBUTING.md](./CONTRIBUTING.md) / [AGENTS.md](./AGENTS.md) — contributing, and the engineering conventions agents must follow

## License

MIT License, see [LICENSE](./LICENSE).
