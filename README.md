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

An agent runs fine in a terminal — until you have three projects open at once, want to know exactly how many tokens it burned,
want to stop a write mid-flight, or want it to spawn two sub-agents to research something. That is where the terminal runs out of room.

PiForge moves the whole thing into a native window:

- **Left column**: projects and past sessions grouped by working directory
- **Middle**: multi-tab chat, live streaming, queue while running
- **Right column**: file tree and viewer, built-in browser, terminal, Git, agent fleet, orchestrator, collaboration board, plugins

The main agent writes code; sub-agents research read-only and audit, each with its own context. Reasoning, file access and session records all stay on this machine.

---

## Features

### Sessions and workbench

| Feature | What it does |
|---|---|
| **Multi-tab chat** | Several sessions at once per project; tabs switch, close and restore |
| **Projects are yours** | Grouped by CWD automatically, renameable, removable from the sidebar — writes local preference only, never deletes sessions or touches directories |
| **Two kinds of branching** | Physical fork (a separate session file) and in-session rewind, plus a branch navigator to compare attempts |
| **Session export** | Any session exports to HTML or Markdown for archiving and sharing |
| **Checkpoints and bundles** | `npm run checkpoint` pins the workspace (untracked files included) to `refs/piforge/checkpoints/*` without touching your index; `npm run session:bundle` produces one JSON file — transcript, patch, environment, repro commands — redacted at the boundary and hashed item by item; `npm run grants` prints what that session was allowed to do |
| **Right-hand workspace** | File tree / viewer, built-in browser with per-domain permissions, terminal, Git panel (worktrees, branch clones), fleet, orchestrator, plugins, MCP resources |
| **Native shell** | Tray residency, asks before closing (minimize to tray or quit, choice can be remembered), update checks |
| **Look and language** | Light / dark / Glacier themes, 中文 / English UI (follow system); every visible string comes from one dictionary, so switching language leaves no stray Chinese behind |

### Context and cost

- **Cache-friendly plan mode**: tool declarations depend only on the tool preset, and the plan section is injected as a trailing `display:false` message — switching between plan and execute keeps the request prefix byte-identical, so history is never re-sent.
- **Context visibility and compaction**: a ring gauge plus a four-part summary; the compaction summary is always Chinese and takes over the body only.
- **Token ledger**: counts real `usage` only, isolated per session; while streaming there is no number until there is a number. Values under 1000 are exact, 1000 and up are abbreviated to one decimal (`2.9K` / `69.8K`).
- **No-progress watchdog**: red only after 90 seconds without real progress (presets 90 / 120 / 300 / 600 s), so long tasks stop being killed by mistake.
- **Measurable budget**: `npm run measure:prefix` / `measure:long-session` / `measure:increment` report prefix hit rate and per-turn increment; the numbers live in `docs/measurements/`.

### Modes and safety boundaries

- **plan / ask / full**: plan can only read — writes are refused at execution time (`Plan mode: planning only`); ask prompts before sensitive tools; full runs at speed. The mode persists with the session.
- **Tool presets**: `none` / `default` / `full`, deciding which tools the model can even see.
- **File authorization chain**: access is checked against authorized roots plus path policy, and "file missing" is reported separately from "not allowed".
- **codemode defaults to `only`**: scripts run in a sandbox worker, with no capability open by default.
- **Native bridge for extension UI**: extension confirm / select / input / editor / notify use native dialogs, never falling back to a terminal.

### Multi-agent

