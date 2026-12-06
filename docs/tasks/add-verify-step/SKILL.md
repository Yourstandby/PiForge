# SKILL: add a verify step

1. Add the step to `STEPS` in `scripts/lib/verify-steps.mjs`:
   `"my-step": { title: "我的步骤", kind: "npm-script", script: "check:my-thing", groups: ["*"] },`
2. If the step needs a new execution style, add a `case` in `stepCommand()` and cover it in
   `scripts/verify.test.mjs`.
3. Put it in the profiles that should run it (start with `fast` + `full`, add to `ci` only if it is
   deterministic and cheap).
4. Run the self-check:

   ```bash
   node docs/tasks/add-verify-step/scripts/check.mjs --id my-step --profile full
   ```

5. Run `npm run verify -- --fast`, then `npm run verify -- --full` before opening a PR.