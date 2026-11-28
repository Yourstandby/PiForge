# Add a verify step

**Touches**: `scripts/lib/verify-steps.mjs` (definitions), optionally `scripts/verify.mjs` (a new
`kind`), always `scripts/verify.test.mjs`.

## Facts

- A step is data: `{ title, kind, groups }` in `STEPS`. `groups: ["*"]` means always run; otherwise
  it only runs when the changed files belong to that group (`groupOf()`).
- Gate profiles (`full`, `ci`, `ci-full`, `prod`) ignore groups and run everything. Adding a step to
  a gate profile makes it part of the merge contract — expect CI time to grow by its runtime.
- Never add a raw `npm run lint` / `npx tsc` line to `ci.yml`; `scripts/verify-config.test.mjs`
  fails when you do.

## Verified by

`node scripts/verify.mjs --fast` still passes and the new step appears in `--list`.