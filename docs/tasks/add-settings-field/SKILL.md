# SKILL: add a user-facing setting

1. Add the field to the settings interface and its validator in `lib/desktop-settings.ts`
   (reject wrong types with a message that names the path, e.g. `ui.foo must be a string`).
2. Add the default to `agent-host/settings-defaults.ts`.
3. Render it in the settings UI; keep the label in both `en` and `zh` locale files if the UI does.
4. Add a test: default applies, invalid value is rejected, valid value round-trips.
5. Self-check: `node docs/tasks/add-settings-field/scripts/check.mjs --field myField`.
6. `npm run verify -- --changed`.

Never put API keys or tokens into settings; they belong in the credential path, not the settings file.