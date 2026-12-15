import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdtemp,
  mkdir,
  open,
  readFile,
  realpath,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { constants as fsConstants, existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { TARGETS } from "./platform-targets.mjs";
import {
  EXPECTED_NODE_VERSION as NODE_VERSION,
  EXPECTED_EXECUTABLE_SHA256,
  EXPECTED_EXECUTABLE_SIZE,
  EXPECTED_V8_VERSION,
  measureNixSourceRuntime,
  validateDarwinPortableNode,
} from "./node-runtime-authority.mjs";
import { validateDarwinLinkage } from "./darwin-linkage-validator.mjs";
import { validateBuildInputs } from "./build-inputs.mjs";
import { inventoryTree } from "./candidate-provenance.mjs";

/**
 * @typedef {{ readonly system: string, readonly triple: string, readonly os: "darwin" | "linux", readonly cpu: "arm64" | "x64", readonly addon: string, readonly format: string }} PlatformTarget
 * @typedef {{ path: string, size: number, mode: number, sha256: string }} FileRecord
 * @typedef {{ sha1: string, sha256: string, sri: string, size: number }} PackageIdentity
 * @typedef {{ [key: string]: unknown }} JsonRecord
 * @typedef {{ filename: string, sha256: string }} ArchiveBinding
 * @typedef {{ filename: string, sha256: string, packageSha256: string, packageLockSha256: string }} RasterBinding
 * @typedef {{ sourceTree: string, provenance?: string, composedTreeDigest?: string, publicMergeCommit?: string, compositionManifestSha256?: string, compositionTarball?: { filename: string, sha256: string }, publicStagingCommit?: unknown, packageJsonSha256: string, packageLockSha256?: string }} StellarBindingInput
 * @typedef {{ schema: string, schemaVersion: number, product: string, input: StellarBindingInput, package: ArchiveBinding, raster: RasterBinding, canonicalEpochMs: number }} StellarBinding
 * @typedef {{ compiler: { identity: string, path: string } }} AuthorityToolchains
 * @typedef {{ sourceRoot: string, source: string }} AuthorityBurstComponent
 * @typedef {{ mode: "portable-source" | "nix-source", source: { identity: string }, components: { burst: AuthorityBurstComponent }, toolchains: AuthorityToolchains }} AuthorityInputs
 * @typedef {{ inputs: AuthorityInputs, roots: { burst: string }, tools: { compiler: string, node: string, embeddedRuntime?: string }, target: PlatformTarget }} ValidatedBuildAuthority
 * @typedef {{ [key: string]: unknown }} BuildInputs
 * @typedef {{ target: string, source: string, root: string, nativeSha256: string, nativeBytes: number, manifestSha256: string, prefix: string, runtimeSha256: string, runtimeBytes: number, runtime: import("./node-runtime-authority.mjs").NixSourceRuntime | null }} NativeAuthority
 * @typedef {{ inventorySha256: string, requestsSha256: string, resultsSha256: string }} ProtocolRecord
 * @typedef {{ "1.0": ProtocolRecord, "1.1": ProtocolRecord, "1.2": ProtocolRecord, "1.3": ProtocolRecord }} ProtocolMap
 * @typedef {keyof ProtocolMap} ProtocolVersion
 * @typedef {{ actualInputDigest: string, model: string, baseCommit?: string, sourceCandidate?: string, sourceIdentity?: string }} ManifestSource
 * @typedef {{ name: string, version: string, tarball?: PackageIdentity }} ManifestCore
 * @typedef {{ mode: number, sha256: string, size: number, target: string, v8: string, version: string }} ManifestRuntime
 * @typedef {{ abi: number, backend: string, sha256: string, size: number, target: string }} ManifestNative
 * @typedef {{ name: string, packageJsonSha256: string, version: string }} ManifestRaster
 * @typedef {{ name: string, version: string, wasmSha256: string, wasmSize: number }} ManifestResvg
 * @typedef {{ bytes: number, fileCount: number, inventoryDigest: string }} ManifestTotals
 * @typedef {{ schema: string, schemaVersion: number, target: string, runtimeKind: string, source: ManifestSource, core: ManifestCore, runtime: ManifestRuntime, entrypoint: string, protocol: ProtocolMap, native: ManifestNative, raster: ManifestRaster, resvg: ManifestResvg, files: FileRecord[], totals: ManifestTotals, manifestDigest: string }} SidecarManifest
 * @typedef {{ release?: boolean, studioRoot?: string, repositoryRoot?: string, nodePath?: string, rootTarball?: string, sourceIdentity?: string, componentRoots?: { burst: string, raster: string }, target?: string | PlatformTarget, mode?: "portable-source" | "nix-source", buildInputs?: BuildInputs, testOnlyAllowNonProductionIdentity?: boolean }} PrepareSidecarOptions
 * @typedef {{ authInputs: string, rootTarball: string }} StandaloneInputOptions
 * @typedef {{ binding: StellarBinding, corePackageRoot: string, rasterPackageRoot: string, coreTarballIdentity: PackageIdentity, cleanup: () => Promise<void> }} StandaloneInputs
 * @typedef {{ binarySource: string, payloadSource: string, binaryDestination: string, payloadDestination: string, inject?: (stage: string, context: JsonRecord) => Promise<void> | void }} ReplaceGeneratedPairOptions
 * @typedef {{ binaryPath: string, payloadRoot: string, testOnlyAllowNonProductionIdentity?: boolean, mode?: "portable-source" | "nix-source", buildInputs?: BuildInputs }} VerifyDistributionOptions
 */

export const TARGET = "aarch64-apple-darwin";
export const RUNTIME_KIND = "node-runtime-payload-v1";
export { NODE_VERSION };
export const SIDECAR_NAME = `tfsb-studio-service-${TARGET}`;
export const ENTRYPOINT = "dist/service-protocol/server-cli.js";
export const MAX_FILE_BYTES = 256 * 1024 * 1024;
export const MAX_AGGREGATE_BYTES = 1024 * 1024 * 1024;
export const MAX_FILES = 10_000;
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_PATH_BYTES = 512;

export { TARGETS };

/** @param {string | PlatformTarget} [target] */
export function sidecarBinaryName(target = TARGETS[0]) {
  const triple = typeof target === "string" ? target : target?.triple;
  if (!triple) throw new Error("target triple is required to determine sidecar binary name");
  return `tfsb-studio-service-${triple}`;
}

/** @param {unknown} target @returns {PlatformTarget} */
export function validateTarget(target) {
  if (!isRecord(target)) throw new Error("target must be a valid platform-targets TARGETS record");
  const found = TARGETS.find(
    (t) =>
      t.triple === target.triple &&
      t.os === target.os &&
      t.cpu === target.cpu &&
      t.addon === target.addon &&
      t.system === target.system
  );
  if (!found) {
    throw new Error(`unsupported or invalid target: ${JSON.stringify(target)}`);
  }
  return found;
}

/** @param {string | PlatformTarget | undefined} target @returns {PlatformTarget} */
export function resolveTarget(target) {
  if (!target) {
    const defaultTarget = TARGETS[0];
    if (!defaultTarget) throw new Error("platform targets are unavailable");
    return defaultTarget;
  }
  if (typeof target === "string") {
    const found = TARGETS.find((t) => t.triple === target || t.system === target);
    if (!found) throw new Error(`unsupported or invalid target: ${target}`);
    return found;
  }
  return validateTarget(target);
}

/** @param {unknown} value @returns {string} */
export function validateSourceIdentity(value) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error("explicit sourceIdentity must be a canonical 64-hex SHA-256 digest");
  }
  return value;
}

const ROOT_RUNTIME_PACKAGES = ["@xmldom/xmldom", "fflate", "smol-toml"];
const PROTOCOL_FILES = [
  "README.md",
  "envelope.schema.json",
  "inventory.json",
  "inventory-1.1.json",
  "inventory-1.2.json",
  "inventory-1.3.json",
  "requests.schema.json",
  "requests-1.1.schema.json",
  "requests-1.2.schema.json",
  "requests-1.3.schema.json",
  "results.schema.json",
  "results-1.1.schema.json",
  "results-1.2.schema.json",
  "results-1.3.schema.json",
];
const LEGAL_FILES = ["LICENSE", "NOTICE", "COMMERCIAL-LICENSE.md"];
const RASTER_FILES = ["package.json", "index.js", "index.d.ts", "LICENSE", "NOTICE", "COMMERCIAL-LICENSE.md", "MPL-2.0.txt", "THIRD_PARTY_NOTICES.md"];
const STELLAR_BINDING_SCHEMA = "tfsb.nebular-stellar-input-binding-v1";
const STELLAR_PRODUCT = "theme-forge-stellar-burst";
const NEBULAR_PRODUCT = "theme-forge-nebular-fusion";
/** @type {readonly ProtocolVersion[]} */
const PROTOCOL_VERSIONS = ["1.0", "1.1", "1.2", "1.3"];

// Select the declared standalone layout first; an unrelated ancestor package
// never establishes repository ownership. The private layout is exactly apps/studio.
/** @param {string} studioRoot @returns {string} */
export function repositoryRootForStudio(studioRoot) {
  const appRoot = resolve(studioRoot);
  if (existsSync(resolve(appRoot, "authenticated-inputs/stellar-binding.json"))) return appRoot;
  return resolve(appRoot, "../..", "apps/studio") === appRoot ? resolve(appRoot, "../..") : appRoot;
}

/** @param {unknown} value @returns {string} */
export function canonicalJson(value) {
  if (value === undefined) throw new Error("canonical JSON cannot encode undefined");
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = /** @type {JsonRecord} */ (value);
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error("canonical JSON cannot encode value");
  return serialized;
}

/** @param {Buffer | Uint8Array | string} bytes @returns {string} */
export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** @param {Buffer | Uint8Array | string} bytes @returns {string} */
export function sha1(bytes) {
  return createHash("sha1").update(bytes).digest("hex");
}

