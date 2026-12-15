#!/usr/bin/env node
// Assembles Nebular's GitHub Release from a clean checkout of its tag, the
// release-candidate run dispatched on that commit, and the CI supply-chain
// evidence of the staging -> main promotion that produced it.
//
// RS9 authenticates the tauri-desktop-archive.v1alpha1 files (.rs9/releases.toml):
//   theme-forge-nebular-fusion-v<version>-<triple>[.app].tar.gz   (each lane's raw archive)
//   knowledge-forge-ai-theme-forge-nebular-fusion-<version>.tgz  (npm wrapper, built here)
//   PROVENANCE.json, nebular.spdx.json, THIRD_PARTY_NOTICES.md, SHA256SUMS
// and the release also carries each lane's npm platform package, the source
// archive, the CycloneDX SBOM, and the run's sealed evidence.
//
// Usage, from a clean checkout of v<version>:
//   gh run download <release-candidate run> -D <rc dir>         (three lanes and the index)
//   gh run download <promotion CI run> -n supply-chain-artifacts -D <ci dir>
//   node tools/release-assets.mjs --rc <rc dir> --ci <ci dir> --out <empty dir>
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

export const PRODUCT = "theme-forge-nebular-fusion";
export const PACKAGE = `@knowledge-forge-ai/${PRODUCT}`;
export const REPOSITORY = `Knowledge-Forge-AI/${PRODUCT}`;
/** Release lanes, in release order, with the platform key the npm launcher uses. */
export const LANES = Object.freeze([
  { lane: "macos-arm64", platform: "darwin-arm64", notices: "Theme Forge Nebular Fusion.app/Contents/Resources/release-notices/THIRD-PARTY-NOTICES.md" },
  { lane: "linux-arm64", platform: "linux-arm64", notices: `${PRODUCT}/lib/${PRODUCT}/release-notices/THIRD-PARTY-NOTICES.md` },
  { lane: "linux-x64", platform: "linux-x64", notices: `${PRODUCT}/lib/${PRODUCT}/release-notices/THIRD-PARTY-NOTICES.md` },
]);
const LEGAL = ["LICENSE", "NOTICE"];

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = (value) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);

/** Reads regular file members from a gzipped tarball, honoring ustar prefixes and pax paths. */
export function tarMembers(tgz, wanted) {
  const tar = gunzipSync(tgz);
  const found = new Map();
  let paxPath;
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) => header.subarray(start, start + length).toString("utf8").replace(/\0.*$/s, "");
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1) || "0";
    const body = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      for (const record of body.toString("utf8").split("\n")) {
        const match = /^\d+ path=(.*)$/s.exec(record);
        if (match) paxPath = match[1];
      }
      continue;
    }
    const name = paxPath ?? (field(345, 155) ? `${field(345, 155)}/` : "") + field(0, 100);
    paxPath = undefined;
    if ((type === "0" || type === "\0") && wanted.includes(name)) {
      if (found.has(name)) throw new Error(`${name} appears twice in the archive`);
      found.set(name, Buffer.from(body));
    }
  }
  for (const name of wanted) if (!found.has(name)) throw new Error(`${name} is missing from the archive`);
  return found;
}

/** Copies a CI job's files, checking each against that job's artifact manifest and receipt. */
export function verifiedJob(dir, job, tree, wanted) {
  const manifest = JSON.parse(readFileSync(join(dir, "artifact-manifest.json"), "utf8"));
  if (manifest.schema !== "tfsb.ci-job-artifact-manifest" || manifest.status !== "pass" || manifest.job !== job) {
    throw new Error(`${dir}: not a passing ${job} artifact manifest`);
  }
  const files = { "artifact-manifest.json": readFileSync(join(dir, "artifact-manifest.json")) };
  for (const path of ["receipt.json", ...wanted]) {
    const bytes = readFileSync(join(dir, path));
    const entry = manifest.artifacts.find((artifact) => artifact.path === path);
    if (!entry || entry.sha256 !== sha256(bytes) || entry.size !== bytes.length) {
      throw new Error(`${dir}/${path} does not match its artifact manifest`);
    }
    files[path] = bytes;
  }
  const receipt = JSON.parse(files["receipt.json"].toString("utf8"));
  if (receipt.schema !== "tfsb.ci-exact-head-receipt" || receipt.status !== "pass" || receipt.checkout?.tree !== tree) {
    throw new Error(`${dir}/receipt.json does not record a passing checkout of tree ${tree}`);
  }
  return files;
}

/** Checks the run index: a passing, retained release-candidate run of this commit with every lane qualified. */
export function verifiedIndex(index, { commit, version }) {
  if (index.schema !== "nebular.native-rc-index-v1" || index.status !== "pass" || index.releaseCandidate !== true) {
    throw new Error("rc-index.json is not a passing release-candidate run");
  }
  if (index.source?.sha !== commit || index.source?.version !== version) {
    throw new Error(`rc-index.json is not a run of ${commit} at version ${version}`);
  }
  for (const { lane } of LANES) {
    if (!index.passed?.includes(lane)) throw new Error(`rc-index.json does not qualify ${lane}`);
  }
  return Object.fromEntries(LANES.map(({ lane }) => [lane, index.lanes.find((entry) => entry.lane === lane)]));
}

