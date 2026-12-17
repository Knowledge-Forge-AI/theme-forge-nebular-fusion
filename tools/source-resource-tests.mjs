// @ts-check
import assert from "node:assert/strict";
import { test, describe, beforeEach, afterEach } from "node:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  prepareLoom,
  FIXED_101_INVENTORY,
  EXPECTED_LOOM_NAME,
  EXPECTED_LOOM_VERSION,
} from "./loom-prepare.mjs";

import {
  prepareSolarSail,
  verifyPreparedSolarSailPayload,
  EXPECTED_SOLAR_SAIL_NAME,
  EXPECTED_SOLAR_SAIL_VERSION,
  EXPECTED_SOLAR_SAIL_INVENTORY_DIGEST,
  SOLAR_SAIL_BUILD_PIN_SCHEMA,
  SOLAR_SAIL_RUNTIME_MEMBERS,
  SOLAR_SAIL_DECLARATION_MEMBERS,
} from "./solar-sail-prepare.mjs";

import { inventoryTree } from "./candidate-provenance.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const STUDIO_ROOT = resolve(__dirname, "..");

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * Creates a valid source-built Loom package tree in a directory.
 */
async function createMockSourceLoomPackage(targetDir) {
  await mkdir(targetDir, { recursive: true });

  const pkgJson = {
    name: EXPECTED_LOOM_NAME,
    version: EXPECTED_LOOM_VERSION,
    type: "module",
    exports: {
      ".": { types: "./dist/index-catalog.d.ts", import: "./dist/index-catalog.js" },
      "./batch": { types: "./dist/batch-catalog.d.ts", import: "./dist/batch-catalog.js" },
    },
    bin: {
      tfsl: "./bin/tfsl.js",
      "tfsl-batch": "./bin/tfsl-batch.js",
    },
  };
  await writeFile(join(targetDir, "package.json"), JSON.stringify(pkgJson, null, 2) + "\n");

  const members = [];
  for (const relPath of FIXED_101_INVENTORY) {
    const fullPath = join(targetDir, relPath);
    await mkdir(dirname(fullPath), { recursive: true });
    const content = `// ${relPath}\nexport const id = "${relPath}";\n`;
    await writeFile(fullPath, content, "utf8");
    const bytes = Buffer.from(content, "utf8");
    members.push({
      path: relPath,
      bytes: bytes.length,
      sha256: digest(bytes),
    });
  }

  // Write catalog-build-evidence.json
  const evidence = {
    schema: "tfsl.catalog-build-evidence-v1",
    semantic: "tfsl.theme-compiler-v2-catalog-1",
    catalog: "tfsl.starlight-component-catalog-v1",
    catalogDigest: "34b1b7c6359a3eb996043d5ce688e1d3740bfeafa462a1b912a08d162638fc73",
    members,
    generatedAt: new Date().toISOString(),
  };
  await writeFile(join(targetDir, "dist/catalog-build-evidence.json"), JSON.stringify(evidence, null, 2) + "\n");

  // Legal files
  for (const legal of ["LICENSE", "NOTICE", "COMMERCIAL-LICENSE.md", "README.md"]) {
    await writeFile(join(targetDir, legal), `Mock ${legal}\n`);
  }
}

/**
 * Creates a valid studio root with studio-owned loom-preview-source.
 */
async function createMockStudioRoot(studioDir) {
  await mkdir(studioDir, { recursive: true });
  const previewSource = join(studioDir, "loom-preview-source");
  await mkdir(join(previewSource, "dist/neutral"), { recursive: true });
  await writeFile(join(previewSource, "package.json"), '{"name":"mock-preview","scripts":{"build:neutral":"echo ok"}}\n');
  await writeFile(join(previewSource, "dist/neutral/index.html"), "<!DOCTYPE html><html><body>Neutral Preview</body></html>\n");
}

/**
 * Creates a valid source-built Solar Sail package tree.
 */
