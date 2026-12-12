// Candidate dense-scene adapter. The current SVG-only payload has its own binding.
import { createHash } from "node:crypto";
import { compileScene, inspectScenePathSplits, partitionScenePath, reopenCanonicalSceneSvg, sceneImportSvg } from "@knowledge-forge-ai/theme-forge-stellar-burst/scene/v1";
import { descriptor, renderSvg } from "@knowledge-forge-ai/tfsb-raster-resvg";

const INPUT_LIMIT = 16 * 1024 * 1024;
const SCENE_LIMIT = 8 * 1024 * 1024;
const OUTPUT_LIMIT = 32 * 1024 * 1024;
const SVG_LIMIT = 16_000_000;
const PREVIEW_LIMIT = 4 * 1024 * 1024;
const PREVIEW_EDGE = 576;
const RENDERER_BUILD = "sha256:22bf6e9f9a100d972da0411a69c5ba504367fc1fa87b3b64e3f35e53926d2d70";
const ACTIONS = new Set(["compile", "canonicalize", "import_svg", "rasterize_svg", "split_path", "suggest_path_splits"]);
const REQUEST_KEYS = new Set(["action", "scene", "svgText", "dryRun", "compactPaths", "expectedSvgDigest", "splitPath", "suggestPathId"]);
const EXPORT_PNG_LIMIT = Math.floor((OUTPUT_LIMIT - 16 * 1024) * 3 / 4);
const hash = bytes => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const diagnostic = code => ({
  code, message: "Scene input did not satisfy the bounded engine contract.", severity: "error",
});
const fail = (action, code) => ({ status: "error", action, valid: false, diagnostics: [diagnostic(code)] });

async function renderScenePng(svgBytes, width, height) {
  if (descriptor.rendererBuildDigest !== RENDERER_BUILD) throw new Error("Renderer identity mismatch.");
  const result = await renderSvg({
    canonicalSvgBytes: svgBytes, width, height, backgroundRgba: null,
    alpha: "straight", fit: "contain-pad", colorSpace: "srgb",
  });
  if (result.descriptor.rendererBuildDigest !== RENDERER_BUILD || result.width !== width ||
      result.height !== height || result.pngBytes.byteLength === 0) {
    throw new Error("Invalid scene raster output.");
  }
  return result.pngBytes;
}

async function rasterPreview(svgBytes, receipt) {
  const { width, height } = receipt.artboard;
  const scale = Math.min(1, PREVIEW_EDGE / Math.max(width, height));
  const previewWidth = Math.max(1, Math.round(width * scale));
  const previewHeight = Math.max(1, Math.round(height * scale));
  const pngBytes = await renderScenePng(svgBytes, previewWidth, previewHeight);
  if (pngBytes.byteLength > PREVIEW_LIMIT) throw new Error("Invalid preview output.");
  return {
    mime: "image/png", width: previewWidth, height: previewHeight,
    bytes: Buffer.from(pngBytes).toString("base64"),
    sha256: hash(pngBytes), svgDigest: receipt.svgDigest, rendererBuildDigest: RENDERER_BUILD,
  };
}

async function compile(action, scene, importResult, compactPaths = false) {
  if (Buffer.byteLength(JSON.stringify(scene)) > SCENE_LIMIT) return fail(action, "SCENE_INPUT_LIMIT");
  const compiled = compileScene(scene, { fitInput: true, compactPaths });
  if (!compiled.ok) {
    return { status: "error", action, valid: false, diagnostics: compiled.diagnostics.slice(0, 128).map(d => diagnostic(d.code)) };
  }
  return compileResponse(action, compiled.value, importResult, true);
}

async function compileResponse(action, compiled, importResult, includeImportedScene) {
  const { canonicalJson, svg, metrics, receipt: { limits, ...receipt } } = compiled;
  const svgBytes = Buffer.from(svg);
  if (typeof canonicalJson !== "string" || Buffer.byteLength(canonicalJson) > SCENE_LIMIT ||
      hash(canonicalJson) !== receipt.sourceDigest || hash(svgBytes) !== receipt.svgDigest) {
    return fail(action, "SCENE_RECEIPT_INVALID");
  }
  if (svgBytes.length > SVG_LIMIT) return fail(action, "SCENE_OUTPUT_LIMIT");
  const response = { status: "success", action, valid: true, canonicalJson, svg, receipt, metrics, diagnostics: [] };
  if (svgBytes.length > PREVIEW_LIMIT) {
    try { response.rasterPreview = await rasterPreview(svgBytes, receipt); }
    catch { return fail(action, "SCENE_PREVIEW_REJECTED"); }
  }
  if (importResult) {
    response.classification = importResult.classification;
    response.reasonCodes = importResult.reasonCodes.slice(0, 128);
    response.normalizations = importResult.normalizations.slice(0, 128);
    if (includeImportedScene) response.importedScene = JSON.parse(canonicalJson);
  }
  return response;
}

