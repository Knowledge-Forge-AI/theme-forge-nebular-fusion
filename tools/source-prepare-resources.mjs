// Prepares and verifies the application resources of a source build, for distributions that run
// the Tauri build themselves (for example nixpkgs with cargo-tauri.hook). It performs the same
// preparation and sidecar verification that tools/build-app.mjs performs before it invokes Tauri.
//
// Usage: node tools/source-prepare-resources.mjs --build-inputs <build-inputs.json> [--studio-root <path>]
//
// The build-input document comes from tools/create-build-inputs.mjs. Run Tauri afterwards with
// NEBULAR_BUILD_MODE set to the document's mode and NEBULAR_BUILD_INPUTS set to its path, and with
// `node tools/source-frontend-build.mjs` as the frontend build command.
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadBuildInputs } from "./build-inputs.mjs";
import { prepareAppResources } from "./prepare-app-resources.mjs";

const defaultStudioRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** @param {string[]} argv @returns {{ buildInputs: string, studioRoot: string }} */
export function parseSourcePrepareArgs(argv) {
  /** @type {Map<string, string>} */
  const values = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (key !== "--build-inputs" && key !== "--studio-root") throw new Error(`Unknown option: ${key}`);
    if (value === undefined || value.startsWith("--")) throw new Error(`${key} requires a value`);
    if (values.has(key)) throw new Error(`Duplicate option: ${key}`);
    values.set(key, resolve(value));
  }
  const buildInputs = values.get("--build-inputs");
  if (!buildInputs) throw new Error("--build-inputs is required");
  return { buildInputs, studioRoot: values.get("--studio-root") ?? defaultStudioRoot };
}

/**
 * @param {{ buildInputs: string, studioRoot: string }} options
 * @param {{ prepare?: typeof prepareAppResources, verify?: (args: string[], env: NodeJS.ProcessEnv) => void }} [overrides]
 * @returns {Promise<{ mode: string, target: string, sourceCandidate: string, status: unknown }>}
 */
export async function prepareSourceResources({ buildInputs, studioRoot }, overrides = {}) {
  const authority = await loadBuildInputs(buildInputs);
  const mode = authority.inputs.mode;
  if (mode !== "nix-source" && mode !== "portable-source") throw new Error("Source preparation requires a source build mode");
  if (process.env.NEBULAR_BUILD_MODE !== undefined && process.env.NEBULAR_BUILD_MODE !== mode) {
    throw new Error(`NEBULAR_BUILD_MODE (${process.env.NEBULAR_BUILD_MODE}) does not match the build inputs (${mode})`);
  }
  const prepare = overrides.prepare ?? prepareAppResources;
  const result = await prepare({ studioRoot, buildInputs });
  const env = { ...process.env, NEBULAR_BUILD_MODE: mode, NEBULAR_BUILD_INPUTS: buildInputs };
  const args = [join(studioRoot, "tools/sidecar-verify.mjs"), "--mode", mode, "--build-inputs", buildInputs];
  const verify = overrides.verify ?? ((verifyArgs, verifyEnv) => {
    const run = spawnSync(process.execPath, verifyArgs, { cwd: studioRoot, env: verifyEnv, stdio: "inherit", timeout: 600_000 });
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
