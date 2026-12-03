# Watchlist

Goal: a project-scoped, report-only setup that watches only what the owner chose. No automatic watching and no passive sniffing.

1. Create the config outside the destination checkout; keep its absolute path stable:

   ```sh
   patch-lookout init --config <config> --target owner/repo --ref main
   ```

   `init` writes an empty, report-only config and never overwrites an existing file; a second run reports `already-configured` and leaves it untouched.

2. Decide each source explicitly. `offer` (the default) reports how the address would be watched without fetching or changing anything:

   ```sh
   patch-lookout source --config <config> --url <URL>
   patch-lookout source --config <config> --url <URL> --decision watch
   patch-lookout source --config <config> --url <URL> --decision use-once
   patch-lookout source --config <config> --url <URL> --decision dont-ask
   ```

   - `watch` adds the canonical source and scans only that source. GitHub release-tag, file and tree links normalize to the repository; ModDB must be a download listing.
   - `use-once` scans for the current conversation and returns preview notes; no source and no evidence are saved.
   - `dont-ask` persists suppression for the canonical address.

3. While adapting from a concrete source in a configured project, prompt **Watch for this project**, **Use once**, or **Don't ask again** only if `offer` returns `offered`. Do not repeat the prompt within the same task. This is guidance for the active agent, not a global listener.

4. Pause, resume, or scan one source. History is kept:

   ```sh
   patch-lookout source --config <config> --source <id> --decision pause
   patch-lookout source --config <config> --source <id> --decision resume
   patch-lookout scan --config <config> --source <id>
   ```

5. Check state and, if you haven't just used `watch`, scan once for a shortlist:

   ```sh
   patch-lookout watchlist --config <config>
   patch-lookout scan --config <config>
   ```

`watchlist` shows active and paused sources, each last successful health check, and muted addresses, plus the mode (`report-only` or `draft-writes-enabled`) and that the schedule is host-managed. `scan --source` refuses a paused source, which is not polled. Watching is not comparison: an upstream used for overlap checks is opted in separately and is never added by `watch`. Pausing stops future polling only; it does not revoke drafts already authorized or published. The scheduler stays external and reads the same config on every wake.

Report the shortlist and every held reason. Stay quiet when unchanged; report outage and recovery as notices.
