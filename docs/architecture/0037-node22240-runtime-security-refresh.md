# ADR 0037 — Node 22.24.0 runtime security refresh

Status: Proposed

## Context

The staging promotion run for `34b3760` failed the release Grype gate and
the finding ratchet on 14 findings, 8 of them high, all in the shipped
Node 22.23.5 executable (`runtime/catalog/node`):

CVE-2026-123873, CVE-2026-143884, CVE-2026-143937, CVE-2026-143938,
CVE-2026-143940, CVE-2026-143941, CVE-2026-143942, CVE-2026-143943,
CVE-2026-143947, CVE-2026-143948, CVE-2026-144275, CVE-2026-144276,
CVE-2026-144277 and CVE-2026-144283.

Node 22.24.0 (Jod LTS, 2026-12-07) is a security release. Its changelog
lists all 14 as fixed.

## Decision

Following ADR 0036, update rather than record: the embedded sidecar
runtime moves from the official Node 22.23.5 builds to the official
Node 22.24.0 builds for Apple Silicon, Linux ARM64 and Linux x64. This
replaces the runtime that ADR 0033 chose and keeps its closed-input
verification.

- The cleartext `SHASUMS256.txt.asc` verifies with the committed release
  keyring. Its signer is the same primary signer as 22.23.5,
  `5BE8A3F6C8A5C01D106C0AD820B1A390B168D356`. All three archive digests
  match the signed entries.
- The executables were measured from the archives. V8 is unchanged
  (12.4.254.21-node.57); Undici moves from 6.29.1 to 6.29.2.
- The Node LICENSE is byte-identical across the three archives and to
  `legal/node-LICENSE.txt`, so the retained notice bytes don't change.

[`tools/node-runtime-authority.mjs`](../../tools/node-runtime-authority.mjs)
holds the new identities. The Rust closed-input check, the Theme Lab
binding and the three dense Scene release bindings agree with it; the
Scene bindings are regenerated with `tools/dense-scene-release.mjs write`,
and only their Node fields change. The signed SHASUMS file is committed
as the new test fixture. Earlier fixtures stay for replay and audit. CI
installs the same Node version for its own tooling.

## Consequences

- The release Grype scan and finding ratchet no longer report the 14 Node
  findings.
- `nix-source` builds (ADR 0034) embed the distribution's own Node and are
  not changed by this refresh. Their policy floor stays at 22.23.2.
- A rollback reverts the authority, bindings, Rust check, fixture, notice
  and workflow changes together, and reopens the security gate.

## What would make this wrong

- Node 22.24.0 changes behavior the Theme Lab or Scene sidecars rely on,
  so the native release candidates or the application checks fail.
- The Grype database attributes these CVEs to a range that still includes
  22.24.0, so the ratchet keeps failing after the update.
- A measured executable digest or size differs from what the official
  archive contains on the target, so native authentication refuses it.