async function rasterizeSvg(request) {
  const action = "rasterize_svg";
  const { svgText, expectedSvgDigest } = request;
  if (typeof svgText !== "string" || Buffer.byteLength(svgText) > SVG_LIMIT ||
      typeof expectedSvgDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(expectedSvgDigest) ||
      request.scene !== undefined || request.dryRun !== undefined) {
    return fail(action, "SCENE_REQUEST_INVALID");
  }
  const svgBytes = Buffer.from(svgText, "utf8");
  if (hash(svgBytes) !== expectedSvgDigest) return fail(action, "SCENE_RASTER_SVG_DIGEST_MISMATCH");

  const reviewed = reopenCanonicalSceneSvg(svgBytes);
  if (!reviewed.compiled || reviewed.compiled.receipt.svgDigest !== expectedSvgDigest) {
    return fail(action, "SCENE_RASTER_SVG_REJECTED");
  }
  const { width, height } = reviewed.compiled.receipt.artboard;
  let pngBytes;
  try {
    pngBytes = await renderScenePng(svgBytes, width, height);
  } catch {
    return fail(action, "SCENE_RASTERIZE_FAILED");
  }
  if (pngBytes.byteLength > EXPORT_PNG_LIMIT) return fail(action, "SCENE_OUTPUT_LIMIT");
  return {
    status: "success", action, valid: true, diagnostics: [],
    raster: {
      mime: "image/png", width, height, bytes: Buffer.from(pngBytes).toString("base64"),
      sha256: hash(pngBytes), svgDigest: expectedSvgDigest, rendererBuildDigest: RENDERER_BUILD,
    },
  };
}

function includesContourPair(elements) {
  return elements.some(element => element.type === "path" ? element.contourPair !== undefined :
    element.type === "group" && includesContourPair(element.children));
}

async function dispatch(request) {
  const action = request?.action;
  if (!ACTIONS.has(action) || Array.isArray(request) || Object.keys(request).some(key => !REQUEST_KEYS.has(key)) ||
      (request.dryRun !== undefined && typeof request.dryRun !== "boolean") ||
      (request.expectedSvgDigest !== undefined && action !== "rasterize_svg") ||
      (Object.hasOwn(request, "splitPath") && action !== "split_path") ||
      (Object.hasOwn(request, "suggestPathId") && action !== "suggest_path_splits") ||
      (request.compactPaths !== undefined &&
       ((action !== "compile" && action !== "split_path") || typeof request.compactPaths !== "boolean"))) {
    return fail(action === "suggest_path_splits" ? action : "compile", "SCENE_REQUEST_INVALID");
  }
  if (action === "suggest_path_splits") {
    const { scene, suggestPathId } = request;
    if (!scene || typeof suggestPathId !== "string" || suggestPathId.length > 128 ||
        request.svgText !== undefined || request.dryRun !== undefined) {
      return fail(action, "SCENE_REQUEST_INVALID");
    }
    if (Buffer.byteLength(JSON.stringify(scene)) > SCENE_LIMIT) return fail(action, "SCENE_INPUT_LIMIT");
    const result = inspectScenePathSplits(scene, suggestPathId);
    if (!result.ok) {
      const code = result.diagnostics[0]?.code === "SCENE_INVALID_PATH_EDITS"
        ? "SCENE_SUGGESTION_PATH_UNAVAILABLE" : "SCENE_SUGGESTION_SCENE_INVALID";
      return fail(action, code);
    }
    return { status: "success", action, valid: true, diagnostics: [], suggestions: result.value };
  }
  if (action === "split_path") {
    if (!request.scene || !Object.hasOwn(request, "splitPath") ||
        request.svgText !== undefined || request.dryRun !== undefined) {
      return fail(action, "SCENE_REQUEST_INVALID");
    }
    if (Buffer.byteLength(JSON.stringify(request.scene)) > SCENE_LIMIT) {
      return fail(action, "SCENE_INPUT_LIMIT");
    }
    const revised = partitionScenePath(request.scene, request.splitPath);
    if (!revised.ok) {
      return { status: "error", action, valid: false,
        diagnostics: revised.diagnostics.slice(0, 128).map(d => diagnostic(d.code)) };
    }
    return compile(action, JSON.parse(revised.value), undefined, request.compactPaths);
  }
  if (action === "rasterize_svg") return rasterizeSvg(request);
  if (action === "import_svg") {
    if (typeof request.svgText !== "string" || Buffer.byteLength(request.svgText) > SVG_LIMIT || request.scene !== undefined) {
      return fail(action, "SCENE_REQUEST_INVALID");
    }
    const bytes = Buffer.from(request.svgText, "utf8");
    const oversized = bytes.length > SCENE_LIMIT;
    // A spelling hint selects an exact round trip. It never admits the file.
    const looksCompact = request.svgText.startsWith('<?xml version="1.0" encoding="UTF-8"?>') &&
      /<path [^<>]*\bd="[Mm][-+.0-9]/.test(request.svgText);
    const mightContainPair = request.svgText.includes(" data-tfsb-contour-parts=");
    const exact = oversized || looksCompact || mightContainPair ? reopenCanonicalSceneSvg(bytes) : undefined;
    const paired = exact?.scene !== undefined && exact.compiled !== undefined &&
      includesContourPair(exact.scene.elements);
    const reviewed = oversized || exact?.compactPaths === true || paired;
    const imported = reviewed ? exact : sceneImportSvg(bytes);
    if (imported.classification !== "SUPPORTED_IMPORT" || !imported.scene) {
      return {
        status: "success", action, valid: false, classification: imported.classification,
        reasonCodes: imported.reasonCodes.slice(0, 128), normalizations: imported.normalizations.slice(0, 128),
        diagnostics: imported.reasonCodes.slice(0, 128).map(diagnostic),
      };
    }
    if (reviewed) {
      if (!imported.compiled) return fail(action, "SCENE_RECEIPT_INVALID");
      // A default-formatted reviewed pair uses the existing imported-scene
      // field so the host can validate its exact SVG digest without marking
      // the rest of the document as compact.
      const response = await compileResponse(action, imported.compiled, imported,
        paired && !oversized && imported.compactPaths !== true);
      if (response.valid && imported.compactPaths) response.reviewedCompact = true;
      return response;
    }
    return compile(action, imported.scene, imported);
  }
  if (!request.scene || request.svgText !== undefined) return fail(action, "SCENE_REQUEST_INVALID");
  return compile(action, request.scene, undefined, request.compactPaths);
}

export { dispatch };
