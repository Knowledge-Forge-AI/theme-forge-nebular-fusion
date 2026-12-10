// @vitest-environment node
// The framed Scene runtime pin follows the measured nix-source runtime (ADR 0034) and otherwise the
// official release.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FRAMED_SCENE_BINDING, validateFramedSceneBinding } from "../tools/framed-scene-prepare.mjs";
import { NODE_RELEASE_IDENTITY, measureNixSourceRuntime } from "../tools/node-runtime-authority.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const host = Object.entries(NODE_RELEASE_IDENTITY.targets)
  .find(([, target]) => target.platform === process.platform && target.arch === process.arch)?.[0];
const source = "a".repeat(64);
const files = [
  "bin/scene-batch.js", "bin/scene-engine.mjs",
  "node_modules/@knowledge-forge-ai/theme-forge-stellar-burst/package.json",
  "node_modules/@resvg/resvg-wasm/index_bg.wasm", "package.json", "scene-input.json",
].map((path, index) => ({
  path, bytes: index + 1,
  sha256: path.endsWith("index_bg.wasm") ? "22bf6e9f9a100d972da0411a69c5ba504367fc1fa87b3b64e3f35e53926d2d70" : sha256(path),
}));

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
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "nebular-framed-runtime-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("framed Scene runtime pin", () => {
  it.runIf(host)("binds the official runtime unless a measured nix-source runtime is given", () => {
    const official = NODE_RELEASE_IDENTITY.targets[host];
    const officialPin = { version: NODE_RELEASE_IDENTITY.version, target: host,
      sha256: official.executableSha256, bytes: official.executableSize };
    expect(validateFramedSceneBinding(binding(officialPin), source)).toBeTruthy();

    const path = join(root, "node");
    const json = JSON.stringify({ node: "22.23.5", v8: "12.4.254.21-node.57", napi: "10", arch: process.arch, platform: process.platform });
    writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' '${json}'\n`, { mode: 0o755 });
    const nixRuntime = measureNixSourceRuntime(path, host);
    const measuredPin = { version: "22.23.5", target: host, sha256: sha256(readFileSync(path)), bytes: readFileSync(path).length };

    expect(validateFramedSceneBinding(binding(measuredPin), source, nixRuntime)).toBeTruthy();
    expect(() => validateFramedSceneBinding(binding(officialPin), source, nixRuntime)).toThrow(/runtime pin mismatch/);
    expect(() => validateFramedSceneBinding(binding(measuredPin), source)).toThrow(/runtime pin mismatch/);
    const foreign = Object.keys(NODE_RELEASE_IDENTITY.targets).find((triple) => triple !== host);
    expect(() => validateFramedSceneBinding(binding({ ...measuredPin, target: foreign }), source, nixRuntime))
      .toThrow(/does not match the measured Node/);
  });
});
