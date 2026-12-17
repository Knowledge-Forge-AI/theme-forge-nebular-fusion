// Build-time only. Builds the dense ("framed") Scene worker closure from the
// archives pinned in tools/dense-scene/pins.json and writes it as a
// deterministic tarball plus a receipt (docs/specs/dense-scene-production-build.md).
// Application startup never runs this tool.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SCENE_ROOT_PACKAGE_TEXT } from "./framed-scene-prepare.mjs";

export const DENSE_SCENE_DIR = "tools/dense-scene";
export const DENSE_CLOSURE_SCHEMA = "nebular-dense-scene-closure-v1";
const PINS_SCHEMA = "nebular-dense-scene-pins-v1";
const CORE_KEY = "core";
const ADAPTER_FILES = ["scene-batch.js", "scene-engine.mjs", "scene-webp-worker.mjs"];
export const RENDERER = "node_modules/@resvg/resvg-wasm/index_bg.wasm";
export const RENDERER_SHA256 = "22bf6e9f9a100d972da0411a69c5ba504367fc1fa87b3b64e3f35e53926d2d70";
export const MAX_FILES = 256;
export const MAX_BYTES = 8 * 1024 * 1024;
const MTIME = 1704067200;
const DIGEST = /^[a-f0-9]{64}$/u;

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const integrity = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

/**
 * Extracts one npm package archive. Every member is reviewed before any is
 * written: no links, special files or path escapes.
 * @param {string} archive @param {string} destination @returns {Promise<void>}
 */
export async function extract(archive, destination) {
  execFileSync("python3", ["-c", String.raw`
import pathlib,sys,tarfile
p=pathlib.Path(sys.argv[2]);p.mkdir(parents=True,exist_ok=False)
with tarfile.open(sys.argv[1],'r:gz') as t:
 members=t.getmembers();seen=set();total=0
 for m in members:
  parts=m.name.split('/')
  if parts[0]!='package' or any(x in ('','.','..') for x in parts) or '\\' in m.name or not m.isfile(): raise ValueError('invalid package archive')
  key=m.name.casefold()
  if key in seen: raise ValueError('duplicate package member')
  seen.add(key);total+=m.size
  if total>32*1024*1024 or len(seen)>2000: raise ValueError('package archive exceeds limit')
 for m in members:
  target=p.joinpath(*m.name.split('/')[1:]);target.parent.mkdir(parents=True,exist_ok=True)
  with t.extractfile(m) as source,target.open('xb') as out: out.write(source.read())
`, archive, destination], { stdio: "pipe", timeout: 10_000 });
}

/** The core package.json the workers see: only the scene and WebP exports, no install scripts. */
export function corePackageText(version) {
  return `${JSON.stringify({
    name: "@knowledge-forge-ai/theme-forge-stellar-burst", version, type: "module",
    license: "AGPL-3.0-or-later", exports: {
      "./scene/v1": "./dist/scene/index.js",
      "./illustration/derivative": "./dist/illustration/derivative.js",
    },
  }, null, 2)}\n`;
}

/** @param {string} studioRoot */
export async function readDensePins(studioRoot) {
  const pins = JSON.parse(await readFile(join(studioRoot, DENSE_SCENE_DIR, "pins.json"), "utf8"));
  ensure(pins?.schema === PINS_SCHEMA && Array.isArray(pins.archives) && Array.isArray(pins.coreMembers),
    "dense Scene pins schema refused");
  const keys = new Set();
  for (const archive of pins.archives) {
    ensure(typeof archive.key === "string" && !keys.has(archive.key) && typeof archive.package === "string"
      && typeof archive.version === "string" && /^[a-zA-Z0-9@._-]+\.tgz$/u.test(archive.file)
      && Number.isSafeInteger(archive.bytes) && archive.bytes > 0 && DIGEST.test(archive.sha256),
    `dense Scene pin refused: ${archive.key}`);
    keys.add(archive.key);
  }
  ensure(keys.has(CORE_KEY), "dense Scene pins lack the Burst core");
  ensure(pins.coreMembers.every(member => typeof member === "string" && /^[a-zA-Z0-9._/-]+$/u.test(member)
    && !member.split("/").some(part => part === "" || part === "." || part === "..") && member !== "package.json"),
  "dense Scene core member refused");
  return pins;
}

/** @param {string} root @returns {Promise<Array<{ path: string, bytes: number, sha256: string }>>} */
export async function inventory(root) {
  const files = [];
  async function walk(directory, prefix) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const relative = prefix + entry.name;
      if (entry.isDirectory()) await walk(path, `${relative}/`);
      else {
        ensure(entry.isFile() && (await lstat(path)).isFile(), `dense Scene closure member is not a regular file: ${relative}`);
        const bytes = await readFile(path);
        files.push({ path: relative, bytes: bytes.length, sha256: hash(bytes) });
      }
    }
  }
  await walk(root, "");
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  return files;
}

