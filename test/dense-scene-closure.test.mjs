// @vitest-environment node
// The dense Scene worker closure is built from pinned archives, committed, and unpacked for each build
// (docs/specs/dense-scene-production-build.md). These tests check the committed closure, the per-build
// input, and the adapter's framed protocol against the real Burst code in the closure.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDenseSceneClosure, DENSE_SCENE_DIR } from "../tools/dense-scene-build.mjs";
import { prepareDenseSceneInput, readDenseClosure } from "../tools/dense-scene-input.mjs";
import { prepareFramedScenePayload, verifyFramedScenePayload } from "../tools/framed-scene-prepare.mjs";
import { measureNixSourceRuntime } from "../tools/node-runtime-authority.mjs";
import { hostTarget as host, policyNode } from "./support/nix-source-node.mjs";

const studioRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const source = "d".repeat(64);
// Set to a directory holding the archives named in tools/dense-scene/pins.json to check the build itself.
const archives = process.env.NEBULAR_DENSE_ARCHIVES;

let root;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "nebular-dense-scene-"))); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** A copy of the dense Scene directory under a scratch studio root, for tampering. */
function scratchStudio(name) {
  const studio = join(root, name);
  cpSync(join(studioRoot, DENSE_SCENE_DIR), join(studio, DENSE_SCENE_DIR), { recursive: true });
  return studio;
}

function frame(header, body) {
  const head = Buffer.from(JSON.stringify(header));
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(head.length);
  return Buffer.concat([prefix, head, body]);
}

function request(closure, action, text, extra = {}) {
  const body = Buffer.from(text);
  return frame({ version: 1, action, length: body.length, sha256: sha256(body), ...extra }, body);
}

function run(closure, input) {
  const result = spawnSync(process.execPath, [join(closure, "bin/scene-batch.js")], { input, cwd: closure, timeout: 60_000 });
  expect(result.status).toBe(0);
  const output = result.stdout;
  const length = output.readUInt32BE();
  const header = JSON.parse(output.subarray(4, 4 + length).toString("utf8"));
  let offset = 4 + length;
  const take = (field) => {
    const bytes = output.subarray(offset, offset + field.length);
    offset += field.length;
    expect(sha256(bytes)).toBe(field.sha256);
    return bytes;
  };
  const canonical = take(header.canonicalScene);
  const svg = take(header.svg);
  take(header.previewPng);
  expect(offset).toBe(output.length);
  return { header, canonical: canonical.toString("utf8"), svg: svg.toString("utf8") };
}

describe("committed dense Scene closure", () => {
  it("matches its pins, its receipt and the adapter sources", async () => {
    const { receipt } = await readDenseClosure(studioRoot);
    expect(receipt.fileCount).toBe(98);
    expect(receipt.files.map((file) => file.path)).toContain("bin/scene-engine.mjs");
  });

  it("refuses a changed archive or an adapter edited without rebuilding", async () => {
    const studio = scratchStudio("archive");
    const archive = join(studio, DENSE_SCENE_DIR, "closure.tgz");
    const bytes = readFileSync(archive);
    bytes[bytes.length - 1] ^= 1;
    writeFileSync(archive, bytes);
    await expect(readDenseClosure(studio)).rejects.toThrow(/closure archive mismatch/);

    const edited = scratchStudio("adapter");
    writeFileSync(join(edited, DENSE_SCENE_DIR, "scene-engine.mjs"), "// edited\n", { flag: "a" });
    await expect(readDenseClosure(edited)).rejects.toThrow(/adapter differs/);
  });

  it.runIf(archives)("is reproduced byte for byte by the builder", async () => {
    const result = await buildDenseSceneClosure({
      studioRoot, archives, output: join(root, "closure.tgz"), receipt: join(root, "closure.json"), work: join(root, "work"),
    });
    expect(readFileSync(join(root, "closure.tgz"))).toEqual(readFileSync(join(studioRoot, DENSE_SCENE_DIR, "closure.tgz")));
    expect(readFileSync(join(root, "closure.json"), "utf8")).toBe(readFileSync(join(studioRoot, DENSE_SCENE_DIR, "closure.json"), "utf8"));
    expect(result.fileCount).toBe(98);
  });
});

