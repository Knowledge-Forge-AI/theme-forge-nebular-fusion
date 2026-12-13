/**
 * Pure, bounded preparation for a future native Solar material adapter action.
 *
 * The caller supplies the already-loaded public Solar Sail module and exact
 * source bytes held by a native custody layer. This module deliberately has
 * no filesystem, process, network, or payload-discovery authority.
 */

export const MATERIAL_COMPILE_SCHEMA = "tfss.studio-material-compile-v1";
export const MATERIAL_PREVIEW_SCHEMA = "tfss.studio-material-preview-v1";

const MATERIAL_EXPORT_DATA = Symbol("tfss.material.export-data");

const MAX_PROFILE_BYTES = 1024 * 1024;
const MODE_NAMES = ["light", "dark"];
const MATERIAL_FIELDS = [
  "panelAlpha",
  "borderAlpha",
  "blur",
  "saturation",
  "reducedTransparency",
];
const REQUEST_KEYS = ["material", "solidFallback"];
const BLUR_RE = /^(?:0|(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)px)$/u;
const DIGEST_RE = /^[a-f0-9]{64}$/u;

const ERROR_MESSAGES = Object.freeze({
  REQUEST_REJECTED: "Material request rejected.",
  SOURCE_REJECTED: "Source profile rejected.",
  API_UNAVAILABLE: "Solar material compiler unavailable.",
  COMPILATION_REJECTED: "Material compilation rejected.",
  INTERNAL_FAILURE: "Material compilation failed.",
});

const NO_MATERIAL_DIAGNOSTICS = Object.freeze([
  Object.freeze({ code: "MATERIAL_SIDECAR_OMITTED", severity: "info" }),
]);
const MATERIAL_DIAGNOSTICS = Object.freeze([
  Object.freeze({ code: "MATERIAL_SIDECAR_COMPILED", severity: "info" }),
]);

class ClosedMaterialFailure extends Error {
  constructor(code) {
    super(code);
    this.name = "ClosedMaterialFailure";
    this.code = code;
  }
}

function reject(code) {
  throw new ClosedMaterialFailure(code);
}

function isPlainRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertPlainRecord(value, code) {
  try {
    if (!isPlainRecord(value)) reject(code);
    if (Object.getOwnPropertySymbols(value).length > 0) reject(code);
    return value;
  } catch (error) {
    if (error instanceof ClosedMaterialFailure) throw error;
    reject(code);
  }
}

function assertKnownKeys(value, allowed, code) {
  for (const key of Object.getOwnPropertyNames(value)) {
    if (!allowed.includes(key)) reject(code);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
      reject(code);
    }
  }
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function readOwn(value, key, code) {
  if (!hasOwn(value, key)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
    reject(code);
  }
  if (descriptor.value === undefined) reject(code);
  return descriptor.value;
}

function hasLoneSurrogate(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= value.length) return true;
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function finiteBetween(value, minimum, maximum, code) {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    Object.is(value, -0) ||
    value < minimum ||
    value > maximum
  ) {
    reject(code);
  }
  return value;
}

function validateBlur(value, code) {
  if (
    typeof value !== "string" ||
    hasLoneSurrogate(value) ||
    !BLUR_RE.test(value)
  ) {
    reject(code);
  }
  const pixels = Number(value.slice(0, -2));
  if (!Number.isFinite(pixels) || pixels < 0 || pixels > 64) reject(code);
  return value;
}

function validateMode(value, code) {
  assertPlainRecord(value, code);
  assertKnownKeys(value, MATERIAL_FIELDS, code);
  const clean = {};

  if (hasOwn(value, "panelAlpha")) {
    clean.panelAlpha = finiteBetween(readOwn(value, "panelAlpha", code), 0, 1, code);
  }
  if (hasOwn(value, "borderAlpha")) {
    clean.borderAlpha = finiteBetween(readOwn(value, "borderAlpha", code), 0, 1, code);
  }
  if (hasOwn(value, "blur")) {
    clean.blur = validateBlur(readOwn(value, "blur", code), code);
  }
  if (hasOwn(value, "saturation")) {
    clean.saturation = finiteBetween(readOwn(value, "saturation", code), 0, 2, code);
  }
  if (hasOwn(value, "reducedTransparency")) {
    const reducedTransparency = readOwn(value, "reducedTransparency", code);
    if (reducedTransparency !== "preserve" && reducedTransparency !== "reduce") {
      reject(code);
    }
    clean.reducedTransparency = reducedTransparency;
  }

  return clean;
}

