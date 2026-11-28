# Add an agent-host API route

**Touches**: `app/api/**/route.ts`, then the generated surface
(`scripts/generate-api-routes.mjs` → `agent-host/api-routes.generated.ts`).

## Facts

- Routes are declared once in `app/api/...` and dispatched by `agent-host/api-router.ts`; the
  generator keeps the host's route list in sync. Editing the generated file by hand gets overwritten.
- Static export drops `pageExtensions: ts` on purpose, so API routes are not compiled by Next —
  that is why the host needs the generated list.
- Anything the route returns reaches the renderer: treat it as a trust boundary (no raw env, no keys).

## Verified by

`node docs/tasks/add-api-route/scripts/check.mjs --route my/route` plus `npm run verify -- --changed`.