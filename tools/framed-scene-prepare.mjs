import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { NODE_RELEASE_IDENTITY, expectedRuntimeIdentity } from "./node-runtime-authority.mjs";

export const FRAMED_SCENE_BINDING = "tfsb.nebular-framed-scene-binding-v1";
/** The root package marker every Scene payload carries. */
export const SCENE_ROOT_PACKAGE_TEXT = '{"private":true,"type":"module"}\n';
const INPUT_SCHEMA = "tfsb.nebular-framed-scene-input-v1";
const PROVENANCE = "scene-input.json";
const ADAPTER = "bin/scene-batch.js";
const ENGINE = "bin/scene-engine.mjs";
const WEBP_WORKER = "bin/scene-webp-worker.mjs";
const RENDERER = "node_modules/@resvg/resvg-wasm/index_bg.wasm";
const RENDERER_SHA256 = "22bf6e9f9a100d972da0411a69c5ba504367fc1fa87b3b64e3f35e53926d2d70";
const CORE = "node_modules/@knowledge-forge-ai/theme-forge-stellar-burst/";
const SOURCE_PACKAGES = [
  CORE, "node_modules/@knowledge-forge-ai/tfsb-raster-resvg/", "node_modules/@resvg/resvg-wasm/",
  "node_modules/@xmldom/xmldom/", "node_modules/fflate/", "node_modules/smol-toml/",
];
const ROOT_MODULES = [ADAPTER, ENGINE, WEBP_WORKER, "package.json", CORE + "package.json", RENDERER];
const DIGEST = /^[a-f0-9]{64}$/u;
const MAX_FILES = 256;
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 128 * 1024;
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

function requireBinding(value, message) {
  if (!value) throw new Error(message);
}