/** Checks a closure inventory against the limits framed-scene-prepare.mjs enforces. */
export function checkClosureFiles(files) {
  ensure(files.length > 0 && files.length <= MAX_FILES, "dense Scene closure file count refused");
  const total = files.reduce((sum, file) => sum + file.bytes, 0);
  ensure(total <= MAX_BYTES, "dense Scene closure exceeds the payload bound");
  for (const required of ["bin/scene-batch.js", "bin/scene-engine.mjs", "bin/scene-webp-worker.mjs", "package.json",
    "node_modules/@knowledge-forge-ai/theme-forge-stellar-burst/package.json", RENDERER]) {
    ensure(files.some(file => file.path === required), `dense Scene closure lacks ${required}`);
  }
  ensure(files.find(file => file.path === RENDERER).sha256 === RENDERER_SHA256, "dense Scene renderer identity mismatch");
  return total;
}

/**
 * @param {{ studioRoot: string, archives: string, output: string, receipt: string, work: string }} options
 */
export async function buildDenseSceneClosure({ studioRoot, archives, output, receipt, work }) {
  const pins = await readDensePins(studioRoot);
  await mkdir(work, { recursive: false });
  const extracted = new Map();
  const inputs = [];
  for (const archive of pins.archives) {
    const path = join(archives, archive.file);
    const bytes = await readFile(path);
    ensure(bytes.length === archive.bytes && hash(bytes) === archive.sha256, `dense Scene archive mismatch: ${archive.file}`);
    if (archive.integrity !== undefined) ensure(integrity(bytes) === archive.integrity, `dense Scene integrity mismatch: ${archive.file}`);
    const destination = join(work, `archive-${archive.key}`);
    await extract(path, destination);
    const metadata = JSON.parse(await readFile(join(destination, "package.json"), "utf8"));
    ensure(metadata.name === archive.package && metadata.version === archive.version, `dense Scene package identity mismatch: ${archive.file}`);
    extracted.set(archive.key, destination);
    inputs.push({ key: archive.key, package: archive.package, version: archive.version, bytes: archive.bytes, sha256: archive.sha256 });
  }

  const tree = join(work, "tree");
  await mkdir(join(tree, "bin"), { recursive: true });
  await writeFile(join(tree, "package.json"), SCENE_ROOT_PACKAGE_TEXT, { flag: "wx" });
  for (const name of ADAPTER_FILES) await copyFile(join(studioRoot, DENSE_SCENE_DIR, name), join(tree, "bin", name));

  for (const archive of pins.archives) {
    const target = join(tree, "node_modules", archive.package);
    if (archive.key === CORE_KEY) {
      for (const member of pins.coreMembers) {
        await mkdir(dirname(join(target, member)), { recursive: true });
        await copyFile(join(extracted.get(CORE_KEY), member), join(target, member));
      }
      await writeFile(join(target, "package.json"), corePackageText(archive.version), { flag: "wx" });
    } else {
      for (const file of await inventory(extracted.get(archive.key))) {
        await mkdir(dirname(join(target, file.path)), { recursive: true });
        await copyFile(join(extracted.get(archive.key), file.path), join(target, file.path));
      }
    }
  }

  const files = await inventory(tree);
  const bytes = checkClosureFiles(files);
  execFileSync("python3", ["-I", "-c", String.raw`
import gzip,pathlib,sys,tarfile
r=pathlib.Path(sys.argv[1]);m=int(sys.argv[3])
with open(sys.argv[2],'xb') as raw,gzip.GzipFile(filename='',mode='wb',fileobj=raw,mtime=m) as gz,tarfile.open(fileobj=gz,mode='w',format=tarfile.PAX_FORMAT) as t:
 for p in sorted((x for x in r.rglob('*') if x.is_file()),key=lambda x:x.relative_to(r).as_posix()):
  i=tarfile.TarInfo(p.relative_to(r).as_posix());i.size=p.stat().st_size;i.mode=0o644;i.mtime=m;i.uname='';i.gname=''
  with p.open('rb') as f:t.addfile(i,f)
`, tree, output, String(MTIME)], { stdio: "pipe", timeout: 30_000 });
  const archiveBytes = await readFile(output);
  const core = pins.archives.find(archive => archive.key === CORE_KEY);
  const result = {
    schema: DENSE_CLOSURE_SCHEMA,
    archive: { bytes: archiveBytes.length, sha256: hash(archiveBytes) },
    coreArchiveSha256: core.sha256,
    inputs,
    fileCount: files.length,
    bytes,
    files,
  };
  await writeFile(receipt, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
  return result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [archives, output, receipt, work] = process.argv.slice(2);
  if (!archives || !output || !receipt || !work || process.argv.length !== 6) {
    throw new Error("Usage: node tools/dense-scene-build.mjs <archive directory> <output .tgz> <receipt .json> <fresh work directory>");
  }
  const studioRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const result = await buildDenseSceneClosure({ studioRoot, archives: resolve(archives), output: resolve(output), receipt: resolve(receipt), work: resolve(work) });
  console.log(JSON.stringify({ archive: result.archive, fileCount: result.fileCount, bytes: result.bytes }));
}
