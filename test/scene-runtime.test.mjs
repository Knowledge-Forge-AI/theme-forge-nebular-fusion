// @vitest-environment node
// The Scene runtime identity follows the measured nix-source runtime (ADR 0034) and otherwise the
// official release.
import { describe, expect, it } from "vitest";
import { readFileSync, realpathSync } from "node:fs";
import { NODE_RELEASE_IDENTITY, measureNixSourceRuntime } from "../tools/node-runtime-authority.mjs";
import { sceneRuntimeIdentity } from "../tools/framed-scene-prepare.mjs";
import { hostTarget as host, policyNode } from "./support/nix-source-node.mjs";

describe("Scene runtime identity", () => {
  it.runIf(policyNode)("binds the measured runtime when one is given", () => {
    const nixRuntime = measureNixSourceRuntime(policyNode, host);
    const bytes = readFileSync(realpathSync(policyNode));
    const node = { version: nixRuntime.version, target: host, sha256: nixRuntime.sha256, bytes: nixRuntime.size };
    expect(sceneRuntimeIdentity(bytes, { node, sourceIdentity: "a".repeat(64) }, nixRuntime))
      .toEqual({ target: host, sha256: nixRuntime.sha256, bytes: nixRuntime.size });
    const official = NODE_RELEASE_IDENTITY.targets[host];
    if (nixRuntime.sha256 !== official.executableSha256) {
      expect(() => sceneRuntimeIdentity(bytes, { node, sourceIdentity: "a".repeat(64) })).toThrow(/Scene/);
      const officialNode = { version: NODE_RELEASE_IDENTITY.version, target: host, sha256: official.executableSha256, bytes: official.executableSize };
      expect(() => sceneRuntimeIdentity(bytes, { node: officialNode, sourceIdentity: "a".repeat(64) }, nixRuntime)).toThrow(/Scene/);
    }
  });

  it.runIf(policyNode)("refuses a measured runtime for another target", () => {
    const nixRuntime = measureNixSourceRuntime(policyNode, host);
    const foreignHeader = Buffer.alloc(64);
    if (NODE_RELEASE_IDENTITY.targets[host].platform === "darwin") {
      foreignHeader.writeUInt32BE(0x7f454c46, 0);
      foreignHeader[4] = 2;
      foreignHeader.writeUInt16LE(62, 18);
    } else {
      foreignHeader.writeUInt32LE(0xfeedfacf, 0);
      foreignHeader.writeUInt32LE(0x0100000c, 4);
    }
    expect(() => sceneRuntimeIdentity(foreignHeader, { node: { version: nixRuntime.version } }, nixRuntime))
      .toThrow(/does not match the measured Node/);
  });
});