/** Reads one lane's sealed evidence and candidate files, checking them against the index, the tag and each other. */
export function verifiedLane(dir, entry, { commit, tree, version }) {
  const evidenceBytes = readFileSync(join(dir, "evidence", "rc-evidence.json"));
  if (sha256(evidenceBytes) !== entry.evidenceSha256) throw new Error(`${entry.lane}: rc-evidence.json differs from the index`);
  const evidence = JSON.parse(evidenceBytes.toString("utf8"));
  if (evidence.schema !== "nebular.native-rc-evidence-v1" || evidence.status !== "pass" || evidence.lane !== entry.lane) {
    throw new Error(`${entry.lane}: evidence is not a passing seal of this lane`);
  }
  if (evidence.source?.commit !== commit || evidence.source?.tree !== tree) {
    throw new Error(`${entry.lane}: evidence seals ${evidence.source?.commit}, not the tag commit ${commit}`);
  }
  const candidate = evidence.candidate;
  if (candidate?.version !== version) throw new Error(`${entry.lane}: candidate is not version ${version}`);
  const files = {};
  for (const part of [candidate.raw, candidate.npm]) {
    const bytes = readFileSync(join(dir, "candidate", part.filename));
    if (sha256(bytes) !== part.sha256 || bytes.length !== part.size) {
      throw new Error(`${entry.lane}: ${part.filename} differs from its sealed evidence`);
    }
    files[part.filename] = bytes;
  }
  if (candidate.raw.executableSha256 !== candidate.executableSha256) throw new Error(`${entry.lane}: executable digests disagree`);
  return { evidenceBytes, evidence, files };
}

/** The wrapper's payload bindings: each platform package's manifest digest, as the launcher checks it. */
export function wrapperBindings(version, lanes) {
  return {
    schema: "tfsb.nebular-wrapper-bindings-v1",
    version,
    targets: Object.fromEntries(LANES.map(({ lane, platform }) => [platform, lanes[lane].evidence.candidate.packageManifestSha256])),
  };
}

/** One notices file covering every platform: each archive's shipped notices, verbatim, under its own heading. */
export function combinedNotices(version, notices) {
  const parts = [
    `# Theme Forge Nebular Fusion ${version}: third-party notices\n`,
    "Each platform archive ships its own notices, because the Rust crates compiled",
    "differ by target. They are reproduced below, unchanged, one section per archive.\n",
  ];
  for (const { lane, archive, bytes } of notices) {
    parts.push(`## ${lane} (${archive})\n`, `SHA-256 of the shipped file: ${sha256(bytes)}\n`, bytes.toString("utf8").trimEnd(), "");
  }
  return Buffer.from(`${parts.join("\n")}\n`);
}

export function provenance({ commit, tree, tag, files, candidates, run, wrapper }) {
  for (const [name, value] of [["commit", commit], ["tree", tree]]) {
    if (!/^[0-9a-f]{40}$/.test(value)) throw new Error(`${name} must be a full SHA-1`);
  }
  const assets = Object.keys(files).sort().map((name) => ({ name, sha256: sha256(files[name]), size: files[name].length }));
  return json({ assets, candidates, release: { mergedMainTree: tree, repository: REPOSITORY, tag, tagTarget: commit }, releaseCandidateRun: run, wrapper });
}

