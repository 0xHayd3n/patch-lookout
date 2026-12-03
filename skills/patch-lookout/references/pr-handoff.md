# PR handoff

Goal: one tested draft PR, then stop.

1. `patch-lookout deliver --config <config> --plan <planId>`. Only `deliver` may push or write to GitHub.
2. Confirm the result: `opened` or `updated` means a **draft**, not a merge. Include the PR URL, tested commit SHA, and the passed checks.
3. If a check fails, report it and leave the branch untouched. If a transient error follows a push or create, keep the plan and retry the **same plan**; do not start new work.
4. Unrelated findings stay queued. A new related finding for an active draft goes through `prepare --input` with the active `feature`, new evidence id, exact citation, and a reason.
5. Stop until a human merge is visible in `plan`. Never merge, never mark ready, never claim a queued job is a PR.

State the next wake-up (or schedule) and any held or unavailable result.
