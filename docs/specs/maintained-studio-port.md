# Porting maintained Studio features to public Nebular

Status: draft, December 11, 2026. The encoder is decided (see below).
Steps 1 to 3, contour splitting, group editing and contour cut suggestions,
are ported (see Port order).

## Context

The Inspector contour controls (the "contour cut suggestions" in the
SVG-first illustration roadmap) were built and qualified in the maintained
Stellar Burst checkout, `theme-forge-stellar-burst-nextcycle3/apps/studio`,
not in this repository. That checkout's committed history stops at
`1a753c5` (October 19); the features live in its uncommitted working tree:
84 modified and 38 new files, about 13,200 added lines.

The two trees have diverged in both directions, so this is a feature port,
not a rebase. Compared with `staging` at `bea27b3`:

| Maintained change | Files | Meaning |
| --- | ---: | --- |
| Identical on `staging` | 27 | Already landed here (mostly appearance) |
| Missing on `staging` | 42 | Maintained-only files |
| `staging` still has the old version | 14 | Maintained change never ported |
| Changed on both sides | 86 | Needs a hunk-by-hunk port |

`staging` also has 295 files the maintained tree lacks, including the framed
dense Scene route (`scene/dense_wire.rs`, `tools/dense-scene/`), the
paired-v2 state tests and everything added since October.

The roadmap's count of 23 Inspector paths compared only the Inspector's own
change. That change builds on contour splitting, which `staging` doesn't
have, so applying it alone wouldn't compile.

## Features in the maintained tree

| Feature | Roadmap | Maintained-only files | Also changes | On `staging` |
| --- | --- | --- | --- | --- |
| **Contour splitting** (`split_path`) | SVG-first illustration | `path-partition.test.tsx` (54 lines) | `ShapeInspector.tsx`, `VectorGraphicsLab.tsx`, `types.ts`, `vector-graphics-bridge.ts`, `scene/runner.rs`, `scene/session.rs`, `scene/types.rs`, `state/scene.rs`, `workbench.test.tsx` | No. The worker side is already in `tools/dense-scene/scene-engine.mjs`. |
| **Group editing** (Inspector) | SVG-first illustration, section 2 | — | `ShapeInspector.tsx` (`GroupPathEditor`, `GroupJsonEditor`, `ChildGroupEditor`), `VectorGraphicsLab.tsx`, `types.ts` (`appendChildGroup`, `removeChildGroup`), `scene/types.rs`, `scene/session.rs`, `stale-and-queue.test.ts`, `workbench.test.tsx` | No |
| **Contour cut suggestions** (Inspector) | SVG-first illustration | `scene/suggestions.rs`, its permission, `suggestion-bridge.test.ts` | the 23 paths in `tfsb-cut-fit-20261205/inspector-corrected/review-final-feedback-binding.json` | No. The worker side (`suggest_path_splits`) is already in the committed engine. |
| **Desktop WebP export** | SVG-first illustration | `scene/webp.rs`, `tools/scene-webp-worker.mjs` (351 lines) | `ActionToolbar.tsx`, `state/scene.rs`, `scene/runner.rs`, `scene/protocol_dto.rs`, `sidecar/scene_artifact.rs`, `build-inputs.mjs` | No |
| **Paired material controls** | Independent capabilities (Materials unit) | 13 files, 2,896 lines: `solar-sail-adapter/material-compile.mjs`, `tools/material-*.mjs`, `tools/vm-parser7-revision10/`, the material smoke driver | `app_theme/*`, `state/app_theme.rs`, `ApplicationThemeLab.tsx`, `build.rs`, `solar-sail-prepare.mjs` | No |
| **Illustration panel** | Independent capabilities (Raster illustration unit) | 20 files, 3,113 lines: `src/features/illustration/`, `sidecar/illustration_protocol*`, `commands/illustration.rs`, fixtures, smoke driver | `App.tsx`, `main.tsx`, `release_smoke/mod.rs`, `native-rc-smoke.mjs` | No |
| **Appearance** | Independent capabilities | appearance smoke driver (471 lines) | — | Landed, apart from the smoke driver |
| **Maintained dense route** | SVG-first illustration | `dense-scene-prepare*.mjs`, `scene-dense-batch.js` | — | Superseded by the framed route; don't port |
| **Native build tests** | — | `native-linker-tests.mjs`, `portable-linux-native-authority-tests.mjs` (400 lines) | — | No; check whether still relevant |

