# nixpkgs source build of Nebular Fusion 0.8.0

Status: the upstream changes listed below are implemented (issue #22). ADR
0034, which records the first, is proposed and awaits acceptance. The nixpkgs
package (NixOS/nixpkgs#564975) still carries the
workarounds for 0.8.0 until it builds a release that contains them.

## Context

NixOS/nixpkgs#564975 packages the three Theme Forge CLIs and Nebular Fusion
0.8.0, all built from source with `fetchFromGitHub`, as the nixpkgs reviewer
requires. Nebular 0.8.0 is a Tauri 2 app whose documented rebuild
(`SOURCE-REBUILD.md`) needs:

- an authenticated build-input document (`tools/create-build-inputs.mjs`);
- a bundled Node.js sidecar;
- build-only inputs that the source archive does not distribute.

This spec records how a nixpkgs package can use upstream's own `nix-source`
route, what nixpkgs currently has to patch, and which upstream changes would
remove those patches.

The package is `pkgs/by-name/th/theme-forge-nebular-fusion/package.nix` in
that pull request.

## Findings

### The undistributed build-only inputs do not block an offline build

`SOURCE-REBUILD.md` says the OpenPGP and node-build-types archives are "not
distributed". That applies only to the source tarball. Both archives are
committed at `authenticated-inputs/tooling-tarball/` in the public tag, so
`fetchFromGitHub` downloads them anyway.

Neither archive is needed. OpenPGP is used only by
`tools/ci/verify-node-authenticity.mjs` to verify the signature of the official
Node.js download (the portable route). The `nix-source` route never reaches
it. The prototype deletes `authenticated-inputs/` in `postPatch`; the build
and smoke test still pass on aarch64-darwin.

### The sidecars can come from the nixpkgs packages

In `nix-source` mode with no pinned `source`, `create-build-inputs.mjs`
seals the source candidate from the observed inputs. The component sources are
`inventoryTree` digests of whatever roots it is given, so nothing external
pins the component bytes. The prototype composes the three component roots as
follows.

| upstream input | nixpkgs source |
| --- | --- |
| Burst root | `theme-forge-stellar-burst` installed tree, plus `native/directory-snapshot/src/directory_snapshot.c`, `tools/build-directory-snapshot-native.mjs` and `packages/tfsb-raster-resvg` from `theme-forge-stellar-burst.src`. Raster `node_modules` come from that package's own lockfile via `fetchNpmDeps`. |
| Burst source root | `theme-forge-stellar-burst.src` |
| Loom root / source | `theme-forge-stellar-loom` installed tree / `.src` |
| Solar Sail root / source | `theme-forge-solar-sail` installed tree / `.src` |
| sidecar runtime | `nodejs_22` executable (copied as `tfsb-studio-service`) |
| preview modules | `fetchNpmDeps` of `loom-preview-source/package-lock.json` |

Upstream's fixed identities hold for these inputs:

- The raster `package.json` SHA-256 is `14b741e5…`.
- The Solar Sail `package.json` SHA-256 is `78126137…`.
- Burst 0.7.0, Loom 0.5.0 and Solar Sail 0.3.0 are admitted versions.
- Loom ships `dist/catalog-build-evidence.json`.

The Burst addon passes `validateSourceBuiltNative`. It is built by upstream's
own `--source-build` tool with the same `stdenv.cc`, so the compiler identity
and command match. The node headers come from the same `nodejs_22`, so the
header digest matches too.

### Upstream pins that nixpkgs must currently patch

| pin | where | effect in nixpkgs |
| --- | --- | --- |
| Node `version: "22.23.4"` and `v8` (0.8.0) | `tools/node-runtime-authority.mjs` (`NODE_RELEASE_IDENTITY`) | `validateManifestShape` and `validateSourceBuiltNative` reject nixpkgs `nodejs_22` (22.23.5). |
| Official Node executable SHA-256/size per target | same table, `targets[*].executableSha256/Size` | `prepareSceneFromSource` rejects any non-official Node binary, even in `nix-source` mode. |
| `rustc`/`cargo` exactly 1.98.0 | `tools/build-app.mjs` | nixpkgs has 1.99.1. The prototype avoids it by calling `cargo tauri build` through `cargo-tauri.hook` instead of `build-app.mjs`. |

The prototype rewrites the host target's four Node values with
`substituteInPlace`, computing the replacement values from the `nodejs_22` it
builds with. A nixpkgs reviewer will see this as patching upstream's
authority table, and any upstream reformatting of that table breaks
`--replace-fail`.

The Rust side needs no patch. With `NEBULAR_BUILD_MODE=nix-source`,
`build.rs` and `sidecar/artifact.rs` take their pins from the generated
`source-build-pins.json` and never compare against the official Node identity.

### Other integration points the derivation has to handle

1. `src-tauri/solar-sail-payload/` is committed in Git but is forbidden in the
   clean source projection. It must be excluded; `solar-sail-prepare`
   regenerates it.
2. The preview `node_modules` must contain no symlinks, `.bin` or `.cache`
   entries, and must be writable: Astro and Vite write `node_modules/.vite`.
3. When Tauri runs from `src-tauri`, it resolves the frontend directory to
   `src-tauri/loom-payload`, the first directory with a `package.json`, so
   `beforeBuildCommand` must `cd` back to the app root.
4. The app authenticates the sidecar runtime and every payload file by SHA-256.
   It also requires on Linux that `tfsb-studio-service` sits next to the real
   GUI executable and that resources live at `<prefix>/lib/theme-forge-nebular-fusion`.
   The derivation therefore sets `dontStrip`, `dontPatchELF`, `dontPatchShebangs`
   and `dontWrapGApps`, and wraps only the GUI binary.
5. `theme-forge-stellar-burst` in #564975 lets fixup patchelf the addon on
   Linux. The installed `.node` then no longer matches its manifest's
   `artifactSha256`, and Nebular's native check fails on aarch64-linux. The
   Burst package in #564975 therefore sets `dontPatchELF = true`.

## Upstream changes

All five are implemented; ADR 0034 records the first.

1. In `nix-source` mode, accept the Node runtime that the build authority
   names: same major version, at least the product floor, N-API 10. Record its
   measured version, V8 and executable digest in the manifest instead of
   comparing them with `NODE_RELEASE_IDENTITY`. Apply this in
   `validateManifestShape`, `validateSourceBuiltNative` and
   `prepareSceneFromSource`. This removes all four `substituteInPlace` edits.
   Implemented by `measureNixSourceRuntime` in `tools/node-runtime-authority.mjs`.
   The policy is Node 22, at least 22.23.2 (the `engines` floor), N-API 10, and
   the target's platform and architecture. Cross targets keep the official runtime.
2. Give `build-app.mjs` a `nix-source` path that checks `rustc` against
   `rust-version` (a minimum) rather than an exact 1.98.0, and that accepts an
   external Tauri CLI. Alternatively, document `cargo tauri build` with
   `NEBULAR_BUILD_MODE=nix-source` as a supported entry point. Implemented in
   `tools/build-toolchain-policy.mjs`: Rust at least `rust-version`, and an
   external Tauri 2 CLI through `NEBULAR_TAURI_CLI`. The external CLI is
   admitted by path and `--version` output only; it is not recorded in the
   build inputs or the receipt.
3. Ship a maintained `tools/nix-prepare-resources.mjs`, or a documented CLI on
   `prepare-app-resources.mjs`, for the observations → build inputs →
   resources → sidecar-verify sequence. nixpkgs then calls one command instead
   of inline JavaScript. Implemented as
   `node tools/source-prepare-resources.mjs --build-inputs <path>`. It runs
   the checks `build-app.mjs` runs before Tauri: the host target, the
   application version, the resource plan, and the Rust admission of change 2
   for the `rustc` and `cargo` the build inputs record. It then prepares the
   resources of its own checkout, checks the prepared sidecar's target and runs
   sidecar verification. The Tauri CLI that the distribution runs afterwards is
   the distribution's choice. The observations stay distribution-specific:
   they name the distribution's own component and toolchain locations.
4. Stop committing `src-tauri/solar-sail-payload/` to Git, or allow it in the
   projection, so the source checkout is its own clean projection. Implemented:
   the directory is no longer tracked and is ignored like `loom-payload/`.
5. Set `build.frontendDist`/`beforeBuildCommand` so Tauri does not adopt
   `src-tauri/loom-payload` as the frontend. For example, use an explicit
   `cwd` or move generated payloads out of `src-tauri/`. Implemented by
   `src-tauri/.taurignore`. The Tauri CLI honours it in its frontend lookup.
   A build started from `src-tauri/` then resolves the frontend to the app root,
   and only the frontend command (`node tools/source-frontend-build.mjs`) has
   to be chosen.

With 1–3 in place, the nixpkgs package reduces to a normal
`buildRustPackage` + `cargo-tauri.hook` + `npmConfigHook` recipe.

## What would make this spec wrong

- Other runtime checks pin official Node bytes outside what the smoke test
  exercises, for example in the GUI's Scene or Loom launch paths.
  `source-build-pins.json` binds Scene and Loom to the packaged runtime,
  but only a GUI launch proves it.
- The GUI cannot find its resources through the `wrapGApp` wrapper. The deb
  layout already installs `lib/theme-forge-nebular-fusion`, and
  `bin/tfsb-studio-service` sits next to `.theme-forge-nebular-fusion-wrapped`,
  but no GUI launch has confirmed this.
- nixpkgs reviewers reject the npm-shipped prebuilt native binaries that the
  build uses as build tools: rolldown, Pagefind and esbuild bindings,
  TypeScript 7's Go binary, and `@tauri-apps/cli`, which is fetched but unused.
  Then the preview and frontend builds need nixpkgs-built replacements.
- A distribution's Node 22 differs from the official runtime in a way that the
  sidecar protocol transcripts, qualified on the official runtime, depend on. The measured version
  is recorded in the manifest and pins, but only the smoke test and transcripts
  exercise it.

## Verification so far

| system | package | smoke test |
| --- | --- | --- |
| aarch64-darwin | builds (host, unsandboxed daemon) | pass: runtime and 350 payload files match the manifest; protocol 1.2 initialize/shutdown with the supervisor's checks |
| aarch64-linux | builds (`nixos/nix` container in OrbStack, `sandbox = true`) | pass |
| x86_64-linux | builds (same, under Rosetta, `filter-syscalls = false`) | pass |

The table above is for the 0.8.0 package with its workarounds.

The package was also built on aarch64-darwin from the branch that implements
the upstream changes. That build had no rewrite of the Node table, no exclusion
of `solar-sail-payload/`, and `tools/source-prepare-resources.mjs` in place of
inline JavaScript; only the frontend command was overridden. It built, and the
smoke test passed with nixpkgs `nodejs_22` 22.23.5 embedded as the sidecar
runtime: the manifest, the runtime and all 350 payload files agree.

The GUI itself has not been launched.
