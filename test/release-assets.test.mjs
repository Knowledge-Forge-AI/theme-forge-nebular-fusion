import { describe, expect, it } from "vitest";
import { gzipSync } from "node:zlib";
import {
  LANES, combinedNotices, provenance, sha256, sha256sums, tarMembers, verifiedIndex, wrapperBindings,
} from "../tools/release-assets.mjs";

/** Builds a minimal ustar archive; a name over 100 bytes gets a pax path record. */
function tarball(entries) {
  const blocks = [];
  const header = (name, size, type) => {
    const block = Buffer.alloc(512);
    block.write(name.slice(0, 100), 0);
    block.write("0000644\0", 100);
    block.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
    block.write("00000000000\0", 136);
    block.write(type, 156);
    block.write("ustar\0", 257);
    block.write("00", 263);
    block.fill(" ", 148, 156);
    let sum = 0;
    for (const byte of block) sum += byte;
    block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return block;
  };
  const pad = (bytes) => Buffer.concat([bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
  for (const [name, text] of entries) {
    const body = Buffer.from(text);
    if (name.length > 100) {
      const record = ` path=${name}\n`;
      let length = record.length + 2;
      if (`${length}${record}`.length !== length) length += 1;
      const pax = Buffer.from(`${length}${record}`);
      blocks.push(header("PaxHeader", pax.length, "x"), pad(pax));
    }
    blocks.push(header(name, body.length, "0"), pad(body));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

const COMMIT = "d7cf9488618a58d204c2b9d61fae63337f045765";
const TREE = "f46ed0b7f2861956b5a96d351f1cfe255fe181a6";

function index(overrides = {}) {
  return {
    schema: "nebular.native-rc-index-v1", status: "pass", releaseCandidate: true,
    source: { sha: COMMIT, runId: "1", runAttempt: "1", version: "0.9.0" },
    passed: LANES.map(({ lane }) => lane),
    lanes: LANES.map(({ lane }) => ({ lane, evidenceSha256: "0".repeat(64), artifact: { name: `a-${lane}` } })),
    ...overrides,
  };
}

describe("release assets", () => {
  it("reads members by ustar name and by pax path", () => {
    const long = `${"d/".repeat(60)}THIRD-PARTY-NOTICES.md`;
    const members = tarMembers(tarball([["pkg/LICENSE", "agpl"], [long, "notices"]]), ["pkg/LICENSE", long]);
    expect(members.get("pkg/LICENSE").toString()).toBe("agpl");
    expect(members.get(long).toString()).toBe("notices");
  });

  it("refuses an archive missing a wanted member", () => {
    expect(() => tarMembers(tarball([["pkg/LICENSE", "agpl"]]), ["pkg/NOTICE"])).toThrow(/pkg\/NOTICE is missing/);
  });

  it("accepts only a passing release-candidate run of the tag commit with every lane", () => {
    expect(Object.keys(verifiedIndex(index(), { commit: COMMIT, version: "0.9.0" }))).toEqual(LANES.map(({ lane }) => lane));
    expect(() => verifiedIndex(index({ releaseCandidate: false }), { commit: COMMIT, version: "0.9.0" })).toThrow(/release-candidate/);
    expect(() => verifiedIndex(index(), { commit: "f".repeat(40), version: "0.9.0" })).toThrow(/not a run of/);
    expect(() => verifiedIndex(index({ passed: ["macos-arm64", "linux-x64"] }), { commit: COMMIT, version: "0.9.0" })).toThrow(/linux-arm64/);
  });

  it("binds each platform key to its lane's package manifest digest", () => {
    const lanes = Object.fromEntries(LANES.map(({ lane }, i) => [lane, { evidence: { candidate: { packageManifestSha256: String(i).repeat(64) } } }]));
    expect(wrapperBindings("0.9.0", lanes)).toEqual({
      schema: "tfsb.nebular-wrapper-bindings-v1", version: "0.9.0",
      targets: { "darwin-arm64": "0".repeat(64), "linux-arm64": "1".repeat(64), "linux-x64": "2".repeat(64) },
    });
  });

  it("keeps every platform's notices verbatim with their digests", () => {
    const notices = LANES.map(({ lane }) => ({ lane, archive: `${lane}.tar.gz`, bytes: Buffer.from(`# ${lane} notices\n`) }));
    const text = combinedNotices("0.9.0", notices).toString();
    for (const { lane, bytes } of notices) {
      expect(text).toContain(`## ${lane} (${lane}.tar.gz)`);
      expect(text).toContain(sha256(bytes));
      expect(text).toContain(`# ${lane} notices`);
    }
  });

  it("records release lineage and sorted asset digests, and checksums every file", () => {
    const files = { b: Buffer.from("b"), a: Buffer.from("a") };
    const record = JSON.parse(provenance({ commit: COMMIT, tree: TREE, tag: "v0.9.0", files, candidates: [], run: {}, wrapper: {} }).toString());
    expect(record.release).toEqual({ mergedMainTree: TREE, repository: "Knowledge-Forge-AI/theme-forge-nebular-fusion", tag: "v0.9.0", tagTarget: COMMIT });
    expect(record.assets.map((asset) => asset.name)).toEqual(["a", "b"]);
    expect(() => provenance({ commit: "abc", tree: TREE, tag: "v0.9.0", files, candidates: [], run: {}, wrapper: {} })).toThrow(/full SHA-1/);
    expect(sha256sums(files)).toBe(`${sha256("a")}  a\n${sha256("b")}  b\n`);
  });
});