function validateMaterial(value) {
  assertPlainRecord(value, "REQUEST_REJECTED");
  assertKnownKeys(value, MODE_NAMES, "REQUEST_REJECTED");
  const clean = {};
  for (const mode of MODE_NAMES) {
    if (hasOwn(value, mode)) {
      clean[mode] = validateMode(readOwn(value, mode, "REQUEST_REJECTED"), "REQUEST_REJECTED");
    }
  }
  return clean;
}

function validateRequest(value) {
  if (value === undefined) return {};
  assertPlainRecord(value, "REQUEST_REJECTED");
  assertKnownKeys(value, REQUEST_KEYS, "REQUEST_REJECTED");
  const clean = {};

  if (hasOwn(value, "material")) {
    clean.material = validateMaterial(readOwn(value, "material", "REQUEST_REJECTED"));
  }
  if (hasOwn(value, "solidFallback")) {
    const solidFallback = readOwn(value, "solidFallback", "REQUEST_REJECTED");
    if (solidFallback !== "source-tint") reject("REQUEST_REJECTED");
    clean.solidFallback = solidFallback;
  }

  return clean;
}

function copySourceBytes(value) {
  if (!(value instanceof Uint8Array)) reject("SOURCE_REJECTED");
  if (value.byteLength === 0 || value.byteLength > MAX_PROFILE_BYTES) {
    reject("SOURCE_REJECTED");
  }
  return new Uint8Array(value);
}

function getSolarFunction(solarModule, name) {
  if (
    (!solarModule || (typeof solarModule !== "object" && typeof solarModule !== "function"))
  ) {
    reject("API_UNAVAILABLE");
  }
  let candidate;
  try {
    candidate = solarModule[name];
  } catch {
    reject("API_UNAVAILABLE");
  }
  if (typeof candidate !== "function") reject("API_UNAVAILABLE");
  return candidate;
}

function isDigest(value) {
  return typeof value === "string" && DIGEST_RE.test(value);
}

function readProvenance(bound, code) {
  let provenance;
  try {
    provenance = bound?.provenance;
  } catch {
    reject(code);
  }
  if (!provenance || typeof provenance !== "object") reject(code);
  const verificationStatus = provenance.verificationStatus;
  if (verificationStatus !== "verified" && verificationStatus !== "transformed") {
    reject(code);
  }
  if (!isDigest(provenance.rawSourceSha256)) reject(code);
  if (typeof provenance.isTransformed !== "boolean") reject(code);
  if (provenance.isTransformed !== (verificationStatus === "transformed")) {
    reject(code);
  }
  if (provenance.isTransformed && !isDigest(provenance.parentSourceSha256)) {
    reject(code);
  }
  return provenance;
}

function freezePreview(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const key of Reflect.ownKeys(value)) {
    freezePreview(value[key]);
  }
  return Object.freeze(value);
}