async function createMockSourceSolarSailPackage(targetDir) {
  await mkdir(targetDir, { recursive: true });

  const pkgJson = {
    name: EXPECTED_SOLAR_SAIL_NAME,
    version: EXPECTED_SOLAR_SAIL_VERSION,
    type: "module",
    exports: {
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
      "./cli": { types: "./dist/cli.d.ts", import: "./dist/cli.js" },
    },
    bin: { tfss: "./bin/tfss.js" },
  };
  await writeFile(join(targetDir, "package.json"), JSON.stringify(pkgJson, null, 2) + "\n");

  for (const member of SOLAR_SAIL_RUNTIME_MEMBERS) {
    const full = join(targetDir, member);
    await mkdir(dirname(full), { recursive: true });
    if (member === "dist/index.js") {
      await writeFile(
        full,
        `export const name = "${member}";\nexport * from "./input.js";\nexport * from "./compiler.js";\nexport * from "./paired-v2/bound.js";\n`
      );
    } else {
      await writeFile(full, `export const name = "${member}";\n`);
    }
  }

  for (const decl of SOLAR_SAIL_DECLARATION_MEMBERS) {
    const full = join(targetDir, decl);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, `export declare const name: string;\n`);
  }

  for (const extra of [
    ["dist/input.js", "export const input = true;\n"],
    ["dist/input.d.ts", "export declare const input: boolean;\n"],
    ["dist/input.d.ts.map", '{"version":3,"file":"input.d.ts","sources":["../src/input.ts"],"names":[],"mappings":""}\n'],
    ["dist/paired-v2/bound.js", "export const bound = true;\n"],
    ["dist/paired-v2/bound.d.ts", "export declare const bound: boolean;\n"],
    ["dist/paired-v2/bound.d.ts.map", '{"version":3,"file":"bound.d.ts","sources":["../../src/paired-v2/bound.ts"],"names":[],"mappings":""}\n'],
  ]) {
    const full = join(targetDir, extra[0]);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, extra[1]);
  }

  for (const legal of ["LICENSE", "NOTICE", "COMMERCIAL-LICENSE.md", "README.md"]) {
    await writeFile(join(targetDir, legal), `Mock ${legal}\n`);
  }
}

describe("Source-built resource preparation for Loom", () => {
  let testScratch;

  beforeEach(async () => {
    testScratch = await mkdtemp(join(tmpdir(), "source-loom-test-"));
  });

  afterEach(async () => {
    if (testScratch) {
      await rm(testScratch, { recursive: true, force: true });
    }
  });

  test("prepareLoom consumes explicit source-built root with catalog evidence verification", async () => {
    const studioDir = join(testScratch, "studio");
    await createMockStudioRoot(studioDir);

    const loomPackageRoot = join(testScratch, "source-loom");
    await createMockSourceLoomPackage(loomPackageRoot);

    const receipt = await prepareLoom({
      studioRoot: studioDir,
      packageRoot: loomPackageRoot,
      release: true,
    });

    assert.equal(receipt.schema, "tfsb.loom-payload-receipt-v1");
    assert.equal(receipt.sourceType, "source-built");
    assert.equal(receipt.name, EXPECTED_LOOM_NAME);
    assert.equal(receipt.version, EXPECTED_LOOM_VERSION);
    assert.ok(receipt.catalogEvidence);

    // Payload verification
    const payloadDist = join(studioDir, "src-tauri/loom-payload/dist");
    assert.ok(existsSync(join(payloadDist, "batch.js")));
    assert.ok(existsSync(join(payloadDist, "catalog-build-evidence.json")));
    assert.ok(existsSync(join(studioDir, "src-tauri/loom-payload/bin/tfsl-batch.js")));
    assert.ok(existsSync(join(studioDir, "src-tauri/loom-payload/package.json")));

    // Preview verification (uses studio-owned loom-preview-source)
    const previewHtml = join(studioDir, "public/preview/index.html");
    assert.ok(existsSync(previewHtml));
    const content = await readFile(previewHtml, "utf8");
    assert.ok(content.includes("Neutral Preview"));
  });

  test("prepareLoom consumes explicit source-built root in nested Nix layout", async () => {
    const studioDir = join(testScratch, "studio");
    await createMockStudioRoot(studioDir);

    const nixRoot = join(testScratch, "nix-out");
    const nestedPkg = join(nixRoot, "lib/node_modules/@knowledge-forge-ai/theme-forge-stellar-loom");
    await createMockSourceLoomPackage(nestedPkg);

    const receipt = await prepareLoom({
      studioRoot: studioDir,
      packageRoot: nixRoot,
      release: true,
    });

    assert.equal(receipt.sourceType, "source-built");
    assert.equal(receipt.name, EXPECTED_LOOM_NAME);
  });

  test("prepareLoom rejects missing packageRoot", async () => {
    const studioDir = join(testScratch, "studio");
    await createMockStudioRoot(studioDir);

    await assert.rejects(
      () => prepareLoom({
        studioRoot: studioDir,
        packageRoot: join(testScratch, "nonexistent-loom"),
        release: true,
      }),
      /\[LOOM_PREPARE_FAIL\] Missing package\.json in Loom package root/
    );
  });

  test("prepareLoom rejects packageRoot with missing or tampered catalog evidence", async () => {
    const studioDir = join(testScratch, "studio");
    await createMockStudioRoot(studioDir);

    const loomPackageRoot = join(testScratch, "tampered-loom");
    await createMockSourceLoomPackage(loomPackageRoot);

    // Tamper with one member file
    await writeFile(join(loomPackageRoot, "dist/batch.js"), "// corrupted content\n");

    await assert.rejects(
      () => prepareLoom({
        studioRoot: studioDir,
        packageRoot: loomPackageRoot,
        release: true,
      }),
      /Loom package catalog member (?:digest|size) mismatch/
    );
  });

  test("prepareLoom rejects when studio-owned loom-preview-source is missing", async () => {
    const studioDir = join(testScratch, "studio-no-preview");
    await mkdir(studioDir, { recursive: true });

    const loomPackageRoot = join(testScratch, "source-loom");
    await createMockSourceLoomPackage(loomPackageRoot);

    await assert.rejects(
      () => prepareLoom({
        studioRoot: studioDir,
        packageRoot: loomPackageRoot,
        release: true,
      }),
      /\[LOOM_PREPARE_FAIL\] Missing required studio-owned loom-preview-source/
    );
  });
});

