# Task playbooks

One folder per recurring task, three parts (same shape as `docs/` in projects that expect agents to
work unattended):

- `README.md` — the facts: what the task touches, what can break, what is verified.
- `SKILL.md` — the steps an agent executes, in order, with the exact commands.
- `scripts/check.mjs` — a runnable self-check: exits 0 only when the task is actually complete.

Playbooks are not documentation for humans to read once; they are checklists that fail loudly.

## Index

| Task | Use when |
|---|---|
| `add-verify-step/` | adding a new command to `npm run verify` |
| `add-api-route/` | exposing a new agent-host HTTP endpoint |
| `add-settings-field/` | adding a user-facing setting |

## Adding a playbook

Copy an existing folder, keep the three parts, and add a row above. `scripts/docs-tasks.test.mjs`
fails if a folder is missing a part.