## The WebP encoder

The maintained WebP export doesn't bundle an encoder. `scene-webp-worker.mjs`
calls Stellar Burst's `renderSceneWebpWithNixMagick`, which accepts only an
ImageMagick at `/nix/store/…-imagemagick-…/bin/magick`, bound by digest in
the build inputs. That works for nix-source builds, where the package can
depend on ImageMagick. A signed release running on a machine without Nix has
no such file, so WebP export would be unavailable there.

Options for release builds:

- **Bundle ImageMagick per target.** Byte-identical to the qualified CLI
  output. Adds a large native binary per target, its license and notices,
  signing, and a per-target build.
- **A JavaScript or WASM WebP encoder in the dense worker.** No native
  binary, but the output would differ from the qualified ImageMagick bytes,
  so the CLI parity pins would no longer hold.
- **WebP export only where a pinned ImageMagick exists** (nix-source builds).
  Release builds ship SVG export only.

**Decision (December 11):** release builds use an ImageMagick the user
installs. This matches the Stellar Burst CLI, which runs `magick` from
`PATH` and scopes its receipts to the same host and ImageMagick version.
Consequences:

- Burst needs a mode that runs a user-chosen ImageMagick; the existing bound
  mode accepts only a root-owned `/nix/store` entry. Done in Burst #65:
  `inspectLocalMagick` and `renderSceneWebpWithLocalMagick`. They bind the
  resolved path and digest, checking both before every run. The recipe records
  the version and the binary's digest, which the receipt binds by digest. It
  doesn't record the path, which can name a private home folder; Nebular keeps
  the path in its own local settings.
- Nebular finds ImageMagick itself, because apps opened from the Finder don't
  get the shell's `PATH`: the usual install locations, or a file the user
  picks.
- WebP export is optional. Without ImageMagick the export says to install
  ImageMagick 7, and SVG export keeps working.
- Byte-identical output holds only for the same ImageMagick build. The
  qualified CLI pins stay the reference for the pinned Nix build, which
  nix-source builds keep using.
- Check that Nebular's macOS signing allows running an outside program: the
  hardened runtime does; the App Sandbox wouldn't.

## Port order

For the SVG-first illustration roadmap, in this order, each a PR into
`staging`:

1. **Contour splitting** (done). The host sends `split_path` over the framed
   wire; the framed adapter now admits it, so the committed closure was
   rebuilt (only `bin/scene-batch.js` changed). Splitting needed none of the
   WebP, material, illustration or group-editing code. Proof: the
   path-partition, workbench and edit-queue tests; framed split tests against
   the real Burst worker; and the full-frame Cloe fixture split at Y = 797,
   which reproduces the maintained app's 8,249,158-byte SVG export
   (`f3d4fb3e…`).
2. **Group editing** (done): editing the named paths in a group, a whole
   group as validated JSON, and adding or removing a direct child group. The
   two child-group operations are applied by the host session, not the
   worker, and send only the child, so a dense traced group no longer has to
   fit in one 1 MiB edit request. Proof: the three group workbench tests and
   the host's dense child-edit test.
3. **Contour cut suggestions** (done). The request travels over the framed
   protocol (`suggestPathId` in the header, the scene as the body); the
   worker answers with the engine's compact JSON reply, capped at 8 KiB, so
   the maintained Rust validator in `scene/suggestions.rs` is unchanged. A
   suggestion never queues behind or displaces an edit. The framed adapter
   answers a refused request in the requested action's reply form, and the
   closure was rebuilt again (only `bin/scene-batch.js` changed). The runner
   now shares one batch queue between both reply forms. Proof: the
   vector-graphics suite (104 tests), the native decoder and runner tests,
   a framed suggestion test against the real Burst engine, and Cloe's
   `trace-detail-1139` suggestions through the Nix-built app (see the PR).