- **Sub-agents**: `spawn_agent` starts read-only researchers with their own context; results carry a "has test/build evidence" flag, so unverified output is never treated as verified.
- **Persistent fleet**: `herdr_*` tools manage long-lived agents, each with its own session and state.
- **Orchestration**: parallel workers run in separate Git worktrees and return reports and changed files to the main session. Workers **have no shell by default**; running commands requires the spawner to pass `allowBash` explicitly (a worktree is a working directory, not a sandbox). `orchestrator_merge_back` / the host's `orchestrator.merge` channel merges isolated work back (`--no-ff`, conflicts rolled back automatically, finished workers only).
- **Collaboration panel**: switch a session to "collaborate" and the right-hand task stream shows Director / Coder / UI / QA / Ops at work; gates decide from facts whether the work can ship. See [Collaboration](#collaboration) below.
- **Observability**: running-tool badges, tool-call counts, stream health (reconnect and handshake shown separately). A silently dead stream (no pending `agent_end` and 90 seconds without progress) is aborted and re-sent instead of blocking every later message; incremental events from the abandoned turn are dropped within 3 seconds and never merged into the new bubble.

### Extension ecosystem

- **MCP**: global `~/.pi/agent/mcp.json` plus project `<cwd>/.pi/mcp.json`, with visual add/remove and resource browsing.
- **Skills / Extensions / Plugins**: one UI for enabling, diagnosing and installing.
- **Models and providers**: switch models any time, helper models for small chores, automatic routing, custom OpenAI-compatible providers.
- **Swappable Pi core**: the three `@earendil-works/pi-*` packages are pinned to 1.8.0; versions can be queried and switched in the UI.

---

## Collaboration

A terminal gives you one agent and one conversation. PiForge lets a session be a small team — and more importantly, keeps the team's facts consistent with each other.

| Concept | What it is |
|---|---|
| **Seats** | Director / Coder / UI / QA / Ops. Each seat has a card (`seat-config.json`: name, system prompt, tool allowlist), its own session and a status badge. A seat can be a persistent fleet agent or an ad-hoc sub-agent |
| **Board** | An append-only board (`note / claim / question / answer / artifact / task / grant`); humans, the main agent and every sub-agent write to it. Collaboration lives on the board, not in the chat |
| **Dispatch** | An `assign` on the board starts a real agent. The decision is made host-side, so it runs with the panel closed; idempotent per `(seq, seat)` |
| **Gates** | Five kinds: admission, artifact, command, dispatch, human approval. They answer "can this ship" with facts, not wording |
| **Loop** | `loop_run` plans, dispatches, verifies and merges on `integration/<id>`, and stops for exactly five reasons |

### Ground truth is a board, not a chat

- **One `seq`, one authority**: the host hands out the numbering. Sub-agents and fleet agents write a local board; agents outside the host process go through a remote channel — two processes can never each count their own and corrupt the cursor.
- **Scope folds to the originator**: a sub-agent's writes land on the session that dispatched it while keeping their own authorship. Without that layer, four workers each have their own board and nobody sees anybody.
- **A claim is a lease**: take a range of files, release with `-`, and it can be taken over once expired. Authorization (`cap:<agentId>:<skill|mcp>:<id>`) becomes the real capability table handed over at dispatch — panel and runtime read the same record, so "granted" and "usable" cannot diverge.

### Small work is queued, not spawned

A `serial-change` (even a one-line edit) goes into that seat's serial queue instead of paying an agent cold start every time. Work over budget is marked `stalled` and reported; the queue **never starts the next job by itself** — two writers churning the same checkout cannot be rolled back.

### Gates decide from facts — and the default is "do nothing"

| Gate | It asks | Default |
|---|---|---|
| Admission | every sub-agent has verification evidence, deliverables are on the board, no open questions, nothing still running | on inside collaboration mode |
| Artifact | the files the contract asks for actually exist — a green `verify` never proved a file was written | on |
| Command | the verification command really passed | on |
| Dispatch | this turn crossed two top-level directories without dispatching. Even if bypassed, a solo trace stays on the board | **off** (`solo:<reason>` in refs to pass) |
| Human approval | somebody has to nod | persisted to disk |

The human gate is a **recoverable state**, not a pause button: after a restart, a different session, or ten minutes away, you see the same pending approval.

### The loop runs unattended, and stops on purpose

`loop_run` never touches your branch — it merges into `integration/<projectId>`. It defaults to `dryRun` (schedules and traces only, writes nothing) and stops only for `complete`, `awaiting-approval`, `stalled`, `budget-exhausted`, `integration-verify-failed`. `replan` without `--apply` is a preview.

### The workspace shows conclusions

- The middle column expands only the **first paragraph** of a turn, folding the rest; turns still streaming or containing tool failures never fold.
- The left column collapses an agent's consecutive calls into a **turn segment** (180-second window: first tool, count, failures, duration); failures expand by default.
- Plan progress sits on the top edge of the input box ("step 3 of 7 · doing what"), admission checks list only the blocking rows, and every colour in the collaboration surface comes from a token.

**How to start**: switch the session to "collaborate" → state the goal ("move the auth check into middleware") → the dispatcher assigns it to a seat, or you write `assign` on the board yourself. If you write nothing, nothing starts.

---

## Latest release v0.14.0

Theme: **a session can be a team — seats, a blackboard, and gates that decide from facts.** All optional: sessions that do not enter collaboration mode behave exactly as before.

- **Seats**: Director / Coder / UI / QA / Ops, each with a configurable card, its own session and status badge; `serial-change` is drained through each seat's serial queue, and stuck work is marked `stalled` instead of being overwritten.
- **The board is the single source of truth**: append-only `note / claim / question / answer / artifact / task / grant`, one `seq` authority (the host), sub-agent writes folded to the originating session, claims as leases, authorization as the capability table actually handed over at dispatch.
- **Dispatch is deterministic and idempotent**: `assign` becomes a real agent, decided host-side (it runs with the panel closed), idempotent per `(seq, seat)`.
- **Five gates**: admission, artifact, command, dispatch (off by default, `solo:<reason>` passes) and human approval (persisted, not an in-memory pause).
- **Unattended loop**: `dryRun` by default, merges into `integration/<id>`, stops for five reasons only.
- **Conclusions only**: turns fold to the first paragraph (failures and streaming turns do not), left-column turn segments, plan progress on the input box.
- **One send path**, "not delivered" instead of spinning forever, cold-start receipt renamed to `dispatched`, one shell for all settings, raw colours moved into tokens.

Full changes: [CHANGELOG.md](./CHANGELOG.md) · [docs/releases/v0.14.0.md](./docs/releases/v0.14.0.md)

---

## Install

Download the package for your platform from [Releases](https://github.com/Yourstandby/PiForge/releases):

| Platform | Artifact | First run |
|---|---|---|
| Windows | `PiForge-Setup-x.y.z.exe` (installer) / `PiForge-x.y.z-win-x64.zip` (portable) | when SmartScreen blocks it, choose "More info → Run anyway" |
| macOS | `PiForge-x.y.z-mac-universal.dmg` / `.zip` (Universal, Intel + Apple Silicon) | right-click → Open, or `xattr -dr com.apple.quarantine /Applications/PiForge.app` |
| Linux | `PiForge-x.y.z-linux-amd64.deb` | the deb is unsigned, install with `sudo dpkg -i`; auto-update uses `latest-linux.yml` |

> The packages are not code-signed yet, so the OS will block them — expected; trust them manually as described above.

## Run from source

Needs **Node 24** (same as CI) and npm, on Windows / macOS / Linux.

```bash
git clone git@github.com:Yourstandby/PiForge.git
cd PiForge
npm install

npm run dev                 # browser mode: http://localhost:30141 (frontend HMR)
npm run dev:electron:hot    # Electron window + HMR (attaches to a running next dev, or starts one)
npm run dev:electron        # Electron window reading the static export in out/
npm run setup:hooks    # once: install the pre-commit gate (verify --precommit)
```

> `dev:electron` loads the static export in `out/`. If `out/` is behind `app/ components/ lib/ hooks/ public/`,
> the pre-flight guard fails loudly and tells you to run `npm run build:static` first — otherwise you keep debugging against an old UI.
> Warn only: `PIFORGE_SKIP_STATIC_FRESHNESS=1`.
> For save-and-see frontend work use `dev:electron:hot`: the window attaches to the **same** `next dev`
> (`next dev` holds a single-instance lock at `.next/dev/lock`, so a second one always loses); the desktop shell gets HMR too,
> and the script strips `ELECTRON_RUN_AS_NODE` / `PIFORGE_AGENT_*` inherited from PiForge's built-in terminal
> (set `PIFORGE_DEV_KEEP_HOST_ENV=1` to keep them).
> When you edit `agent-host/*.ts`, `npm run dev` rebuilds and restarts the host, and the renderer reconnects.

Common scripts:

| Script | Purpose |
|---|---|
| `npm run dev` / `dev:electron:hot` / `dev:electron` | Browser / desktop (HMR) / desktop (static export) development |
| `npm run build:static` | Next static export into `out/` |
| `npm run build:agent-host` / `build:electron` | Compile the host / the main process |
| `npm run dist` | Full packaging (static export + host + Electron + installers + smoke) |
| `npm run verify` | The single verification entry point (default `--changed`, `--full` is the merge gate) |
| `npm run setup:hooks` | Install the pre-commit gate (`verify --precommit`) |
| `npm run checkpoint` | Pin the workspace (untracked files included) to `refs/piforge/checkpoints/*`; derive a branch with `git worktree` |
| `npm run session:bundle` | Single-file session bundle: transcript + patch + environment + repro commands (redacted) |
| `npm run grants -- <bundle>` | Print what that session was allowed to do (paths, domains, credentials, desktop) |
| `npm run smoke:agent-host` | Host startup and RPC smoke test |
| `npm run measure:prefix` | Prefix cache hit-rate measurement |

---

## Architecture

**Three processes, one pipe, no internal ports.**

<pre><code>
┌──────────────┐   preload RPC    ┌──────────────┐   named pipe  ┌────────────────┐
│  Renderer    │ ◀──────────────▶ │ Electron     │ ◀───────────▶ │  Agent Host    │
│  (Next.js)   │                  │ Main         │               │  Pi SDK / tools│
└──────────────┘                  └──────────────┘               └────────────────┘
       ▲                                  │
       └──── piforge://app (static export)─┘
</code></pre>

| Process | Responsibility | Forbidden |
|---|---|---|
| **Renderer** (Next.js) | UI rendering, interaction, RPC over the preload bridge | importing the Pi SDK, spawning processes, reading or writing `~/.pi/agent/` |
| **Electron Main** | windows, tray, updates, `piforge://` protocol forwarding | carrying business logic, reading or writing sessions behind the host's back |
| **Agent Host** | AgentSession, tool execution, managed processes, LTM, file authorization, sub-agents, MCP | rendering UI, depending on the Next runtime |

- A packaged renderer loads static assets from `piforge://app/`, and `/api/**` is forwarded by the main process over a named pipe — there is no localhost port to connect to, and the CSP needs no port allowance.
- The host starts by default as an `ELECTRON_RUN_AS_NODE` child process (`PIFORGE_HOST_TRANSPORT=utility` switches to an Electron UtilityProcess); heap limits, env isolation and exit semantics are covered by unit tests.
- Boundaries and the reasoning behind them: [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

---

## Quality and verification

```bash
npm run verify          # the single entry point; changed files by default, --precommit before committing
npm run verify --full   # merge gate: heap-capped lint + type check + full tests + host smoke + prefix guard
npm run verify --ci     # exactly what CI runs (same step definitions, same file)
```

Step definitions live in one place, `scripts/lib/verify-steps.mjs`, so local and CI never drift; every run is appended to
`docs/measurements/verify-trend.csv`. Because the pi host sets `NODE_OPTIONS=--max-old-space-size=192` for child processes,
the heap cap has three layers of defence (repo `.npmrc`, `scripts/lib/node-env.mjs`, `npm run check:node-env`) so
`tsc` / `next build` / `node --test` no longer fail locally and pass in CI. `npm run lint`, `npx tsc --noEmit` and
`npm test` still work on their own.

There is also a set of smoke scripts that do not need a human watching: `smoke:static-fresh`, `smoke:packaged-static`,
`smoke:packaged-layout`, `smoke:agent-isolation`, `smoke:extension-ui`, `smoke:host-reconnect`; startup time, process
memory and token increment each have a measurement script, with history in `docs/measurements/`.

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

## Acknowledgements

- **[Pi Coding Agent](https://github.com/earendil-works/pi)** — the foundation of the whole workbench: AgentSession, tools and the extension system all come from it.
- **[T3 Code](https://github.com/pingdotgg/t3code)'s UI** — many interface decisions are learned directly from its design: the per-type palette for file icons,
  the settings primitives and folded sections, the context chips above the composer, the repository card in the top-right of a chat,
  the file-reference chips and inline-code styling in the transcript, and the reasoning icon. It put those details in the open,
  which saved us a lot of trial and error. Icons and colours are only a reference; every implementation here is written in this repository.
- **[Next.js](https://nextjs.org/)**, **[Electron](https://www.electronjs.org/)**, **[React](https://react.dev/)**
  and the rest of the dependencies in `package.json`.

## License

MIT License, see [LICENSE](./LICENSE).
