import packageJson from "../../../../package.json";
import type { PublicIllustrationSnapshot } from "../illustration-snapshot";

export const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg=="), (value) => value.charCodeAt(0));
export const pngDigest = "sha256:d8aeb7b31114535bbf9035568464d5eb3dadfabaa70525a487d2c04571203426";
export const handle = "a".repeat(43);
export const snapshot: PublicIllustrationSnapshot = {
  schema: "tfsb.illustration-service-snapshot",
  version: 1,
  illustrationHandle: "i".repeat(43),
  manifestDigest: `sha256:${"b".repeat(64)}`,
  recordDigest: `sha256:${"c".repeat(64)}`,
  illustrationId: "rei-main",
  revision: 1,
  operation: "import",
  provider: null,
  model: null,
  source: {
    sha256: pngDigest,
    mime: "image/png",
    byteLength: png.byteLength,
    dimensions: { width: 1, height: 1 },
    alpha: "straight",
  },
  lineage: { parentDigest: null },
  derivatives: [{
    derivativeHandle: handle,
    id: "main",
    recipeDigest: `sha256:${"d".repeat(64)}`,
    sha256: pngDigest,
    byteLength: png.byteLength,
    mime: "image/png",
    width: 1,
    height: 1,
    alpha: "has-alpha",
    verification: "png-pixels-decoded",
  }],
  capabilities: { snapshot: true, preview: true, authoring: false, export: false, install: false },
  state: "ready",
};

export const preview = {
  schema: "tfsb.illustration-service-preview",
  version: 1,
  derivativeHandle: handle,
  mime: "image/png" as const,
  bytesBase64: btoa(String.fromCharCode(...png)),
  byteLength: png.byteLength,
  sha256: pngDigest,
  width: 1,
  height: 1,
  alpha: "has-alpha" as const,
  verification: "png-pixels-decoded" as const,
} as const;

export const alternateHandle = "b".repeat(43);
export const alternateDerivative = {
  ...snapshot.derivatives[0]!,
  derivativeHandle: alternateHandle,
  id: "alternate",
  recipeDigest: `sha256:${"e".repeat(64)}`,
};
export const alternatePreview = { ...preview, derivativeHandle: alternateHandle };
export const oversizedDerivative = {
  ...snapshot.derivatives[0]!,
  id: "oversize",
  byteLength: 4 * 1_048_576 + 1,
};
export const oversizedSnapshot = { ...snapshot, derivatives: [oversizedDerivative] };

export const readyStatus = {
  state: "ready",
  selectedProtocolVersion: "1.3",
  capabilities: {
    illustration: {
      schemaVersion: 1 as const,
      methods: { open: true as const, previewGet: true as const },
      limits: { maxPreviewBytes: 4_194_304 as const, maxDimension: 1_024 as const, maxPixels: 1_048_576 as const, maxDerivativeHandles: 4 as const },
      state: "read-only" as const,
    },
  },
};

export const notReadyStatus = { ...readyStatus, state: "starting" };

export const hostStatus13 = {
  schemaVersion: 1,
  studioVersion: packageJson.version,
  manifestDigest: "a".repeat(64),
  state: "ready",
  selectedProtocolVersion: "1.3",
  serverVersion: "0.1.0",
  methods: ["assetDiff", "assetGet", "assetList", "assetValidate", "cancellation", "mutationPlans", "planApply", "previewStatus", "progress", "projectList", "projectOpen", "sourceAnalyze", "sourceOpen", "workspaceOpen", "workspaceStatus"],
  capabilities: {
    baseMethods: ["assetDiff", "assetGet", "assetList", "assetValidate", "cancellation", "mutationPlans", "planApply", "previewStatus", "progress", "projectList", "projectOpen", "sourceAnalyze", "sourceOpen", "workspaceOpen", "workspaceStatus"],
    brandReads: ["consumerLockStatus", "consumerProfileList", "diff", "exportCapability", "exportStatus", "familyList", "qaProfileGet", "qaProfileList", "qaResultGet", "recipeGraph", "status", "tokenList", "visualEvidenceGet"],
    brandSourcePurposes: ["brandBundle", "npmInstalledPackage"],
    limits: { assetPageSizeDefault: 64, assetPageSizeMax: 128, assetPageSizeMin: 1, brandPageSizeDefault: 64, brandPageSizeMax: 128, brandPageSizeMin: 1, maxDiffResultBytes: 16_777_216, maxFrameBytes: 16_777_216, maxQaResultBytes: 16_777_216 },
    planCapabilities: { consumerInstall: true, consumerSync: true, derive: true, export: true, qaBaseline: true },
    illustration: readyStatus.capabilities.illustration,
  },
  raster: { available: true, qualificationIdentity: "sha256:4bb08e677b87ef1ca74c35c5c22f547cebef4c22a1f98a08a9246fd9397d0f11" },
  projectOpenCount: 0,
  sourceOpenCount: 0,
  lastReasonCode: null,
};