/** @param {string} left @param {string} right @returns {number} */
function asciiCompare(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** @param {Buffer | Uint8Array | string} bytes @returns {string} */
function sri(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/** @param {string} path @returns {string} */
function normalizeRelative(path) {
  const normalized = path.split(sep).join("/").normalize("NFC");
  const components = normalized.split("/");
  if (!normalized || Buffer.byteLength(normalized) > MAX_PATH_BYTES || !/^[\x20-\x7e]+$/.test(normalized)
      || normalized.startsWith("/") || normalized.includes("\\")
      || components.some((component) => !component || component === "." || component === ".." || !/^[A-Za-z0-9._@+-]+$/.test(component))) {
    throw new Error("sidecar path is not a safe relative path");
  }
  return normalized;
}

/** @param {string} path @param {number} [maximum] @returns {Promise<import("node:fs").Stats>} */
async function requireRegular(path, maximum = MAX_FILE_BYTES) {
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error(`sidecar input is not a regular file: ${basename(path)}`);
  if (info.size > maximum) throw new Error(`sidecar input exceeds its byte limit: ${basename(path)}`);
  return info;
}

/** @param {import("node:fs").Stats | null} left @param {import("node:fs").Stats | null} right @returns {boolean} */
function sameIdentity(left, right) {
  return left !== null && right !== null && left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mode === right.mode && left.mtimeMs === right.mtimeMs;
}

/** @param {string} path @param {number} [maximum] @returns {Promise<{ bytes: Buffer, info: import("node:fs").Stats }>} */
async function readRegular(path, maximum = MAX_FILE_BYTES) {
  const before = await requireRegular(path, maximum);
  const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (!sameIdentity(before, opened)) throw new Error(`sidecar input changed before read: ${basename(path)}`);
    const bytes = await handle.readFile();
    const afterRead = await handle.stat();
    const finalNamed = await requireRegular(path, maximum);
    if (!sameIdentity(opened, afterRead) || !sameIdentity(afterRead, finalNamed)) {
      throw new Error(`sidecar input changed during read: ${basename(path)}`);
    }
    return { bytes, info: opened };
  } finally {
    await handle.close();
  }
}

/** @param {string} path @returns {Promise<void>} */
async function rejectSymlinkAncestors(path) {
  const absolute = resolve(path);
  /** @type {string} */
  let current = sep;
  for (const component of absolute.split(sep).filter(Boolean)) {
    current = resolve(current, component);
    const info = await lstat(current);
    if (info.isSymbolicLink()) throw new Error("sidecar path has a symlinked ancestor");
  }
}

/** @param {string} source @param {string} destination @param {number} [mode] @returns {Promise<void>} */
async function copyRegular(source, destination, mode = 0o644) {
  await requireRegular(source);
  await mkdir(dirname(destination), { recursive: true, mode: 0o755 });
  await copyFile(source, destination);
  await chmod(destination, mode);
}

/** @param {string} sourceRoot @param {string} destinationRoot @param {Set<string>} seen @returns {Promise<void>} */
async function copyClosedTree(sourceRoot, destinationRoot, seen) {
  const rootInfo = await lstat(sourceRoot);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new Error(`sidecar tree root is invalid: ${basename(sourceRoot)}`);
  const entries = await readdir(sourceRoot, { withFileTypes: true });
  entries.sort((left, right) => asciiCompare(left.name, right.name));
  for (const entry of entries) {
    const source = resolve(sourceRoot, entry.name);
    const destination = resolve(destinationRoot, entry.name);
    const key = normalizeRelative(relative(destinationRoot, destination)).toLocaleLowerCase("en-US");
    if (seen.has(key)) throw new Error(`sidecar input contains a case or Unicode collision: ${entry.name}`);
    seen.add(key);
    if (entry.isSymbolicLink()) throw new Error(`sidecar input contains a symlink: ${entry.name}`);
    if (entry.isDirectory()) {
      await mkdir(destination, { recursive: true, mode: 0o755 });
      await copyClosedTree(source, destination, new Set());
    } else if (entry.isFile()) {
      await copyRegular(source, destination);
    } else {
      throw new Error(`sidecar input contains a special file: ${entry.name}`);
    }
  }
}

/** @param {string} payloadRoot @returns {Promise<FileRecord[]>} */
async function inventory(payloadRoot) {
  /** @type {FileRecord[]} */
  const files = [];
  /** @param {string} directory @returns {Promise<void>} */
  async function visit(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => asciiCompare(left.name, right.name));
    const collisions = new Set();
    for (const entry of entries) {
      const collisionKey = entry.name.normalize("NFC").toLocaleLowerCase("en-US");
      if (collisions.has(collisionKey)) throw new Error("payload contains a case or Unicode collision");
      collisions.add(collisionKey);
      const path = resolve(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error("payload contains a symlink");
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) {
        const relativePath = normalizeRelative(relative(payloadRoot, path));
        if (relativePath === "manifest.json") continue;
        if (files.length >= MAX_FILES) throw new Error("payload exceeds its file-count limit");
        const { info, bytes } = await readRegular(path);
        files.push({ path: relativePath, size: info.size, mode: info.mode & 0o777, sha256: sha256(bytes) });
      } else throw new Error("payload contains a special file");
    }
  }
  await visit(payloadRoot);
  files.sort((left, right) => asciiCompare(left.path, right.path));
  const bytes = files.reduce((sum, file) => sum + file.size, 0);
  if (!Number.isSafeInteger(bytes) || bytes > MAX_AGGREGATE_BYTES) throw new Error("payload exceeds its aggregate byte limit");
  return files;
}

/** @param {string[]} argv @returns {Map<string, string>} */
function parseArgs(argv) {
  const allowed = new Set(["node", "root-tarball", "target"]);
  if (argv.length % 2 !== 0) throw new Error("sidecar preparation requires paired explicit arguments");
  const values = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || !value || value.startsWith("--")) throw new Error("sidecar preparation requires paired explicit arguments");
    const name = key.slice(2);
    if (!allowed.has(name)) throw new Error(`unknown sidecar preparation option: ${key}`);
    if (values.has(name)) throw new Error(`duplicate sidecar preparation option: ${key}`);
    // A target is a platform triple, not a path; every other option names an explicit input path.
    values.set(name, name === "target" ? resolveTarget(value).triple : resolve(value));
  }
  return values;
}

/** @param {string} nodePath @param {string | PlatformTarget} [target] @param {string} [expectedVersion] @returns {{ node: string, v8: string, arch: string, platform: string }} */
export function probeRuntime(nodePath, target = TARGETS[0], expectedVersion = NODE_VERSION) {
  const probe = spawnSync(nodePath, ["-p", "JSON.stringify({node:process.versions.node,v8:process.versions.v8,arch:process.arch,platform:process.platform})"], {
    encoding: "utf8",
    env: { LANG: "C", LC_ALL: "C", TZ: "UTC" },
    timeout: 10_000,
  });
  if (probe.status !== 0 || probe.error) throw new Error("the explicit Node runtime probe failed");
  const identity = JSON.parse(probe.stdout.trim());
  const effectiveTarget = resolveTarget(target);
  if (identity.node !== expectedVersion || identity.arch !== effectiveTarget.cpu || identity.platform !== effectiveTarget.os) {
    throw new Error(`the explicit Node runtime has the wrong version or target: expected ${expectedVersion} ${effectiveTarget.os}/${effectiveTarget.cpu}, got ${identity.node} ${identity.platform}/${identity.arch}`);
  }
  return identity;
}