4. **Desktop WebP export** (done) with a user-installed ImageMagick, in two parts.
   The maintained export encodes from a full-size PNG of the compiled scene,
   which its JSON worker rendered; the framed route had no way to ask for one.
   - **4a, full-size scene rendering** (done): the framed adapter accepts
     `rasterize_svg` (the SVG as the body, `expectedSvgDigest` in the header)
     and returns the PNG as a fourth body. The host keeps it for the compiled
     SVG's digest (`SceneState::rasterize_export`), bound to the receipt's
     artboard and the pinned renderer.
   - **4b, WebP export** (done):
     - **Burst pin:** the closure pins Burst `staging` after #65, packed
       reproducibly (`6e769ee5…`), and carries its `illustration/derivative`
       entry point. Both pins move to the published release before Nebular
       ships.
     - **Helper:** `bin/scene-webp-worker.mjs` runs under Node's permission
       model, allowed to read only the closure and the ImageMagick's own
       folder. It either inspects an install (`inspect <path>`: resolved
       path, digest and version, or why it can't be used) or encodes the
       export PNG from standard input with the install the host already
       inspected; Burst re-checks the digest before each run.
     - **Finding ImageMagick** (`state/webp_encoder.rs`): the user's saved
       choice first, then `/opt/homebrew/bin`, `/usr/local/bin`,
       `/opt/local/bin` and `/usr/bin`. A nix-source build can bake its pinned
       ImageMagick in with `NEBULAR_WEBP_MAGICK` at compile time, searched
       first. The build inputs record it as a semantic setting, so the
       settings identity and receipt bind it, and they admit it only for
       `nix-source` builds and only as `/nix/store/<hash>-<name>/bin/magick`.
       The nixpkgs package sets it when it moves to this release. The choice
       is saved in `scene-preferences/webp-encoder.json` in the app config
       folder, only after inspection passes; the path never reaches the page,
       which sees only ready, missing, refused or unsupported, the version and
       a message.
     - **Export:** `studio_scene_export_plan` takes `format: "webp"` with the
       maintained options (width, quality 93, 94 or 96, sharp chroma, resize
       filter). The host renders the full-size PNG (4a), encodes it, checks the
       WebP against the PNG's digest and the requested size, and retains the
       bytes. Apply checks their digest again and publishes only if the
       destination folder is still the one chosen.
     - **New command:** `studio_scene_choose_webp_encoder` opens a file picker
       for `magick`. The page gets status through `studio_scene_status`.
     - **Proof** (December 12, on the desktop): the Hikari and Rei Ai exports
       match the Burst CLI's receipts byte for byte (183,954 and 300,988
       bytes at quality 94 with sharp chroma), and so do their full-size
       PNGs. On December 13 the hosted 0.9.0 macOS candidate's WebP worker
       reproduced both with ImageMagick 7.1.2-23. Without sharp chroma,
       Hikari is 180,038 bytes. ImageMagick needs a writable
       temporary folder, which the development sandbox doesn't provide, so
       this check runs outside it.

Steps 1 to 3 don't depend on the WebP export. The native GUI checks
(native picker, Ventura) remain attended checks after each step.

Materials and the illustration panel belong to the independent-capabilities
roadmap. On December 12 the maintainer decided both ship in this cycle's
Nebular release. Neither can be ported on its own: each needs a change in
another public repository first.

