// @vitest-environment node
// Release candidates build from authenticated archives, so their dense Scene payload is identified by
// the committed closure: each release target has a committed binding that the closure must derive
// (docs/specs/dense-scene-production-build.md, "The release route").
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DENSE_SCENE_DIR } from "../tools/dense-scene-build.mjs";
import {
  checkReleaseSceneBindings, deriveReleaseSceneBinding, prepareReleaseScenePayload, readReleaseSceneBinding,
  RELEASE_BINDING_DIR, RELEASE_TARGETS, releaseSceneIdentity,
} from "../tools/dense-scene-release.mjs";

const studioRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

let root;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "nebular-dense-release-"))); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** A copy of the closure and the release bindings under a scratch studio root, for tampering. */
function scratchStudio() {
  const studio = join(root, "studio");
  cpSync(join(studioRoot, DENSE_SCENE_DIR), join(studio, DENSE_SCENE_DIR), { recursive: true });
  cpSync(join(studioRoot, RELEASE_BINDING_DIR), join(studio, RELEASE_BINDING_DIR), { recursive: true });
  return studio;
}

describe("release Scene bindings", () => {
  it("are exactly what the committed closure derives", async () => {
    await expect(checkReleaseSceneBindings()).resolves.toBeUndefined();
  });

  it("are identified by the committed closure receipt and differ only in the target runtime", async () => {
    const identity = sha256(readFileSync(join(studioRoot, DENSE_SCENE_DIR, "closure.json")));
    expect(await releaseSceneIdentity()).toBe(identity);
    const bindings = await Promise.all(RELEASE_TARGETS.map((target) => readReleaseSceneBinding(target)));
    for (const [index, binding] of bindings.entries()) {
      expect(binding.wireProtocol).toBe("dense-frame-v1");
      expect(binding.sourceIdentity).toBe(identity);
      expect(binding.node.target).toBe(RELEASE_TARGETS[index]);
      expect(binding.files.map((file) => file.path)).toEqual(bindings[0].files.map((file) => file.path));
    }
    expect(new Set(bindings.map((binding) => binding.node.sha256)).size).toBe(RELEASE_TARGETS.length);
  });

  it("refuses a committed binding the closure does not derive", async () => {
    const studio = scratchStudio();
    const path = join(studio, RELEASE_BINDING_DIR, "aarch64-apple-darwin.json");
    const binding = JSON.parse(readFileSync(path, "utf8"));
    binding.files[0].sha256 = "0".repeat(64);
    writeFileSync(path, `${JSON.stringify(binding, null, 2)}\n`);
    await expect(checkReleaseSceneBindings(studio)).rejects.toThrow(/differs from the committed closure/u);
  });

  it("follows a changed closure, so a stale binding is caught", async () => {
    const studio = scratchStudio();
    const closure = join(studio, DENSE_SCENE_DIR, "closure.json");
    writeFileSync(closure, `${readFileSync(closure, "utf8")}\n`);
    const derived = await deriveReleaseSceneBinding("x86_64-unknown-linux-gnu", studio);
    expect(derived.sourceIdentity).not.toBe((await readReleaseSceneBinding("x86_64-unknown-linux-gnu")).sourceIdentity);
    await expect(checkReleaseSceneBindings(studio)).rejects.toThrow(/differs from the committed closure/u);
  });

  it("derives bindings when the temporary directory is reached through a symlink", async () => {
    // macOS runners' temporary directory is under /var, a symlink to /private/var.
    const real = join(root, "real-tmp");
    const link = join(root, "link-tmp");
    mkdirSync(real);
    symlinkSync(real, link);
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = link;
    try {
      await expect(checkReleaseSceneBindings()).resolves.toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
  });

  it("refuses a target without a release binding", async () => {
    await expect(deriveReleaseSceneBinding("x86_64-apple-darwin")).rejects.toThrow(/release target refused/u);
  });
});

describe("release Scene preparation", () => {
  it("refuses an existing payload that does not match the release binding", async () => {
    const destination = join(root, "scene-payload");
    mkdirSync(join(destination, "bin"), { recursive: true });
    writeFileSync(join(destination, "bin/scene-batch.js"), "stale\n");
    await expect(prepareReleaseScenePayload({
      target: "aarch64-apple-darwin", node: process.execPath, destination,
    })).rejects.toThrow();
  });
});