function exact(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function validDigest(value) {
  return typeof value === "string" && DIGEST.test(value);
}

function validPath(path) {
  return typeof path === "string" && path.length <= 512
    && path.split("/").every(segment => /^[a-zA-Z0-9@._-]+$/u.test(segment) && ![".", ".."].includes(segment));
}

function manifestFiles(files, provenanceAllowed) {
  requireBinding(Array.isArray(files) && files.length <= MAX_FILES, "Framed Scene inventory size refused");
  const seen = new Set();
  let previous;
  let bytes = 0;
  for (const file of files) {
    requireBinding(exact(file, ["path", "bytes", "sha256"]) && validPath(file.path)
      && (ROOT_MODULES.includes(file.path) || SOURCE_PACKAGES.some(root => file.path.startsWith(root))
        || (provenanceAllowed && file.path === PROVENANCE))
      && Number.isSafeInteger(file.bytes) && file.bytes > 0 && file.bytes <= MAX_PAYLOAD_BYTES
      && validDigest(file.sha256) && !seen.has(file.path.toLowerCase())
      && (previous === undefined || previous < file.path), "Framed Scene member refused");
    seen.add(file.path.toLowerCase());
    previous = file.path;
    bytes += file.bytes;
    requireBinding(bytes <= MAX_PAYLOAD_BYTES, "Framed Scene payload exceeds bound");
  }
  requireBinding(ROOT_MODULES.every(name => files.some(file => file.path === name)), "Framed Scene closure is incomplete");
  requireBinding(files.some(file => file.path === PROVENANCE) === provenanceAllowed, "Framed Scene provenance inventory mismatch");
  requireBinding(files.find(file => file.path === RENDERER)?.sha256 === RENDERER_SHA256, "Framed Scene renderer identity mismatch");
  return bytes;
}

// A nix-source build pins its own measured runtime (ADR 0034) in place of the official release.
function runtimePin(target, nixRuntime = null) {
  requireBinding(typeof target === "string" && Object.hasOwn(NODE_RELEASE_IDENTITY.targets, target), "Framed Scene runtime target refused");
  const expected = expectedRuntimeIdentity(target, nixRuntime);
  requireBinding(expected !== null, "Framed Scene runtime target does not match the measured Node");
  return { version: expected.version, target, sha256: expected.sha256, bytes: expected.size };
}

// Target of a Node executable from its own header (no execution).
function runtimeTriple(bytes) {
  if (bytes.length >= 8 && bytes.readUInt32LE(0) === 0xfeedfacf && bytes.readUInt32LE(4) === 0x0100000c) return "aarch64-apple-darwin";
  if (bytes.length >= 20 && bytes.readUInt32BE(0) === 0x7f454c46 && bytes[4] === 2) {
    const machine = bytes.readUInt16LE(18);
    if (machine === 183) return "aarch64-unknown-linux-gnu";
    if (machine === 62) return "x86_64-unknown-linux-gnu";
  }
  throw new Error("Scene Node runtime target is unsupported");
}

// The scene payload is platform-independent JavaScript run by the authenticated embedded Node of the
// build target. The binding pins that runtime for its own target; every other target runs the same Node
// release, whose executable identity comes from the maintained runtime authority. A binding that
// disagrees with the authority for its own target fails.
// A nix-source build binds its own measured runtime (ADR 0034) in place of the official release.
/**
 * @param {Buffer} runtime
 * @param {{ node?: { version?: string, target?: string, sha256?: string, bytes?: number }, sourceIdentity?: string }} binding
 * @param {import("./node-runtime-authority.mjs").NixSourceRuntime | null} [nixRuntime]
 * @returns {{ target: string, sha256: string, bytes: number }}
 */
export function sceneRuntimeIdentity(runtime, binding, nixRuntime = null) {
  const target = runtimeTriple(runtime);
  const expected = expectedRuntimeIdentity(target, nixRuntime);
  if (nixRuntime && !expected) throw new Error("Scene nix-source runtime target does not match the measured Node");
  if (!expected || binding.node?.version !== expected.version) throw new Error("Scene Node identity mismatch");
  if (typeof binding.sourceIdentity === "string" && binding.node?.target !== target) {
    throw new Error("Scene structured-source runtime target does not match the authenticated Node");
  }
  if (binding.node.target === target) {
    if (binding.node.sha256 !== expected.sha256 || binding.node.bytes !== expected.size) throw new Error("Scene binding disagrees with the Node runtime authority");
    return { target, sha256: binding.node.sha256, bytes: binding.node.bytes };
  }
  return { target, sha256: expected.sha256, bytes: expected.size };
}

async function requireDirectoryAncestry(path) {
  let directory = resolve(path);
  for (;;) {
    requireBinding((await lstat(directory)).isDirectory(), "Framed Scene ancestry refused");
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
}

async function checkedBytes(path, limit) {
  await requireDirectoryAncestry(dirname(path));
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    requireBinding(before.isFile() && before.size <= limit, "Framed Scene input size refused");
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await file.stat();
    requireBinding(offset === before.size && before.size === after.size
      && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs,
    "Framed Scene input changed during read");
    return bytes.subarray(0, offset);
  } finally {
    await file.close();
  }
}

async function validateInventory(path, files) {
  const root = resolve(path);
  await requireDirectoryAncestry(root);
  const expected = new Set(files.map(file => file.path));
  const folders = new Set();
  for (const name of expected) {
    let folder = dirname(name);
    while (folder !== ".") {
      folders.add(folder);
      folder = dirname(folder);
    }
  }
  async function scan(directory, prefix = "") {
    for (const entry of await readdir(directory, {withFileTypes: true})) {
      const name = prefix + entry.name;
      const member = join(directory, entry.name);
      if (entry.isDirectory()) {
        requireBinding(folders.has(name), "Framed Scene unexpected directory");
        await scan(member, name + "/");
      } else {
        requireBinding(entry.isFile() && expected.delete(name), "Framed Scene unexpected filesystem member");
      }
    }
  }
  await scan(root);
  requireBinding(expected.size === 0, "Framed Scene filesystem member missing");
}

function equalFiles(left, right) {
  return left.length === right.length && left.every((file, index) =>
    file.path === right[index].path && file.bytes === right[index].bytes && file.sha256 === right[index].sha256);
}

export function validateFramedSceneBinding(binding, sourceCandidate, nixRuntime = null) {
  requireBinding(exact(binding, ["schema", "wireProtocol", "sourceIdentity", "manifestSha256", "coreArchiveSha256",
    "node", "runtime", "adapterSha256", "files", "inventory", "fileCount", "bytes", "sha256"]),
  "Framed Scene receipt fields refused");
  requireBinding(binding.schema === FRAMED_SCENE_BINDING && binding.wireProtocol === "dense-frame-v1"
    && validDigest(sourceCandidate) && binding.sourceIdentity === sourceCandidate
    && validDigest(binding.manifestSha256) && validDigest(binding.coreArchiveSha256),
  "Framed Scene source authority mismatch");
  const node = runtimePin(binding.node?.target, nixRuntime);
  for (const pin of [binding.node, binding.runtime]) {
    requireBinding(exact(pin, Object.keys(node)) && Object.keys(node).every(key => pin[key] === node[key]),
      "Framed Scene runtime pin mismatch");
  }
  const bytes = manifestFiles(binding.files, true);
  manifestFiles(binding.inventory, true);
  requireBinding(equalFiles(binding.files, binding.inventory) && binding.bytes === bytes
    && binding.fileCount === binding.files.length && binding.adapterSha256 === binding.files.find(file => file.path === ADAPTER)?.sha256
    && binding.sha256 === hash(binding.files.map(file => `${file.path}:${file.sha256}`).join("\n")),
  "Framed Scene receipt inventory mismatch");
  return binding;
}

function parseFramedSceneInput(manifest, expectedSha256, sourceIdentity) {
  requireBinding(manifest instanceof Uint8Array && manifest.byteLength <= MAX_MANIFEST_BYTES
    && validDigest(expectedSha256) && hash(manifest) === expectedSha256, "Framed Scene manifest digest mismatch");
  const input = JSON.parse(Buffer.from(manifest).toString("utf8"));
  requireBinding(exact(input, ["schema", "sourceIdentity", "target", "coreArchiveSha256", "files"])
    && input.schema === INPUT_SCHEMA && validDigest(sourceIdentity) && input.sourceIdentity === sourceIdentity
    && validDigest(input.coreArchiveSha256), "Framed Scene input authority mismatch");
  manifestFiles(input.files, false);
  return input;
}

export async function readFramedSceneManifest(path, {manifestSha256, coreArchiveSha256, sourceIdentity, target}) {
  const manifest = await checkedBytes(path, MAX_MANIFEST_BYTES);
  const input = parseFramedSceneInput(manifest, manifestSha256, sourceIdentity);
  requireBinding(input.target === target && input.coreArchiveSha256 === coreArchiveSha256,
    "Framed Scene manifest does not match the build target or archive authority");
  return manifest;
}

/**
 * The payload a framed Scene manifest admits, computed without writing or running
 * anything: its files (with the provenance record) and the binding receipt. The
 * Node pin comes from the release identity for the manifest's target.
 */
export async function planFramedScenePayload({ inputsRoot, manifest, expectedSha256, sourceIdentity, nixRuntime = null }) {
  const input = parseFramedSceneInput(manifest, expectedSha256, sourceIdentity);
  const nodePin = runtimePin(input.target, nixRuntime);
  const root = resolve(inputsRoot);
  await validateInventory(root, input.files);

  const sources = new Map();
  for (const file of input.files) {
    const data = await checkedBytes(join(root, file.path), file.bytes);
    requireBinding(data.length === file.bytes && hash(data) === file.sha256, "Framed Scene input bytes mismatch");
    sources.set(file.path, data);
  }
  requireBinding(sources.get("package.json")?.equals(Buffer.from(SCENE_ROOT_PACKAGE_TEXT)), "Framed Scene package marker mismatch");
  const provenance = Buffer.from(JSON.stringify({
    schema: "tfsb.scene-input-v1", wireProtocol: "dense-frame-v1",
    sourceIdentity, sourceTreeDigest: sourceIdentity, denseManifestSha256: expectedSha256,
    coreArchiveSha256: input.coreArchiveSha256,
  }) + "\n");
  sources.set(PROVENANCE, provenance);
  const files = [...input.files, {path: PROVENANCE, bytes: provenance.length, sha256: hash(provenance)}]
    .sort((a, b) => a.path < b.path ? -1 : a.path === b.path ? 0 : 1);
  const receipt = {
    schema: FRAMED_SCENE_BINDING, wireProtocol: "dense-frame-v1", sourceIdentity,
    manifestSha256: expectedSha256, coreArchiveSha256: input.coreArchiveSha256,
    node: nodePin, runtime: nodePin, adapterSha256: files.find(file => file.path === ADAPTER).sha256,
    files, inventory: files, fileCount: files.length, bytes: files.reduce((total, file) => total + file.bytes, 0),
    sha256: hash(files.map(file => `${file.path}:${file.sha256}`).join("\n")),
  };
  validateFramedSceneBinding(receipt, sourceIdentity, nixRuntime);
  return { receipt, sources };
}

export async function prepareFramedScenePayload({ inputsRoot, destination, node, manifest, expectedSha256, sourceIdentity, nixRuntime = null }) {
  const input = parseFramedSceneInput(manifest, expectedSha256, sourceIdentity);
  const nodePin = runtimePin(input.target, nixRuntime);
  const runtime = await checkedBytes(node, nodePin.bytes);
  requireBinding(sceneRuntimeIdentity(runtime, {node: nodePin}, nixRuntime).target === input.target
    && runtime.length === nodePin.bytes && hash(runtime) === nodePin.sha256, "Framed Scene Node identity mismatch");
  const { receipt, sources } = await planFramedScenePayload({ inputsRoot, manifest, expectedSha256, sourceIdentity, nixRuntime });
  const files = receipt.files;
  const output = resolve(destination);

  await requireDirectoryAncestry(dirname(output));
  try {
    await mkdir(output, {mode: 0o755});
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw Object.assign(
        new Error("Framed Scene destination already exists; select a fresh destination (EEXIST)", { cause: error }),
        { code: error.code },
      );
    }
    throw error;
  }
  const incomplete = join(output, ".framed-scene-incomplete");
  // Inventory verification rejects this marker, including after interruption.
  await writeFile(incomplete, "framed Scene preparation incomplete\n", {flag: "wx", mode: 0o644});
  for (const file of files) {
    const dest = join(output, file.path);
    await mkdir(dirname(dest), {recursive: true});
    await writeFile(dest, sources.get(file.path), {flag: "wx", mode: 0o644});
  }
  await unlink(incomplete);
  return receipt;
}