/** @param {string} repositoryRoot @returns {Promise<string>} */
export async function gitIdentity(repositoryRoot) {
  const candidatePath = resolve(repositoryRoot, "authenticated-inputs/source-candidate.json");
  if (existsSync(candidatePath)) {
    const candidate = JSON.parse((await readRegular(candidatePath, MAX_MANIFEST_BYTES)).bytes.toString("utf8"));
    if (candidate.schema !== "tfsb.source-candidate-v1" || candidate.identity?.commit !== candidate.lineageCommit) {
      throw new Error("source candidate lineage is invalid");
    }
    // baseCommit records Git lineage; actualInputDigest below binds prepared bytes.
    return declaredDigest(candidate.lineageCommit, "source candidate lineage", 40);
  }
  /** @param {string[]} args @returns {string} */
  const run = (args) => {
    const result = spawnSync("git", args, { cwd: repositoryRoot, encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    if (result.status !== 0) throw new Error("source Git identity is unavailable");
    return result.stdout.trim();
  };
  return run(["rev-parse", "HEAD"]);
}

/** @param {string} path @returns {Promise<PackageIdentity>} */
async function packageIdentity(path) {
  const bytes = (await readRegular(path)).bytes;
  return { sha1: sha1(bytes), sha256: sha256(bytes), sri: sri(bytes), size: bytes.length };
}

/** @param {string} path */
async function readPackage(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

/** @param {unknown} value @returns {value is JsonRecord} */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value @param {string} label @param {number} [length] @returns {string} */
function declaredDigest(value, label, length = 64) {
  if (typeof value !== "string" || !new RegExp(`^[0-9a-f]{${length}}$`).test(value)) {
    throw new Error(`standalone sidecar ${label} is invalid`);
  }
  return value;
}

/** @param {unknown} value @param {string} label @returns {string} */
function declaredArchiveFilename(value, label) {
  if (typeof value !== "string" || value !== basename(value) || !/^[A-Za-z0-9._+-]+\.tgz$/u.test(value)) {
    throw new Error(`standalone sidecar ${label} filename is invalid`);
  }
  return value;
}

/** @param {unknown} value @param {string} label @returns {string} */
function declaredCompositionArchiveFilename(value, label) {
  if (typeof value !== "string" || value !== basename(value) || !/^[A-Za-z0-9._+-]+\.tar\.gz$/u.test(value)) {
    throw new Error(`standalone sidecar ${label} filename is invalid`);
  }
  return value;
}

/** @param {string} root @param {string} directory @param {unknown} filename @param {string} label @returns {string} */
function declaredArchivePath(root, directory, filename, label) {
  const safeFilename = declaredArchiveFilename(filename, label);
  const path = resolve(root, directory, safeFilename);
  if (dirname(path) !== resolve(root, directory)) throw new Error(`standalone sidecar ${label} path is invalid`);
  return path;
}

/** @param {string} command @param {string[]} args @param {string} cwd @param {NodeJS.ProcessEnv} env @returns {string} */
function runLocalCommand(command, args, cwd, env) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.status !== 0 || result.error) {
    const detail = typeof result.stderr === "string" ? result.stderr.trim() : "";
    throw new Error(`standalone sidecar ${command} ${args.join(" ")} failed${detail ? `: ${detail}` : ""}`);
  }
  return result.stdout;
}

/** @param {string} scratchRoot @param {NodeJS.ProcessEnv} [base] @returns {NodeJS.ProcessEnv} */
function standaloneNpmEnvironment(scratchRoot, base = process.env) {
  const env = { ...base };
  const userConfig = resolve(scratchRoot, "npmrc");
  env.NPM_CONFIG_USERCONFIG = userConfig;
  env.npm_config_userconfig = userConfig;
  env.NPM_CONFIG_CACHE = resolve(scratchRoot, "npm-cache");
  env.npm_config_cache = env.NPM_CONFIG_CACHE;
  env.NPM_CONFIG_AUDIT = "false";
  env.npm_config_audit = "false";
  env.NPM_CONFIG_FUND = "false";
  env.npm_config_fund = "false";
  env.NPM_CONFIG_IGNORE_SCRIPTS = "true";
  env.npm_config_ignore_scripts = "true";
  return env;
}

/** @param {string} archivePath @param {string} destination @param {string} label @returns {Promise<string>} */
async function extractDeclaredArchive(archivePath, destination, label) {
  await rejectSymlinkAncestors(archivePath);
  await requireRegular(archivePath, MAX_FILE_BYTES);
  const listing = runLocalCommand("tar", ["-tzf", archivePath], process.cwd(), { ...process.env, LANG: "C", LC_ALL: "C", TZ: "UTC" });
  const entries = listing.split(/\r?\n/u).filter(Boolean);
  if (entries.length === 0 || entries.some((entry) => {
    const normalized = entry.normalize("NFC");
    const components = normalized.split("/").filter(Boolean);
    return !normalized.startsWith("package/") || components.some((component) => component === "." || component === ".." || component.includes("\\"));
  })) {
    throw new Error(`standalone sidecar ${label} contains an unsafe archive path`);
  }
  const verbose = runLocalCommand("tar", ["-tvzf", archivePath], process.cwd(), { ...process.env, LANG: "C", LC_ALL: "C", TZ: "UTC" });
  if (verbose.split(/\r?\n/u).filter(Boolean).some((line) => !/^[-d]/u.test(line))) {
    throw new Error(`standalone sidecar ${label} contains a link entry`);
  }
  await mkdir(destination, { recursive: true, mode: 0o755 });
  runLocalCommand("tar", ["-xzf", archivePath, "-C", destination], process.cwd(), { ...process.env, LANG: "C", LC_ALL: "C", TZ: "UTC" });
  const packageRoot = resolve(destination, "package");
  const packageInfo = await lstat(packageRoot);
  if (packageInfo.isSymbolicLink() || !packageInfo.isDirectory()) throw new Error(`standalone sidecar ${label} package root is invalid`);
  return packageRoot;
}

/** @param {unknown} value @returns {void} */
function validatePendingPublication(value) {
  if (!isRecord(value) || value.status !== "pending" || value.value !== null || value.requiredBefore !== "TFSB49C staging publication") {
    throw new Error("standalone sidecar Stellar publication binding is not pending");
  }
}

/** @param {unknown} binding @returns {Pick<StellarBinding, "input" | "package" | "raster">} */
export function validateStellarBinding(binding) {
  if (!isRecord(binding) || binding.schema !== STELLAR_BINDING_SCHEMA || binding.schemaVersion !== 1 || binding.product !== NEBULAR_PRODUCT) {
    throw new Error("standalone sidecar Stellar input binding is invalid");
  }
  const input = binding.input;
  if (!isRecord(input) || input.product !== STELLAR_PRODUCT || typeof input.sourceTree !== "string" || !/^[0-9a-f]{40}$/u.test(input.sourceTree)) {
    throw new Error("standalone sidecar Stellar composition identity is invalid");
  }
  if (input.provenance === "accepted-published-npm-package; retained-locked-support-inputs") {
    if (typeof input.composedTreeDigest !== "string" || !/^[0-9a-f]{64}$/u.test(input.composedTreeDigest)) {
      throw new Error("standalone sidecar Stellar composition identity is invalid");
    }
    declaredDigest(input.publicMergeCommit, "published merge commit", 40);
  } else if (input.provenance === "exact-private-burst-rc-artifact; standalone-source-qualified") {
    // RC candidate mode
  } else {
    if (typeof input.composedTreeDigest !== "string" || !/^[0-9a-f]{64}$/u.test(input.composedTreeDigest)) {
      throw new Error("standalone sidecar Stellar composition identity is invalid");
    }
    declaredDigest(input.compositionManifestSha256, "composition manifest digest");
    if (!isRecord(input.compositionTarball)) throw new Error("standalone sidecar Stellar composition archive identity is invalid");
    declaredCompositionArchiveFilename(input.compositionTarball.filename, "Stellar composition archive");
    declaredDigest(input.compositionTarball.sha256, "Stellar composition archive digest");
    validatePendingPublication(input.publicStagingCommit);
  }
  const packageJsonSha256 = declaredDigest(input.packageJsonSha256, "core package digest");
  const packageLockSha256 = input.packageLockSha256 === undefined
    ? undefined
    : declaredDigest(input.packageLockSha256, "core lock digest");


  if (!isRecord(binding.package)) throw new Error("standalone sidecar core package binding is missing");
  const packageBinding = {
    filename: declaredArchiveFilename(binding.package.filename, "core package archive"),
    sha256: declaredDigest(binding.package.sha256, "core package archive digest"),
  };
  if (!isRecord(binding.raster)) throw new Error("standalone sidecar raster package binding is missing");
  const rasterBinding = {
    filename: declaredArchiveFilename(binding.raster.filename, "raster package archive"),
    sha256: declaredDigest(binding.raster.sha256, "raster package archive digest"),
    packageSha256: declaredDigest(binding.raster.packageSha256, "raster package digest"),
    packageLockSha256: declaredDigest(binding.raster.packageLockSha256, "raster lock digest"),
  };
  const canonicalEpochMs = binding.canonicalEpochMs;
  if (typeof canonicalEpochMs !== "number" || !Number.isSafeInteger(canonicalEpochMs) || canonicalEpochMs < 0) {
    throw new Error("standalone sidecar canonical epoch is invalid");
  }
  const validatedInput = {
    sourceTree: input.sourceTree,
    packageJsonSha256,
    ...(packageLockSha256 === undefined ? {} : { packageLockSha256 }),
    ...(typeof input.provenance === "string" ? { provenance: input.provenance } : {}),
    ...(typeof input.composedTreeDigest === "string" ? { composedTreeDigest: input.composedTreeDigest } : {}),
    ...(typeof input.publicMergeCommit === "string" ? { publicMergeCommit: input.publicMergeCommit } : {}),
    ...(typeof input.compositionManifestSha256 === "string" ? { compositionManifestSha256: input.compositionManifestSha256 } : {}),
    ...(isRecord(input.compositionTarball) && typeof input.compositionTarball.filename === "string" && typeof input.compositionTarball.sha256 === "string"
      ? { compositionTarball: { filename: input.compositionTarball.filename, sha256: input.compositionTarball.sha256 } }
      : {}),
    ...(Object.prototype.hasOwnProperty.call(input, "publicStagingCommit") ? { publicStagingCommit: input.publicStagingCommit } : {}),
  };
  return { input: validatedInput, package: packageBinding, raster: rasterBinding };
}

/** @param {StandaloneInputOptions} options @returns {Promise<StandaloneInputs>} */
async function materializeStandaloneInputs({ authInputs, rootTarball }) {
  const bindingPath = resolve(authInputs, "stellar-binding.json");
  await rejectSymlinkAncestors(bindingPath);
  const bindingBytes = (await readRegular(bindingPath, MAX_MANIFEST_BYTES)).bytes;
  let binding;
  try {
    binding = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bindingBytes));
  } catch {
    throw new Error("standalone sidecar Stellar input binding is not valid JSON");
  }
  const declared = validateStellarBinding(binding);
  const corePackagePath = resolve(authInputs, "core/package.json");
  const coreLockPath = resolve(authInputs, "core/package-lock.json");
  await rejectSymlinkAncestors(corePackagePath);
  await rejectSymlinkAncestors(coreLockPath);
  const corePackageRead = await readRegular(corePackagePath, MAX_MANIFEST_BYTES);
  const coreLockRead = await readRegular(coreLockPath, MAX_MANIFEST_BYTES);
  if (sha256(corePackageRead.bytes) !== declared.input.packageJsonSha256 || sha256(coreLockRead.bytes) !== declared.input.packageLockSha256) {
    throw new Error("standalone sidecar Stellar package inputs do not match their binding");
  }
  let corePackage;
  let coreLock;
  try {
    corePackage = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(corePackageRead.bytes));
    coreLock = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(coreLockRead.bytes));
  } catch {
    throw new Error("standalone sidecar Stellar package inputs are not valid JSON");
  }
  if (!isRecord(corePackage) || corePackage.name !== "@knowledge-forge-ai/theme-forge-stellar-burst" || (corePackage.version !== "0.4.0" && corePackage.version !== "0.5.0" && corePackage.version !== "0.6.1" && corePackage.version !== "0.7.0" && corePackage.version !== "0.8.0")
      || !isRecord(corePackage.dependencies) || !isRecord(coreLock) || coreLock.name !== corePackage.name || coreLock.version !== corePackage.version) {
    throw new Error("standalone sidecar Stellar package identity is invalid");
  }
  const coreLockRoot = isRecord(coreLock.packages) ? coreLock.packages[""] : undefined;
  if (!isRecord(coreLockRoot) || coreLockRoot.name !== corePackage.name || coreLockRoot.version !== corePackage.version) {
    throw new Error("standalone sidecar Stellar lock root identity is invalid");
  }

  const expectedCoreTarball = declaredArchivePath(authInputs, "core-tarball", declared.package.filename, "core package archive");
  if (resolve(rootTarball) !== expectedCoreTarball) throw new Error("standalone sidecar core archive is not the declared input");
  await rejectSymlinkAncestors(expectedCoreTarball);
  await requireRegular(expectedCoreTarball, MAX_FILE_BYTES);
  const coreTarballIdentity = await packageIdentity(expectedCoreTarball);
  if (coreTarballIdentity.sha256 !== declared.package.sha256) throw new Error("standalone sidecar core archive digest does not match its binding");
  const expectedRasterTarball = declaredArchivePath(authInputs, "raster-tarball", declared.raster.filename, "raster package archive");
  await rejectSymlinkAncestors(expectedRasterTarball);
  await requireRegular(expectedRasterTarball, MAX_FILE_BYTES);
  const rasterTarballIdentity = await packageIdentity(expectedRasterTarball);
  if (rasterTarballIdentity.sha256 !== declared.raster.sha256) throw new Error("standalone sidecar raster archive digest does not match its binding");
  const rasterLockPath = resolve(authInputs, "raster/package-lock.json");
  await rejectSymlinkAncestors(rasterLockPath);
  const rasterLockRead = await readRegular(rasterLockPath, MAX_MANIFEST_BYTES);
  if (sha256(rasterLockRead.bytes) !== declared.raster.packageLockSha256) throw new Error("standalone sidecar raster lock does not match its binding");
  let rasterLock;
  try {
    rasterLock = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rasterLockRead.bytes));
  } catch {
    throw new Error("standalone sidecar raster lock is not valid JSON");
  }
  if (!isRecord(rasterLock) || rasterLock.name !== "@knowledge-forge-ai/tfsb-raster-resvg" || rasterLock.version !== "0.0.0-tfsb47f"
      || !isRecord(rasterLock.packages) || !isRecord(rasterLock.packages[""]) || rasterLock.packages[""].name !== rasterLock.name
      || rasterLock.packages[""].version !== rasterLock.version) {
    throw new Error("standalone sidecar raster lock root identity is invalid");
  }

  const scratchRoot = await mkdtemp(join(tmpdir(), "tfsb-sidecar-inputs-"));
  try {
    await mkdir(resolve(scratchRoot, "npm-cache"), { recursive: true, mode: 0o755 });
    await writeFile(resolve(scratchRoot, "npmrc"), "registry=https://registry.npmjs.org/\n", { mode: 0o644 });
    const corePackageRoot = await extractDeclaredArchive(expectedCoreTarball, resolve(scratchRoot, "core-archive"), "core package archive");
    const extractedPackageRead = await readRegular(resolve(corePackageRoot, "package.json"), MAX_MANIFEST_BYTES);
    if (sha256(extractedPackageRead.bytes) !== declared.input.packageJsonSha256
        || Buffer.compare(extractedPackageRead.bytes, corePackageRead.bytes) !== 0) {
      throw new Error("standalone sidecar core archive package metadata does not match its binding");
    }
    await copyRegular(coreLockPath, resolve(corePackageRoot, "package-lock.json"));
    runLocalCommand("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], corePackageRoot, standaloneNpmEnvironment(scratchRoot));

    const rasterPackageRoot = await extractDeclaredArchive(expectedRasterTarball, resolve(scratchRoot, "raster-archive"), "raster package archive");
    const rasterPackageRead = await readRegular(resolve(rasterPackageRoot, "package.json"), MAX_MANIFEST_BYTES);
    if (sha256(rasterPackageRead.bytes) !== declared.raster.packageSha256) throw new Error("standalone sidecar raster package metadata does not match its binding");
    const rasterPackage = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rasterPackageRead.bytes));
    if (!isRecord(rasterPackage) || rasterPackage.name !== "@knowledge-forge-ai/tfsb-raster-resvg" || rasterPackage.version !== "0.0.0-tfsb47f"
        || !isRecord(rasterPackage.dependencies) || rasterPackage.dependencies["@resvg/resvg-wasm"] !== "2.6.2") {
      throw new Error("standalone sidecar raster package identity is invalid");
    }
    if (rasterLock.packages[""].name !== rasterPackage.name || rasterLock.packages[""].version !== rasterPackage.version) {
      throw new Error("standalone sidecar raster lock does not match its package");
    }
    await copyRegular(rasterLockPath, resolve(rasterPackageRoot, "package-lock.json"));
    runLocalCommand("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], rasterPackageRoot, standaloneNpmEnvironment(scratchRoot));
    const resvgPackage = await readPackage(resolve(rasterPackageRoot, "node_modules/@resvg/resvg-wasm/package.json"));
    if (resvgPackage.name !== "@resvg/resvg-wasm" || resvgPackage.version !== "2.6.2") throw new Error("standalone sidecar raster dependency identity is invalid");

    return {
      binding,
      corePackageRoot,
      rasterPackageRoot,
      coreTarballIdentity,
      cleanup: async () => rm(scratchRoot, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(scratchRoot, { recursive: true, force: true });
    throw error;
  }
}

/** @param {string} path @param {"file" | "directory"} expected @returns {Promise<import("node:fs").Stats | null>} */
async function optionalIdentity(path, expected) {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || (expected === "file" && !info.isFile()) || (expected === "directory" && !info.isDirectory())) {
      throw new Error("generated destination has an invalid identity");
    }
    return info;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "ENOENT") return null;
    throw error;
  }
}

