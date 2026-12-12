// @vitest-environment node
// The framed Scene runtime pin follows the measured nix-source runtime (ADR 0034) and otherwise the
// official release, in the binding check, in preparation and in the build-pin check.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FRAMED_SCENE_BINDING, prepareFramedScenePayload, validateFramedSceneBinding, verifyFramedSceneBuildPin, verifyFramedScenePayload,
} from "../tools/framed-scene-prepare.mjs";
import { NODE_RELEASE_IDENTITY, measureNixSourceRuntime } from "../tools/node-runtime-authority.mjs";
import { SCENE_ROOT_PACKAGE_TEXT } from "../tools/scene-prepare.mjs";
import { hostTarget as host, policyNode } from "./support/nix-source-node.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const RENDERER = "node_modules/@resvg/resvg-wasm/index_bg.wasm";
const RENDERER_SHA256 = "22bf6e9f9a100d972da0411a69c5ba504367fc1fa87b3b64e3f35e53926d2d70";
const studioRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Preparation copies the pinned resvg renderer, which is not in this repository: NEBULAR_TEST_RESVG_WASM
// or a prepared sidecar payload provides it.
const renderer = [process.env.NEBULAR_TEST_RESVG_WASM, join(studioRoot, "src-tauri/sidecar-payload", RENDERER)]
  .find((path) => path && existsSync(path) && sha256(readFileSync(path)) === RENDERER_SHA256);
const source = "a".repeat(64);
const foreign = Object.keys(NODE_RELEASE_IDENTITY.targets).find((triple) => triple !== host);
const files = [
  "bin/scene-batch.js", "bin/scene-engine.mjs", "bin/scene-webp-worker.mjs",
  "node_modules/@knowledge-forge-ai/theme-forge-stellar-burst/package.json",
  RENDERER, "package.json", "scene-input.json",
].map((path, index) => ({ path, bytes: index + 1, sha256: path === RENDERER ? RENDERER_SHA256 : sha256(path) }));

function binding(pin) {
  return {
    schema: FRAMED_SCENE_BINDING, wireProtocol: "dense-frame-v1", sourceIdentity: source,
    manifestSha256: "b".repeat(64), coreArchiveSha256: "c".repeat(64),
    node: { ...pin }, runtime: { ...pin }, adapterSha256: files[0].sha256,
    files, inventory: files, fileCount: files.length, bytes: files.reduce((sum, file) => sum + file.bytes, 0),
    sha256: sha256(files.map((file) => `${file.path}:${file.sha256}`).join("\n")),
  };
}

let root;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "nebular-framed-runtime-"))); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("framed Scene runtime pin", () => {
  it.runIf(policyNode)("binds the official runtime unless a measured nix-source runtime is given", () => {
    const official = NODE_RELEASE_IDENTITY.targets[host];
    const officialPin = { version: NODE_RELEASE_IDENTITY.version, target: host, sha256: official.executableSha256, bytes: official.executableSize };
    expect(validateFramedSceneBinding(binding(officialPin), source)).toBeTruthy();
    const nixRuntime = measureNixSourceRuntime(policyNode, host);
    const measuredPin = { version: nixRuntime.version, target: host, sha256: nixRuntime.sha256, bytes: nixRuntime.size };
    expect(validateFramedSceneBinding(binding(measuredPin), source, nixRuntime)).toBeTruthy();
    expect(() => validateFramedSceneBinding(binding({ ...measuredPin, target: foreign }), source, nixRuntime))
      .toThrow(/does not match the measured Node/);
    if (nixRuntime.sha256 !== official.executableSha256) {
      expect(() => validateFramedSceneBinding(binding(officialPin), source, nixRuntime)).toThrow(/runtime pin mismatch/);
      expect(() => validateFramedSceneBinding(binding(measuredPin), source)).toThrow(/runtime pin mismatch/);
    }
  });

  it.runIf(policyNode && renderer)("prepares and verifies a payload pinned to the measured runtime", async () => {
    const inputs = join(root, "inputs");
    const contents = new Map([
      ["bin/scene-batch.js", Buffer.from("// adapter\n")],
      ["bin/scene-engine.mjs", Buffer.from("// engine\n")],
      ["bin/scene-webp-worker.mjs", Buffer.from("// WebP helper\n")],
      ["node_modules/@knowledge-forge-ai/theme-forge-stellar-burst/package.json", Buffer.from("{}\n")],
      [RENDERER, readFileSync(renderer)],
      ["package.json", Buffer.from(SCENE_ROOT_PACKAGE_TEXT)],
    ]);
    for (const [path, bytes] of contents) {
      mkdirSync(dirname(join(inputs, path)), { recursive: true });
      writeFileSync(join(inputs, path), bytes);
    }
    const coreArchiveSha256 = "c".repeat(64);
    const manifest = Buffer.from(JSON.stringify({
      schema: "tfsb.nebular-framed-scene-input-v1", sourceIdentity: source, target: host, coreArchiveSha256,
      files: [...contents].map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha256(bytes) })),
    }));
    const manifestSha256 = sha256(manifest);
    const node = realpathSync(policyNode);
    const nixRuntime = measureNixSourceRuntime(node, host);
    const destination = join(root, "scene-payload");

    const receipt = await prepareFramedScenePayload({
      inputsRoot: inputs, destination, node, manifest, expectedSha256: manifestSha256, sourceIdentity: source, nixRuntime,
    });
    expect(receipt.node).toEqual({ version: nixRuntime.version, target: host, sha256: nixRuntime.sha256, bytes: nixRuntime.size });
    await expect(verifyFramedScenePayload(destination, receipt, source, { nixRuntime })).resolves.toBe(receipt);
    await verifyFramedSceneBuildPin(destination, receipt, {
      claim: { manifestSha256, coreArchiveSha256 }, manifest, sourceIdentity: source, target: host, nixRuntime,
    });
    if (nixRuntime.sha256 !== NODE_RELEASE_IDENTITY.targets[host].executableSha256) {
      await expect(verifyFramedScenePayload(destination, receipt, source)).rejects.toThrow(/runtime pin mismatch/);
      await expect(prepareFramedScenePayload({
        inputsRoot: inputs, destination: join(root, "official"), node, manifest, expectedSha256: manifestSha256, sourceIdentity: source,
      })).rejects.toThrow();
    }
  });
});
