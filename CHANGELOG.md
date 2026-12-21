# Changelog

## [Unreleased]

- Raise Testing Library's `findBy`/`waitFor` wait from the 1 s default to 5 s
  for the whole Vitest suite, so render-heavy Studio tests stop timing out
  intermittently when every test file runs in parallel.
- Remove the stock Scene route. The dense ("framed") worker is the only Scene
  worker: the JSON wire protocol, the stock adapter, its archive
  (`authenticated-inputs/scene-tarball/`), its binding
  (`protocol/scene-workbench-v1/payload-binding.json`) and the `scene` record
  in `authenticated-inputs/stellar-binding.json` are gone, along with the
  `--scene-archive`, `--scene-tarball` and `--scene-sha256` preparation
  options. Source builds require the dense Scene input.
- Archive builds for targets other than the three release targets
  (aarch64-apple-darwin, x86_64-unknown-linux-gnu, aarch64-unknown-linux-gnu)
  build without the Scene workbench, which reports itself unavailable.
- Update the embedded Node runtime from 22.23.5 to 22.24.0 (Undici 6.29.2) for
  14 Node CVEs that the release Grype scan reports, 8 of them high. See
  ADR 0037.
- Update Vite from 8.2.4 to 8.2.6 (and Rolldown from 1.2.6 to 1.2.19) for
  GHSA-p4f5-76q4-ffq7, a critical advisory against Vite's development server.
- Update semver from 7.8.5 to 7.8.6 in the Loom preview install for
  GHSA-rfgr-cjwv-66j6, a ReDoS advisory in range parsing.
- Update the gallery consumer fixture's lockfile for the advisories an in-range
  update resolves: semver 7.8.6, Vite 8.4.4, Undici 8.14.1, sharp 0.35.6,
  devalue 5.9.4, Zod 4.6.7, source-map-js 1.3.0, postcss-selector-parser 6.1.6
  and smol-toml 1.9.1.
- Update the gallery consumer fixture from Astro 7.3.1 to 7.5.2 for four
  moderate Astro advisories, and audit the fixture's lockfile in CI under a new
  `gallery-fixture` scope of the npm audit TODO gate. Its three `css-what`
  advisories have no upstream fix and are listed in ADR 0036, as in the Loom
  preview.
- Fix the illustration panel staying on "Loading illustration preview…" with
  its buttons disabled when a derivative was previewed right after choosing an
  illustration, before the panel had replaced its preview manager.

## 0.9.0 — 2026-12-14

- Bind the published engine releases: Theme Forge Stellar Burst 0.8.0,
  Stellar Loom 0.6.0 and Solar Sail 0.4.0 from their GitHub Releases, and
  rebuild the dense Scene worker closure from the released Burst package. The
  raster companion is unchanged. Theme Lab now runs Loom 0.6.0, so exchange
  packets record compiler version 0.6.0.
- Add bounded binary transport for large SVG scenes and PNG previews in the
  illustration workbench. SVG input stays capped at 16,000,000 bytes, and a
  completion receipt is published only after the whole artifact is staged.
- Add a transient material preview to the Application Theme lab for verified
  paired-v2 documents: Nebular compiles the opened profile's bytes with a
  replacement material through Solar Sail's material sidecar and layers the
  result over the base theme. Saving still writes only the original bytes,
  and there is no material export yet.
- Build Scene with the dense ("framed") worker by default, in source builds
  and release builds alike. Its closure is built from pinned archives and
  committed, so builds need no registry access, and each release target has a
  committed binding the host checks at startup. The stock worker remains in the
  repository until the first dense release qualifies, then is removed.
- Keep a Scene's opacity exact across a save and reload.
- Split a path's contours into separate paths from the Shape Inspector, and
  suggest contour cuts there. Suggestions are refused while an edit is queued.
- Edit groups from the Shape Inspector: add, remove and reorder a group's
  children.
- Render a compiled scene to a full-size PNG, and export it as WebP. WebP
  export needs ImageMagick 7, which you install yourself: Nebular looks in
  the usual Homebrew, MacPorts and Linux locations, or you can choose the
  `magick` executable. Nix-source builds pin their own ImageMagick and record
  it in their build inputs.
- Add the read-only illustration panel over Studio protocol 1.3.
- Release the reservation of an Open or New scene that fails, so the next
  attempt is not refused.
- Support nix-source builds without downstream patches: they can embed the
  build's own native Node runtime, use distribution Rust and Tauri CLI, and
  prepare resources with the maintained `tools/source-prepare-resources.mjs` command.
- Bind the build receipt's shipped runtime to the runtime recorded in the build
  inputs. The receipt schema is now `nebular-build-receipt-v2`.
- Update the embedded Node runtime to 22.23.5, refresh the Loom preview pins,
  and update `serde`, `serde_json`, `tokio` and `pin-project-lite` to clear
  security advisories. Advisories with no upstream fix yet are tracked in
  ADR 0036.

## 0.8.0

- Add paired-v2 profile authoring with editable briefs, Solar Sail and Stellar
  Loom previews, candidate packet exchange and review, application drafts,
  and explicit save/reopen workflows.
- Add six application appearance families in light and dark, System/Light/Dark
  controls, independent light/dark family pairs, saved preferences, reset,
  and bundled fallback appearances.
- Target macOS 13.3 or later on Apple Silicon. Native qualification and
  availability are recorded separately for each release and distribution channel.

## 0.7.0

- Select Stellar Burst 0.7.0, Stellar Loom 0.5.0 and Solar Sail 0.3.0 as the component version targets.

## 0.3.0 — Unreleased candidate

- Provide Brand/System, Vector/Graphics and Starlight Theme work areas.
- Consume authenticated Burst 0.5.0 and Loom 0.2.0 package inputs.
- Reject local non-Scene JSON with a selected-file diagnostic before engine
  invocation; preserve the fixed 42-command authority.
- Declare a product-local locked Rust 1.98.0 development environment.
- Classify editable Theme v2 fields through the maintained gallery authority.

The developer app is not Developer ID signed or notarized. The Homebrew cask is
withheld. The Scene workbench produces SVG; no distributed PNG claim is made.

## 0.2.0 — Released

The public `v0.2.0` source and developer-app release retains its own package,
resource, signing and compatibility disclosures. Historical release artifacts
are unchanged.
