---
name: upstream-scout
description: Compatibility pointer for the renamed Upstream Scout skill. Use Patch Lookout instead when the user asks to enable opt-in release watching or fix sweeps, rank candidates, or maintain one tested draft PR per destination.
license: MIT
---

# Upstream Scout → Patch Lookout

This tool is now **Patch Lookout**. Follow [the Patch Lookout skill](../patch-lookout/SKILL.md) and its [workflows](../patch-lookout/references/triage.md).

Existing installations need no changes: the `upstream-scout` command remains an alias, and configs, state, queued jobs, plans and open drafts keep working. To migrate, use `patch-lookout` in new commands and install the current tag; see the [README migration note](../../README.md#migrating-from-upstream-scout).
