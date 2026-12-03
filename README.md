# Upstream Scout

Watch repositories and release pages you opt into. Let your coding agent rank what fits, then maintain **one tested draft PR per GitHub destination**. You decide what merges. Nothing runs or writes to GitHub just because you install the skill.

```mermaid
flowchart TD
    A[Opt in to a target and sources] --> B[Release event or daily poll]
    B --> C[Read notes and rank against the target]
    C --> D{One draft already open?}
    D -->|No| E[Pick the next eligible job]
    D -->|Yes, same goal| E2[Prepare an update to that draft]
    D -->|Yes, unrelated| W[Keep idea in backlog]
    E --> F[Build in a separate worktree]
    E2 --> F
    F --> G{Project and acceptance checks pass?}
    G -->|Yes| H[Open or update the same draft]
    G -->|No| I[Report failure; leave branch untouched]
    H -->|Human merges| B
```

## Install

For Pi-compatible agents (including T3's Pi runtime), install the pinned Git package and reload the agent session:

```sh
pi install git:github.com/0xHayd3n/upstream-scout@v0.2.0
```

In chat, say **“Enable Upstream Scout for this repo”** or invoke `/skill:upstream-scout`. For other agents, clone this repo, use the skill under [`skills/upstream-scout`](skills/upstream-scout/SKILL.md), or call `node bin/scout.mjs` from the checkout. Node 22+ is required; Git and authenticated GitHub CLI are also required for draft delivery. There is no hosted backend or npm registry install.

## Read-only by default

Copy [`examples/scout.json`](examples/scout.json) to a project-specific file and replace the placeholders. Keep this config and its state directory stable and outside the edited checkout. In these examples `upstream-scout` means `node /path/to/upstream-scout/bin/scout.mjs` (or the binary from the release archive).

```sh
upstream-scout scan --config /path/to/scout.json
```

The first scan records up to five published GitHub releases per source, the public update section of each configured ModDB listing, and the pinned destination head and open PRs. Set `branch` on a GitHub source to include the **unreleased** range since the latest release. This is bounded, not a history import. Same-URL note edits can be new evidence. An unreadable or incomplete ModDB page is reported unavailable; nothing is guessed from RSS and no installer is fetched. An authenticated host may wake the scan using `event --input <verified-release-event.json>`: the CLI uses only an opted-in repo and release ID, fetching the notes directly from GitHub. Poll daily with `scan` when event delivery isn't available.

Give the scan to your agent. The agent compares behavior, inspects overlapping PRs, and ranks decisions. It writes a local review such as:

```json
{
  "candidates": [{
    "evidenceId": "<id from scan>",
    "feature": "keyboard-settings-navigation",
    "decision": "draft",
    "title": "Make Settings keyboard navigable",
    "citation": "Exact excerpt from the upstream notes",
    "reason": "The target has no keyboard entry to Settings",
    "targetEvidence": "Pinned target path or PR showing the gap",
    "acceptance": "Open, change and close Settings using only a keyboard",
    "reuse": "original"
  }]
}
```

Use `hold` or `skip` when work is not eligible; those rows do not need `acceptance` or `reuse`. Licensed reuse requires `reuse: "licensed"` and `licenseEvidence`. The CLI verifies that the quote occurs in captured notes; it does not infer target behavior, prove licensing, or choose candidates without an agent. `review --input <ranked.json>` records decisions; add `--queue` to queue at most the first eligible job. The same destination and feature or evidence cannot create a duplicate job in the same state directory. Scan/event/review never write to GitHub.

## Enable one draft lane

Start with [`examples/execution.json`](examples/execution.json). Authorize one destination with `execution.allowDraftWrites`, a **dedicated target clone**, allowed paths (`src/` means a directory prefix), named project commands, and named owner acceptance commands. Prefer a repo-scoped credential with contents and pull request write access, no administrative permissions, and branch protection for the target. Do not copy a personal credential into configuration. Commands are direct argv arrays; wrap shell-specific commands in a trusted script. Keep gate scripts and their inputs outside the writable scope. Use a dedicated low-privilege OS account or isolated worker: worktrees and stripped credential environment variables are **not** an execution sandbox. Run only trusted project code and checks. Set up a single runner and state directory per destination; distributed coordination is not included.

```sh
upstream-scout plan --config /path/to/scout.json
upstream-scout prepare --config /path/to/scout.json
# Agent commits the implementation in the returned worktree.
upstream-scout deliver --config /path/to/scout.json --plan <plan-id>
```

`deliver` checks the candidate's scope, tests its committed tree in a separate worktree, and rechecks the target/PR pins before pushing. A failed check cannot publish. Existing drafts must still be owned, draft and at a previously checked head. For new evidence that serves the same goal, run `prepare --input <related.json>` with the active `feature`, new `evidenceId`, exact `citation`, and a `reason` for updating the same PR. A passing update fast-forwards its branch and posts the checks for that commit. Unrelated findings stay queued. The runner never merges or marks a draft ready. A human merge advances the lane at the next wake-up; closing without merging holds it for review.

For unattended operation, follow the [T3 runbook](integrations/t3-scout.md) or bind those steps to your own scheduler/agent. On a transient delivery failure, retry the **same plan**; keep the worktree and state until delivery is confirmed. A stale `delivery.lock` or `queue.lock` should only be removed after verifying no writer is active. Checked worktrees from old plans can be removed with `git worktree remove` on the dedicated clone after they are no longer needed. Orphaned or manually edited branches are held for operator reconciliation, never overwritten. A machine that is offline cannot act on a release.

## Verification and license

`npm test` covers scan/event evidence, same-URL changes, duplicates, outside-scope edits, both check gates, remote drift, interrupted delivery, draft update and merge progression. The initial GitHub smoke used a private synthetic fixture, not a real production checkout. It exercised both failed gates, a same-draft update, a lost create response, repeat delivery, and next-job promotion after an operator merge. It did not test every organization ruleset, webhook provider, or long-running deployment.

MIT licensed. See [LICENSE](LICENSE).
