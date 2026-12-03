# Patch Lookout

Watch the GitHub repositories and release pages you opt into, and use your own checks to find reproducible bugs in the target project. Let your coding agent rank the findings, then maintain **one tested draft PR per GitHub destination**. You decide what merges. Nothing runs or writes to GitHub just because you install the skill.

```mermaid
flowchart TD
    A[Opt in to a target and sources] --> B[Release event or daily poll]
    A2[Opt in to a fix sweep with trusted probes] --> S[sweep --config]
    B --> C[Upstream source evidence]
    S --> C2[Local-check evidence: pinned target and log excerpt]
    C --> R[Rank against the target]
    B --> X[Source health and outage notices]
    C2 --> R
    R --> K[Inbox with decisions and overlap warnings]
    K --> D{One draft already open?}
    D -->|No| E[Pick the next eligible job]
    D -->|Yes, same goal| E2[Prepare an update to that draft]
    D -->|Yes, unrelated| W[Keep idea in backlog; no branch]
    W -->|Merge or new evidence| R
    E --> F[Build in a separate worktree]
    E2 --> F
    F --> G{Required checks pass?}
    V[For a local bug: reproduce on the starting commit and pass on the candidate] -.-> G
    G -->|Yes| H[Open or update the same draft]
    G -->|First failure| I[Repair once in the same worktree]
    I --> G
    G -->|Second failure| P[Archive the patch and checks; clean the owned worktree]
    P -->|New evidence or owner resumes| R
    H -->|Human merges| R
```

## Install

