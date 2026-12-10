# ADR 0033 — Node and Loom preview security refresh

## Context

The Loom preview audit flagged Astro 7.3.3. The shipped Node 22.23.4
binary triggered the release Grype gate. Updating either pin alone
leaves the other gate open.

## Decision

Use Astro 7.4.7 and its authenticated npm lock for the stock Loom preview.
Keep the other direct preview dependencies at their existing versions.
Use the official Node 22.23.5 builds for Apple Silicon, Linux ARM64,
and Linux x64. The three executable identities and signed release
archive identities are in the [runtime authority](../../tools/node-runtime-authority.mjs).
The Rust checks and Scene and Theme Lab bindings agree with that authority.

This decision updates the version chosen by [ADR 0032](0032-nebular071-node2234-runtime.md)
and continues its closed-input verification. Archived preparation recipes
and signed fixtures retain their historical identities for replay and audit.
The stock preview and current CI use the new pins. Keep the fixed CADB
portable PyPI workflow under its existing historical contract.

## Verification and rollback

Qualification requires the existing preview audit, signed archive checks,
release notices, stock and Scene application checks, full release-surface
scan and finding ratchet. A rollback reverts the pin, lock, notice and
binding changes together. Reverting reopens the security qualification.