/** @param {string} path @param {"file" | "directory"} expected @param {import("node:fs").Stats | null} identity @returns {Promise<void>} */
async function requireIdentity(path, expected, identity) {
  if (!sameIdentity(await optionalIdentity(path, expected), identity)) {
    throw new Error("generated destination identity changed concurrently");
  }
}

/** @param {string} path @param {"file" | "directory"} expected @returns {Promise<void>} */
async function requireAbsent(path, expected) {
  if (await optionalIdentity(path, expected) !== null) {
    throw new Error("concurrent generated destination appeared during pair publication");
  }
}

/** @param {ReplaceGeneratedPairOptions} options @returns {Promise<void>} */
export async function replaceGeneratedPair({
  binarySource,
  payloadSource,
  binaryDestination,
  payloadDestination,
  inject = async () => {},
}) {
  await mkdir(dirname(binaryDestination), { recursive: true, mode: 0o755 });
  await mkdir(dirname(payloadDestination), { recursive: true, mode: 0o755 });
  const oldBinary = await optionalIdentity(binaryDestination, "file");
  const oldPayload = await optionalIdentity(payloadDestination, "directory");
  if ((oldBinary === null) !== (oldPayload === null)) {
    throw new Error("generated binary and payload destinations are not a complete owned pair");
  }
  const recoveryRoot = await mkdtemp(resolve(dirname(payloadDestination), ".sidecar-recovery-"));
  const backupBinary = resolve(recoveryRoot, "old-binary");
  const backupPayload = resolve(recoveryRoot, "old-payload");
  const rejectedBinary = resolve(recoveryRoot, "rejected-binary");
  const rejectedPayload = resolve(recoveryRoot, "rejected-payload");
  let movedOldBinary = false;
  let movedOldPayload = false;
  let promotedBinary = null;
  let promotedPayload = null;
  let retainRecovery = false;
  let published = false;
  try {
    await inject("recovery-created", { recoveryRoot, backupBinary, backupPayload });
    if (await optionalIdentity(backupBinary, "file") !== null
        || await optionalIdentity(backupPayload, "directory") !== null) {
      retainRecovery = true;
      throw new Error("concurrent object appeared in the owned recovery directory");
    }
    if (oldBinary !== null && oldPayload !== null) {
      await requireIdentity(binaryDestination, "file", oldBinary);
      await inject("before-old-binary-move", { recoveryRoot });
      await rename(binaryDestination, backupBinary);
      movedOldBinary = true;
      await requireIdentity(payloadDestination, "directory", oldPayload);
      await inject("before-old-payload-move", { recoveryRoot });
      await rename(payloadDestination, backupPayload);
      movedOldPayload = true;
    }
    await requireAbsent(binaryDestination, "file");
    await inject("before-first-promotion", { recoveryRoot });
    await rename(binarySource, binaryDestination);
    promotedBinary = await optionalIdentity(binaryDestination, "file");
    await requireAbsent(payloadDestination, "directory");
    await inject("before-second-promotion", { recoveryRoot });
    await rename(payloadSource, payloadDestination);
    promotedPayload = await optionalIdentity(payloadDestination, "directory");
    published = true;
    await inject("before-cleanup", { recoveryRoot });
    await rm(recoveryRoot, { recursive: true, force: false });
  } catch (error) {
    if (published) {
      throw new Error(`generated pair is published but cleanup retained bounded recovery residue at ${basename(recoveryRoot)}`, { cause: error });
    }
    try {
      if (promotedPayload !== null) {
        await requireIdentity(payloadDestination, "directory", promotedPayload);
        await rename(payloadDestination, rejectedPayload);
      }
      if (promotedBinary !== null) {
        await requireIdentity(binaryDestination, "file", promotedBinary);
        await rename(binaryDestination, rejectedBinary);
      }
      if (movedOldPayload) {
        await requireAbsent(payloadDestination, "directory");
        await requireIdentity(backupPayload, "directory", oldPayload);
        await rename(backupPayload, payloadDestination);
      }
      if (movedOldBinary) {
        await requireAbsent(binaryDestination, "file");
        await requireIdentity(backupBinary, "file", oldBinary);
        await rename(backupBinary, binaryDestination);
      }
      if (!retainRecovery) {
        await inject("before-rollback-cleanup", { recoveryRoot });
        await rm(recoveryRoot, { recursive: true, force: false });
      }
    } catch (rollbackError) {
      retainRecovery = true;
      throw new Error(`generated pair rollback retained bounded recovery residue at ${basename(recoveryRoot)}`, { cause: rollbackError });
    } finally {
      if (!retainRecovery) {
        await rm(recoveryRoot, { recursive: true, force: true });
      }
    }
    throw error;
  }
}

/** @template {object} T @param {T} value @param {readonly string[]} keys @param {string} label @returns {T} */
function exactRecord(value, keys, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || canonicalJson(Object.keys(value).sort()) !== canonicalJson([...keys].sort())) {
    throw new Error(`${label} has unknown or missing fields`);
  }
  return value;
}

/** @param {unknown} value @param {string} label @param {number} [length] @returns {string} */
function exactDigest(value, label, length = 64) {
  if (typeof value !== "string" || !new RegExp(`^[0-9a-f]{${length}}$`).test(value)) throw new Error(`${label} is invalid`);
  return value;
}

/** @param {unknown} value @param {number} maximum @param {string} label @returns {void} */
function boundedInteger(value, maximum, label) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > maximum) throw new Error(`${label} is invalid`);
}

// Contexts cannot be manufactured from a caller-supplied digest or mode flag.
const nativeAuthorities = new WeakSet();
const nativeSourcePath = "native/directory-snapshot/src/directory_snapshot.c";
const nativeToolPath = "tools/build-directory-snapshot-native.mjs";
const nativeBackend = "native-addon-posix-openat-v1";