describe("Source-built resource preparation for Solar Sail", () => {
  let testScratch;

  beforeEach(async () => {
    testScratch = await mkdtemp(join(tmpdir(), "source-solar-test-"));
  });

  afterEach(async () => {
    if (testScratch) {
      await rm(testScratch, { recursive: true, force: true });
    }
  });

  async function makeSolarSourceAuthority(rootDir) {
    const tree = await inventoryTree(rootDir);
    return {
      sourceModel: "source-candidate-v2",
      sourceCandidate: "a".repeat(64),
      target: "aarch64-apple-darwin",
      component: {
        name: "solar",
        source: "b".repeat(64),
        output: tree.identity,
        producer: "c".repeat(64),
        version: EXPECTED_SOLAR_SAIL_VERSION,
      },
    };
  }

  test("prepareSolarSail consumes explicit source-built root with structured sourceAuthority and indexes full dist closure", async () => {
    const studioDir = join(testScratch, "studio");
    await mkdir(studioDir, { recursive: true });

    const solarPackageRoot = join(testScratch, "source-solar");
    await createMockSourceSolarSailPackage(solarPackageRoot);
    const sourceAuthority = await makeSolarSourceAuthority(solarPackageRoot);

    const res = await prepareSolarSail({
      studioRoot: studioDir,
      packageRoot: solarPackageRoot,
      release: true,
      sourceAuthority,
    });

    assert.equal(res.route, "structured-source");
    assert.equal(res.binding.schema, "tfsb.solar-sail-binding-v1");
    assert.equal(res.binding.name, EXPECTED_SOLAR_SAIL_NAME);
    assert.equal(res.binding.version, EXPECTED_SOLAR_SAIL_VERSION);
    assert.equal(res.binding.runtimeMemberCount, 22);
    assert.equal(res.buildPin.schema, SOLAR_SAIL_BUILD_PIN_SCHEMA);
    assert.equal(res.buildPin.package.name, EXPECTED_SOLAR_SAIL_NAME);
    assert.equal(res.buildPin.package.version, EXPECTED_SOLAR_SAIL_VERSION);
    assert.equal(res.buildPin.binding.memberCount, 22);
    assert.equal(res.buildPin.binding.inventoryDigest, res.binding.inventoryDigest);
    assert.equal(res.buildPin.provenance.structuredSource.sourceCandidate, sourceAuthority.sourceCandidate);
    assert.equal(res.buildPin.provenance.structuredSource.componentSource, sourceAuthority.component.source);
    assert.equal(res.buildPin.provenance.structuredSource.output, sourceAuthority.component.output);
    assert.equal(res.buildPin.provenance.structuredSource.producer, sourceAuthority.component.producer);
    assert.equal(res.buildPin.provenance.structuredSource.version, sourceAuthority.component.version);

    assert.notEqual(res.binding.inventoryDigest, EXPECTED_SOLAR_SAIL_INVENTORY_DIGEST);

    const payloadDir = join(studioDir, "src-tauri/solar-sail-payload");
    assert.ok(existsSync(join(payloadDir, "dist/index.js")));
    assert.ok(existsSync(join(payloadDir, "dist/compiler.js")));
    assert.ok(existsSync(join(payloadDir, "dist/input.d.ts.map")));
    assert.ok(existsSync(join(payloadDir, "dist/paired-v2/bound.js")));
    assert.ok(existsSync(join(payloadDir, "package.json")));
    assert.ok(existsSync(join(payloadDir, "solar-sail-binding.json")));
    assert.equal(existsSync(join(studioDir, "src-tauri/solar-sail-build-pin.json")), false);

    const verified = await verifyPreparedSolarSailPayload(payloadDir, res.buildPin);
    assert.equal(verified.inventoryDigest, res.binding.inventoryDigest);
  });

  test("prepareSolarSail consumes explicit source-built root in nested Nix layout", async () => {
    const studioDir = join(testScratch, "studio");
    await mkdir(studioDir, { recursive: true });

    const nixRoot = join(testScratch, "nix-solar");
    const nested = join(nixRoot, "lib/node_modules/@knowledge-forge-ai/theme-forge-solar-sail");
    await createMockSourceSolarSailPackage(nested);
    const sourceAuthority = await makeSolarSourceAuthority(nixRoot);

    const res = await prepareSolarSail({
      studioRoot: studioDir,
      packageRoot: nixRoot,
      release: true,
      sourceAuthority,
    });

    assert.equal(res.route, "structured-source");
    assert.equal(res.binding.name, EXPECTED_SOLAR_SAIL_NAME);
    assert.equal(res.buildPin.provenance.structuredSource.output, sourceAuthority.component.output);
  });

  test("prepareSolarSail rejects direct packageRoot without structured sourceAuthority", async () => {
    const studioDir = join(testScratch, "studio");
    await mkdir(studioDir, { recursive: true });
    const solarPackageRoot = join(testScratch, "unanchored-solar");
    await createMockSourceSolarSailPackage(solarPackageRoot);

    await assert.rejects(
      () => prepareSolarSail({
        studioRoot: studioDir,
        packageRoot: solarPackageRoot,
        release: true,
      }),
      /\[SOLAR_SAIL_PREPARE_UNSUPPORTED\]/
    );
  });

  test("prepareSolarSail rejects packageRoot when sourceAuthority output digest or producer is invalid", async () => {
    const studioDir = join(testScratch, "studio");
    await mkdir(studioDir, { recursive: true });
    const solarPackageRoot = join(testScratch, "tampered-authority-solar");
    await createMockSourceSolarSailPackage(solarPackageRoot);
    const sourceAuthority = await makeSolarSourceAuthority(solarPackageRoot);
    sourceAuthority.component.output = "f".repeat(64);

    await assert.rejects(
      () => prepareSolarSail({
        studioRoot: studioDir,
        packageRoot: solarPackageRoot,
        release: true,
        sourceAuthority,
      }),
      /\[SOLAR_SAIL_PREPARE_FAIL\] Solar Sail source tree digest mismatch/
    );

    const missingProducerAuthority = await makeSolarSourceAuthority(solarPackageRoot);
    missingProducerAuthority.component.producer = "invalid";
    await assert.rejects(
      () => prepareSolarSail({
        studioRoot: studioDir,
        packageRoot: solarPackageRoot,
        release: true,
        sourceAuthority: missingProducerAuthority,
      }),
      /\[SOLAR_SAIL_PREPARE_FAIL\] Invalid structured sourceAuthority for Solar Sail preparation/
    );
  });

  test("prepareSolarSail rejects missing packageRoot", async () => {
    const studioDir = join(testScratch, "studio");
    await mkdir(studioDir, { recursive: true });

    await assert.rejects(
      () => prepareSolarSail({
        studioRoot: studioDir,
        packageRoot: join(testScratch, "nonexistent-solar"),
        release: true,
      }),
      /\[SOLAR_SAIL_PREPARE_FAIL\] Missing package\.json in Solar Sail package root/
    );
  });

  test("prepareSolarSail rejects source-built root with missing runtime member", async () => {
    const studioDir = join(testScratch, "broken-solar");
    await createMockSourceSolarSailPackage(studioDir);
    await rm(join(studioDir, "dist/compiler.js"));

    await assert.rejects(
      () => prepareSolarSail({
        studioRoot: studioDir,
        packageRoot: studioDir,
        release: true,
      }),
      /\[SOLAR_SAIL_BINDING_FAIL\] Missing required runtime member: dist\/compiler\.js/
    );
  });

  test("prepareSolarSail rejects source-built root with missing declaration member", async () => {
    const studioDir = join(testScratch, "broken-decl-solar");
    await createMockSourceSolarSailPackage(studioDir);
    await rm(join(studioDir, "dist/compiler.d.ts"));

    await assert.rejects(
      () => prepareSolarSail({
        studioRoot: studioDir,
        packageRoot: studioDir,
        release: true,
      }),
      /\[SOLAR_SAIL_BINDING_FAIL\] Missing required declaration member: dist\/compiler\.d\.ts/
    );
  });

  test("prepareSolarSail legacy path rejects unauthenticated archive identity before extraction", async () => {
    const studioDir = join(testScratch, "studio");
    await mkdir(studioDir, { recursive: true });

    const fakeTarball = join(testScratch, "fake.tgz");
    await writeFile(fakeTarball, "corrupted");

    await assert.rejects(
      () => prepareSolarSail({
        studioRoot: studioDir,
        tarball: fakeTarball,
      }),
      /\[SOLAR_SAIL_PREPARE_FAIL\] Solar Sail archive identity mismatch/
    );
  });
});
