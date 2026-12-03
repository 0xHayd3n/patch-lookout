# Triage

Goal: a short, honest ranked review. No code, no GitHub writes.

1. Run `patch-lookout scan --config <config>` and, if enabled, `patch-lookout sweep --config <config>`.
2. For each packet with `needsReview: true`: read the exact upstream change or the local-check log excerpt, the pinned destination SHA, existing PRs, and any reuse rights.
3. Check for duplicates: same evidence id or same feature already queued or open.
4. Decide per candidate:
   - `draft`: real gap, in scope, has a focused acceptance check and either original work or verified license.
   - `hold`: plausible but unverifiable, wide, gated, flaky, or needs a human decision.
   - `skip`: duplicate, already fixed, unsupported, or out of scope.
5. Write the review JSON. `citation` must be an exact excerpt from the captured notes or sweep log; `targetEvidence` points at the pinned path or PR showing the gap.
6. `patch-lookout review --config <config> --input <ranked.json> [--queue]`.

Report the shortlist and every held reason. A sweep result that timed out, crashed, or flaked is unavailable, not a finding.