function projectMaterial(sidecar, receipt, compilation, result, computeSha256) {
  if (!sidecar || typeof sidecar !== "object" || !receipt || typeof receipt !== "object") {
    reject("COMPILATION_REJECTED");
  }
  if (!(sidecar.files instanceof Map)) reject("COMPILATION_REJECTED");
  if (typeof sidecar.css !== "string" || typeof sidecar.sidecarJson !== "string") {
    reject("COMPILATION_REJECTED");
  }
  if (typeof sidecar.descriptorJson !== "string") reject("COMPILATION_REJECTED");
  if (
    !sidecar.sidecar ||
    typeof sidecar.sidecar !== "object" ||
    !sidecar.descriptor ||
    typeof sidecar.descriptor !== "object"
  ) {
    reject("COMPILATION_REJECTED");
  }
  if (!Array.isArray(receipt.sidecar?.files)) reject("COMPILATION_REJECTED");
  if (sidecar.sidecar?.schemaVersion !== "tfss.material-v1") {
    reject("COMPILATION_REJECTED");
  }
  if (sidecar.descriptor?.materialSchemaVersion !== "tfss.material-v1") {
    reject("COMPILATION_REJECTED");
  }
  if (
    sidecar.sidecar.theme?.inputDigest !== compilation.inputDigest ||
    sidecar.sidecar.theme?.outputDigest !== compilation.outputDigest ||
    sidecar.descriptor?.themeInputDigest !== compilation.inputDigest ||
    sidecar.descriptor?.themeOutputDigest !== compilation.outputDigest ||
    sidecar.sidecar.sourceProfileSha256 !== result.sourceProfileSha256 ||
    sidecar.descriptor.sourceProfileSha256 !== result.sourceProfileSha256
  ) {
    reject("COMPILATION_REJECTED");
  }
  if (
    sidecar.materialInputDigest !== sidecar.descriptor.materialInputDigest ||
    sidecar.cssOutputDigest !== sidecar.descriptor.cssOutputDigest ||
    sidecar.cssOutputDigest !== computeSha256(sidecar.css) ||
    computeSha256(sidecar.sidecarJson) !== receipt.sidecar.sidecarOutputDigest ||
    computeSha256(sidecar.descriptorJson) !== receipt.sidecar.descriptorDigest ||
    sidecar.materialInputDigest !== receipt.sidecar.materialInputDigest ||
    sidecar.cssOutputDigest !== receipt.sidecar.cssOutputDigest
  ) {
    reject("COMPILATION_REJECTED");
  }

  const files = [];
  const receiptFiles = receipt.sidecar.files;
  if (receiptFiles.length !== sidecar.files.size) reject("COMPILATION_REJECTED");
  let fileIndex = 0;
  for (const [path, content] of sidecar.files.entries()) {
    if (typeof path !== "string" || typeof content !== "string") {
      reject("COMPILATION_REJECTED");
    }
    const receiptFile = receiptFiles[fileIndex];
    if (
      !receiptFile ||
      receiptFile.path !== path ||
      !isDigest(receiptFile.sha256) ||
      receiptFile.sha256 !== computeSha256(content)
    ) {
      reject("COMPILATION_REJECTED");
    }
    files.push({ path, content });
    fileIndex += 1;
  }
  return {
    schemaVersion: "tfss.material-v1",
    sidecar: sidecar.sidecar,
    descriptor: sidecar.descriptor,
    sidecarJson: sidecar.sidecarJson,
    descriptorJson: sidecar.descriptorJson,
    css: sidecar.css,
    materialInputDigest: sidecar.materialInputDigest,
    cssOutputDigest: sidecar.cssOutputDigest,
    files,
    receipt,
  };
}

function assertCrossBindings(result, provenance, computeSha256) {
  if (!result || typeof result !== "object") reject("COMPILATION_REJECTED");
  if (!result.specification || !result.compilation || !result.report) {
    reject("COMPILATION_REJECTED");
  }
  const compilation = result.compilation;
  if (
    typeof compilation.css !== "string" ||
    !isDigest(compilation.inputDigest) ||
    !isDigest(compilation.outputDigest) ||
    !compilation.descriptor ||
    typeof compilation.descriptor !== "object" ||
    !isDigest(compilation.descriptor.inputDigest) ||
    !isDigest(compilation.descriptor.outputDigest) ||
    compilation.descriptor.inputDigest !== compilation.inputDigest ||
    compilation.descriptor.outputDigest !== compilation.outputDigest ||
    computeSha256(compilation.css) !== compilation.outputDigest
  ) {
    reject("COMPILATION_REJECTED");
  }
  if (
    compilation.specification.sourceProfileSha256 !== result.sourceProfileSha256 ||
    result.report.schema !== "tf-paired-mapping-report-v2" ||
    result.report.target !== "solar-sail" ||
    !isDigest(result.report.digest) ||
    result.report.canonicalDigest !== result.canonicalDigest ||
    result.report.sourceSha256 !== result.sourceProfileSha256 ||
    result.report.sourceVerification !==
      (provenance.isTransformed ? "transformed" : "source-bytes")
  ) {
    reject("COMPILATION_REJECTED");
  }
}

