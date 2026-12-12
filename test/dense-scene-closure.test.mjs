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
  // rasterize_svg replies carry the export PNG as a fourth body.
  const raster = header.rasterPng === undefined ? undefined : take(header.rasterPng);
  expect(offset).toBe(output.length);
  return { header, canonical: canonical.toString("utf8"), svg: svg.toString("utf8"), raster };
}

describe("committed dense Scene closure", () => {
  it("matches its pins, its receipt and the adapter sources", async () => {
    const { receipt } = await readDenseClosure(studioRoot);
    expect(receipt.fileCount).toBe(102);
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
    expect(result.fileCount).toBe(102);
  });
});

describe("per-build dense Scene input", () => {
  it("is accepted by the framed Scene reader for every target", async () => {
    for (const target of ["aarch64-apple-darwin", "x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"]) {
      const input = await prepareDenseSceneInput({ studioRoot, sourceIdentity: source, target, work: join(root, target) });
      const manifest = JSON.parse(readFileSync(input.manifest, "utf8"));
      expect(manifest).toMatchObject({ schema: "tfsb.nebular-framed-scene-input-v1", sourceIdentity: source, target });
      expect(manifest.files).toHaveLength(102);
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
    expect(receipt.fileCount).toBe(103);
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

  it("renders a compiled SVG to a full-size PNG bound to its digest", async () => {
    const input = await prepareDenseSceneInput({ studioRoot, sourceIdentity: source, target: host ?? "aarch64-apple-darwin", work: join(root, "input") });
    const imported = run(input.root, request(input.root, "import_svg", svg));
    const compiled = run(input.root, request(input.root, "compile", imported.canonical));
    const digest = compiled.header.receipt.svgDigest;
    const { width, height } = compiled.header.receipt.artboard;

    const rendered = run(input.root, request(input.root, "rasterize_svg", compiled.svg, { expectedSvgDigest: digest }));
    expect(rendered.header).toMatchObject({ action: "rasterize_svg", status: "success", valid: true, diagnostics: [] });
    expect(rendered.header.raster).toMatchObject({ mime: "image/png", width, height, svgDigest: digest });
    expect(rendered.header.raster.sha256).toBe(`sha256:${sha256(rendered.raster)}`);
    expect(rendered.raster.subarray(1, 4).toString("latin1")).toBe("PNG");
    expect([rendered.raster.readUInt32BE(16), rendered.raster.readUInt32BE(20)]).toEqual([width, height]);
    expect(rendered.canonical).toBe("");
    expect(rendered.svg).toBe("");
    // The same SVG renders to the same bytes.
    const again = run(input.root, request(input.root, "rasterize_svg", compiled.svg, { expectedSvgDigest: digest }));
    expect(again.raster).toEqual(rendered.raster);

    const refused = (text, extra) => {
      const reply = run(input.root, request(input.root, "rasterize_svg", text, extra));
      expect(reply.header).toMatchObject({ action: "rasterize_svg", valid: false });
      expect(reply.raster).toHaveLength(0);
      return reply.header.diagnostics.map((d) => d.code);
    };
    expect(refused(compiled.svg, { expectedSvgDigest: `sha256:${"0".repeat(64)}` })).toEqual(["SCENE_RASTER_SVG_DIGEST_MISMATCH"]);
    expect(refused(compiled.svg, {})).toEqual(["SCENE_FRAME_INVALID"]);
    expect(refused(compiled.svg, { expectedSvgDigest: "0".repeat(64) })).toEqual(["SCENE_FRAME_INVALID"]);
    // Other actions keep three bodies.
    expect(compiled.raster).toBeUndefined();
  });

  it("splits a path at a gap between contours and refuses a cut through one", async () => {
    const input = await prepareDenseSceneInput({ studioRoot, sourceIdentity: source, target: host ?? "aarch64-apple-darwin", work: join(root, "input") });
    const compound = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="16" viewBox="0 0 32 16">'
      + '<path id="compound" d="M0 0H9V10H0Z M20 0H29V10H20Z" fill="#101010"/></svg>';
    const imported = run(input.root, request(input.root, "import_svg", compound));
    expect(imported.header.valid).toBe(true);
    const scene = imported.canonical;

    const split = run(input.root, request(input.root, "split_path", scene, {
      compactPaths: false, splitPath: { id: "compound", newId: "left", cutX: 15 },
    }));
    expect(split.header).toMatchObject({ action: "split_path", status: "success", valid: true });
    const ids = JSON.parse(split.canonical).elements.map((element) => element.id);
    expect(ids).toEqual(expect.arrayContaining(["left", "compound"]));
    expect(split.header.receipt.svgDigest).toBe(`sha256:${sha256(Buffer.from(split.svg))}`);

    const through = run(input.root, request(input.root, "split_path", scene, {
      splitPath: { id: "compound", newId: "left", cutX: 5 },
    }));
    expect(through.header).toMatchObject({ action: "split_path", valid: false });
    expect(through.svg).toBe("");

    const codes = (extra) => run(input.root, request(input.root, "split_path", scene, extra)).header.diagnostics.map((d) => d.code);
    expect(codes({})).toEqual(["SCENE_FRAME_INVALID"]);
    expect(codes({ splitPath: { id: "compound", newId: "left", cutX: 15, cutY: 2 } })).toEqual(["SCENE_FRAME_INVALID"]);
    expect(codes({ splitPath: { id: "compound", newId: "left", cutX: 1.5 } })).toEqual(["SCENE_FRAME_INVALID"]);
    expect(codes({ dryRun: true, splitPath: { id: "compound", newId: "left", cutX: 15 } })).toEqual(["SCENE_FRAME_INVALID"]);
    const compiled = run(input.root, request(input.root, "compile", scene, { splitPath: { id: "compound", newId: "left", cutX: 15 } }));
    expect(compiled.header.diagnostics.map((d) => d.code)).toEqual(["SCENE_FRAME_INVALID"]);
  });

  it("answers a suggestion request with one compact JSON reply", async () => {
    const input = await prepareDenseSceneInput({ studioRoot, sourceIdentity: source, target: host ?? "aarch64-apple-darwin", work: join(root, "input") });
    const compound = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="16" viewBox="0 0 32 16">'
      + '<path id="compound" d="M0 0H9V10H0Z M20 0H29V10H20Z" fill="#101010"/></svg>';
    const scene = run(input.root, request(input.root, "import_svg", compound)).canonical;
    const reply = (extra) => {
      const result = spawnSync(process.execPath, [join(input.root, "bin/scene-batch.js")], {
        input: request(input.root, "suggest_path_splits", scene, extra), cwd: input.root, timeout: 60_000,
      });
      expect(result.status).toBe(0);
      expect(result.stdout.length).toBeLessThanOrEqual(8 * 1024);
      return JSON.parse(result.stdout.toString("utf8"));
    };

    const found = reply({ suggestPathId: "compound" });
    expect(found).toMatchObject({ status: "success", action: "suggest_path_splits", valid: true, diagnostics: [] });
    expect(found.suggestions.pathId).toBe("compound");
    expect(found.suggestions.vertical.available).toBe(1);
    expect(found.suggestions.vertical.candidates[0]).toMatchObject({ beforeContours: 1, afterContours: 1 });
    expect(found.suggestions.horizontal).toEqual({ available: 0, candidates: [] });

    expect(reply({ suggestPathId: "missing" }).diagnostics.map((d) => d.code)).toEqual(["SCENE_SUGGESTION_PATH_UNAVAILABLE"]);
    expect(reply({}).diagnostics.map((d) => d.code)).toEqual(["SCENE_REQUEST_INVALID"]);
    expect(reply({ suggestPathId: "compound", compactPaths: true }).diagnostics.map((d) => d.code)).toEqual(["SCENE_REQUEST_INVALID"]);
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

describe("dense Scene WebP helper", () => {
  // Set to an ImageMagick 7 `magick` to check inspection against a real install.
  const magick = process.env.NEBULAR_TEST_MAGICK;

  let prepared;
  beforeEach(async () => {
    prepared = await prepareDenseSceneInput({ studioRoot, sourceIdentity: source, target: host ?? "aarch64-apple-darwin", work: join(root, "input") });
  });

  async function helper(args, input = "") {
    const result = spawnSync(process.execPath, [join(prepared.root, "bin/scene-webp-worker.mjs"), ...args], { input, cwd: prepared.root, timeout: 60_000 });
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout.toString("utf8"));
  }

  it("refuses malformed requests before touching any executable", async () => {
    expect(await helper(["inspect", "relative/magick"])).toEqual({ ok: false, code: "REQUEST_INVALID" });
    expect(await helper(["inspect"])).toEqual({ ok: false, code: "REQUEST_INVALID" });
    expect(await helper(["/usr/bin/magick", "not-a-digest", "4", "2", `sha256:${"0".repeat(64)}`, "3"], Buffer.from([1, 2, 3])))
      .toEqual({ ok: false, code: "REQUEST_INVALID" });
  });

  it("reports a missing install as unavailable", async () => {
    const missing = await helper(["inspect", "/nebular-missing/magick"]);
    expect(missing).toMatchObject({ ok: true, available: false, code: "DERIVATIVE_PROCESSOR_UNAVAILABLE" });
    expect(typeof missing.reason).toBe("string");
    // Only an executable named magick is ever run.
    expect(await helper(["inspect", "/usr/bin/env"])).toMatchObject({ ok: true, available: false, code: "DERIVATIVE_PROCESSOR_UNTRUSTED" });
  });

  it.runIf(magick)("names a real ImageMagick 7 install by digest and version", async () => {
    const found = await helper(["inspect", magick]);
    expect(found).toMatchObject({ ok: true, available: true });
    expect(found.sha256).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(found.version).toMatch(/^7\.[0-9]/u);
    expect(found.path).toBe(realpathSync(magick));
  });
});
