# ADR 0034: nix-source builds embed the build's own Node

- Status: Proposed.
- Date: 2026-12-09
- Scope: The embedded sidecar runtime of `nix-source` builds for the build host's own target. Portable-source builds, `nix-source` cross targets and release qualification are unchanged.

## Context

ADR 0033 selects the official Node 22.23.5 release as the embedded sidecar runtime. Its version, V8 and per-target executable digest and size are fixed in `tools/node-runtime-authority.mjs`. These checks compare against those values:

- `probeRuntime` and `validateManifestShape` in `tools/sidecar-common.mjs`;
- `validateSourceBuiltNative` in the same file;
- `validateStructuredSceneBinding`, `sceneRuntimeIdentity` and `prepareSceneFromSource` in `tools/scene-prepare.mjs` (the stock Scene route);
- the framed Scene runtime pin in `tools/framed-scene-prepare.mjs`, which `tools/build-receipt.mjs` checks again.

The stock Scene route was removed after the 0.9.0 release (`docs/specs/dense-scene-production-build.md`). `sceneRuntimeIdentity` now lives in `tools/framed-scene-prepare.mjs`, and the framed Scene binding is the only Scene binding.

A distribution that builds Nebular from source, such as nixpkgs, embeds its own Node package. That runtime is built from source, so its bytes never equal the official release, even at the same version, and the distribution moves to newer patch releases on its own schedule. nixpkgs `nodejs_22` is 22.23.5, the official version, but its executable differs. To build Nebular 0.8.0, which pinned 22.23.4, the nixpkgs package rewrites the four official values in `node-runtime-authority.mjs` with `substituteInPlace` (NixOS/nixpkgs#564975). That patch edits the authority table itself, and it breaks whenever the table's formatting changes.

The `nix-source` route already trusts the build host's toolchain. The compiler, the Node headers and the native addon all come from the build's own inputs and are measured into the build-input document rather than compared with fixed values. `validateManifestShape` already skips the official runtime digest when a source-built native authority is present. Only the version and V8 constants still pin the official release.

## Decision

1. A `nix-source` build for the build host's own target admits the runtime it embeds by policy, not by identity:
   - same major line as the official runtime (22);
   - at least the product `engines` floor (22.23.2);
   - N-API 10;
   - the target's platform and architecture.
2. `measureNixSourceRuntime` measures that runtime and records its version, V8, N-API, SHA-256 and size:
   - Package-manager links such as nixpkgs `bin/node` are resolved once; the regular file they name is opened and read through one descriptor.
   - The file must be a native executable for the target: a 64-bit ARM64 Mach-O on Darwin, a 64-bit ELF for the target machine on Linux. A launcher script is refused, because its bytes would pin the script rather than the runtime.
   - Linux executes the measured descriptor. Darwin cannot, so it executes the resolved path and re-checks that the path still names the measured file, as the official Darwin validator does; a replace-and-restore during the probe is not excluded there.
   - The record is frozen and kept in a module-private registry; `expectedRuntimeIdentity` refuses a record that the registry did not issue.

   Sidecar preparation and resource preparation each measure the runtime they embed. The source-build pin invariants require the sidecar manifest, the runtime file and the Scene binding to agree.
3. Every consumer then binds the measured values exactly as it binds the official ones:
   - the native source authority;
   - the sidecar manifest's `runtime.version` and `runtime.v8`;
   - the framed Scene binding's `runtime` and `node` (the stock Scene binding, while it existed, too);
   - the source-build pins that the Rust build embeds.
   The application still authenticates the runtime and every payload file at run time by those pins.
4. A runtime outside the policy fails preparation. Without a measured runtime, every check keeps the official identity. This covers portable-source builds, `nix-source` cross targets, whose runtime cannot run on the build host, and release qualification (`native-rc-qualify.mjs`, `verify-node-authenticity.mjs`).

## Consequences

- nixpkgs can drop its `substituteInPlace` of the authority table.
- A `nix-source` build's runtime is whatever Node 22 the distribution ships. Its security updates follow the distribution's, not ADR 0032's selection. The build's receipt and pins record exactly which runtime that was.
- Official release bytes remain the only identity for published Nebular artifacts.
- A security refresh of the official runtime, as in ADR 0033, does not reach `nix-source` builds; the distribution's Node package update does.
- A cross `nix-source` build still needs the official runtime for its target.
- The build receipt binds the shipped runtime to the runtime the build-input document records, and records which identity admitted it. [ADR 0035](0035-build-receipt-runtime-binding.md) decides this for each mode.

This decision would be wrong if:

- some run-time check outside the preparation tools compares the sidecar runtime with the official identity. The Rust sidecar and Scene loaders take their pins from `source-build-pins.json`, but only a GUI launch of a `nix-source` build exercises the Scene and Loom launch paths;
- a Node 22 patch or minor release above the floor changes behaviour that the sidecar protocol transcripts depend on. The measured version is recorded, but transcripts were qualified against the official runtime;
- the policy should instead admit a newer major line. Changing it requires a new decision, because the native addon's N-API and the protocol transcripts were qualified on 22.