function projectSuccess(result, provenance, originalSourceProfileSha256, computeSha256) {
  if (!result || typeof result !== "object") reject("COMPILATION_REJECTED");
  if (!result.specification || !result.compilation || !result.report) {
    reject("COMPILATION_REJECTED");
  }
  if (!isDigest(result.canonicalDigest) || !isDigest(result.canonicalProfileSha256)) {
    reject("COMPILATION_REJECTED");
  }
  if (!isDigest(result.sourceProfileSha256)) reject("COMPILATION_REJECTED");
  if (
    result.canonicalDigest !== provenance.canonicalDigest ||
    result.sourceProfileSha256 !== provenance.rawSourceSha256
  ) {
    reject("COMPILATION_REJECTED");
  }
  assertCrossBindings(result, provenance, computeSha256);

  const hasSidecar = result.sidecar !== undefined;
  if (hasSidecar !== (result.receipt !== undefined)) reject("COMPILATION_REJECTED");

  let material = null;
  if (hasSidecar) {
    const receipt = result.receipt;
    if (
      receipt.profile?.sourceVerification !== provenance.verificationStatus ||
      receipt.profile?.canonicalDigest !== result.canonicalDigest ||
      receipt.profile?.canonicalSha256 !== result.canonicalProfileSha256 ||
      receipt.profile?.sourceProfileSha256 !== result.sourceProfileSha256
    ) {
      reject("COMPILATION_REJECTED");
    }
    material = projectMaterial(
      result.sidecar,
      receipt,
      result.compilation,
      result,
      computeSha256
    );
  }

  const provenanceSummary = {
    verificationStatus: provenance.verificationStatus,
    isTransformed: provenance.isTransformed,
    sourceProfileSha256: result.sourceProfileSha256,
    canonicalProfileSha256: result.canonicalProfileSha256,
    canonicalDigest: result.canonicalDigest,
    originalSourceProfileSha256,
    ...(provenance.isTransformed
      ? { parentSourceProfileSha256: provenance.parentSourceSha256 }
      : {}),
  };
  const preview = freezePreview({
    schemaVersion: MATERIAL_PREVIEW_SCHEMA,
    baseCss: result.compilation.css,
    materialCss: material?.css ?? null,
    materialSchemaVersion: material?.schemaVersion ?? null,
    digests: {
      baseInputDigest: result.compilation.inputDigest,
      baseOutputDigest: result.compilation.outputDigest,
      baseReportDigest: result.report.digest,
      ...(material
        ? {
            materialInputDigest: material.materialInputDigest,
            materialSidecarOutputDigest: material.receipt.sidecar.sidecarOutputDigest,
            materialDescriptorDigest: material.receipt.sidecar.descriptorDigest,
            materialCssOutputDigest: material.cssOutputDigest,
          }
        : {}),
    },
    verification: provenanceSummary,
    diagnostics: material ? MATERIAL_DIAGNOSTICS : NO_MATERIAL_DIAGNOSTICS,
  });
  const internalExportData = {
    base: {
      specification: result.specification,
      compilation: result.compilation,
      report: result.report,
      canonicalDigest: result.canonicalDigest,
      canonicalProfileSha256: result.canonicalProfileSha256,
      sourceProfileSha256: result.sourceProfileSha256,
    },
    material: result.sidecar
      ? { sidecar: result.sidecar, receipt: result.receipt }
      : null,
    provenance: provenanceSummary,
  };
  const response = {
    schemaVersion: MATERIAL_COMPILE_SCHEMA,
    status: "ok",
    valid: true,
    preview,
  };
  Object.defineProperties(response, {
    base: { value: internalExportData.base, enumerable: false },
    material: { value: material, enumerable: false },
    provenance: { value: provenanceSummary, enumerable: false },
    [MATERIAL_EXPORT_DATA]: {
      value: internalExportData,
      enumerable: false,
    },
  });
  return response;
}