/** @param {unknown} value @returns {ValidatedBuildAuthority} */
function normalizeValidatedBuildAuthority(value) {
  if (!isRecord(value) || !isRecord(value.inputs) || !isRecord(value.inputs.source)
      || !isRecord(value.inputs.components) || !isRecord(value.inputs.components.burst)
      || !isRecord(value.inputs.toolchains) || !isRecord(value.inputs.toolchains.compiler)
      || !isRecord(value.roots) || !isRecord(value.tools)) {
    throw new Error("Native source authority result is invalid");
  }
  /** @param {JsonRecord} record @param {string} key @param {string} label @returns {string} */
  const stringField = (record, key, label) => {
    const candidate = record[key];
    if (typeof candidate !== "string" || !candidate) throw new Error(`Native source authority ${label} is invalid`);
    return candidate;
  };
  const mode = value.inputs.mode;
  if (mode !== "portable-source" && mode !== "nix-source") throw new Error("Native source authority mode is invalid");
  const embeddedTool = value.tools.embeddedRuntime;
  if (embeddedTool != null && typeof embeddedTool !== "string") {
    throw new Error("Native source authority embedded runtime tool is invalid");
  }
  return {
    inputs: {
      mode,
      source: { identity: stringField(value.inputs.source, "identity", "source identity") },
      components: {
        burst: {
          sourceRoot: stringField(value.inputs.components.burst, "sourceRoot", "source root"),
          source: stringField(value.inputs.components.burst, "source", "source inventory"),
        },
      },
      toolchains: {
        compiler: {
          identity: stringField(value.inputs.toolchains.compiler, "identity", "compiler identity"),
          path: stringField(value.inputs.toolchains.compiler, "path", "compiler path"),
        },
      },
    },
    roots: { burst: stringField(value.roots, "burst", "burst root") },
    tools: {
      compiler: stringField(value.tools, "compiler", "compiler tool"),
      node: stringField(value.tools, "node", "Node tool"),
      ...(typeof embeddedTool === "string" ? { embeddedRuntime: embeddedTool } : {}),
    },
    target: validateTarget(value.target),
  };
}

// Maintained counterpart of the producer's headerIdentity. Never import or run
// producer code from a component output. Parity is tested against buildNative.
/** @param {string} root @returns {Promise<string>} */
export async function nativeHeaderIdentity(root) {
  const hash = createHash("sha256");
  /** @param {string} dir @returns {Promise<void>} */
  async function visit(dir) {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() || (entry.isSymbolicLink() && (await stat(path)).isFile())) {
        hash.update(relative(root, path)).update("\0").update(await readFile(path)).update("\0");
      } else throw new Error("Node headers must contain only regular files and directories");
    }
  }
  await visit(root);
  return hash.digest("hex");
}

/**
 * The measured nix-source runtime for a target this host can run, or null for a cross target.
 * @param {string} runtimePath @param {string} targetTriple
 * @returns {import("./node-runtime-authority.mjs").NixSourceRuntime | null}
 */
function nixRuntimeForTarget(runtimePath, targetTriple) {
  const target = TARGETS.find((candidate) => candidate.triple === targetTriple);
  if (!target || target.os !== process.platform || target.cpu !== process.arch) return null;
  return measureNixSourceRuntime(runtimePath, targetTriple);
}

