# Porting maintained Studio features to public Nebular

Status: draft, December 11, 2026. Plan only; nothing is ported yet.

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

## Port order

For the SVG-first illustration roadmap, in this order, each a PR into
`staging`:

1. **Contour splitting.** Port the host `split_path` request over the framed
   wire (the maintained host used its own JSON route), the session and state
   changes, and the Inspector split UI. Proof: the path-partition and
   workbench tests, and a split of the full-frame Cloe fixture through the
   dense worker matching the CLI's SVG digest.
2. **Contour cut suggestions.** The 23-path change, minus
   `tools/scene-dense-batch.js` (already covered by the committed engine) and
   with the six text conflicts resolved against the ported splitting. Proof:
   the 119 integrated frontend cases from the maintained run, the native
   decoder tests, and Cloe's 16 of 75 vertical and 16 of 87 horizontal
   suggestions.
3. **Desktop WebP export**, after the encoder decision. Proof: the Hikari and
   Rei Ai exports matching the CLI byte for byte (183,954 and 300,988 bytes),
   or new pins if the encoder changes.

Steps 1 and 2 don't depend on the WebP export. The native GUI checks
(native picker, Ventura) remain attended checks after each step.

Materials and the illustration panel belong to the independent-capabilities
roadmap, whose units release separately. They're not needed for this
roadmap. Whether they ship in this cycle's Nebular release is a separate
decision; if they do, each is its own port in the same style.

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
