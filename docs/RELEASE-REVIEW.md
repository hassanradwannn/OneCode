# Release review and execution diagnostics

The maintainer preflight is read-only: run `npm run release:review` from the intended OneCode checkout. It prints the candidate version metadata, current source revision, branch, changed paths, local tag presence, release-note presence and whitespace checks. It does not stage files, run Git mutations, upload, or certify publication readiness. A dirty checkout is shown, not automatically modified.

## Interpreting tool results

- A local refusal such as `COMMAND_NOT_ALLOWED` or `CALLER_IDENTITY_REQUIRED` identifies a OneCode admission problem. Follow the applicable permission or exact-identity policy; no new permission is granted by a diagnostic.
- A process receipt reports `process_status` alongside the exit code or running session ID. An expected nonzero exit is distinct from a process failure. Neither outcome establishes that all preceding actions were undone.
- A retained result is evidence of an earlier run, not a new execution. A checkpoint after restart may have an unknown final outcome.
- Provider-side filtering can reject a tool call before it reaches OneCode. In that case the app may have no local receipt and cannot adjudicate or change the provider's decision. Do not use another execution mechanism to get around a refusal.

## Maintainer review gates

1. Review the exact candidate changes and preserve unrelated staged and unstaged work. Verify the intended version and release notes.
2. Run the affected regression tests and production verification against the exact candidate. Record failures and live acceptance gaps.
3. Verify the source revision and immutable tag before submitting a draft build through the existing release workflow.
4. Confirm both Windows and Linux jobs pass; verify complete base and compatible capsule descriptors, checksums, and exact asset inventory using the existing release tooling.
5. Publish only after all gates and the explicit publication decision are satisfied. Verify the public latest release and its assets afterward.

The review command is a maintainer diagnostic, not a new execution or publication authority. Normal Git, CI and release policies remain in force.