5. **Illustration panel** (done: Burst #66, Nebular #43). The panel opens an illustration carrier folder,
   lists its derivatives and previews one (`studio_select_illustration`,
   `studio_illustration_preview`). It talks to the Burst sidecar over studio
   protocol 1.3, which adds `illustration.open` and
   `illustration.preview.get`. Public Nebular negotiates at most 1.2.
   - **5a, Burst:** studio protocol 1.3. Burst's illustration library
     (`src/illustration/`) is already public; what's missing is the
     service-protocol layer: `illustration-registry.ts` (378 lines), changes
     to `server.ts`, `session.ts`, `v1-types.ts`, `v1-validate.ts` and
     `v1-registry.ts` (about 300 lines), and the 1.3 inventory, request and
     result schemas with their examples. Sessions that negotiate 1.2 or
     lower behave exactly as before.
   - **5b, Nebular:** the host negotiates up to 1.3 and requires a valid
     illustration capability only at 1.3; the sidecar artifact check learns
     the 1.3 protocol files; the illustration protocol, supervisor and
     commands (about 1,280 lines of Rust); the panel, bridge and preview
     (about 830 lines of TypeScript) with its fixtures; and the smoke driver.
     The Burst pin moves to an archive with 5a.
6. **Materials** (done: Odysseus #9, Sail #19, Nebular #45 and #47, Loom #25).
   The Application Theme lab compiles a paired profile's
   material settings (panel and border opacity, blur, saturation, and whether
   to keep transparency when the system asks to reduce it) into Solar Sail
   material output and previews it.
   - **The profile change comes first.** The maintained Solar Sail adds an
     optional `material` group to `tf-paired-profile-v2`, with `light` and
     `dark` entries. The public profile, whose core now lives in Odysseus,
     has no such group, and its validators reject unknown keys, so released
     Sail 0.3.0 and Loom 0.5.0 would refuse a profile that uses it.
   - **Decision (December 12):** `material` becomes an optional group in
     `tf-paired-profile-v2`; the schema name doesn't change. Profiles
     without it stay valid everywhere. A profile that uses it needs Sail
     0.4.0 and Loom 0.6.0 or later; older engines reject it with their
     unknown-key error.
   - **6a, Odysseus:** the optional `material` group in the paired-v2 core,
     its validator and its golden vectors. Profiles without it are
     byte-identical to today.
   - **6b, Solar Sail:** the material compiler, emitter, validator and types
     (about 740 lines) and `compilePairedV2SolarMaterial` (434 lines), on
     the vendored Odysseus. Loom needs no material support: it never reads
     paired profiles and doesn't export its vendored paired-v2 code. Loom #25
     re-vendored Odysseus at the same commit as Sail anyway, so both engines
     ship one Odysseus.
   - **6c, Nebular:** the material compile adapter (571 lines), the
     admission and route tools with their parser closure (about 1,700
     lines), `app_theme` host changes, the `studio_app_theme_paired_material_compile`
     command and permission, the Application Theme lab controls and the
     smoke driver. The Sail pin moves to an archive with 6b.
   - **Decision (December 12), 6c as ported:** the admission and route
     tools and their parser closure are not ported. They existed to admit a
     material-capable Sail built from source, because the published Sail
     0.3.0 had no material modules. Nebular now pins a Sail 0.4.0 archive
     (178,089 bytes, SHA-256 `1b59808a…`) packed from Sail `staging` after
     6b, and the existing archive route binds all 150 of its `dist` files,
     the material modules included. The material smoke driver is also
     left out: the command inventory test covers the command's presence and the
     material export command's absence, and the adapter's own tests
     (`tools/material-adapter-tests.mjs`) compile the Terminal Nova
     profile with and without a replacement. The pin moves to the
     published Sail 0.4.0 tarball when it is released; its bytes should
     match.
   - **Found in CI (#47):** the adapter's new `material-compile.mjs`, which
     `solar-sail-adapter.mjs` imports, was missing from both checks of the
     `solar-sail-adapter` folder. The release builds rejected the folder,
     and a packaged app would have refused the paired-v2 adapter at launch.
     #47 admits the file in both checks and byte-pins it in the runner next
     to the adapter. Local tests missed it because those checks run only in
     a complete native preparation, and the Rust tests build their own
     adapter folders.

Steps 5 and 6 are independent of each other, so either can go first.

## Roadmap loose ends

The illustration roadmap left four items open on the maintained tree and
its engineering builds. Checked against public `main` on December 13:

- **Failed-selection reservation (fixed here).** On the macOS 13.3 guest,
  the first Hikari selection after a failure hit a stale scene, and the
  error was left unclassified. A failed Open or New scene, or a picked path
  the picker could not resolve, left its replacement reservation active, so
  the next Open, Import or New was refused as stale. Import already released
  it on public `staging`; Open, New and both picker paths now do too,
  releasing only the failing request's own reservation. This is the most
  likely cause of the guest error, but the guest run was not repeated.
- **Rust formatting.** It failed only on the maintained checkout and its
  projection. Public CI runs `cargo fmt --all -- --check`, and it passes.
- **Advisory audit.** Public CI runs the npm audit TODO gate for both
  package trees, Cargo audit, Syft SBOMs and a Grype scan. All passed on
  `main` at promotion #46.
- **Nested-signature disagreement.** The dispatcher's check disagreed with
  local strict verification of one retained engineering archive; local
  verification of the same bytes passed. Public release candidates run
  `codesign --verify --deep --strict` in CI, and it passes. The dispatcher's
  check itself belongs to agent-central and stays open there.

## What would make this plan wrong

- **A feature depends on another feature not listed here.** Each port has to
  compile and pass its tests on `staging` with only the features before it.
  If splitting turns out to need WebP or material code, the order changes.
- **The maintained working tree changes again** before the port. The census
  above is of the tree on December 11; ports should diff against the
  maintained `HEAD` and the working tree at that time, not this list.
- **Public behavior the maintained tree changed differently.** In the 86
  files changed on both sides, a maintained hunk may undo a public fix. Each
  port keeps `staging`'s behavior unless the feature needs the change.
