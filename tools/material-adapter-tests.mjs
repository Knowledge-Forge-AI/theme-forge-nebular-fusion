#!/usr/bin/env node
/**
 * Focused source-preparation tests for the pure material adapter helper.
 *
 * The Solar public entrypoint is compiled from the current package source into
 * a disposable caller-TMPDIR scratch directory before these tests run. No
 * Studio payload, adapter process, filesystem authority, or fake compiler is
 * used as success evidence.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { before, describe, test } from "node:test";

import {
  compilePairedV2SolarMaterialRequest,
  getMaterialExportData,
  MATERIAL_COMPILE_SCHEMA,
  MATERIAL_PREVIEW_SCHEMA,
} from "../src-tauri/solar-sail-adapter/material-compile.mjs";

const TOOLS_ROOT = dirname(fileURLToPath(import.meta.url));
const STUDIO_ROOT = resolve(TOOLS_ROOT, "..");
// The Solar Sail payload prepared from the admitted archive by
// tools/solar-sail-prepare.mjs (run it first).
const SOLAR_INDEX = resolve(STUDIO_ROOT, "src-tauri/solar-sail-payload/dist/index.js");
const PROFILE_PATH = resolve(
  STUDIO_ROOT,
  "test/fixtures/material/terminal-nova.profile.json"
);

let solar;
let sourceBytes;
let originalBound;

before(async () => {
  solar = await import(pathToFileURL(SOLAR_INDEX).href);
  assert.equal(typeof solar.bindSourceProfileV2, "function");
  assert.equal(typeof solar.compilePairedV2SolarMaterial, "function");

  sourceBytes = new Uint8Array(await readFile(PROFILE_PATH));
  originalBound = solar.bindSourceProfileV2(sourceBytes);
});

function copyBytes(value) {
  return new Uint8Array(value);
}

function sourceWithAuthoredMaterial() {
  const profile = JSON.parse(Buffer.from(sourceBytes).toString("utf8"));
  profile.material = {
    light: {
      panelAlpha: 0.31,
      borderAlpha: 0.41,
      blur: "3px",
      saturation: 1.11,
      reducedTransparency: "preserve",
    },
    dark: {
      panelAlpha: 0.32,
      borderAlpha: 0.42,
      blur: "5px",
      saturation: 1.12,
      reducedTransparency: "reduce",
    },
  };
  return new Uint8Array(Buffer.from(`${JSON.stringify(profile)}\n`, "utf8"));
}

describe("Studio pure Solar material adapter preparation", () => {
  test("uses the real compiled public Solar entrypoint for verified no-material output", () => {
    const beforeBytes = copyBytes(sourceBytes);
    const result = compilePairedV2SolarMaterialRequest(solar, sourceBytes, {});

    assert.equal(result.schemaVersion, MATERIAL_COMPILE_SCHEMA);
    assert.equal(result.status, "ok");
    assert.equal(result.valid, true);
    assert.equal(result.material, null);
    assert.equal(result.preview.schemaVersion, MATERIAL_PREVIEW_SCHEMA);
    assert.equal(result.preview.baseCss, result.base.compilation.css);
    assert.equal(result.preview.materialCss, null);
    assert.equal(result.preview.materialSchemaVersion, null);
    assert.equal(result.preview.digests.baseOutputDigest, result.base.compilation.outputDigest);
    assert.equal(result.preview.digests.baseReportDigest, result.base.report.digest);
    assert.deepEqual(result.preview.diagnostics, [
      { code: "MATERIAL_SIDECAR_OMITTED", severity: "info" },
    ]);
    assert.equal(result.provenance.verificationStatus, "verified");
    assert.equal(result.provenance.isTransformed, false);
    assert.equal(
      result.provenance.sourceProfileSha256,
      originalBound.provenance.rawSourceSha256
    );
    assert.equal(typeof result.base.compilation.css, "string");
    assert.ok(result.base.compilation.css.includes("--background"));
    const roundTrip = JSON.parse(JSON.stringify(result));
    assert.deepEqual(roundTrip, {
      schemaVersion: MATERIAL_COMPILE_SCHEMA,
      status: "ok",
      valid: true,
      preview: result.preview,
    });
    assert.equal(getMaterialExportData(result).material, null);
    assert.deepEqual(sourceBytes, beforeBytes);
  });

  test("preserves verified authored source material when controls are omitted", () => {
    const authoredBytes = sourceWithAuthoredMaterial();
    const authoredBound = solar.bindSourceProfileV2(authoredBytes);
    assert.equal(authoredBound.provenance.verificationStatus, "verified");
    assert.equal(authoredBound.profile.material.light.panelAlpha, 0.31);

    const result = compilePairedV2SolarMaterialRequest(
      solar,
      authoredBytes,
      undefined
    );

    assert.equal(result.status, "ok");
    assert.equal(result.provenance.verificationStatus, "verified");
    assert.equal(result.provenance.isTransformed, false);
    assert.equal(
      result.provenance.sourceProfileSha256,
      authoredBound.provenance.rawSourceSha256
    );
    assert.equal(result.preview.verification.sourceProfileSha256, authoredBound.provenance.rawSourceSha256);
    assert.match(result.preview.materialCss, /--tfss-material-panel-alpha-authored: 0\.31/u);
    assert.match(result.preview.materialCss, /--tfss-material-border-alpha-authored: 0\.41/u);
    assert.deepEqual(result.preview.diagnostics, [
      { code: "MATERIAL_SIDECAR_COMPILED", severity: "info" },
    ]);
  });

  test("treats a present material control as a whole replacement, not a merge", () => {
    const authoredBytes = sourceWithAuthoredMaterial();
    const beforeBytes = copyBytes(authoredBytes);
    const result = compilePairedV2SolarMaterialRequest(solar, authoredBytes, {
      material: { light: { panelAlpha: 0.77 } },
    });

    assert.equal(result.status, "ok");
    assert.equal(result.provenance.verificationStatus, "transformed");
    assert.equal(result.provenance.isTransformed, true);
    assert.match(result.preview.materialCss, /--tfss-material-panel-alpha-authored: 0\.77/u);
    assert.doesNotMatch(result.preview.materialCss, /--tfss-material-panel-alpha-authored: 0\.31/u);
    assert.doesNotMatch(result.preview.materialCss, /--tfss-material-border-alpha-authored: 0\.41/u);
    assert.doesNotMatch(result.preview.materialCss, /--tfss-material-panel-alpha-authored: 0\.32/u);
    assert.deepEqual(authoredBytes, beforeBytes);
  });

  test("supports source-tint fallback and undefined controls without authored leaves", () => {
    const fallback = compilePairedV2SolarMaterialRequest(solar, sourceBytes, {
      solidFallback: "source-tint",
    });
    assert.equal(fallback.status, "ok");
    assert.equal(fallback.provenance.verificationStatus, "verified");
    assert.equal(fallback.material, null);
    assert.equal(fallback.preview.materialCss, null);
    assert.deepEqual(fallback.preview.diagnostics, [
      { code: "MATERIAL_SIDECAR_OMITTED", severity: "info" },
    ]);

    const omitted = compilePairedV2SolarMaterialRequest(solar, sourceBytes, undefined);
    assert.equal(omitted.status, "ok");
    assert.equal(omitted.provenance.verificationStatus, "verified");
    assert.equal(omitted.material, null);
    assert.equal(omitted.preview.materialCss, null);
  });

  test("transforms a genuine bound child and separates the material sidecar", () => {
    const beforeBytes = copyBytes(sourceBytes);
    const controls = {
      material: {
        light: {
          panelAlpha: 0.74,
          borderAlpha: 0.42,
          blur: "4px",
          saturation: 1.15,
          reducedTransparency: "preserve",
        },
        dark: {
          panelAlpha: 0.86,
          borderAlpha: 0.62,
          blur: "8px",
          saturation: 1.05,
          reducedTransparency: "reduce",
        },
      },
      solidFallback: "source-tint",
    };
    const controlsBefore = structuredClone(controls);
    const result = compilePairedV2SolarMaterialRequest(solar, sourceBytes, controls);

    assert.equal(result.status, "ok");
    assert.equal(result.provenance.verificationStatus, "transformed");
    assert.equal(result.provenance.isTransformed, true);
    assert.equal(
      result.provenance.originalSourceProfileSha256,
      originalBound.provenance.rawSourceSha256
    );
    assert.equal(
      result.provenance.parentSourceProfileSha256,
      originalBound.provenance.rawSourceSha256
    );
    assert.notEqual(
      result.provenance.sourceProfileSha256,
      result.provenance.parentSourceProfileSha256
    );
    assert.ok(result.material);
    assert.equal(result.material.schemaVersion, "tfss.material-v1");
    assert.ok(result.material.css.includes("--tfss-material-panel-alpha"));
    assert.ok(result.material.css.includes("--tfss-material-panel-solid"));
    assert.equal(result.preview.baseCss, result.base.compilation.css);
    assert.equal(result.preview.materialCss, result.material.css);
    assert.equal(result.preview.materialSchemaVersion, "tfss.material-v1");
    assert.equal(
      result.preview.digests.materialCssOutputDigest,
      result.material.cssOutputDigest
    );
    assert.equal(
      result.preview.verification.sourceProfileSha256,
      result.material.receipt.profile.sourceProfileSha256
    );
    assert.deepEqual(result.preview.diagnostics, [
      { code: "MATERIAL_SIDECAR_COMPILED", severity: "info" },
    ]);
    assert.equal(
      result.material.receipt.profile.sourceVerification,
      "transformed"
    );
    assert.equal(
      result.material.receipt.profile.sourceProfileSha256,
      result.provenance.sourceProfileSha256
    );
    assert.equal(
      result.material.receipt.theme.outputDigest,
      result.material.sidecar.theme.outputDigest
    );
    const roundTrip = JSON.parse(JSON.stringify(result));
    assert.equal(roundTrip.preview.baseCss, result.base.compilation.css);
    assert.equal(roundTrip.preview.materialCss, result.material.css);
    assert.equal(
      roundTrip.preview.verification.parentSourceProfileSha256,
      originalBound.provenance.rawSourceSha256
    );
    assert.equal(Object.hasOwn(roundTrip, "base"), false);
    assert.equal(Object.hasOwn(roundTrip, "material"), false);
    const exportData = getMaterialExportData(result);
    assert.ok(exportData);
    assert.ok(exportData.material.sidecar.files instanceof Map);
    assert.equal(exportData.material.receipt.profile.sourceVerification, "transformed");
    assert.deepEqual(controls, controlsBefore);
    assert.deepEqual(sourceBytes, beforeBytes);
  });

  test("supports explicit empty material as a transformed no-material child", () => {
    const result = compilePairedV2SolarMaterialRequest(solar, sourceBytes, {
      material: {},
    });

    assert.equal(result.status, "ok");
    assert.equal(result.material, null);
    assert.equal(result.provenance.verificationStatus, "transformed");
    assert.equal(result.provenance.isTransformed, true);
    assert.equal(
      result.provenance.parentSourceProfileSha256,
      originalBound.provenance.rawSourceSha256
    );
  });

  test("rejects malformed bounded controls without echoing input", () => {
    const marker = "/private/nebular-material-control-marker";
    const cases = [
      { material: { light: { panelAlpha: Number.NaN } } },
      { material: { light: { borderAlpha: Number.POSITIVE_INFINITY } } },
      { material: { light: { saturation: 2.01 } } },
      { material: { light: { blur: "65px" } } },
      { material: { light: { unknown: marker } } },
      { material: null },
      { solidFallback: "flatten" },
      { documentId: "opaque-native-handle", uiRevision: 7 },
    ];

    for (const controls of cases) {
      const result = compilePairedV2SolarMaterialRequest(solar, sourceBytes, controls);
      assert.equal(result.status, "error");
      assert.equal(result.valid, false);
      assert.equal(result.errorCode, "REQUEST_REJECTED");
      assert.equal(result.error, "Material request rejected.");
      assert.equal(result.preview, null);
      assert.deepEqual(result.details, []);
      assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
      assert.doesNotMatch(JSON.stringify(result), /nebular-material-control-marker/u);
    }
  });

  test("rejects malformed or oversized source bytes with a closed source error", () => {
    const cases = [
      new Uint8Array(),
      Uint8Array.from([0xff, 0xfe, 0x00]),
      new Uint8Array(1024 * 1024 + 1),
      "not source bytes",
    ];

    for (const source of cases) {
      const result = compilePairedV2SolarMaterialRequest(solar, source, {});
      assert.equal(result.status, "error");
      assert.equal(result.valid, false);
      assert.equal(result.errorCode, "SOURCE_REJECTED");
      assert.equal(result.error, "Source profile rejected.");
      assert.equal(result.preview, null);
      assert.deepEqual(result.details, []);
      assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
    }
  });

  test("rejects accessors, symbols, and missing public compiler functions", () => {
    const accessorRequest = {};
    Object.defineProperty(accessorRequest, "material", {
      enumerable: true,
      get() {
        return { light: { panelAlpha: 0.5 } };
      },
    });
    const accessorResult = compilePairedV2SolarMaterialRequest(
      solar,
      sourceBytes,
      accessorRequest
    );
    assert.equal(accessorResult.errorCode, "REQUEST_REJECTED");

    const symbolRequest = { material: {} };
    symbolRequest[Symbol("untrusted")] = true;
    const symbolResult = compilePairedV2SolarMaterialRequest(solar, sourceBytes, symbolRequest);
    assert.equal(symbolResult.errorCode, "REQUEST_REJECTED");

    const unavailableResult = compilePairedV2SolarMaterialRequest(
      { bindSourceProfileV2: solar.bindSourceProfileV2 },
      sourceBytes,
      {}
    );
    assert.equal(unavailableResult.errorCode, "API_UNAVAILABLE");
    assert.equal(unavailableResult.error, "Solar material compiler unavailable.");
  });
});

