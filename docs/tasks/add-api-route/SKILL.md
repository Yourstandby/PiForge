# SKILL: add an agent-host API route

1. Create `app/api/<name>/route.ts` exporting `GET`/`POST` handlers.
2. Regenerate the surface: `node scripts/generate-api-routes.mjs`.
3. Self-check: `node docs/tasks/add-api-route/scripts/check.mjs --route <name>`.
4. Add a test next to the route or in `agent-host/*.test.ts` (behaviour, not wiring).
5. `npm run verify -- --changed`, then `npm run verify -- --full` (host build + smoke).

Do not hand-edit `agent-host/api-routes.generated.ts`; if the generator output looks wrong, fix the
generator.