export function sha256sums(files) {
  return Object.keys(files).sort().map((name) => `${sha256(files[name])}  ${name}\n`).join("");
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

/** Packs the npm wrapper from the tagged package directory plus the tagged legal files and the payload bindings. */
function packWrapper(version, bindings) {
  const work = mkdtempSync(join(tmpdir(), "nebular-wrapper-"));
  try {
    const dir = join(work, "package");
    cpSync("packages/nebular-fusion-npm", dir, { recursive: true });
    for (const name of LEGAL) cpSync(name, join(dir, name));
    writeFileSync(join(dir, "payload-bindings.json"), json(bindings));
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (manifest.name !== PACKAGE || manifest.version !== version) throw new Error("npm wrapper is not this version");
    for (const { platform } of LANES) {
      if (manifest.optionalDependencies?.[`${PACKAGE}-${platform}`] !== version) throw new Error(`npm wrapper does not depend on ${platform} ${version}`);
    }
    const out = join(work, "out");
    mkdirSync(out);
    const [packed] = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", out], { cwd: dir, encoding: "utf8" }));
    const npmVersion = execFileSync("npm", ["--version"], { encoding: "utf8" }).trim();
    return { name: packed.filename, bytes: readFileSync(join(out, packed.filename)), npmVersion, integrity: packed.integrity };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function option(argv, name) {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}

function main(argv) {
  const [rc, ci, out] = ["--rc", "--ci", "--out"].map((name) => option(argv, name));
  if (!rc || !ci || !out || argv.length !== 6) throw new Error("usage: release-assets.mjs --rc <rc dir> --ci <ci dir> --out <empty dir>");
  mkdirSync(out, { recursive: true });
  if (readdirSync(out).length) throw new Error(`${out} is not empty`);

  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  const tag = `v${version}`;
  if (git("status", "--porcelain", "--untracked-files=no")) throw new Error("tracked files have local changes");
  const commit = git("rev-parse", "HEAD");
  if (git("rev-parse", `${tag}^{commit}`) !== commit) throw new Error(`HEAD is not ${tag}`);
  const tree = git("rev-parse", "HEAD^{tree}");
  const identity = { commit, tree, version };

  const indexDir = readdirSync(rc).filter((name) => name.startsWith("nebular-rc-index-"));
  if (indexDir.length !== 1) throw new Error(`${rc} must hold exactly one nebular-rc-index-* directory`);
  const indexBytes = readFileSync(join(rc, indexDir[0], "rc-index.json"));
  const index = JSON.parse(indexBytes.toString("utf8"));
  const entries = verifiedIndex(index, identity);
  const lanes = Object.fromEntries(LANES.map(({ lane }) => [lane, verifiedLane(join(rc, entries[lane].artifact.name), entries[lane], identity)]));

  const legal = Object.fromEntries(LEGAL.map((name) => [name, readFileSync(name)]));
  const notices = [];
  for (const { lane, notices: path } of LANES) {
    const raw = lanes[lane].evidence.candidate.raw.filename;
    const root = raw.endsWith(".app.tar.gz") ? "Theme Forge Nebular Fusion.app/Contents/Resources/" : `${PRODUCT}/`;
    const members = tarMembers(lanes[lane].files[raw], [path, ...LEGAL.map((name) => root + name)]);
    for (const name of LEGAL) {
      if (!members.get(root + name).equals(legal[name])) throw new Error(`${raw}: ${name} differs from the tagged ${name}`);
    }
    notices.push({ lane, archive: raw, bytes: members.get(path) });
  }

  const chain = verifiedJob(join(ci, "supply-chain-artifacts"), "supply-chain", tree, ["nebular-fusion.spdx.json", "nebular-fusion.cdx.json"]);
  const spdx = JSON.parse(chain["nebular-fusion.spdx.json"].toString("utf8"));
  if (!/^SPDX-\d+\.\d+$/.test(spdx.spdxVersion ?? "")) throw new Error("CI SBOM is not an SPDX document");

  const bindings = wrapperBindings(version, lanes);
  const wrapper = packWrapper(version, bindings);
  if (wrapper.name !== `knowledge-forge-ai-${PRODUCT}-${version}.tgz`) throw new Error(`unexpected wrapper name ${wrapper.name}`);
  const packedBindings = tarMembers(wrapper.bytes, ["package/payload-bindings.json"]).get("package/payload-bindings.json");
  if (!packedBindings.equals(json(bindings))) throw new Error("packed wrapper bindings differ");

  const files = {};
  for (const { lane } of LANES) {
    Object.assign(files, lanes[lane].files);
    files[`nebular-rc-evidence-${lane}.json`] = lanes[lane].evidenceBytes;
  }
  Object.assign(files, {
    [wrapper.name]: wrapper.bytes,
    [`${PRODUCT}-v${version}-source.tar.gz`]: execFileSync("git", ["-c", "tar.umask=0022", "archive", "--format=tar.gz", `--prefix=${PRODUCT}-${version}/`, tag], { maxBuffer: 1 << 30 }),
    "THIRD_PARTY_NOTICES.md": combinedNotices(version, notices),
    "nebular.spdx.json": chain["nebular-fusion.spdx.json"],
    "nebular.cdx.json": chain["nebular-fusion.cdx.json"],
    "supply-chain.receipt.json": chain["receipt.json"],
    "supply-chain.artifact-manifest.json": chain["artifact-manifest.json"],
    "nebular-rc-index.json": indexBytes,
  });
  const candidates = LANES.map(({ lane, platform }) => {
    const candidate = lanes[lane].evidence.candidate;
    return {
      lane, platform,
      raw: { name: candidate.raw.filename, sha256: candidate.raw.sha256, size: candidate.raw.size },
      npm: { name: candidate.npm.filename, sha256: candidate.npm.sha256, size: candidate.npm.size, integrity: candidate.npm.integrity },
      executableSha256: candidate.executableSha256,
      packageManifestSha256: candidate.packageManifestSha256,
      manualConfirmationRequired: entries[lane].manualConfirmationRequired === true,
    };
  });
  const run = {
    runId: index.source.runId, runAttempt: index.source.runAttempt,
    artifacts: LANES.map(({ lane }) => ({ lane, name: entries[lane].artifact.name, id: entries[lane].artifact.id, digest: entries[lane].artifact.digest })),
  };
  files["PROVENANCE.json"] = provenance({ commit, tree, tag, files, candidates, run, wrapper: { name: wrapper.name, npmVersion: wrapper.npmVersion, integrity: wrapper.integrity } });
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(out, name), bytes);
  writeFileSync(join(out, "SHA256SUMS"), sha256sums(files));
  process.stdout.write(sha256sums(files));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`release-assets: ${error.message}\n`);
    process.exit(1);
  }
}