For Pi-compatible agents (including T3's Pi runtime), install the pinned Git package and reload the agent session:

```sh
pi install git:github.com/0xHayd3n/patch-lookout@v0.8.0
```

In chat, say **“Enable Patch Lookout for this repo”** or invoke `/skill:patch-lookout`. For other agents, clone this repo, use the skill under [`skills/patch-lookout`](skills/patch-lookout/SKILL.md), or call `node bin/patch-lookout.mjs` from the checkout. Node 22+ is required; Git and authenticated GitHub CLI are also required for draft delivery. There is no hosted backend or npm registry install.

Bite-size workflows: [watchlist and source decisions](skills/patch-lookout/references/watchlist.md), [triage](skills/patch-lookout/references/triage.md), [reproduce and verify](skills/patch-lookout/references/reproduce-verify.md), [PR handoff](skills/patch-lookout/references/pr-handoff.md).

## Discover candidates

`discover` reads a checkout you point at and proposes sources you may want to watch. It proposes; it opts nothing in.

```sh
patch-lookout discover --config /path/to/lookout.json --project /path/to/checkout [--ref REF]
```

- `--project` is the checkout to inspect and `--ref` the revision to describe. Without `--ref` it uses the local **committed** HEAD; uncommitted working-tree changes are not read.
- **Fork upstreams** come from the configured comparison (`overlap.upstream`) or a Git remote named `upstream`. It does not guess a fork relationship from `origin`.
- **Documentation references** come from selected tracked README/build/reference docs. Each suggestion links to a canonical watch address and quotes the original URL with its file and line. A ModDB project link is a reference only; choose a download listing to watch.
- **Build dependencies** come from tracked npm manifests, including nested ones, and their npm v2/v3 `package-lock.json` entries. Reported versions are committed pins, not the contents of `node_modules`.
- For a dependency whose lockfile resolution is the public npm registry, it proposes the canonical watch address `https://www.npmjs.com/package/<name>` and looks up npm repository metadata for the exact pinned version. Dependencies without a verified public npm resolution are not sent to npm: unresolved registry candidates are listed separately, and local `file:`, `link:`, and `workspace:` references are skipped.
- **ModDB** keeps the existing rule: an exact public download listing, never a project page. A listing it cannot read is reported as unavailable.

It proposes categories separately, so the configured upstream, the documentation references, the npm dependencies and a listing can each be accepted or ignored on their own; accepting a category is still a `source` decision (below), and nothing is watched until you make one.

Discovery is bounded and has no side effects: no edits, no config write, no added watch, no script, package or tarball fetched (no `npm install`, no lifecycle scripts), and no GitHub token or other credential sent to npm. Use it before hand-picking sources. A candidate list is not evidence that a source changed.

## Set up in chat

Say **“Enable Patch Lookout for this repo”**. Setup is a short explicit exchange, not a background watcher.

1. Create a project-scoped config outside the checkout. `init` writes a local, report-only config with no sources and never overwrites an existing file:

   ```sh
   patch-lookout init --config /path/to/lookout.json --target owner/repo --ref main
   ```

2. Add only the sources you choose. When you point the agent at a concrete release page or listing, it may offer **Watch for this project**, **Use once**, or **Don't ask again**. The choice applies to that source in that task; it is not a global listener and not a prompt on every page you open.

   ```sh
   patch-lookout source --config /path/to/lookout.json --url https://github.com/owner/repo/releases
   ```

3. Review the watchlist, then scan. `watchlist` shows active and paused sources, each last successful health check, muted addresses, the current mode, and that the schedule is host-managed:

   ```sh
   patch-lookout watchlist --config /path/to/lookout.json
   patch-lookout scan --config /path/to/lookout.json
   ```

The first scan collects at most five published releases per GitHub source; the agent ranks the shortlist with you. Scheduled reports can use `digest.status` to stay quiet when there is no unreviewed evidence or outage/recovery notice. Nothing starts monitoring simply because a source is mentioned. To poll unattended, authorize a host schedule or event integration; `watch` itself only adds the source and runs its immediate scan.

### Source decisions

| `--decision` | Effect |
| --- | --- |
| `offer` (default) | Report how the address would be watched. No fetch and no config change. |
| `watch` | Add the canonical source and scan only that source. GitHub release-tag, file and tree links normalize to the repository; an npm package page watches registry metadata for the latest stable tag; ModDB must be a download listing. |
| `use-once` | Scan once for this conversation and return preview notes. Saves no source and no evidence. |
| `dont-ask` | Persist suppression for the canonical address, so later offers skip it. |

### npm packages

An npm package page is watched as registry metadata, not as a changelog:

```sh
patch-lookout source --config /path/to/lookout.json --url https://www.npmjs.com/package/<name> --decision watch
```

This watches npm's `latest` tag for that package. `discover` separately reports the committed version when it can verify a lockfile entry. npm doesn't guarantee a changelog: a version change can be marked `hold` or `skip`, but a draft needs separate captured change evidence, such as release notes or a local reproducer. It never upgrades the package. `offer`, `use-once` and `dont-ask` behave as in the table.

Pause a source without losing its history, resume it, or scan one active source:

```sh
patch-lookout source --config /path/to/lookout.json --source upstream --decision pause
patch-lookout source --config /path/to/lookout.json --source upstream --decision resume
patch-lookout scan --config /path/to/lookout.json --source upstream
```

`scan --source` scans only an active source; a paused source is not polled. Watching is not comparison: an upstream to compare against is still opted in with `overlap` (below), and `watch` never adds it. Pausing stops future polling but does not revoke drafts already authorized or published. The scheduler stays external and reads the same config on every wake.

## Upgrading

From v0.7, setups created with `init` start report-only with no sources; existing JSON configs keep working unchanged and `watchlist` lists them alongside any sources added in chat. `dont-ask` entries and pause state are local to that config file.

Also new in v0.8: `discover` proposes sources from a checkout without changing the config, and an npm package page can be watched as registry metadata. Existing `sources` entries keep polling as before — discovery output stays a proposal until you accept a `source` decision, so no upgrade starts a new watch.

From v0.4, keep your configuration, `.patch-lookout/` state and existing drafts. A waiting candidate reviewed on an older target commit must be re-ranked before `prepare`. If you are upgrading from before v0.4, use the command paths above and start with `.patch-lookout/`; finish any in-flight draft with the version that opened it. The runner holds the lane if it finds an older managed draft; it will not rename or replace that draft.

## Read-only by default

Create the config with `init` (above) or copy [`examples/sources.json`](examples/sources.json); keep it and its state directory stable and outside the edited checkout. Sources enter the config only through an explicit decision. In these examples `patch-lookout` means `node /path/to/patch-lookout/bin/patch-lookout.mjs` (or the binary from the release archive).

```sh
patch-lookout scan --config /path/to/scout.json
```

The first scan records up to five published GitHub releases per source, the version npm's `latest` tag points to, the public update section of each configured ModDB listing, and the pinned destination head and open PRs. Set `branch` on a GitHub source to include the **unreleased** range since the latest release. This is bounded, not a history import. Same-URL note edits can be new evidence. An unreadable or incomplete ModDB page is reported unavailable; nothing is guessed from RSS and no installer is fetched. An authenticated host may wake the scan using `event --input <verified-release-event.json>`: the CLI uses only an opted-in repo and release ID, fetching the notes directly from GitHub. Poll daily with `scan` when event delivery isn't available.

Give the scan to your agent. The agent compares behavior, inspects overlapping PRs, and ranks decisions. It writes a local review such as:

```json
{
  "targetSha": "<target.sha from scan or sweep>",
  "candidates": [{
    "evidenceId": "<id from scan or sweep>",
    "feature": "keyboard-settings-navigation",
    "decision": "draft",
    "title": "Make Settings keyboard navigable",
    "citation": "Exact excerpt from the upstream notes or local-check log",
    "reason": "The target has no keyboard entry to Settings",
    "targetEvidence": "Pinned target path or PR showing the gap",
    "paths": ["src/settings.js"],
    "acceptance": "Open, change and close Settings using only a keyboard",
    "reuse": "original"
  }]
}
```

Use `hold` or `skip` when work is not eligible; those rows do not need `acceptance` or `reuse`. Licensed reuse requires `reuse: "licensed"` and `licenseEvidence`. The CLI verifies that the quote occurs in captured notes; it does not infer target behavior, prove licensing, or choose candidates without an agent. `review --input <ranked.json>` records decisions; add `--queue` to queue at most the first eligible job. The same destination and feature or evidence cannot create a duplicate job in the same state directory. Scan/event/review never write to GitHub.

## Recommendation inbox

Reviews create local cards for draft and hold recommendations, with source evidence, the target gap, and the proposed test. List them with `inbox` (`--all` includes hidden decisions). Decisions are local and do not create or change a GitHub PR:

```sh
patch-lookout inbox --config /path/to/lookout.json
patch-lookout decide --config /path/to/lookout.json --feature keyboard-settings-navigation --decision later --reason "Wait for the settings redesign."
```

`build-next` prioritizes the idea when it is separately queued and eligible; it does not queue or publish it on its own. `later` and `dismiss` hide the card and prevent it from advancing through the draft lane; neither closes an existing draft. Use `decide` again to change your mind. Reuse the same `feature` id across releases or supply `aliases` (up to eight known ids for that same idea) to carry decisions and reasons across renamed cards. This is explicit identity matching, not automatic detection of paraphrases. A review reports suppressed ideas separately, so reporters can omit them from the shortlist.

### PR overlap warnings

Include a candidate's likely destination file names as `paths` in the ranked review (up to 25 exact repo-relative names, no globs). The review checks against open PRs on the target branch and reports matching paths. To also compare pending changes from one fork source, opt in with `"overlap": { "upstream": { "repository": "original-owner/original-repo", "ref": "main" } }` in the config. This reference is **not** a watched release source. The comparison pins both ends and checks files from GitHub's incoming comparison. The report includes coverage; capped or failed lookups do not produce a clean result. Exact-path matches (including GitHub's reported rename paths) are advisory, not proof of conflicts or mergeability. Candidates without paths are not assessed.

### Source health

`scan` reports `baseline`, `changed`, `unchanged`, or `failed` per source. Two consecutive failed full polls trigger one `repeated-failure` notice; a successful poll then reports `recovered` once. Failures preserve the last success and fingerprint. Use `patch-lookout health --config /path/to/lookout.json` to inspect saved status without fetching anything. A release-event fetch does not count as a full poll. Missed scheduler runs do not count as a failed fetch; use the host's scheduler history to catch those.

## Fix sweep (opt-in)

A sweep runs your own trusted diagnostic commands against the published destination, so a real failure can become evidence even when no upstream source exists. It is off unless the config sets `fixSweep.enabled: true`. A config can have no watched sources, with or without a sweep.

```json
{
  "target": { "repository": "your-org/your-product", "ref": "main" },
  "sources": [],
  "fixSweep": {
    "enabled": true,
    "checkout": "/absolute/path/to/a/dedicated-origin-matching-clone",
    "probes": [
      { "id": "settings-open", "title": "Open Settings from the menu", "argv": ["node", "/trusted/probes/settings-open.mjs"], "failureText": "Settings did not open", "timeoutMs": 120000 }
    ]
  }
}
```

See [`examples/fix-sweep.json`](examples/fix-sweep.json).

```sh
patch-lookout sweep --config /path/to/fix-sweep.json
```

- `checkout` must be an absolute path to a dedicated clone whose `origin` fetch URL matches the target. Delivery separately validates the push URL.
- `probes` are 1–16 trusted argv arrays with stable lowercase IDs, a title, and an optional `timeoutMs` (default 2 minutes, max 30). Keep probe scripts outside the writable scope. Each invocation gets a disposable worktree pinned to the **published** destination, leaving your working checkout alone.
- A finding requires the same **normal nonzero exit and failure signature** in two fresh worktrees. Set `failureText` to a stable literal printed only for the behavior you intend to check; this filters out unrelated failures. Without it, the tool compares a bounded normalized excerpt. A signal, launch error, timeout, or flaky result is unavailable, not evidence.
- Each finding produces a **local-check evidence** packet with the probe id and title, the pinned target SHA, and a bounded log excerpt. It goes into the same evidence store and the same `review`/queue pipeline as source evidence; cite the excerpt as the candidate's `citation`.
- `sweep` never writes to GitHub. It does not create, push, or comment on anything.
- For a local fix, `deliver` re-runs the same probe on the plan's starting commit and on the candidate **before** `projectChecks` and `acceptanceChecks`. The starting commit must reproduce the failure and the candidate must pass. Later edits to that draft must keep previously fixed probes passing.
- An active draft accepts only a related fix: `prepare --input <related.json>` with the active `feature`, a new evidence id, an exact `citation` from the log, and a `reason` explaining why it serves the same goal.
- Progress, timeouts, or instrumentation that cannot fail isolated from the fix are held for a human, not retried as evidence.
- Run probes only on a trusted isolated worker, and never turn a sweep into a security or exploit scan. Probe argv runs with the runner account's privileges; the disposable worktree is not a sandbox.

## Enable one draft lane

Start with [`examples/execution.json`](examples/execution.json). Authorize one destination with `execution.allowDraftWrites`, a **dedicated target clone**, allowed paths (`src/` means a directory prefix), named project commands, and named owner acceptance commands. Prefer a repo-scoped credential with contents and pull request write access, no administrative permissions, and branch protection for the target. Do not copy a personal credential into configuration. Commands are direct argv arrays; wrap shell-specific commands in a trusted script. Keep gate scripts and their inputs outside the writable scope. Use a dedicated low-privilege OS account or isolated worker: worktrees and stripped credential environment variables are **not** an execution sandbox. Run only trusted project code and checks. Set up a single runner and state directory per destination; distributed coordination is not included.

```sh
patch-lookout plan --config /path/to/scout.json
patch-lookout prepare --config /path/to/scout.json
# Agent commits the implementation in the returned worktree.
patch-lookout deliver --config /path/to/scout.json --plan <plan-id>
```

`deliver` checks the candidate's scope, tests its committed tree in a separate worktree, and rechecks the target/PR pins before pushing. A failed check cannot publish. Existing drafts must still be owned, draft and at a previously checked head. For new evidence that serves the same goal, run `prepare --input <related.json>` with the active `feature`, new `evidenceId`, exact `citation`, and a `reason` for updating the same PR. A passing update fast-forwards its branch and posts the checks for that commit. The runner never merges or marks a draft ready. A human merge lets the next wake-up check the backlog; closing without merging holds the lane for review.

### Revisit waiting ideas

An unrelated candidate stays in the local backlog; no branch or worktree is created for it. When a merge or target change makes earlier reviews stale, `plan` reports `recheck` and the new `targetSha`. Inspect the waiting ideas against that commit and current open PRs. Submit a ranked review with that SHA in the top-level `targetSha` field and run `review --queue`. It refreshes the selected draft candidate and records any hold/skip decisions for existing jobs. New source evidence can be ranked on any wake-up; a parked candidate does not retry just because a timer fired.

### Repair once, then park safely

On `checks-failed`, make one targeted change in the same candidate worktree, commit it, and deliver the same plan again. Re-delivering identical failed content returns the cached result and does not use the repair. A second failure returns `parked`: `.patch-lookout/failures/<plan-id>/` contains `report.json` with both attempts and `candidate.patch` against the starting commit. The runner then removes only its own clean detached worktree, without force. If ownership, archive integrity, or cleanliness cannot be established, the worktree is retained and the result says why. Neither attempt pushes a failing commit or changes a published draft.

Review genuinely new evidence on a future wake-up, or explicitly make the parked work eligible again with `patch-lookout resume --config <file> --plan <parked-plan-id>`. `resume` is an operator decision, not a scheduled action. The archive is retained; the next plan still needs a current review. If cleanup was retained, inspect the returned workspace before retrying the same archived `deliver` to finish cleanup.

For unattended operation, follow the [T3 runbook](integrations/t3-runbook.md) or bind those steps to your own scheduler/agent. On a transient delivery failure, retry the **same plan**; keep the worktree and state until delivery is confirmed. A stale `delivery.lock` or `queue.lock` should only be removed after verifying no writer is active. Checked worktrees from old plans can be removed with `git worktree remove` on the dedicated clone after they are no longer needed. Orphaned or manually edited branches are held for operator reconciliation, never overwritten. A machine that is offline cannot act on a release.

## Verification and license

`npm test` covers discovery from committed manifests, npm polling without upgrades, scan/event evidence, same-URL changes, duplicates, fix sweeps, scope checks, drift, interrupted delivery, and draft updates. Lifecycle fixtures also verify that backlog entries create no worktree, stale reviews must be refreshed after merge, a repair reuses the same worktree, and an exhausted candidate is archived before non-force cleanup. The initial GitHub smoke used a private synthetic fixture, not a real production checkout. It exercised both failed gates, a same-draft update, a lost create response, repeat delivery, and next-job promotion after an operator merge. A second private fixture found a settings-reset regression with zero watched sources, blocked a change that left it broken, and opened exactly one draft after the fix passed. These checks do not cover every organization ruleset, webhook provider, or long-running deployment.

MIT licensed. See [LICENSE](LICENSE).
