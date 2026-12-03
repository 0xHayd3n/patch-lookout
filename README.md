# Upstream Scout

A portable, local-first intake tool for agentic development. **You choose the sources, your agent ranks what fits, and you decide what ships.** Neither the CLI nor its T3 workflow builds, opens, or merges PRs. The optional local queue records one bounded draft job for a separate implementation agent.

## Try it

Requires Node 22+; no installation or model key is needed for public scans. Copy [`examples/scout.json`](examples/scout.json) to a file for your project and replace the placeholder repositories and listing with opted-in sources. Remove unused entries. Then run:

```sh
node bin/scout.mjs scan --config /path/to/scout.json
```

The first scan collects up to the five most recent published GitHub releases per source, one public changelog per ModDB listing, and the pinned target head and open PRs. `branch: "main"` on a GitHub source additionally lists the bounded **unreleased** range since the latest release; omit it for release-only tracking. A blocked or incomplete ModDB page is reported unavailable, never turned into to-do items. This adapter reads conventional dated ModDB installer/listing pages with an explicit public update section; it does not download packages or unpack bundled patch notes. `GH_TOKEN` or `GITHUB_TOKEN`, if already provided to the process, is sent only to `api.github.com`.

## Rank and queue

Give your agent the scan output and let it inspect each relevant source, the pinned destination, and open PRs. The agent writes a ranked `review.json` in order of recommendation, for example:

```json
{
  "candidates": [{
    "evidenceId": "<id from scan>",
    "feature": "keyboard-settings-navigation",
    "decision": "draft",
    "title": "Make settings keyboard navigable",
    "citation": "Exact excerpt from the upstream evidence packet",
    "reason": "Useful accessibility change that does not overlap active work",
    "targetEvidence": "Pinned destination path showing the gap",
    "acceptance": "Open, change and close Settings using only a keyboard",
    "reuse": "original"
  }]
}
```

For `skip` or `hold`, omit the acceptance and reuse fields. Licensed reuse requires `reuse: "licensed"` and `licenseEvidence`. The tool checks the exact normalized citation against captured notes; the agent still owns the substantive target comparison, rights check, and feature choice.

```sh
node bin/scout.mjs review --config /path/to/scout.json --input /path/to/review.json
```

This records the reviewed evidence locally and prints the ranked list. Opt in with `--queue` to enqueue **only the first `draft` candidate**. It will not walk down the list on delivery retries. Another attempt with the same evidence or the same stable feature ID for that destination will return `already-queued`. The queue rechecks the destination is reachable, but building from a job still requires checking its current drift and PR overlap. No new work is inferred merely from a title. Keep `.upstream-scout/` beside the config, or pass the same `--state-dir` to each command. Use a filesystem with atomic hard links; a stale `queue.lock` after an interrupted process can be removed only after confirming no writer is active.

## Wake on releases; poll when needed

```sh
node bin/scout.mjs event --config /path/to/scout.json --input /path/to/trusted-release-event.json
```

Accepts `published` and `edited` GitHub release payloads from an **authenticated host integration**. Only the opted-in repo and release ID are used; notes are fetched fresh from GitHub. This command deliberately does not host or authenticate inbound webhooks. When you can't subscribe to a source, call `scan` daily. An identical response keeps its evidence ID, including after process restarts; a ModDB edit at the same URL yields a new packet. `needsReview` survives an interrupted scan until a review is recorded. Each scan still covers its bounded release window; it doesn't backfill an unlimited history.

See [the T3 workflow prompt](integrations/t3-scout.md) for attaching this to an agent. No schedule is installed by the CLI. Run `npm test` for the offline smoke tests.
