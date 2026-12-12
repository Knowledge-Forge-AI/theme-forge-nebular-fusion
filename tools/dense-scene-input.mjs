// Build-time only. Unpacks the committed dense Scene closure for one build and
// writes the per-build framed Scene input manifest, which names the source
// identity and target and so cannot be committed in the tree it describes
// (docs/specs/dense-scene-production-build.md).
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DENSE_CLOSURE_SCHEMA, DENSE_SCENE_DIR, checkClosureFiles, inventory, readDensePins } from "./dense-scene-build.mjs";
import { readFramedSceneManifest } from "./framed-scene-prepare.mjs";
import { NODE_RELEASE_IDENTITY } from "./node-runtime-authority.mjs";

export const FRAMED_SCENE_INPUT_SCHEMA = "tfsb.nebular-framed-scene-input-v1";
export const FRAMED_SCENE_BUILD_INPUT_SCHEMA = "nebular-framed-scene-build-input-v1";
const DIGEST = /^[a-f0-9]{64}$/u;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

/** Reads the committed closure receipt and checks it against the pins and the archive bytes. */
export async function readDenseClosure(studioRoot) {
  const directory = join(studioRoot, DENSE_SCENE_DIR);
  const receipt = JSON.parse(await readFile(join(directory, "closure.json"), "utf8"));
  ensure(receipt?.schema === DENSE_CLOSURE_SCHEMA && Array.isArray(receipt.files), "dense Scene closure receipt refused");
  const pins = await readDensePins(studioRoot);
  const core = pins.archives.find(archive => archive.key === "core");
  ensure(receipt.coreArchiveSha256 === core.sha256, "dense Scene closure was built from a different Burst archive");
  ensure(JSON.stringify(receipt.inputs) === JSON.stringify(pins.archives.map(({ key, package: name, version, bytes, sha256 }) =>
    ({ key, package: name, version, bytes, sha256 }))), "dense Scene closure inputs differ from the pins");
  checkClosureFiles(receipt.files);
  ensure(receipt.fileCount === receipt.files.length && receipt.bytes === receipt.files.reduce((sum, file) => sum + file.bytes, 0),
    "dense Scene closure totals mismatch");
  const archive = await readFile(join(directory, "closure.tgz"));
  ensure(archive.length === receipt.archive.bytes && hash(archive) === receipt.archive.sha256, "dense Scene closure archive mismatch");
  for (const name of ["scene-batch.js", "scene-engine.mjs"]) {
    const source = await readFile(join(directory, name));
    ensure(receipt.files.find(file => file.path === `bin/${name}`)?.sha256 === hash(source),
      `dense Scene closure adapter differs from ${DENSE_SCENE_DIR}/${name}; rebuild the closure`);
  }
  return { receipt, archivePath: join(directory, "closure.tgz") };
}

/**
 * @param {{ studioRoot: string, sourceIdentity: string, target: string, work: string }} options
 * @returns {Promise<{ schema: string, root: string, manifest: string, manifestSha256: string, coreArchiveSha256: string }>}
 */
export async function prepareDenseSceneInput({ studioRoot, sourceIdentity, target, work }) {
  ensure(DIGEST.test(sourceIdentity), "dense Scene source identity refused");
  ensure(Object.hasOwn(NODE_RELEASE_IDENTITY.targets, target), "dense Scene target refused");
  const { receipt, archivePath } = await readDenseClosure(studioRoot);
  await mkdir(work, { recursive: false });
  const root = join(work, "closure");
  execFileSync("python3", ["-I", "-c", String.raw`
import pathlib,sys,tarfile
p=pathlib.Path(sys.argv[2]);p.mkdir(parents=False,exist_ok=False)
with tarfile.open(sys.argv[1],'r:gz') as t:
 members=t.getmembers();seen=set()
 for m in members:
  parts=m.name.split('/')
  if any(x in ('','.','..') for x in parts) or '\\' in m.name or not m.isfile(): raise ValueError('invalid closure member')
  key=m.name.casefold()
  if key in seen or len(seen)>=256: raise ValueError('closure member refused')
  seen.add(key)
 for m in members:
  target=p.joinpath(*m.name.split('/'));target.parent.mkdir(parents=True,exist_ok=True)
  with t.extractfile(m) as source,target.open('xb') as out: out.write(source.read())
`, archivePath, root], { stdio: "pipe", timeout: 30_000 });
  const files = await inventory(root);
  ensure(JSON.stringify(files) === JSON.stringify(receipt.files), "dense Scene closure contents differ from its receipt");
  const manifestText = JSON.stringify({
    schema: FRAMED_SCENE_INPUT_SCHEMA, sourceIdentity, target, coreArchiveSha256: receipt.coreArchiveSha256, files,
  });
  const manifest = join(work, "framed-scene-input.json");
  await writeFile(manifest, manifestText, { flag: "wx", mode: 0o644 });
  const manifestSha256 = hash(Buffer.from(manifestText));
  await readFramedSceneManifest(manifest, { manifestSha256, coreArchiveSha256: receipt.coreArchiveSha256, sourceIdentity, target });
  return { schema: FRAMED_SCENE_BUILD_INPUT_SCHEMA, root, manifest, manifestSha256, coreArchiveSha256: receipt.coreArchiveSha256 };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [sourceIdentity, target, work] = process.argv.slice(2);
  if (!sourceIdentity || !target || !work || process.argv.length !== 5) {
    throw new Error("Usage: node tools/dense-scene-input.mjs <source identity> <target triple> <fresh work directory>");
  }
  const studioRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  console.log(JSON.stringify(await prepareDenseSceneInput({ studioRoot, sourceIdentity, target, work: resolve(work) }), null, 2));
}