/** @param {BuildInputs} buildInputs @returns {Promise<NativeAuthority>} */
export async function validateSourceBuiltNative(buildInputs) {
  const authority = normalizeValidatedBuildAuthority(await validateBuildInputs(buildInputs));
  if (authority.inputs.mode !== "nix-source") throw new Error("Native source authority requires nix-source");
  const { target, roots, tools, inputs } = authority;
  const component = inputs.components.burst;
  if (typeof component.sourceRoot !== "string" || !isAbsolute(component.sourceRoot)) throw new Error("Native source root required");
  const sourceRoot = await realpath(component.sourceRoot);
  if ((await inventoryTree(sourceRoot)).identity !== component.source) throw new Error("Native source inventory mismatch");
  const prefix = `native/directory-snapshot/prebuilds/${target.addon}`;
  const { bytes: manifestBytes } = await readRegular(join(roots.burst, prefix, "manifest.json"), 16 * 1024);
  const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
  if (manifestBytes.toString("utf8") !== `${JSON.stringify(manifest, null, 2)}\n`) throw new Error("Native source manifest serialization invalid");
  exactRecord(manifest, ["schemaVersion", "backend", "abiVersion", "artifact", "platform", "architecture", "libc",
    "nodeVersion", "nodeApiVersion", "nodeHeadersSha256", "compiler", "compilerExecutableSha256", "command",
    "sourceIdentity", "nativeSource", "nativeSourceSha256", "buildTool", "buildToolSha256", "artifactSha256", "artifactBytes"], "native source manifest");
  exactRecord(manifest.sourceIdentity, ["kind", "gitRequired", "explicitToolchain"], "native source identity");
  if (manifest.schemaVersion !== 1 || manifest.backend !== nativeBackend || manifest.abiVersion !== 1
      || manifest.artifact !== target.addon || manifest.platform !== target.os || manifest.architecture !== target.cpu
      || manifest.libc !== (target.os === "linux" ? "glibc" : null)
      || manifest.nativeSource !== nativeSourcePath || manifest.buildTool !== nativeToolPath
      || manifest.sourceIdentity.kind !== "source-files" || manifest.sourceIdentity.gitRequired !== false
      || manifest.sourceIdentity.explicitToolchain !== true) throw new Error("Native source provenance is invalid");
  for (const key of ["nativeSourceSha256", "buildToolSha256", "artifactSha256", "compilerExecutableSha256", "nodeHeadersSha256"]) {
    exactDigest(manifest[key], `native ${key}`);
  }
  boundedInteger(manifest.artifactBytes, MAX_FILE_BYTES, "native artifact bytes");
  if (!manifest.artifactBytes) throw new Error("Empty native artifact");
  /** @type {Array<{ path: string, key: "nativeSourceSha256" | "buildToolSha256" }>} */
  const sourceChecks = [
    { path: nativeSourcePath, key: "nativeSourceSha256" },
    { path: nativeToolPath, key: "buildToolSha256" },
  ];
  for (const { path, key } of sourceChecks) {
    const source = await readRegular(join(sourceRoot, path));
    const output = await readRegular(join(roots.burst, path));
    if (sha256(source.bytes) !== manifest[key] || sha256(output.bytes) !== manifest[key]) throw new Error(`Native ${key} mismatch`);
  }
  const artifact = await readRegular(join(roots.burst, prefix, `${nativeBackend}.node`));
  if (artifact.bytes.length !== manifest.artifactBytes || sha256(artifact.bytes) !== manifest.artifactSha256) throw new Error("Native artifact mismatch");
  if (manifest.compilerExecutableSha256 !== inputs.toolchains.compiler.identity) throw new Error("Native compiler identity mismatch");
  if (typeof manifest.compiler !== "string" || !/^[\x20-\x7e]{1,512}$/.test(manifest.compiler)) throw new Error("Native compiler description invalid");
  const compiler = spawnSync(tools.compiler, ["--version"], { encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 });
  if (compiler.error || compiler.status !== 0 || compiler.stdout.trim().split("\n")[0] !== manifest.compiler) throw new Error("Native compiler version mismatch");
  const command = [basename(inputs.toolchains.compiler.path), "-O2", "-Wall", "-Wextra", "-Werror", "-std=c11", "-I<NODE_INCLUDE>",
    ...(target.os === "darwin" ? ["-bundle", "-undefined", "dynamic_lookup", "-arch", target.cpu === "arm64" ? "arm64" : "x86_64"] : ["-fPIC", "-shared"]),
    "-o", `<${target.addon}>/${nativeBackend}.node`, nativeSourcePath];
  if (canonicalJson(manifest.command) !== canonicalJson(command)) throw new Error("Native compiler command mismatch");
  const headers = resolve(dirname(tools.node), "../include/node");
  if (await nativeHeaderIdentity(headers) !== manifest.nodeHeadersSha256) throw new Error("Native Node header identity mismatch");
  const major = (await readFile(join(headers, "node_version.h"), "utf8")).match(/#define NODE_MAJOR_VERSION\s+(\d+)/)?.[1];
  const probe = spawnSync(tools.node, ["-p", "JSON.stringify({version:process.version,napi:process.versions.napi})"], {
    encoding: "utf8", timeout: 10_000, maxBuffer: 4096,
  });
  if (probe.error || probe.status !== 0) throw new Error("Native Node identity unavailable");
  const runtime = JSON.parse(probe.stdout);
  const runtimePath = tools.embeddedRuntime ?? tools.node;
  // A host-target build embeds its own Node, admitted by policy and measured (ADR 0034). A cross
  // target cannot run its runtime here and keeps the official release identity.
  const measured = nixRuntimeForTarget(runtimePath, target.triple);
  const expectedVersion = measured ? measured.version : NODE_VERSION;
  if (manifest.nodeVersion !== `v${expectedVersion}` || manifest.nodeVersion !== runtime.version
      || major !== expectedVersion.split(".")[0] || manifest.nodeApiVersion !== "10" || runtime.napi !== manifest.nodeApiVersion) {
    throw new Error("Native Node runtime/header/N-API mismatch");
  }
  const runtimeBytes = await readFile(runtimePath);
  if (measured && (sha256(runtimeBytes) !== measured.sha256 || runtimeBytes.length !== measured.size)) {
    throw new Error("Native Node runtime changed after it was measured");
  }
  const result = Object.freeze({ target: target.triple, source: inputs.source.identity, root: roots.burst,
    nativeSha256: manifest.artifactSha256, nativeBytes: manifest.artifactBytes,
    manifestSha256: sha256(manifestBytes), prefix,
    runtimeSha256: sha256(runtimeBytes), runtimeBytes: runtimeBytes.length, runtime: measured });
  nativeAuthorities.add(result);
  return result;
}

/** @param {"portable-source" | "nix-source" | undefined} mode @param {BuildInputs | undefined} buildInputs @returns {Promise<NativeAuthority | null>} */
async function sidecarAuthority(mode, buildInputs) {
  if (mode !== undefined && !["portable-source", "nix-source"].includes(mode)) throw new Error("Unsupported sidecar mode");
  if (mode === "nix-source") {
    if (!buildInputs) throw new Error("Nix native authority requires explicit build inputs");
    return validateSourceBuiltNative(buildInputs);
  }
  if (buildInputs?.mode === "nix-source") throw new Error("Nix native authority requires explicit nix-source mode");
  return null;
}

/** @param {SidecarManifest} manifest @param {{ testOnlyAllowNonProductionIdentity?: boolean, nativeAuthority?: NativeAuthority | null }} [options] @returns {SidecarManifest} */
export function validateManifestShape(manifest, { testOnlyAllowNonProductionIdentity = false, nativeAuthority = null } = {}) {
  if (nativeAuthority && !nativeAuthorities.has(nativeAuthority)) throw new Error("Unauthenticated native authority");
  if (nativeAuthority && (manifest.target !== nativeAuthority.target || manifest.source?.model !== "source-candidate-v2"
      || manifest.source.sourceCandidate !== nativeAuthority.source || manifest.native?.sha256 !== nativeAuthority.nativeSha256
      || manifest.native.size !== nativeAuthority.nativeBytes || manifest.runtime?.sha256 !== nativeAuthority.runtimeSha256
      || manifest.runtime.size !== nativeAuthority.runtimeBytes)) throw new Error("Source-bound sidecar identity mismatch");
  exactRecord(manifest, ["core", "entrypoint", "files", "manifestDigest", "native", "protocol", "raster", "resvg", "runtime", "runtimeKind", "schema", "schemaVersion", "source", "target", "totals"], "manifest");

  if (manifest.source.model === "closed-input-digest-v1") {
    exactRecord(manifest.source, ["actualInputDigest", "baseCommit", "model"], "manifest source");
    exactDigest(manifest.source.baseCommit, "manifest source base commit", 40);
  } else if (manifest.source.model === "source-candidate-v2") {
    if ("sourceCandidate" in manifest.source) {
      exactRecord(manifest.source, ["actualInputDigest", "model", "sourceCandidate"], "manifest source");
      exactDigest(manifest.source.sourceCandidate, "manifest source candidate", 64);
    } else {
      exactRecord(manifest.source, ["actualInputDigest", "model", "sourceIdentity"], "manifest source");
      exactDigest(manifest.source.sourceIdentity, "manifest source identity", 64);
    }
  } else if (manifest.source.model === "source-identity-v2") {
    if ("sourceIdentity" in manifest.source) {
      exactRecord(manifest.source, ["actualInputDigest", "model", "sourceIdentity"], "manifest source");
      exactDigest(manifest.source.sourceIdentity, "manifest source identity", 64);
    } else {
      exactRecord(manifest.source, ["actualInputDigest", "model", "sourceCandidate"], "manifest source");
      exactDigest(manifest.source.sourceCandidate, "manifest source candidate", 64);
    }
  } else {
    throw new Error("manifest source model is invalid");
  }

  if (manifest.core.tarball !== undefined) {
    exactRecord(manifest.core, ["name", "tarball", "version"], "manifest core");
    exactRecord(manifest.core.tarball, ["sha1", "sha256", "size", "sri"], "manifest core tarball");
    exactDigest(manifest.core.tarball.sha1, "manifest core tarball SHA-1", 40);
    exactDigest(manifest.core.tarball.sha256, "manifest core tarball SHA-256");
    boundedInteger(manifest.core.tarball.size, MAX_FILE_BYTES, "manifest core tarball size");
    if (typeof manifest.core.tarball.sri !== "string" || !/^sha512-[A-Za-z0-9+/]+=*$/.test(manifest.core.tarball.sri)) throw new Error("manifest core tarball SRI is invalid");
  } else {
    exactRecord(manifest.core, ["name", "version"], "manifest core");
  }

  exactRecord(manifest.runtime, ["mode", "sha256", "size", "target", "v8", "version"], "manifest runtime");
  exactRecord(manifest.protocol, PROTOCOL_VERSIONS, "manifest protocol");
  for (const version of PROTOCOL_VERSIONS) exactRecord(manifest.protocol[version], ["inventorySha256", "requestsSha256", "resultsSha256"], `manifest protocol ${version}`);
  exactRecord(manifest.native, ["abi", "backend", "sha256", "size", "target"], "manifest native");
  exactRecord(manifest.raster, ["name", "packageJsonSha256", "version"], "manifest raster");
  exactRecord(manifest.resvg, ["name", "version", "wasmSha256", "wasmSize"], "manifest resvg");
  exactRecord(manifest.totals, ["bytes", "fileCount", "inventoryDigest"], "manifest totals");

  exactDigest(manifest.runtime.sha256, "manifest runtime digest");
  boundedInteger(manifest.runtime.size, MAX_FILE_BYTES, "manifest runtime size");
  for (const version of PROTOCOL_VERSIONS) {
    exactDigest(manifest.protocol[version].inventorySha256, `manifest protocol ${version} inventory digest`);
    exactDigest(manifest.protocol[version].requestsSha256, `manifest protocol ${version} requests digest`);
    exactDigest(manifest.protocol[version].resultsSha256, `manifest protocol ${version} results digest`);
  }
  exactDigest(manifest.native.sha256, "manifest native digest");
  boundedInteger(manifest.native.size, MAX_FILE_BYTES, "manifest native size");
  exactDigest(manifest.raster.packageJsonSha256, "manifest raster package digest");
  exactDigest(manifest.resvg.wasmSha256, "manifest resvg WASM digest");
  boundedInteger(manifest.resvg.wasmSize, MAX_FILE_BYTES, "manifest resvg WASM size");
  if (!Array.isArray(manifest.files) || manifest.files.length > MAX_FILES) throw new Error("manifest files are invalid");
  for (const file of manifest.files) {
    exactRecord(file, ["mode", "path", "sha256", "size"], "manifest file");
    normalizeRelative(file.path);
    exactDigest(file.sha256, "manifest file digest");
    boundedInteger(file.mode, 0o777, "manifest file mode");
    boundedInteger(file.size, MAX_FILE_BYTES, "manifest file size");
  }

  const targetRecord = TARGETS.find((t) => t.triple === manifest.target);
  if (!targetRecord) {
    throw new Error("manifest fixed identity is invalid");
  }

  if (manifest.schema !== "tfsb.studio-sidecar-distribution"
      || (manifest.schemaVersion !== 1 && manifest.schemaVersion !== 2)
      || manifest.runtimeKind !== RUNTIME_KIND
      || manifest.entrypoint !== ENTRYPOINT
      || manifest.runtime.version !== (nativeAuthority?.runtime?.version ?? NODE_VERSION)
      || manifest.runtime.v8 !== (nativeAuthority?.runtime?.v8 ?? EXPECTED_V8_VERSION)
      || manifest.runtime.target !== manifest.target
      || manifest.runtime.mode !== 0o755
      || manifest.native.backend !== "native-addon-posix-openat-v1"
      || manifest.native.abi !== 1
      || manifest.native.target !== manifest.target) {
    throw new Error("manifest fixed identity is invalid");
  }

  if (!testOnlyAllowNonProductionIdentity) {
    if (manifest.core.name !== "@knowledge-forge-ai/theme-forge-stellar-burst" || (manifest.core.version !== "0.4.0" && manifest.core.version !== "0.5.0" && manifest.core.version !== "0.6.1" && manifest.core.version !== "0.7.0" && manifest.core.version !== "0.8.0")
        || manifest.raster.name !== "@knowledge-forge-ai/tfsb-raster-resvg" || manifest.raster.version !== "0.0.0-tfsb47f"
        || manifest.raster.packageJsonSha256 !== "14b741e56d9823f82318e8a9d062a02884258eccfae6266138be2a6aaf9acd12"
        || manifest.resvg.name !== "@resvg/resvg-wasm" || manifest.resvg.version !== "2.6.2"
        || manifest.resvg.wasmSha256 !== "22bf6e9f9a100d972da0411a69c5ba504367fc1fa87b3b64e3f35e53926d2d70" || manifest.resvg.wasmSize !== 2_478_606
        || manifest.protocol["1.0"].inventorySha256 !== "96fdbcf0c56c1890d44363c34c80d8dacfccb37196de8050ab2d1afc7a3e0f70"
        || manifest.protocol["1.0"].requestsSha256 !== "5fa687ed6434b4f0ec6288bf4285f4109ab63afe55e2235d52f04f8ed77a8827"
        || manifest.protocol["1.0"].resultsSha256 !== "5b8f0f057d0dbcabf1b5d83765e476baececd5e7cdb5696bfcb1ac1826f84ff1"
        || manifest.protocol["1.1"].inventorySha256 !== "9d58e954e62169e87648814372a381653e9e69df5a0ce722251e6e46951dfe8a"
        || manifest.protocol["1.1"].requestsSha256 !== "b5a10078862c8e03e951a67a8e7cd125c5d4d23619c3d32a9fb41a762629d54f"
        || manifest.protocol["1.1"].resultsSha256 !== "dee9513c61ed767e260d6dd16a13420c26f745850c7a6055cf6213e52571be60"
        || manifest.protocol["1.2"].inventorySha256 !== "b620544ad644a7293313212a9585cd9e07af93608f2beac4e36b4bc99d812638"
        || manifest.protocol["1.2"].requestsSha256 !== "e63252413eaebc2f5a73ad0973d48a51908f8d0604b09440774948bd935daf89"
        || manifest.protocol["1.2"].resultsSha256 !== "d6259a45a4da2185761098ebf6f8d0f5ff80f08f41d3e34a4a3d69f792760fd1"
        || manifest.protocol["1.3"].inventorySha256 !== "781f4d9d5578e69fa7b76f60b94fe47b39a3beeea9144c4f2d678b30f0bcd409"
        || manifest.protocol["1.3"].requestsSha256 !== "8c3ffaa3dc6c6fd2a25da30e6902436a9e4171c6070fa20caea6df9b58dfac81"
        || manifest.protocol["1.3"].resultsSha256 !== "e579b3fecb11487688ab9d58961f13f36a3ee4acdfe888be40efaa0863d0d71f") {
      throw new Error("manifest fixed identity is invalid");
    }
    if (manifest.target === "aarch64-apple-darwin") {
      if (!nativeAuthority && (manifest.native.sha256 !== "2f842ce43f62c76b04884a92980037067c8e55dfd183c86e788f1c3ac8a533c8" || manifest.native.size !== 53_344)) {
        throw new Error("manifest fixed identity is invalid");
      }
      if (!nativeAuthority) {
        if (manifest.runtime.sha256 !== EXPECTED_EXECUTABLE_SHA256
            || manifest.runtime.size !== EXPECTED_EXECUTABLE_SIZE) {
          throw new Error("manifest fixed identity is invalid");
        }
      }
    } else if (manifest.target === "aarch64-unknown-linux-gnu") {
      if (!nativeAuthority && (manifest.native.sha256 !== "67fb6b85f339a7c2f43ababa20434b26a3ea9bb65b17e70257a03c07810beb79" || manifest.native.size !== 73_336)) {
        throw new Error("manifest fixed identity is invalid");
      }
    } else if (manifest.target === "x86_64-unknown-linux-gnu") {
      if (!nativeAuthority && (manifest.native.sha256 !== "a2999fc9ac1b1f0a31600595f7069e10aadb032f01059b4d7e64ed80cd8a38a8" || manifest.native.size !== 27_240)) {
        throw new Error("manifest fixed identity is invalid");
      }
    }
  }
  exactDigest(manifest.manifestDigest, "manifest self digest");
  exactDigest(manifest.source.actualInputDigest, "manifest actual input digest");
  exactDigest(manifest.totals.inventoryDigest, "manifest inventory digest");
  boundedInteger(manifest.totals.fileCount, MAX_FILES, "manifest file count");
  boundedInteger(manifest.totals.bytes, MAX_AGGREGATE_BYTES, "manifest aggregate bytes");
  return manifest;
}

/** @param {PrepareSidecarOptions} [options] @returns {Promise<{ manifestDigest: string, fileCount: number, bytes: number, target: string, sidecarBinary: string }>} */
export async function prepareSidecar(options = {}) {
  const {
    studioRoot,
    repositoryRoot,
    nodePath,
    rootTarball,
    sourceIdentity,
    componentRoots,
    target,
    release = false,
  } = options;

  if (release) {
    if (!sourceIdentity) {
      throw new Error("release sidecar preparation requires explicit canonical 64-hex sourceIdentity");
    }
    validateSourceIdentity(sourceIdentity);
    if (!studioRoot || typeof studioRoot !== "string") {
      throw new Error("release sidecar preparation requires explicit studioRoot");
    }
    const resolvedStudioRoot = resolve(studioRoot);
    if (!existsSync(resolvedStudioRoot)) {
      throw new Error("explicit studioRoot directory does not exist");
    }
    if (!componentRoots || typeof componentRoots !== "object") {
      throw new Error("release sidecar preparation requires explicit componentRoots");
    }
    const { burst: burstRoot, raster: rasterRoot } = componentRoots;
    if (!burstRoot || !existsSync(resolve(burstRoot))) {
      throw new Error("release sidecar preparation requires explicit componentRoots.burst");
    }
    if (!rasterRoot || !existsSync(resolve(rasterRoot))) {
      throw new Error("release sidecar preparation requires explicit componentRoots.raster");
    }
    if (!target) {
      throw new Error("release sidecar preparation requires explicit target");
    }
    validateTarget(target);
    if (!nodePath) {
      throw new Error("release sidecar preparation requires explicit nodePath");
    }
  }

  if (!nodePath) throw new Error("sidecar preparation requires explicit nodePath");
  const effectiveNodePath = nodePath;
  const effectiveTarget = resolveTarget(target);
  const nativeAuthority = await sidecarAuthority(options.mode, options.buildInputs);
  if (!effectiveTarget) throw new Error("sidecar preparation target is unavailable");
  if (nativeAuthority && (!componentRoots?.burst || effectiveTarget.triple !== nativeAuthority.target || sourceIdentity !== nativeAuthority.source
      || await realpath(componentRoots.burst) !== nativeAuthority.root)) throw new Error("Sidecar preparation authority mismatch");
  if (effectiveTarget.os === "darwin" && (options.mode === "portable-source" || (release && options.mode !== "nix-source"))) {
    validateDarwinPortableNode(effectiveNodePath, { validateLinkage: true });
  }
  const effectiveStudioRoot = studioRoot
    ? resolve(studioRoot)
    : (repositoryRoot && existsSync(resolve(repositoryRoot, "apps/studio"))
      ? resolve(repositoryRoot, "apps/studio")
      : (repositoryRoot ? resolve(repositoryRoot) : resolve("apps/studio")));
  const effectiveRepoRoot = repositoryRoot
    ? resolve(repositoryRoot)
    : (release ? effectiveStudioRoot : repositoryRootForStudio(effectiveStudioRoot));

  const tauriRoot = resolve(effectiveStudioRoot, "src-tauri");
  await mkdir(tauriRoot, { recursive: true, mode: 0o755 });
  const stageRoot = await mkdtemp(resolve(tauriRoot, ".sidecar-stage-"));
  const stagePayload = resolve(stageRoot, "sidecar-payload");
  const sidecarBinary = sidecarBinaryName(effectiveTarget);
  const stageBinary = resolve(stageRoot, sidecarBinary);
  await mkdir(stagePayload, { recursive: true, mode: 0o755 });

  let standaloneInputs = null;
  try {
    const nodeInfo = await requireRegular(effectiveNodePath);
    const runtimeProbe = probeRuntime(effectiveNodePath, effectiveTarget, nativeAuthority?.runtime?.version ?? NODE_VERSION);

    let canonicalSourceIdentity = null;
    let baseCommit = null;
    if (sourceIdentity) {
      canonicalSourceIdentity = validateSourceIdentity(sourceIdentity);
    } else if (!release) {
      baseCommit = await gitIdentity(effectiveRepoRoot);
    }

    let coreRoot;
    let resolvedRasterRoot;
    if (componentRoots) {
      coreRoot = resolve(componentRoots.burst);
      resolvedRasterRoot = resolve(componentRoots.raster);
    } else if (!release) {
      const authInputs = resolve(effectiveRepoRoot, "authenticated-inputs");
      const isAuthTree = existsSync(authInputs);
      if (isAuthTree) {
        if (!rootTarball) throw new Error("authenticated standalone inputs require an explicit rootTarball");
        standaloneInputs = await materializeStandaloneInputs({ authInputs, rootTarball });
      } else {
        standaloneInputs = null;
      }
      coreRoot = standaloneInputs?.corePackageRoot ?? effectiveRepoRoot;
      resolvedRasterRoot = standaloneInputs?.rasterPackageRoot ?? resolve(effectiveRepoRoot, "packages/tfsb-raster-resvg");
    } else {
      throw new Error("release sidecar preparation requires explicit componentRoots");
    }

    const rootPackage = await readPackage(resolve(coreRoot, "package.json"));
    const rasterPackage = await readPackage(resolve(resolvedRasterRoot, "package.json"));
    const resvgPackage = await readPackage(resolve(resolvedRasterRoot, "node_modules/@resvg/resvg-wasm/package.json"));
    if ((rootPackage.version !== "0.4.0" && rootPackage.version !== "0.5.0" && rootPackage.version !== "0.6.1" && rootPackage.version !== "0.7.0" && rootPackage.version !== "0.8.0") || rasterPackage.version !== "0.0.0-tfsb47f" || resvgPackage.version !== "2.6.2") {
      throw new Error("sidecar package identity does not match the closed release input");
    }

    await copyRegular(effectiveNodePath, stageBinary, 0o755);
    await copyClosedTree(resolve(coreRoot, "dist"), resolve(stagePayload, "dist"), new Set());
    await copyRegular(resolve(coreRoot, "package.json"), resolve(stagePayload, "package.json"));

    for (const packageName of ROOT_RUNTIME_PACKAGES) {
      const corePkgDir = resolve(coreRoot, "node_modules", packageName);
      if (existsSync(corePkgDir)) {
        await copyClosedTree(corePkgDir, resolve(stagePayload, "node_modules", packageName), new Set());
      } else if (!release && existsSync(resolve(effectiveRepoRoot, "node_modules", packageName))) {
        await copyClosedTree(resolve(effectiveRepoRoot, "node_modules", packageName), resolve(stagePayload, "node_modules", packageName), new Set());
      } else {
        throw new Error(`required sidecar runtime package is unavailable: ${packageName}`);
      }
    }

    const addon = effectiveTarget.addon;
    const nativeSrc = resolve(coreRoot, "native/directory-snapshot/prebuilds", addon);
    const nativeDest = resolve(stagePayload, "native/directory-snapshot/prebuilds", addon);
    await copyClosedTree(nativeSrc, nativeDest, new Set());
    const nativeManifest = await readPackage(resolve(nativeSrc, "manifest.json"));

    for (const file of RASTER_FILES) {
      await copyRegular(resolve(resolvedRasterRoot, file), resolve(stagePayload, "node_modules/@knowledge-forge-ai/tfsb-raster-resvg", file));
    }
    await copyClosedTree(resolve(resolvedRasterRoot, "node_modules/@resvg/resvg-wasm"), resolve(stagePayload, "node_modules/@resvg/resvg-wasm"), new Set());

    for (const file of PROTOCOL_FILES) {
      await copyRegular(resolve(coreRoot, "protocol/tfsb-studio-v1", file), resolve(stagePayload, "protocol/tfsb-studio-v1", file));
    }
    for (const file of LEGAL_FILES) {
      await copyRegular(resolve(coreRoot, file), resolve(stagePayload, "legal", file));
    }
    await copyRegular(resolve(effectiveStudioRoot, "legal/node-LICENSE.txt"), resolve(stagePayload, "legal/node-LICENSE.txt"));

    const payloadPackage = { name: "@knowledge-forge-ai/tfsb-studio-sidecar-payload", version: "0.1.0", private: true, type: "module" };
    await writeFile(resolve(stagePayload, "package.json"), `${canonicalJson(payloadPackage)}\n`, { mode: 0o644 });

    const files = await inventory(stagePayload);
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);

    let rootTarballIdentity = undefined;
    if (rootTarball) {
      await requireRegular(rootTarball);
      rootTarballIdentity = await packageIdentity(rootTarball);
    }

    const actualInputPayload = rootTarballIdentity
      ? { coreTarball: rootTarballIdentity, files }
      : { files };
    const actualInputDigest = sha256(Buffer.from(canonicalJson(actualInputPayload)));

    /** @type {ManifestSource} */
    let sourceRecord;
    let schemaVersion;
    if (canonicalSourceIdentity) {
      sourceRecord = {
        actualInputDigest,
        model: "source-candidate-v2",
        sourceCandidate: canonicalSourceIdentity,
      };
      schemaVersion = 2;
    } else {
      if (!baseCommit) throw new Error("sidecar source identity is unavailable");
      sourceRecord = {
        actualInputDigest,
        baseCommit,
        model: "closed-input-digest-v1",
      };
      schemaVersion = 1;
    }

    const coreRecord = rootTarballIdentity
      ? { name: rootPackage.name, version: rootPackage.version, tarball: rootTarballIdentity }
      : { name: rootPackage.name, version: rootPackage.version };

    const runtimeBytes = await readFile(effectiveNodePath);
    const wasmPath = resolve(resolvedRasterRoot, "node_modules/@resvg/resvg-wasm/index_bg.wasm");
    const wasmBytes = await readFile(wasmPath);

    /** @type {ProtocolMap} */
    const protocol = {
      "1.0": { inventorySha256: "", requestsSha256: "", resultsSha256: "" },
      "1.1": { inventorySha256: "", requestsSha256: "", resultsSha256: "" },
      "1.2": { inventorySha256: "", requestsSha256: "", resultsSha256: "" },
      "1.3": { inventorySha256: "", requestsSha256: "", resultsSha256: "" },
    };
    for (const version of PROTOCOL_VERSIONS) {
      const suffix = version === "1.0" ? "" : `-${version}`;
      protocol[version] = {
        inventorySha256: sha256(await readFile(resolve(coreRoot, `protocol/tfsb-studio-v1/inventory${suffix}.json`))),
        requestsSha256: sha256(await readFile(resolve(coreRoot, `protocol/tfsb-studio-v1/requests${suffix}.schema.json`))),
        resultsSha256: sha256(await readFile(resolve(coreRoot, `protocol/tfsb-studio-v1/results${suffix}.schema.json`))),
      };
    }

    const manifest = {
      schema: "tfsb.studio-sidecar-distribution",
      schemaVersion,
      target: effectiveTarget.triple,
      runtimeKind: RUNTIME_KIND,
      source: sourceRecord,
      core: coreRecord,
      runtime: {
        version: runtimeProbe.node,
        v8: runtimeProbe.v8,
        target: effectiveTarget.triple,
        sha256: sha256(runtimeBytes),
        size: nodeInfo.size,
        mode: 0o755,
      },
      entrypoint: ENTRYPOINT,
      protocol,
      native: {
        backend: nativeManifest.backend,
        abi: nativeManifest.abiVersion ?? nativeManifest.abi,
        target: effectiveTarget.triple,
        sha256: nativeManifest.artifactSha256,
        size: nativeManifest.artifactBytes,
      },
      raster: {
        name: rasterPackage.name,
        version: rasterPackage.version,
        packageJsonSha256: sha256(await readFile(resolve(resolvedRasterRoot, "package.json"))),
      },
      resvg: {
        name: resvgPackage.name,
        version: resvgPackage.version,
        wasmSha256: sha256(wasmBytes),
        wasmSize: wasmBytes.length,
      },
      files,
      totals: {
        fileCount: files.length,
        bytes: totalBytes,
        inventoryDigest: sha256(Buffer.from(canonicalJson(files))),
      },
    };

    const manifestDigest = sha256(Buffer.from(canonicalJson(manifest)));
    const closedManifest = { ...manifest, manifestDigest };
    validateManifestShape(closedManifest, {
      ...(options.testOnlyAllowNonProductionIdentity === true ? { testOnlyAllowNonProductionIdentity: true } : {}),
      nativeAuthority,
    });
    await writeFile(resolve(stagePayload, "manifest.json"), `${canonicalJson(closedManifest)}\n`, { mode: 0o644 });
    await verifyDistribution({
      binaryPath: stageBinary,
      payloadRoot: stagePayload,
      ...(options.testOnlyAllowNonProductionIdentity === undefined ? {} : { testOnlyAllowNonProductionIdentity: options.testOnlyAllowNonProductionIdentity }),
      ...(options.mode === undefined ? {} : { mode: options.mode }),
      ...(options.buildInputs === undefined ? {} : { buildInputs: options.buildInputs }),
    });

    const binaryDestination = resolve(tauriRoot, "binaries", sidecarBinary);
    const payloadDestination = resolve(tauriRoot, "sidecar-payload");
    const existingBinary = await optionalIdentity(binaryDestination, "file");
    const existingPayload = await optionalIdentity(payloadDestination, "directory");
    if (existingBinary !== null || existingPayload !== null) {
      if (existingBinary === null || existingPayload === null) throw new Error("existing generated sidecar pair is incomplete");
      await verifyDistribution({
        binaryPath: binaryDestination,
        payloadRoot: payloadDestination,
        ...(options.testOnlyAllowNonProductionIdentity === undefined ? {} : { testOnlyAllowNonProductionIdentity: options.testOnlyAllowNonProductionIdentity }),
        ...(options.mode === undefined ? {} : { mode: options.mode }),
        ...(options.buildInputs === undefined ? {} : { buildInputs: options.buildInputs }),
      });
    }
    await replaceGeneratedPair({
      binarySource: stageBinary,
      payloadSource: stagePayload,
      binaryDestination,
      payloadDestination,
    });
    if (standaloneInputs) {
      await standaloneInputs.cleanup();
      standaloneInputs = null;
    }
    await rm(stageRoot, { recursive: true, force: true });
    return {
      manifestDigest,
      fileCount: files.length,
      bytes: totalBytes,
      target: effectiveTarget.triple,
      sidecarBinary,
    };
  } catch (error) {
    if (standaloneInputs) await standaloneInputs.cleanup();
    await rm(stageRoot, { recursive: true, force: true });
    throw error;
  }
}

