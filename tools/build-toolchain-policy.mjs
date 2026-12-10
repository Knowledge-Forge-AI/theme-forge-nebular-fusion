// Toolchain admission for tools/build-app.mjs and tools/source-prepare-resources.mjs.
//
// Portable and development builds use the locked product-local Rust (rust-toolchain.toml) and the
// npm-pinned Tauri CLI. A nix-source build uses the toolchain its distribution provides: Rust at
// least the crate's declared rust-version, and optionally an external Tauri 2 CLI (for example
// nixpkgs cargo-tauri).
//
// Source builds take rustc and cargo from the build-input document, which records them. The external
// Tauri CLI is not recorded: it is admitted by path, file type and `--version` output only, and the
// distribution that names it is responsible for its identity. A distribution that runs Tauri itself
// after tools/source-prepare-resources.mjs chooses its Tauri CLI outside this module.
import { spawnSync } from "node:child_process";
import { readFileSync, statSync, constants, accessSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const LOCKED_RUST_VERSION = "1.98.0";
export const TAURI_CLI_MAJOR = 2;

/** @param {string} version @returns {number[] | null} */
function releaseParts(version) {
  const match = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/.exec(version);
  return match ? match.slice(1).map(Number) : null;
}

/** @param {number[]} left @param {number[]} right @returns {number} */
function compareParts(left, right) {
  for (let index = 0; index < 3; index += 1) {
    const difference = /** @type {number} */ (left[index]) - /** @type {number} */ (right[index]);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** @param {string} root @returns {string} */
export function declaredRustVersion(root) {
  const manifest = readFileSync(join(root, "src-tauri/Cargo.toml"), "utf8");
  const declared = /^rust-version\s*=\s*"([^"]+)"\s*$/m.exec(manifest)?.[1];
  if (!declared || !releaseParts(declared)) throw new Error("src-tauri/Cargo.toml must declare rust-version as MAJOR.MINOR.PATCH");
  return declared;
}

/**
 * Checks one `rustc --version` or `cargo --version` output.
 * @param {{ tool: "rustc" | "cargo", output: string, mode: string | null, rustVersion: string }} options
 * @returns {string} the admitted version
 */
export function admitRustTool({ tool, output, mode, rustVersion }) {
  const version = new RegExp(`^${tool} (\\d+\\.\\d+\\.\\d+)(?:\\s|$)`).exec(output)?.[1];
  const parts = version ? releaseParts(version) : null;
  if (mode === "nix-source") {
    const floor = releaseParts(rustVersion);
    if (!parts || !floor || compareParts(parts, floor) < 0) {
      throw new Error(`nix-source builds require ${tool} ${rustVersion} or later (src-tauri/Cargo.toml rust-version)`);
    }
    return /** @type {string} */ (version);
  }
  if (version !== LOCKED_RUST_VERSION) {
    throw new Error(`Enter the locked product-local environment: ${tool} ${LOCKED_RUST_VERSION} is required`);
  }
  return version;
}

/**
 * Admits the rustc and cargo a build uses, by their `--version` output.
 * @param {{ programs: { rustc: string, cargo: string }, mode: string | null, rustVersion: string, version: (program: string) => { status: number | null, stdout: string } }} options
 * @returns {{ rustc: string, cargo: string }} the admitted versions
 */
export function admitRustToolchain({ programs, mode, rustVersion, version }) {
  /** @type {Record<string, string>} */
  const admitted = {};
  for (const tool of /** @type {const} */ (["rustc", "cargo"])) {
    const result = version(programs[tool]);
    if (result.status !== 0) throw new Error(`${tool} --version failed`);
    admitted[tool] = admitRustTool({ tool, output: result.stdout, mode, rustVersion });
  }
  return { rustc: admitted.rustc, cargo: admitted.cargo };
}

/**
 * The Tauri CLI command for the build: the npm-pinned CLI, or in nix-source mode an external
 * Tauri 2 CLI named by NEBULAR_TAURI_CLI.
 * @param {{ root: string, mode: string | null, external: string | undefined, nodePath: string, probe: (program: string) => { status: number | null, stdout: string } }} options
 * @returns {{ program: string, args: string[], external: boolean }}
 */
export function tauriCliCommand({ root, mode, external, nodePath, probe }) {
  if (external === undefined || external === "") {
    return { program: nodePath, args: [join(root, "node_modules/@tauri-apps/cli/tauri.js")], external: false };
  }
  if (mode !== "nix-source") throw new Error("NEBULAR_TAURI_CLI is admitted only for nix-source builds");
  if (!isAbsolute(external)) throw new Error("NEBULAR_TAURI_CLI must be an absolute path");
  if (!statSync(external).isFile()) throw new Error("NEBULAR_TAURI_CLI must name a regular file");
  accessSync(external, constants.X_OK);
  const result = probe(external);
  const major = /^tauri-cli (\d+)\.\d+\.\d+\s*$/.exec(result.stdout)?.[1];
  if (result.status !== 0 || Number(major) !== TAURI_CLI_MAJOR) {
    throw new Error(`NEBULAR_TAURI_CLI must be a Tauri ${TAURI_CLI_MAJOR} CLI`);
  }
  return { program: external, args: [], external: true };
}

/**
 * Runs `<program> --version`.
 * @param {string} program
 * @returns {{ status: number | null, stdout: string }}
 */
export function toolVersion(program) {
  const result = spawnSync(program, ["--version"], { encoding: "utf8", timeout: 10_000, maxBuffer: 4096 });
  return { status: result.error ? null : result.status, stdout: result.stdout ?? "" };
}
