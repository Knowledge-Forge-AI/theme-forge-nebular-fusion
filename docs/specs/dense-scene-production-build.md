# Production dense Scene build

Status: draft, December 11, 2026. Both decisions are made. Requirements 1, 2,
3, 4 and 5 are implemented (see Implementation). Requirement 6 remains. The
stock route was removed after the first dense release (0.9.0); see "Stock
route retired".

## Context

Nebular's Scene workbench runs a Node worker built from Stellar Burst. When
this spec was written, two routes existed on `main` (the stock route has since
been removed):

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

The worker closure was 98 files (4.5 MB unpacked) when first committed.
`framed-scene-prepare.mjs` adds `scene-input.json`, making the 99 payload
members the roadmap counts. Desktop WebP export (port step 4b) added the WebP
helper and three Burst files it loads, so the closure is now 102 files and the
payload 103.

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
   build the dense application without extra flags (see Decisions).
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

## Decisions

Decided by the maintainer on December 11, 2026:

1. **Dense replaces stock.** Release builds ship only the dense worker. It's
   a superset (16,000,000-byte SVG, contour actions), and keeping both would
   double the payload, binding and qualification surface. The stock route
   stays in the repository only until the first dense release passes, then
   is removed. (Done after 0.9.0; see "Stock route retired".)
2. **The built closure is committed**, as the stock route commits
   `scene-input.tgz`, alongside the pins it was built from. Builds need no
   registry access, which `nix-source` and offline rebuilds rely on.

## Implementation

Done on `claude/dense-scene-production`:

- **Adapter source:** `tools/dense-scene/scene-engine.mjs` and
  `tools/dense-scene/scene-batch.js`, byte-identical to the worker the
  engineering runs used.
- **Pins:** `tools/dense-scene/pins.json` names the six input archives by
  file, size and SHA-256 (plus npm integrity for the four published ones),
  and lists the 28 Burst files the worker loads.
  - `core` is `npm pack` of public Burst `main` `46abde1`
    (`903ec2bd…`, 754,781 bytes). The CI archive the engineering runs used
    (`b5803b65…`) is no longer available; both contain the same 28 files byte
    for byte.
  - `raster` is the Burst CI companion `0ae938ea…`. The companion already in
    `authenticated-inputs/raster-tarball/` has the same placeholder version
    (`0.0.0-tfsb47f`) but different bytes (`860a3162…`), so the version string
    alone doesn't identify a companion.
- **Builder:** `node tools/dense-scene-build.mjs <archives> <closure.tgz>
  <closure.json> <work>` checks every archive against its pin, assembles the
  closure and writes it as a deterministic tarball with a receipt. Two runs
  give the same bytes. The first 98-file closure matched the engineering
  worker exactly; step 4b of the Studio port adds `bin/scene-webp-worker.mjs`
  and Burst's `illustration/derivative.js`, `area-resample.js` and
  `privacy.js`.
- **Committed closure:** `tools/dense-scene/closure.tgz` (1.3 MB) and its
  receipt `closure.json`. The receipt must agree with the pins and with the
  adapter sources, so editing the adapter without rebuilding fails.
- **Per-build input:** `node tools/dense-scene-input.mjs <source identity>
  <target> <work>` unpacks the closure, checks it against the receipt,
  writes the `tfsb.nebular-framed-scene-input-v1` manifest, checks it with
  `readFramedSceneManifest`, and prints the `framedScene` build input.
- **Float round trip:** `serde_json` with `float_roundtrip`, and the opacity
  test in `src-tauri/src/scene/tests.rs`.
- **Tests:** `test/dense-scene-closure.test.mjs` covers the closure, the
  per-build input for all three targets, payload preparation with a
  measured Node, and the adapter's framed protocol against the real Burst
  code. Set `NEBULAR_DENSE_ARCHIVES` to a directory of the pinned archives
  to also check that the builder reproduces the committed closure.