export const replaceGeneratedPairForTest = replaceGeneratedPair;

/** @param {VerifyDistributionOptions} options @returns {Promise<{ manifestDigest: string, fileCount: number, bytes: number }>} */
export async function verifyDistribution({
  binaryPath,
  payloadRoot,
  testOnlyAllowNonProductionIdentity = false,
  mode,
  buildInputs,
}) {
  const nativeAuthority = await sidecarAuthority(mode, buildInputs);
  await rejectSymlinkAncestors(binaryPath);
  await rejectSymlinkAncestors(payloadRoot);
  const { bytes: binaryBytes, info: binaryInfo } = await readRegular(binaryPath);
  const { bytes: manifestBytes } = await readRegular(resolve(payloadRoot, "manifest.json"), MAX_MANIFEST_BYTES);
  const rawManifest = new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes);
  const manifest = validateManifestShape(JSON.parse(rawManifest), { testOnlyAllowNonProductionIdentity, nativeAuthority });
  const { manifestDigest, ...unsigned } = manifest;
  if (canonicalJson(manifest) + "\n" !== rawManifest) throw new Error("manifest bytes are not canonical");
  if (manifestDigest !== sha256(Buffer.from(canonicalJson(unsigned)))) throw new Error("manifest self-digest is invalid");
  if (binaryInfo.size !== manifest.runtime.size || sha256(binaryBytes) !== manifest.runtime.sha256 || (binaryInfo.mode & 0o777) !== 0o755) throw new Error("sidecar runtime is invalid");
  const actualFiles = await inventory(payloadRoot);
  if (canonicalJson(actualFiles) !== canonicalJson(manifest.files)) throw new Error("sidecar payload inventory is invalid");
  const expectedOrder = [...manifest.files].sort((left, right) => asciiCompare(left.path, right.path));
  const collisionKeys = new Set(manifest.files.map((file) => file.path.normalize("NFC").toLocaleLowerCase("en-US")));
  if (canonicalJson(expectedOrder) !== canonicalJson(manifest.files) || collisionKeys.size !== manifest.files.length) throw new Error("sidecar payload paths are not sorted and unique");
  const totalBytes = actualFiles.reduce((sum, file) => sum + file.size, 0);
  if (manifest.totals.fileCount !== actualFiles.length || manifest.totals.bytes !== totalBytes
      || manifest.totals.inventoryDigest !== sha256(Buffer.from(canonicalJson(actualFiles)))) throw new Error("sidecar payload totals are invalid");

  const expectedActualInput = manifest.core.tarball
    ? { coreTarball: manifest.core.tarball, files: manifest.files }
    : { files: manifest.files };
  if (manifest.source.actualInputDigest !== sha256(Buffer.from(canonicalJson(expectedActualInput)))) throw new Error("sidecar actual input identity is invalid");

  const byPath = new Map(actualFiles.map((file) => [file.path, file]));
  /** @param {string} path @returns {FileRecord} */
  const required = (path) => {
    const file = byPath.get(path);
    if (!file) throw new Error(`required sidecar payload file is unavailable: ${path}`);
    return file;
  };

  const targetRecord = TARGETS.find((t) => t.triple === manifest.target);
  const addon = targetRecord?.addon ?? "darwin-arm64";
  const native = required(`native/directory-snapshot/prebuilds/${addon}/native-addon-posix-openat-v1.node`);
  if (nativeAuthority && required(`${nativeAuthority.prefix}/manifest.json`).sha256 !== nativeAuthority.manifestSha256) {
    throw new Error("Source-bound native manifest mismatch");
  }
  const raster = required("node_modules/@knowledge-forge-ai/tfsb-raster-resvg/package.json");
  const wasm = required("node_modules/@resvg/resvg-wasm/index_bg.wasm");
  required(ENTRYPOINT);
  if (native.sha256 !== manifest.native.sha256 || native.size !== manifest.native.size
      || raster.sha256 !== manifest.raster.packageJsonSha256 || wasm.sha256 !== manifest.resvg.wasmSha256
      || wasm.size !== manifest.resvg.wasmSize) throw new Error("sidecar consequence identity is invalid");
  for (const version of PROTOCOL_VERSIONS) {
    const suffix = version === "1.0" ? "" : `-${version}`;
    if (required(`protocol/tfsb-studio-v1/inventory${suffix}.json`).sha256 !== manifest.protocol[version].inventorySha256
        || required(`protocol/tfsb-studio-v1/requests${suffix}.schema.json`).sha256 !== manifest.protocol[version].requestsSha256
        || required(`protocol/tfsb-studio-v1/results${suffix}.schema.json`).sha256 !== manifest.protocol[version].resultsSha256) throw new Error("sidecar protocol identity is invalid");
  }
  return { manifestDigest, fileCount: actualFiles.length, bytes: manifest.totals.bytes };
}

