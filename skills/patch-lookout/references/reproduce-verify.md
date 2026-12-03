# Reproduce and verify

Goal: prove the failure is real and the fix removes it.

1. Read the held/finding packet: probe id and title, pinned target SHA, and log excerpt. Confirm the probe exits **nonzero with a normal process exit**; a signal, launch error, timeout, or flake is unavailable.
2. Only the pinned published destination in a disposable worktree counts. Do not reproduce in the owner's working clone or in a path the fix can edit.
3. `patch-lookout prepare --config <config>` (add `--input <related.json>` for an active draft). Edit and commit only in the returned worktree, within `execution.paths`.
4. Verify before handoff, in this order:
   - the same probe still fails at the pinned baseline;
   - the probe passes on your candidate;
   - `projectChecks` pass;
   - `acceptanceChecks` pass.
5. If the probe cannot fail independently of the fix, or the environment is flaky, hold instead of publishing.

Never weaken a gate, never edit the config or allowlist, and never turn a probe into a security or exploit test.
