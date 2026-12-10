# ADR 0035: the build receipt binds the shipped sidecar runtime

- Status: Proposed.
- Date: 2026-12-09
- Scope: `tools/build-receipt.mjs`, the build receipt contract in `tools/candidate-provenance.mjs` and `verifyBuildInputReceipt` in `tools/build-inputs.mjs`. Release qualification and the run-time checks are unchanged.

## Context

[ADR 0034](0034-nix-source-embedded-node.md) lets a `nix-source` build for the build host's own target embed its own Node, admitted by policy and measured. Its consequences name a gap in the build receipt.

`produceBuildReceipt` hashed the staged `src-tauri/<externalBin[0]>-<target>` and the shipped `tfsb-studio-service`. It checked that the two agree, and that `source-build-pins.json` agrees with them. It never compared them with the runtime that the build-input document records and authenticates. That runtime is `embeddedRuntime.identity` when the document has one, otherwise `toolchains.node.identity`. Preparation packages the same file (`resolveRuntimeNodePaths`). The receipt also did not say which runtime it bound, or under which rule. For a host-target `nix-source` framed Scene build, the receipt measured the staged copy rather than the recorded tool.

So a staged runtime that differed from the recorded one went through the receipt, provided the pins had been written to match it.

## Decision

1. The receipt binds three things in every mode:
   - the shipped runtime equals the staged runtime;
   - the shipped runtime equals the runtime that the build inputs record (`embeddedRuntime.identity`, otherwise `toolchains.node.identity`);
   - the recorded runtime equals the identity that its mode admits, by SHA-256 and by size.
2. The admitted identity depends on the mode and target:

   | Build | Admitted identity | Admission |
   | --- | --- | --- |
   | `portable-source`, any target | the official release for the target (`NODE_RELEASE_IDENTITY.targets`) | `official-release` |
   | `nix-source`, build host's own target | `measureNixSourceRuntime` of the recorded tool path, not of the staged copy | `nix-source-policy` |
   | `nix-source`, cross target | the official release for the target, as ADR 0034 decision 4 requires | `official-release` |

   The host-target measurement is the one the framed Scene pin check receives. That check no longer measures the staged binary.
3. The receipt records the result in a closed `runtime` member: `identity`, `size`, `version`, `v8` and `admission`. The schema becomes `nebular-build-receipt-v2`, because the v1 validator was closed and the new member changes the contract. The candidate provenance schema is unchanged. It embeds the receipt, so the receipt's schema identifies which contract it follows.
4. `validateBuildReceipt` checks the record against the receipt alone:
   - the runtime identity is the shipped `externalBin` entry for the sidecar;
   - a `portable-source` receipt admits only `official-release`, and `nix-source-policy` appears only in `nix-source` mode.

   It does not import the runtime authority. `candidate-provenance.mjs` is a leaf module that release tooling copies with a fixed module closure. A validator cannot re-measure a runtime either, so a `nix-source-policy` record carries the producer's measurement.
5. `verifyBuildInputReceipt` checks that the receipt's runtime identity is the runtime that the build inputs record, and that an `official-release` record names the official executable, size, version and V8 for the target. `produceBuildReceipt` runs it on every receipt it seals.
6. `produceBuildReceipt` takes an optional `runtimeAuthority` function, as it already takes `reader`. It is used for unit tests with synthetic runtimes. `native-candidate-build.mjs` does not pass it.

## Consequences

- A build whose shipped sidecar runtime is not the recorded runtime, or whose recorded runtime is not the identity its mode admits, gets no receipt.
- A `portable-source` receipt can now be produced only with the official runtime bytes. The prepared-preview receipt test therefore also needs the authentic cached Darwin Node (`.outbox/authenticated-inputs/node`), and is skipped without it, as it is already skipped without its other external inputs.
- Consumers of `build-receipt.json` must accept `nebular-build-receipt-v2`. In this repository those are `verify-produced-output.mjs` and the receipt tests. Outside it, Theme Forge Stellar Burst's Nebular release tooling (`tools/ci/prepare-nebular-portable.mjs`, `tools/ci/nebular_portable_driver.py`, `tools/ci/qualify-nix-packaging.mjs`) required exactly v1 and its key list. Burst must accept v2 before this change lands, or it rejects every new Nebular build. Distribution packages that read the receipt schema must follow too.
- A host-target `nix-source` receipt runs the recorded runtime once more, to measure it. Measurement already happens in sidecar and resource preparation.

This decision would be wrong if:

- a supported build ships a sidecar runtime that is not a byte copy of the recorded runtime, for example because bundling re-signs it. The receipt already required the staged and shipped bytes to be equal, and the pin invariants required the staged copy to equal the packaged runtime, so no supported build does this today;
- a `nix-source` cross build should embed a distribution runtime for its target. That needs a way to measure a runtime that cannot run on the build host, and a new decision;
- some consumer reads a receipt from an earlier build and needs v1 to validate here. None in this repository does; Burst keeps its own v1 checks for existing release evidence.