export async function verifyFramedSceneBuildPin(payload, binding, authority) {
  const { claim, manifest, sourceIdentity, target, nixRuntime = null } = authority;
  const authored = parseFramedSceneInput(manifest, claim.manifestSha256, sourceIdentity);
  validateFramedSceneBinding(binding, sourceIdentity, nixRuntime);
  requireBinding(authored.target === target && binding.node.target === target
    && authored.coreArchiveSha256 === claim.coreArchiveSha256
    && binding.coreArchiveSha256 === claim.coreArchiveSha256
    && binding.manifestSha256 === claim.manifestSha256
    && equalFiles(binding.files.filter(file => file.path !== PROVENANCE), authored.files),
  "Framed Scene build pin disagrees with the admitted manifest");
  await verifyFramedScenePayload(payload, binding, sourceIdentity, { nixRuntime });
}

export async function verifyFramedScenePayload(payload, binding, sourceCandidate, { nixRuntime = null } = {}) {
  validateFramedSceneBinding(binding, sourceCandidate, nixRuntime);
  const root = resolve(payload);
  await validateInventory(root, binding.files);
  for (const file of binding.files) {
    const data = await checkedBytes(join(root, file.path), file.bytes);
    requireBinding(data.length === file.bytes && hash(data) === file.sha256, "Framed Scene prepared bytes mismatch");
    if (file.path === PROVENANCE) {
      const provenance = JSON.parse(data.toString("utf8"));
      requireBinding(exact(provenance, ["schema", "wireProtocol", "sourceIdentity", "sourceTreeDigest", "denseManifestSha256", "coreArchiveSha256"])
        && provenance.schema === "tfsb.scene-input-v1" && provenance.wireProtocol === binding.wireProtocol
        && provenance.sourceIdentity === sourceCandidate && provenance.sourceTreeDigest === sourceCandidate
        && provenance.denseManifestSha256 === binding.manifestSha256 && provenance.coreArchiveSha256 === binding.coreArchiveSha256,
      "Framed Scene prepared provenance mismatch");
    }
  }
  return binding;
}
