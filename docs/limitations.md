# Known limitations

What PiForge does **not** do today, per platform. Keep this list honest: an empty section means
nobody has verified it, not that it works.

## Platform matrix

| Capability | Windows | macOS (arm64) | macOS (Intel) | Linux |
|---|---|---|---|---|
| Dev server + Electron shell | yes | yes | untested | yes |
| Static export (`npm run build:static`) | yes | yes | untested | yes (CI) |
| Standalone build + installers (`npm run dist`) | yes (NSIS) | yes (universal) | untested | **no release build** |
| `agent-host` (single-file bundle) | yes | yes | untested | yes (CI) |
| Managed processes (start/stop/logs) | yes | yes | untested | yes |
| Browser embed | yes | yes | untested | not verified |
| Desktop automation (agent-desktop) | yes | yes | untested | **no** |

## Not supported, by design

- **No VM / kernel isolation.** Agents run with the app's own privileges. There is no sandbox
  boundary: a `bash` grant is a real shell on your machine. Treat untrusted code as untrusted.
- **No multi-user.** The local agent host has no authn beyond a local token; do not expose the
  port to a network you do not control.
- **No cloud sync.** Sessions, bundles and checkpoints live on disk; moving them is a manual copy.

## Gaps we know about (work not done yet)

| Gap | Impact | Notes |
|---|---|---|
| Grants ledger is data-only (`agent-host/authorization-ledger.ts`) | You cannot see "what this session was allowed to do" in the UI yet | `node scripts/grants-report.mjs <bundle>` prints it today |
| Credential substitution covers transcript/export/bundle redaction, not proxying | An agent that prints a key still sees the real value in its own context | Proxy-level substitution is future work |
| Session checkpoint pins the workspace + session file, not process memory | You can resume work from that point, not "rewind a running tool call" | `scripts/session-checkpoint.mjs` |
| No end-to-end test for installers | `npm run dist` has smoke checks, not a launch test | Windows/macOS manual |

## Reporting

If something here is wrong (a capability listed as unsupported that you verified works), send a PR
editing this file — that is the cheapest way to keep the matrix trustworthy.