- **Source builds use it by default:** `createBuildInputs` derives the
  framed Scene input from the committed closure whenever the source tree
  carries `tools/dense-scene/closure.json` and no explicit `framedScene` is
  given. That covers `build-app.mjs`, `source-prepare-resources.mjs` and
  `nix-source`, which all take the build-input document. A broken closure
  fails the build. A source without the closure and without an explicit
  `framedScene` input is refused: source builds have no other Scene route.
  The per-build input
  unpacks the closure with Node alone, so builds need no `python3`.
  `framedSceneWork` in the build observations chooses where the input is
  unpacked; the default is the system temporary directory.

### The release route (decided December 13)

Release candidates build from authenticated archives, not a sealed source
candidate, so the maintainer chose to keep that route and identify its Scene
payload by the committed closure instead:

- **Identity:** the release Scene identity is the SHA-256 of
  `tools/dense-scene/closure.json`, which binds every closure byte. It takes
  the place of the source candidate in the payload's provenance record.
- **Committed bindings:** `protocol/scene-workbench-v1/dense-release/<target>.json`,
  one per release target, are derived from the closure alone
  (`node tools/dense-scene-release.mjs write`). The payload's provenance
  names the per-target input manifest, so the three differ in that record
  and in their Node pin. `check`, and a test, fail if a binding isn't
  exactly what the closure derives.
- **Host:** in archive builds, `build.rs` compiles in the binding for the
  build target when one exists (`cfg(nebular_release_scene)`). A target
  without one still builds and runs; its Scene workbench reports the artifact
  unavailable (`SidecarArtifactUnavailable`), as for an absent payload.
- **Workflows:** `native-rc.yml`, `ci.yml` and `native-pypi-runtime.yml`
  prepare the payload with `node tools/dense-scene-release.mjs prepare`
  before the resource-closure check; `build-app.mjs` then re-authenticates it.
- **Preparation:** `prepareAppResources` (and so `build-app.mjs`) prepares
  the dense payload from the closure when the tree carries it and the target
  has a release binding; otherwise it prepares no Scene payload. An existing
  payload must already match the binding; preparation never replaces it.
- **Bundle check:** `verify-nebular-bundle.mjs` verifies the archive route
  against the release binding, after checking the binding against the
  closure and the runtime against its Node pin.
- **Retired after the first dense release:** done; see below.

### Stock route retired

After the first dense release (0.9.0), the stock route was removed, as
Decision 1 requires. The dense worker is the only Scene worker:

- **Removed:** `tools/rc-payloads.mjs`, `tools/scene-prepare.mjs`,
  `tools/scene-clean.mjs`, `tools/scene-input-build.mjs` (its archive
  extraction moved into `tools/dense-scene-build.mjs`), the stock adapter
  `tools/scene-batch.js` and its tests,
  `protocol/scene-workbench-v1/payload-binding.json`,
  `authenticated-inputs/scene-tarball/` and the `scene` record in
  `authenticated-inputs/stellar-binding.json`. The resource-closure check no
  longer reads that record. The shared runtime-identity helper and the root
  package marker moved into `tools/framed-scene-prepare.mjs`.
- **Preparation:** the `--scene-archive`, `--scene-tarball` and
  `--scene-sha256` options are gone. Source builds require the framed input;
  `assembleSourceBuildPins` and `build.rs` refuse any other Scene pin.
- **Host:** `SceneWireProtocol` has only `dense-frame-v1`, and a binding that
  names no protocol does not parse. The JSON wire protocol, its 8 MiB import
  limit and the second compile after a stock import are gone.
- **Other targets:** archive builds for a target other than the three
  release targets compile and run without a Scene worker. Their bundle still
  declares `scene-payload/**/*`, so packaging one needs a payload, which
  requirement 6 would provide.

### Not done yet

- **Requirement 6:** building every release target.
- **CI doesn't run the tool test scripts.** `tools/build-inputs-tests.mjs`,
  `tools/source-resource-tests.mjs` and `tools/resource-preparation-tests.mjs`
  aren't run by any workflow; CI runs `npm test` (vitest), `sidecar:test` and
  the Tauri build. The dense default's own test is in
  `build-inputs-tests.mjs`. Adding `node --test` for these to CI is workflow
  work; locally the resource suites fail on tests that need prepared
  payloads, the same ones on `staging` and this branch.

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
