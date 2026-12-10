// Prepares and verifies the application resources of a source build of this checkout, for
// distributions that run the Tauri build themselves (for example nixpkgs with cargo-tauri.hook). It
// runs what tools/build-app.mjs runs before it invokes Tauri: the host-target, application-version,
// resource-plan and Rust toolchain checks, resource preparation, the prepared sidecar's target check
// and sidecar verification.
//
// Usage: node tools/source-prepare-resources.mjs --build-inputs <build-inputs.json>
//
// The build-input document comes from tools/create-build-inputs.mjs. Run Tauri afterwards with
// NEBULAR_BUILD_MODE set to the document's mode and NEBULAR_BUILD_INPUTS set to its path, and with
// `node tools/source-frontend-build.mjs` as the frontend build command. The Tauri CLI in that step is
// the distribution's choice and is not admitted here (see tools/build-toolchain-policy.mjs).
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { loadBuildInputs } from "./build-inputs.mjs";
import { admitRustToolchain, declaredRustVersion, toolVersion } from "./build-toolchain-policy.mjs";
import { verifyApplicationVersion } from "./candidate-version.mjs";
import { resourcePreparationPlan, targetForHost } from "./platform-targets.mjs";
import { prepareAppResources } from "./prepare-app-resources.mjs";

const defaultStudioRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** @param {string[]} argv @returns {{ buildInputs: string }} */
export function parseSourcePrepareArgs(argv) {
  if (argv.length !== 2 || argv[0] !== "--build-inputs") {
    throw new Error("Usage: source-prepare-resources.mjs --build-inputs <build-inputs.json>");
  }
  if (argv[1].startsWith("--")) throw new Error("--build-inputs requires a value");
  return { buildInputs: resolve(argv[1]) };
}

/**
 * The checks build-app.mjs makes before it prepares resources, other than the Tauri CLI.
 * @param {string} studioRoot
 * @param {Awaited<ReturnType<typeof loadBuildInputs>>} authority
 */
function preflight(studioRoot, authority) {
  verifyApplicationVersion(studioRoot);
  resourcePreparationPlan(JSON.parse(readFileSync(join(studioRoot, "src-tauri/tauri.conf.json"), "utf8")), authority.target);
  admitRustToolchain({
    programs: { rustc: authority.tools.rust, cargo: authority.tools.cargo },
    mode: authority.inputs.mode, rustVersion: declaredRustVersion(studioRoot), version: toolVersion,
  });
}

/**
 * Prepares and verifies the resources of this checkout. The overrides exist for tests.
 * @param {{ buildInputs: string }} options
 * @param {{
 *   studioRoot?: string,
 *   hostTriple?: string,
 *   preflight?: typeof preflight,
 *   prepare?: typeof prepareAppResources,
 *   verify?: (args: string[], env: NodeJS.ProcessEnv) => void,
 * }} [overrides]
 * @returns {Promise<{ mode: string, target: string, sourceCandidate: string, status: unknown }>}
 */
export async function prepareSourceResources({ buildInputs }, overrides = {}) {
  const studioRoot = overrides.studioRoot ?? defaultStudioRoot;
  const authority = await loadBuildInputs(buildInputs);
  const mode = authority.inputs.mode;
  if (mode !== "nix-source" && mode !== "portable-source") throw new Error("Source preparation requires a source build mode");
  if (process.env.NEBULAR_BUILD_MODE !== undefined && process.env.NEBULAR_BUILD_MODE !== mode) {
    throw new Error(`NEBULAR_BUILD_MODE (${process.env.NEBULAR_BUILD_MODE}) does not match the build inputs (${mode})`);
  }
  const hostTriple = overrides.hostTriple ?? targetForHost().triple;
  if (authority.target.triple !== hostTriple) {
    throw new Error(`Source build target mismatch: the build inputs target ${authority.target.triple}, this host builds ${hostTriple}`);
  }
  (overrides.preflight ?? preflight)(studioRoot, authority);
  const result = await (overrides.prepare ?? prepareAppResources)({ studioRoot, buildInputs });
  const sidecarManifest = JSON.parse(readFileSync(join(studioRoot, "src-tauri/sidecar-payload/manifest.json"), "utf8"));
  if (sidecarManifest.target !== authority.target.triple) {
    throw new Error(`Prepared sidecar target does not match ${authority.target.triple}`);
  }
  // The verifier checks the tree it belongs to, which is the tree prepared above.
  const env = { ...process.env, NEBULAR_BUILD_MODE: mode, NEBULAR_BUILD_INPUTS: buildInputs };
  const args = [join(defaultStudioRoot, "tools/sidecar-verify.mjs"), "--mode", mode, "--build-inputs", buildInputs];
  const verify = overrides.verify ?? ((verifyArgs, verifyEnv) => {
    const run = spawnSync(process.execPath, verifyArgs, { cwd: defaultStudioRoot, env: verifyEnv, stdio: "inherit", timeout: 600_000 });
    if (run.error || run.status !== 0) throw new Error("Sidecar verification failed");
  });
  verify(args, env);
  return { mode, target: authority.target.triple, sourceCandidate: authority.inputs.source.identity, status: result?.status };
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    console.log(JSON.stringify(await prepareSourceResources(parseSourcePrepareArgs(process.argv.slice(2)))));
  } catch (error) {
    console.error(`source-prepare-resources: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