describe("per-build dense Scene input", () => {
  it("is accepted by the framed Scene reader for every target", async () => {
    for (const target of ["aarch64-apple-darwin", "x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"]) {
      const input = await prepareDenseSceneInput({ studioRoot, sourceIdentity: source, target, work: join(root, target) });
      const manifest = JSON.parse(readFileSync(input.manifest, "utf8"));
      expect(manifest).toMatchObject({ schema: "tfsb.nebular-framed-scene-input-v1", sourceIdentity: source, target });
      expect(manifest.files).toHaveLength(98);
      expect(input.manifestSha256).toBe(sha256(readFileSync(input.manifest)));
    }
  });

  it("refuses a malformed source identity or an unknown target", async () => {
    await expect(prepareDenseSceneInput({ studioRoot, sourceIdentity: "nope", target: host ?? "aarch64-apple-darwin", work: join(root, "a") }))
      .rejects.toThrow(/source identity refused/);
    await expect(prepareDenseSceneInput({ studioRoot, sourceIdentity: source, target: "riscv64-unknown-linux-gnu", work: join(root, "b") }))
      .rejects.toThrow(/target refused/);
  });

  it.runIf(policyNode)("prepares and verifies a framed Scene payload from the real closure", async () => {
    const input = await prepareDenseSceneInput({ studioRoot, sourceIdentity: source, target: host, work: join(root, "input") });
    const node = realpathSync(policyNode);
    const nixRuntime = measureNixSourceRuntime(node, host);
    const destination = join(root, "scene-payload");
    const receipt = await prepareFramedScenePayload({
      inputsRoot: input.root, destination, node, manifest: readFileSync(input.manifest), expectedSha256: input.manifestSha256,
      sourceIdentity: source, nixRuntime,
    });
    expect(receipt.fileCount).toBe(99);
    expect(receipt.coreArchiveSha256).toBe(input.coreArchiveSha256);
    await expect(verifyFramedScenePayload(destination, receipt, source, { nixRuntime })).resolves.toBe(receipt);
  });
});

describe("dense Scene adapter", () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32" viewBox="0 0 64 32">'
    + '<rect x="4" y="4" width="24" height="16" fill="#336699"/><circle cx="44" cy="16" r="10" fill="#cc6633"/></svg>';

  it("imports, compiles and canonicalizes through the framed protocol", async () => {
    const input = await prepareDenseSceneInput({ studioRoot, sourceIdentity: source, target: host ?? "aarch64-apple-darwin", work: join(root, "input") });
    const imported = run(input.root, request(input.root, "import_svg", svg));
    expect(imported.header).toMatchObject({ version: 1, action: "import_svg", status: "success", valid: true });
    expect(imported.svg).toContain("<svg");
    const scene = imported.canonical;
    expect(JSON.parse(scene).elements.length).toBeGreaterThan(0);

    const compiled = run(input.root, request(input.root, "compile", scene));
    expect(compiled.header).toMatchObject({ action: "compile", status: "success", valid: true });
    expect(compiled.header.receipt.svgDigest).toBe(`sha256:${sha256(Buffer.from(compiled.svg))}`);
    expect(compiled.canonical).toBe(scene);

    const canonical = run(input.root, request(input.root, "canonicalize", scene));
    expect(canonical.header).toMatchObject({ action: "canonicalize", status: "success", valid: true });
    expect(canonical.canonical).toBe(scene);
  });

  it("refuses malformed frames", async () => {
    const input = await prepareDenseSceneInput({ studioRoot, sourceIdentity: source, target: host ?? "aarch64-apple-darwin", work: join(root, "input") });
    const codes = (bytes) => run(input.root, bytes).header.diagnostics.map((d) => d.code);
    expect(codes(Buffer.from([0, 0]))).toEqual(["SCENE_FRAME_INVALID"]);
    const body = Buffer.from(svg);
    expect(codes(frame({ version: 1, action: "import_svg", length: body.length, sha256: "0".repeat(64) }, body))).toEqual(["SCENE_FRAME_INVALID"]);
    expect(codes(frame({ version: 1, action: "rasterize_svg", length: body.length, sha256: sha256(body) }, body))).toEqual(["SCENE_FRAME_INVALID"]);
    expect(codes(frame({ version: 1, action: "compile", length: 8 * 1024 * 1024 + 1, sha256: sha256(body) }, body)))
      .toEqual(["SCENE_FRAME_FIELD_LIMIT"]);
  });
});
