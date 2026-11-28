# Add a user-facing setting

**Touches**: `lib/desktop-settings.ts` (shape + validation), `agent-host/settings-defaults.ts`
(defaults), the settings UI, and `*.test.ts` next to each.

## Facts

- Settings are validated on write; an unknown or ill-typed field is rejected rather than ignored.
  That is what keeps a corrupted JSON from bricking the app.
- Defaults live in the host, not the renderer: the renderer can be reloaded, the host keeps state.
- Anything stored here is readable by the agent host, so **never** store secrets in settings.

## Verified by

`node docs/tasks/add-settings-field/scripts/check.mjs --field myField` plus `npm run verify -- --changed`.