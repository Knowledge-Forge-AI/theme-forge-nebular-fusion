# Production dense Scene build

Status: draft for review, December 11, 2026. Nothing here is implemented yet.

## Context

Nebular's Scene workbench runs a Node worker built from Stellar Burst. Two
routes exist on `main`:

- **Stock route.** `tools/scene-batch.js` is the adapter source.
  `tools/scene-input-build.mjs` builds a deterministic closure from explicit
  archives (Burst 0.7.0, `@xmldom/xmldom`, `smol-toml`), and the result is
  committed as `authenticated-inputs/scene-tarball/scene-input.tgz`. It speaks
  the JSON wire protocol and caps SVG at 8 MiB.
- **Dense ("framed") route.** `tools/framed-scene-prepare.mjs`, the
  `framedScene` build input in `tools/build-inputs.mjs`, the receipt check in
  `tools/build-receipt.mjs`, and the Rust host (`src-tauri/src/scene/dense_wire.rs`,
  `runner.rs`) are all on `main`. The host speaks `dense-frame-v1` and raises
  the SVG limit to 16,000,000 bytes (`MAX_REVIEWED_SVG_BYTES`) when the
  dense worker is selected.

The dense route has only ever been fed by engineering runs. The SVG-first
illustration roadmap (December 7) lists "the real production source manifest,
dense application build and desktop qualification" as open. Those runs
bound:

| Input | Identity | Status |
| --- | --- | --- |
| Adapter `bin/scene-engine.mjs` (10.1 KB) | `58d87be6…`, identical in all four retained runs | scratch only; not in any repository |
| Adapter `bin/scene-batch.js` (4.5 KB) | differs from `tools/scene-batch.js`; it frames requests and calls `scene-engine.mjs` | scratch only |
| Burst root archive | `b5803b65…`, 757,407 bytes, Burst CI run 47862637757, public `main` `46abde1` | unpublished; reports 0.7.0 |
| Raster companion `@knowledge-forge-ai/tfsb-raster-resvg` | `0ae938ea…`, 20,809 bytes, version `0.0.0-tfsb47f` | unpublished; the registry returns 404 |
| `@xmldom/xmldom` 0.9.12, `fflate` 0.8.3, `smol-toml` 1.9.1, `@resvg/resvg-wasm` 2.6.2 | npm integrities | published |

The worker closure is 98 files (4.5 MB unpacked). `framed-scene-prepare.mjs`
adds `scene-input.json`, making the 99 payload members the roadmap counts.

The same runs also changed the Rust host: `serde_json` with the
`float_roundtrip` feature, plus a test that opacity survives a save and reload
unchanged. `main` doesn't have that change.

## What "production" has to mean

A Nebular release build must be able to produce the dense application from
the repository plus named, digest-pinned public archives, with no scratch
files and no hand-assembled manifest. Concretely:

1. **The adapter is maintained source.** `scene-engine.mjs` and the dense
   `scene-batch.js` live in the repository (proposed: `tools/dense-scene/`),
   go through review, and get unit tests like `tools/scene-batch.js` has.
2. **The closure is built, not assembled by hand.** A builder like
   `tools/scene-input-build.mjs` takes the explicit archives, checks each
   against a committed pin (SHA-256 and npm integrity), extracts only the
   members the worker loads, and writes the closure deterministically. Running
   it twice gives the same bytes.
3. **The pins are committed; the per-build manifest is not.** The
   `tfsb.nebular-framed-scene-input-v1` manifest names the Nebular source
   identity, so it can't live in the tree it describes. The repository
   commits the pins and the closure; `create-build-inputs.mjs` derives the
   manifest for each build from them and the source identity.
4. **The build uses it by default.** `build-app.mjs`, `source-prepare-resources.mjs`,
   the native release-candidate workflow and the `nix-source` route all
   build the dense application without extra flags. The stock route is kept
   only if the decision below says so.
5. **The host carries the float round-trip fix** (`float_roundtrip`, with its
   test).
6. **Every target is covered.** The engineering runs built only
   `aarch64-apple-darwin`, though the worker was exercised in Linux ARM64 and
   x86-64 containers. The release targets are macOS ARM64, Linux x64 and Linux
   ARM64.

## Burst identity, and the release order

The adapter imports `inspectScenePathSplits`, `partitionScenePath` and
`reopenCanonicalSceneSvg` from Burst's `./scene/v1` export. None of the three
exists in Burst 0.7.0; all are on Burst `main`. So a production dense build needs the next
Burst release and a published raster companion.

The agreed cycle order is: finish development, then release Odysseus, the
three CLIs and Nebular. That fits: during development the pins name the
CI-built Burst and companion archives by digest. Before Nebular's release,
the pins move to the published Burst release and companion. The published
bytes must match the pinned digests, or the rebind records new digests and
reruns qualification.

Burst's own release has to settle the companion's version and publication;
today it has the placeholder `0.0.0-tfsb47f`.

## Decisions for the maintainer

1. **Dense replaces stock, or both ship?** Recommended: dense replaces stock
   in release builds. It's a superset (16,000,000-byte SVG, contour actions),
   and keeping both doubles the payload, binding and qualification surface.
   Stock stays in the repository only until the first dense release passes.
2. **Commit the built closure, or only pins?** Recommended: commit the built
   closure as a tarball, as the stock route does. Builds then need no
   registry access, which `nix-source` and offline rebuilds rely on.

## Out of scope here

- Moving the Inspector's contour controls onto public `main` (its 6 text
  conflicts and 3 file-presence conflicts), and the frontend's 8 MiB picker
  and 4 MiB preview limits. That's the next roadmap item and depends on this.
- The nested-signature disagreement between the dispatcher and local strict
  verification.
- Attended checks: the Ventura session and native picker qualification.

## What would make this spec wrong

- The dense adapter turns out to need Burst internals beyond its public
  `./scene/v1` export, so a published Burst release couldn't supply it.
- The closure isn't reproducible from the pinned archives, for example
  because extraction depends on file order or timestamps.
- The published Burst 0.8.0 or companion differs from the CI archives in a
  way that changes worker output.
- A release target can't run the worker: the companion's WebAssembly renderer
  fails there, or the 16,000,000-byte path exceeds a platform limit.
- Keeping both routes is required for a compatibility reason not visible
  here, such as existing drafts that only the stock worker reopens.
