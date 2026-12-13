// Build-time only. The release route's dense Scene worker: release candidates
// build from authenticated archives rather than a sealed source candidate, so
// their Scene payload is identified by the committed closure instead. Each
// release target has a committed binding, derived from the closure alone, that
// the Rust host compiles in (build.rs) and that preparation must reproduce
// (docs/specs/dense-scene-production-build.md, "The release route").
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DENSE_SCENE_DIR } from "./dense-scene-build.mjs";
import { prepareDenseSceneInput } from "./dense-scene-input.mjs";
import { planFramedScenePayload, prepareFramedScenePayload, verifyFramedScenePayload } from "./framed-scene-prepare.mjs";
import { targetForHost } from "./platform-targets.mjs";

export const RELEASE_TARGETS = Object.freeze(["aarch64-apple-darwin", "aarch64-unknown-linux-gnu", "x86_64-unknown-linux-gnu"]);
export const RELEASE_BINDING_DIR = "protocol/scene-workbench-v1/dense-release";
const STUDIO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function ensure(condition, message) {
  if (!condition) throw new Error(`[DENSE_RELEASE_SCENE] ${message}`);
}

/** The release Scene identity: the digest of the committed closure receipt, which binds every closure byte. */
export async function releaseSceneIdentity(studioRoot = STUDIO_ROOT) {
  return hash(await readFile(join(studioRoot, DENSE_SCENE_DIR, "closure.json")));
}

export function releaseBindingPath(target, studioRoot = STUDIO_ROOT) {
  ensure(RELEASE_TARGETS.includes(target), `release target refused: ${target}`);
  return join(studioRoot, RELEASE_BINDING_DIR, `${target}.json`);
}

/** Runs `use` with a fresh per-target framed input unpacked from the committed closure. */
async function withReleaseInput(studioRoot, target, use) {
  const sourceIdentity = await releaseSceneIdentity(studioRoot);
  // The framed preparer refuses symlinked ancestors, and the system temporary
  // directory is under one on macOS (/var -> /private/var), so use its real path.
  const parent = await mkdtemp(join(await realpath(tmpdir()), "nebular-dense-release-"));
  try {
    const prepared = await prepareDenseSceneInput({ studioRoot, sourceIdentity, target, work: join(parent, "work") });
    const input = { ...prepared, manifest: await readFile(prepared.manifest) };
    return await use({ sourceIdentity, input });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

/** The binding the committed closure determines for one release target. */
export async function deriveReleaseSceneBinding(target, studioRoot = STUDIO_ROOT) {
  ensure(RELEASE_TARGETS.includes(target), `release target refused: ${target}`);
  return withReleaseInput(studioRoot, target, async ({ sourceIdentity, input }) => (await planFramedScenePayload({
    inputsRoot: input.root, manifest: input.manifest, expectedSha256: input.manifestSha256, sourceIdentity,
  })).receipt);
}

export async function readReleaseSceneBinding(target, studioRoot = STUDIO_ROOT) {
  return JSON.parse(await readFile(releaseBindingPath(target, studioRoot), "utf8"));
}

/** Fails unless every committed release binding is exactly what the committed closure derives. */
export async function checkReleaseSceneBindings(studioRoot = STUDIO_ROOT) {
  for (const target of RELEASE_TARGETS) {
    const committed = await readFile(releaseBindingPath(target, studioRoot), "utf8");
    const derived = `${JSON.stringify(await deriveReleaseSceneBinding(target, studioRoot), null, 2)}\n`;
    ensure(committed === derived, `${RELEASE_BINDING_DIR}/${target}.json differs from the committed closure; run: node tools/dense-scene-release.mjs write`);
  }
}

/**
 * Prepares (or re-authenticates) the release Scene payload for one target. An
 * existing payload must already match the committed binding; preparation never
 * replaces it.
 * @param {{ target: string, node: string, destination?: string, studioRoot?: string }} options
 */
export async function prepareReleaseScenePayload({ target, node, destination, studioRoot = STUDIO_ROOT }) {
  const binding = await readReleaseSceneBinding(target, studioRoot);
  const output = resolve(destination ?? join(studioRoot, "src-tauri/scene-payload"));
  const exists = await lstat(output).then(() => true, (error) => {
    if (error?.code === "ENOENT") return false;
    throw error;
  });
  if (!exists) {
    const receipt = await withReleaseInput(studioRoot, target, ({ sourceIdentity, input }) => prepareFramedScenePayload({
      inputsRoot: input.root, destination: output, node,
      manifest: input.manifest, expectedSha256: input.manifestSha256, sourceIdentity,
    }));
    ensure(JSON.stringify(receipt) === JSON.stringify(binding), `prepared payload differs from ${RELEASE_BINDING_DIR}/${target}.json`);
  }
  return verifyFramedScenePayload(output, binding, binding.sourceIdentity);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "write" && args.length === 0) {
    for (const target of RELEASE_TARGETS) {
      await writeFile(releaseBindingPath(target), `${JSON.stringify(await deriveReleaseSceneBinding(target), null, 2)}\n`);
    }
  } else if (command === "check" && args.length === 0) {
    await checkReleaseSceneBindings();
    console.log("Release Scene bindings match the committed closure");
  } else if (command === "prepare" && (args.length === 2 || args.length === 4)) {
    const options = Object.fromEntries([[args[0], args[1]], ...(args.length === 4 ? [[args[2], args[3]]] : [])]);
    const unknown = Object.keys(options).filter((key) => key !== "--node" && key !== "--target");
    ensure(unknown.length === 0 && options["--node"], "prepare takes --node <node> and an optional --target <triple>");
    const target = options["--target"] ?? targetForHost().triple;
    const receipt = await prepareReleaseScenePayload({ target, node: resolve(options["--node"]) });
    console.log(JSON.stringify({ target, fileCount: receipt.fileCount, sha256: receipt.sha256 }));
  } else {
    throw new Error("Usage: node tools/dense-scene-release.mjs write | check | prepare --node <node> [--target <triple>]");
  }
}
