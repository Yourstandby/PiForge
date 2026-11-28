# PiForge vs. alternatives

Written to be falsifiable: each row states something you can check in a test or a screen recording.

| | PiForge | Cursor / Windsurf | Claude Desktop / ChatGPT app | Plain `pi` in a terminal |
|---|---|---|---|---|
| Unit of work | **Session** (persistent, branchable, multiple in parallel) | File/chat in one window | One chat | One process |
| Model runtime | Any provider/model you configure | Vendor-selected | Vendor only | Any provider |
| Long-running agents | Yes — sessions survive app restarts, host is a separate process | Limited | No | As long as the terminal lives |
| Agent runs real commands | Yes (`bash` grant, per-session approval) | Yes (sandboxed-ish) | No local filesystem | Yes, with no gate |
| Approval UX | Per-action grants + policy, auditable in a ledger | Minimal | n/a | None |
| Multi-agent / parallel sessions | Yes (worktree workers, cross-session file-touch ledger) | No | No | Manually |
| Reproducible handoff | Session bundle (transcript + patch + env + reproduce commands) | No | No | No |
| Workspace checkpoint / branch | `session-checkpoint` (workspace + session ref) + git worktrees | No | No | No |
| Token budget discipline | Ratchet with CI guard (`smoke:prefix-budget`) | n/a | n/a | n/a |
| Extensibility | Extensions, skills, MCP, custom tools | Plugins | MCP | Extensions |
| Open source | Yes (MIT) | No | No | Yes |

## Where we are honestly worse

- **Editor integration**: no inline diff UX comparable to Cursor; we show git panel + diffs, not a code editor.
- **Zero-config model access**: you bring your own provider/keys; Cursor ships a working default.
- **Isolation**: no VM boundary (see `docs/limitations.md`); a bad command can damage your machine.
- **Distribution polish**: installers exist for Windows/macOS, Linux has no release build yet.

> Update this table when a claim stops being true. A stale comparison table is worse than none.