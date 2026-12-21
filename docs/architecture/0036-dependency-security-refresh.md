# ADR 0036 — Dependency security refresh and advisory TODO gate

Status: Proposed

## Context

The staging promotion run for `e500aa8` failed two dependency gates:

- **Cargo audit** reported three `serde_json` 1.0.151 advisories
  published on 2026-12-06: RUSTSEC-2026-0649, RUSTSEC-2026-0650 and
  RUSTSEC-2026-0659. All three are fixed in 1.0.157.
- **The Loom preview `npm audit`** reported three moderate `css-what`
  advisories: GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942 and
  GHSA-9j36-46c5-8qff. The only fixed release is `css-what` 8.1.0. The
  preview reaches `css-what` 7.0.0 through Astro 7.4.7, `svgo` 4.1.0 and
  `css-select` 6.0.0. The newest `svgo`, 4.1.0, still requires `css-what` ^7
  and `css-select` ^6. npm's suggested fix is a semver-major Astro
  downgrade, not a fixed release.

Cargo audit also warns that `tokio` 1.53.1 is unsound (RUSTSEC-2026-0386),
and that `serde` 1.0.229 (with `serde_core` and `serde_derive`) and
`pin-project-lite` 0.2.17 are yanked. These are warnings, not failing
findings, and released versions fix each of them.

## Decision

Update every advisory that a released version fixes, and record every
advisory without an upstream fix as a TODO. Don't use overrides or
downgrades to clear findings.

- Pin `serde_json` to 1.0.157 in both the build and runtime dependencies.
- Pin `serde` to 1.0.230, which moves `serde_core` and `serde_derive` with it.
- Move `tokio` to 1.53.3 and `pin-project-lite` to 0.2.19 in
  `src-tauri/Cargo.lock`.

Only these six lockfile entries change. Cargo accepts the lockfile with
`--locked`, so no other crate moves.

## TODO: advisories without an upstream fix

| Advisory | Package | Reached through | Clears when |
| --- | --- | --- | --- |
| GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff (moderate) | `css-what` 7.0.0 | Loom preview (Astro 7.4.7) and gallery consumer fixture (Astro 7.5.2): Astro → `svgo` 4.1.0 → `css-select` 6.0.0 | `svgo` releases a version on `css-what` ^8 and Astro takes it |
| RUSTSEC-2024-0429 (unsound warning) | `glib` 0.18.5 | Tauri's Linux GTK3 stack (`gtk` 0.18 via `tao`, `wry`, `muda`, `webkit2gtk`) | Tauri leaves GTK3; the fixed `glib` 0.20 exists only for GTK4 |
| RUSTSEC-2026-0543 (unmaintained) | `chrono` 0.4.45 | transitive | no patched release; needs a replacement upstream |
| RUSTSEC-2024-0370 (unmaintained) | `proc-macro-error` 1.0.4 | transitive | no patched release |
| RUSTSEC-2025-0075, -0080, -0081, -0098, -0100 (unmaintained) | `unic-*` 0.9.0 | transitive | no patched release |

The `css-what` advisories concern parsing and serializing untrusted CSS
selectors. In the preview, `svgo` runs at build time on the preview's
own SVGs, so the finding is not reachable from user input. The gallery
fixture is the same: it builds prebuilt scenario pages at preparation time.

## The npm audit TODO gate

The `npm audit` steps in CI pass their report to
`tools/ci/npm-audit-gate.mjs`. It checks the report against
`tools/ci/npm-audit-todo.json`, which lists the npm rows above with
the advisory ID, package, severity, how it is reached and what clears it.
The gate fails when:

- an advisory is not on the list, whether new or fixable by an update;
- a listed advisory is no longer reported, so its entry must be removed;
- a listed advisory's severity changes, so it needs review again;
- `npm audit` errors, or exits non-zero without reporting an advisory.

An entry only tolerates its own advisory, package and audit scope (`root`,
`loom-preview` or `gallery-fixture`). The `gallery-fixture` scope was
added on 2026-12-21, when CI began auditing the gallery consumer fixture's
lockfile. Each entry must name this ADR, and a test checks that
the ADR mentions its advisory ID. Cargo audit already fails only on
vulnerabilities, not on warnings, so it needs no list.

## Consequences

- Cargo audit has no failing findings and no yanked crates. Its remaining
  warnings are all on the TODO list.
- The Loom preview audit passes while the `css-what` advisories stay
  unfixed upstream. It fails again on any other advisory.
- The `src-tauri/Cargo.lock` change alters the vendored crate set, so a
  distribution that hashes vendored crates, such as nixpkgs'
  `cargoHash`, needs a new hash.
- Re-check each TODO row when its upstream releases, and when the audit
  gates report a new advisory.

## What would make this wrong

- `serde_json` 1.0.157 or `serde` 1.0.230 changes behavior the Rust host
  relies on, so the application or its tests fail.
- A released `svgo` or `css-select` already accepts `css-what` 8, so the
  `css-what` row was an update, not a TODO.
- The gate tolerates an advisory that is not on the list, or keeps
  passing after a listed advisory stops being reported.