/** @param {string} repositoryRoot @returns {Promise<void>} */
export async function cleanSidecar(repositoryRoot) {
  const studioRoot = existsSync(resolve(repositoryRoot, "apps/studio")) ? resolve(repositoryRoot, "apps/studio") : repositoryRoot;
  const tauriRoot = resolve(studioRoot, "src-tauri");
  await rm(resolve(tauriRoot, "binaries"), { recursive: true, force: true });
  await rm(resolve(tauriRoot, "sidecar-payload"), { recursive: true, force: true });
}

/** @param {string[]} argv @param {string} repositoryRoot @returns {{ repositoryRoot: string, nodePath: string, rootTarball: string, target?: string }} */
export function preparationOptions(argv, repositoryRoot) {
  const args = parseArgs(argv);
  const authTarballDir = resolve(repositoryRoot, "authenticated-inputs/core-tarball");
  const authTarballs = existsSync(authTarballDir)
    ? readdirSync(authTarballDir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(".tgz"))
    : [];
  if (authTarballs.length > 1) throw new Error("standalone sidecar core archive input is ambiguous");
  const onlyTarball = authTarballs.length === 1 ? authTarballs[0] : undefined;
  const fallbackTarball = onlyTarball ? resolve(authTarballDir, onlyTarball.name) : undefined;
  const nodePath = args.get("node") ?? process.env.TFSB_STUDIO_NODE_BINARY;
  const rootTarball = args.get("root-tarball") ?? process.env.TFSB_STUDIO_ROOT_TARBALL ?? fallbackTarball;
  if (!nodePath || !rootTarball) throw new Error("set explicit --node and --root-tarball inputs (or the documented TFSB_STUDIO_* equivalents)");
  const requestedTarget = args.get("target");
  return { repositoryRoot, nodePath: resolve(nodePath), rootTarball: resolve(rootTarball), ...(requestedTarget === undefined ? {} : { target: requestedTarget }) };
}