/**
 * Return native-only export data from a successful in-process result. The
 * value is deliberately non-enumerable on the result and must not cross JSON
 * or Tauri; it retains Solar's Map-backed package members for a later native
 * export operation.
 */
export function getMaterialExportData(value) {
  if (!value || typeof value !== "object") return undefined;
  return value[MATERIAL_EXPORT_DATA];
}

function closedFailure(code) {
  const safeCode = Object.hasOwn(ERROR_MESSAGES, code) ? code : "INTERNAL_FAILURE";
  return {
    schemaVersion: MATERIAL_COMPILE_SCHEMA,
    status: "error",
    valid: false,
    preview: null,
    errorCode: safeCode,
    error: ERROR_MESSAGES[safeCode],
    details: [],
  };
}

/**
 * Bind exact native-custody bytes and compile a bounded material request.
 *
 * `request.material` is intentionally tri-state: omitted preserves any
 * authored source material; an empty object transforms the bound child to
 * no authored material; populated light/dark modes produce the sidecar. The
 * optional `solidFallback` is the only accepted policy.
 *
 * @param {object} solarModule Public Solar Sail entrypoint namespace.
 * @param {Uint8Array} rawSourceBytes Exact v2 source bytes from native custody.
 * @param {object|undefined} request Closed material controls and policy.
 * @returns {object} A closed success/error result safe for a future adapter.
 */
export function compilePairedV2SolarMaterialRequest(
  solarModule,
  rawSourceBytes,
  request
) {
  try {
    const controls = validateRequest(request);
    const source = copySourceBytes(rawSourceBytes);
    const bindSourceProfileV2 = getSolarFunction(solarModule, "bindSourceProfileV2");
    const compilePairedV2SolarMaterial = getSolarFunction(
      solarModule,
      "compilePairedV2SolarMaterial"
    );
    const computeSha256 = getSolarFunction(solarModule, "computeSha256");

    let bound;
    try {
      bound = bindSourceProfileV2(source);
    } catch {
      reject("SOURCE_REJECTED");
    }
    if (!bound || typeof bound !== "object") reject("SOURCE_REJECTED");
    const originalProvenance = readProvenance(bound, "SOURCE_REJECTED");
    const originalSourceProfileSha256 = originalProvenance.rawSourceSha256;

    let workingBound = bound;
    if (hasOwn(controls, "material")) {
      let transformed;
      try {
        transformed = bound.transform((draft) => {
          draft.material = controls.material;
        });
      } catch {
        reject("REQUEST_REJECTED");
      }
      if (!transformed || typeof transformed !== "object") reject("COMPILATION_REJECTED");
      workingBound = transformed;
    }

    const provenance = readProvenance(workingBound, "COMPILATION_REJECTED");
    const options = {
      expectedSourceProfileSha256: provenance.rawSourceSha256,
      ...(hasOwn(controls, "solidFallback")
        ? { solidFallback: controls.solidFallback }
        : {}),
    };
    let result;
    try {
      result = compilePairedV2SolarMaterial(workingBound, options);
    } catch {
      reject("COMPILATION_REJECTED");
    }
    return projectSuccess(
      result,
      provenance,
      originalSourceProfileSha256,
      computeSha256
    );
  } catch (error) {
    if (error instanceof ClosedMaterialFailure) return closedFailure(error.code);
    return closedFailure("INTERNAL_FAILURE");
  }
}

