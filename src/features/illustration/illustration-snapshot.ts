/**
 * Frontend-owned validation for the public illustration 1.3 DTOs.
 *
 * The TFSB carrier/registry remains the semantic owner. This module only
 * accepts the closed, path-free wire projection and returns fresh frozen data;
 * it does not read a directory, decode a carrier, or invoke a provider.
 */

export const ILLUSTRATION_SNAPSHOT_SCHEMA = "tfsb.illustration-service-snapshot" as const;
export const ILLUSTRATION_PREVIEW_SCHEMA = "tfsb.illustration-service-preview" as const;
export const ILLUSTRATION_SERVICE_VERSION = 1 as const;
export const MAX_ILLUSTRATION_DERIVATIVE_HANDLES = 4 as const;
export const MAX_ILLUSTRATION_IMAGE_BYTES = 32 * 1_048_576;
export const MAX_ILLUSTRATION_IMAGE_DIMENSION = 16_384 as const;
export const MAX_ILLUSTRATION_IMAGE_PIXELS = 16_777_216 as const;
export const MAX_ILLUSTRATION_PREVIEW_BYTES = 4 * 1_048_576;
export const MAX_ILLUSTRATION_PREVIEW_DIMENSION = 1_024 as const;
export const MAX_ILLUSTRATION_PREVIEW_PIXELS = 1_048_576 as const;
export const MAX_ILLUSTRATION_PREVIEW_BASE64_BYTES = 5_592_408 as const;

export type IllustrationMime = "image/png" | "image/webp";
export type IllustrationSourceAlpha = "opaque" | "straight" | "premultiplied" | "unknown";
export type IllustrationDerivativeAlpha = "opaque" | "has-alpha" | "unknown";
export type IllustrationVerification = "png-pixels-decoded" | "webp-header-only";
export type IllustrationOperation = "import" | "generate" | "edit";

export interface PublicIllustrationSource {
  readonly sha256: string;
  readonly mime: IllustrationMime;
  readonly byteLength: number;
  readonly dimensions: Readonly<{ width: number; height: number }>;
  readonly alpha: IllustrationSourceAlpha;
}

export interface PublicIllustrationDerivative {
  readonly derivativeHandle: string;
  readonly id: string;
  readonly recipeDigest: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly mime: IllustrationMime;
  readonly width: number;
  readonly height: number;
  readonly alpha: IllustrationDerivativeAlpha;
  readonly verification: IllustrationVerification;
}

export interface PublicIllustrationSnapshot {
  readonly schema: typeof ILLUSTRATION_SNAPSHOT_SCHEMA;
  readonly version: typeof ILLUSTRATION_SERVICE_VERSION;
  readonly illustrationHandle: string;
  readonly manifestDigest: string;
  readonly recordDigest: string;
  readonly illustrationId: string;
  readonly revision: number;
  readonly operation: IllustrationOperation;
  readonly provider: string | null;
  readonly model: string | null;
  readonly source: PublicIllustrationSource;
  readonly lineage: Readonly<{ parentDigest: string | null }>;
  readonly derivatives: readonly PublicIllustrationDerivative[];
  readonly capabilities: Readonly<{
    readonly snapshot: true;
    readonly preview: true;
    readonly authoring: false;
    readonly export: false;
    readonly install: false;
  }>;
  readonly state: "ready";
}

export interface PublicIllustrationPreview {
  readonly schema: typeof ILLUSTRATION_PREVIEW_SCHEMA;
  readonly version: typeof ILLUSTRATION_SERVICE_VERSION;
  readonly bytesBase64: string;
  readonly derivativeHandle: string;
  readonly mime: IllustrationMime;
  readonly sha256: string;
  readonly byteLength: number;
  readonly width: number;
  readonly height: number;
  readonly alpha: IllustrationDerivativeAlpha;
  readonly verification: IllustrationVerification;
}

export type IllustrationSelectionResult =
  | { readonly cancelled: true }
  | { readonly cancelled: false; readonly illustration: PublicIllustrationSnapshot };

export class IllustrationSnapshotValidationError extends Error {
  constructor() {
    super("The illustration host returned an invalid public response.");
    this.name = "IllustrationSnapshotValidationError";
  }
}

const HANDLE = /^[A-Za-z0-9_-]{43}$/u;
const DIGEST = /^sha256:[a-f0-9]{64}$/u;
const ID = /^[a-z][a-z0-9]*(?:[-._][a-z0-9]+)*$/u;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;
const PRIVATE_TOKEN_PREFIX = /^(?:(?:sk|pk|rk|token|secret|bearer)(?:[-_]|$)|api[-_]key(?:[-_]|$))/iu;
const CREDENTIAL_TOKEN = /(?:^|[^A-Za-z0-9])(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{30,})/u;
const JWT = /(?:^|[^A-Za-z0-9])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/u;

type UnknownRecord = Record<string, unknown>;

function invalid(): never {
  throw new IllustrationSnapshotValidationError();
}

function ownRecord(value: unknown, keys: readonly string[]): UnknownRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid();
  let prototype: object | null;
  let actual: readonly (string | symbol)[];
  try {
    prototype = Object.getPrototypeOf(value);
    actual = Reflect.ownKeys(value);
  } catch {
    invalid();
  }
  if (prototype !== Object.prototype && prototype !== null) invalid();
  if (actual.length !== keys.length || actual.some((key) => typeof key !== "string" || !keys.includes(key))) invalid();
  const copy: UnknownRecord = Object.create(null) as UnknownRecord;
  for (const key of keys) {
    let descriptor: PropertyDescriptor | undefined;
    try { descriptor = Object.getOwnPropertyDescriptor(value, key); } catch { invalid(); }
    if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) invalid();
    copy[key] = descriptor.value;
  }
  return copy;
}

function ownArray(value: unknown, maximum: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length > maximum) invalid();
  let keys: readonly (string | symbol)[];
  try { keys = Reflect.ownKeys(value); } catch { invalid(); }
  if (keys.length !== value.length + 1 || !keys.includes("length")) invalid();
  const copy: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const key = String(index);
    if (!keys.includes(key)) invalid();
    let descriptor: PropertyDescriptor | undefined;
    try { descriptor = Object.getOwnPropertyDescriptor(value, key); } catch { invalid(); }
    if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) invalid();
    copy.push(descriptor.value);
  }
  return copy;
}

function boundedPositive(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= maximum;
}

function text(value: unknown, maximumBytes: number, pattern?: RegExp): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) invalid();
  if (new TextEncoder().encode(value).byteLength > maximumBytes || (pattern && !pattern.test(value))) invalid();
  return value;
}

function digest(value: unknown): string {
  return text(value, 71, DIGEST);
}

function handle(value: unknown): string {
  return text(value, 43, HANDLE);
}

function identifier(value: unknown): string {
  const result = text(value, 128, ID);
  if (CREDENTIAL_TOKEN.test(result) || JWT.test(result)) invalid();
  return result;
}

function dimensions(value: unknown, maximumDimension: number, maximumPixels: number): Readonly<{ width: number; height: number }> {
  const item = ownRecord(value, ["width", "height"]);
  if (!boundedPositive(item.width, maximumDimension) || !boundedPositive(item.height, maximumDimension)
      || item.width * item.height > maximumPixels) invalid();
  return Object.freeze({ width: item.width, height: item.height });
}

function providerOrModel(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > 128
      || value !== value.normalize("NFC") || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value)
      || PRIVATE_TOKEN_PREFIX.test(value) || CREDENTIAL_TOKEN.test(value) || JWT.test(value)) invalid();
  if (new TextEncoder().encode(value).byteLength > 128) invalid();
  return value;
}

function mime(value: unknown): IllustrationMime {
  if (value !== "image/png" && value !== "image/webp") invalid();
  return value;
}

function sourceAlpha(value: unknown): IllustrationSourceAlpha {
  if (value !== "opaque" && value !== "straight" && value !== "premultiplied" && value !== "unknown") invalid();
  return value;
}

function derivativeAlpha(value: unknown): IllustrationDerivativeAlpha {
  if (value !== "opaque" && value !== "has-alpha" && value !== "unknown") invalid();
  return value;
}

function verification(value: unknown, imageMime: IllustrationMime): IllustrationVerification {
  if (imageMime === "image/png" && value === "png-pixels-decoded") return value;
  if (imageMime === "image/webp" && value === "webp-header-only") return value;
  invalid();
}

function descriptor(value: unknown): PublicIllustrationDerivative {
  const item = ownRecord(value, ["derivativeHandle", "id", "recipeDigest", "sha256", "byteLength", "mime", "width", "height", "alpha", "verification"]);
  const imageMime = mime(item.mime);
  const result = {
    derivativeHandle: handle(item.derivativeHandle),
    id: identifier(item.id),
    recipeDigest: digest(item.recipeDigest),
    sha256: digest(item.sha256),
    byteLength: boundedPositive(item.byteLength, MAX_ILLUSTRATION_IMAGE_BYTES) ? item.byteLength : invalid(),
    mime: imageMime,
    width: boundedPositive(item.width, MAX_ILLUSTRATION_IMAGE_DIMENSION) ? item.width : invalid(),
    height: boundedPositive(item.height, MAX_ILLUSTRATION_IMAGE_DIMENSION) ? item.height : invalid(),
    alpha: derivativeAlpha(item.alpha),
    verification: verification(item.verification, imageMime),
  } as PublicIllustrationDerivative;
  if (result.width * result.height > MAX_ILLUSTRATION_IMAGE_PIXELS) invalid();
  return result;
}

type PublicIllustrationPreviewDescriptor = Omit<PublicIllustrationDerivative, "id" | "recipeDigest">;

function previewDescriptor(value: unknown): PublicIllustrationPreviewDescriptor {
  const item = ownRecord(value, ["derivativeHandle", "mime", "sha256", "byteLength", "width", "height", "alpha", "verification"]);
  const imageMime = mime(item.mime);
  const result = {
    derivativeHandle: handle(item.derivativeHandle),
    sha256: digest(item.sha256),
    byteLength: boundedPositive(item.byteLength, MAX_ILLUSTRATION_PREVIEW_BYTES) ? item.byteLength : invalid(),
    mime: imageMime,
    width: boundedPositive(item.width, MAX_ILLUSTRATION_PREVIEW_DIMENSION) ? item.width : invalid(),
    height: boundedPositive(item.height, MAX_ILLUSTRATION_PREVIEW_DIMENSION) ? item.height : invalid(),
    alpha: derivativeAlpha(item.alpha),
    verification: verification(item.verification, imageMime),
  } as PublicIllustrationPreviewDescriptor;
  if (result.width * result.height > MAX_ILLUSTRATION_PREVIEW_PIXELS) invalid();
  return result;
}

function base64(value: unknown, byteLength: number): string {
  const encoded = text(value, MAX_ILLUSTRATION_PREVIEW_BASE64_BYTES, BASE64);
  if (encoded.length % 4 !== 0 || encoded.length !== 4 * Math.ceil(byteLength / 3)) invalid();
  let decoded: string;
  try { decoded = atob(encoded); } catch { invalid(); }
  if (decoded.length !== byteLength || btoa(decoded) !== encoded) invalid();
  return encoded;
}

export function validateIllustrationSnapshot(value: unknown): PublicIllustrationSnapshot {
  const item = ownRecord(value, ["schema", "version", "illustrationHandle", "manifestDigest", "recordDigest", "illustrationId", "revision", "operation", "provider", "model", "source", "lineage", "derivatives", "capabilities", "state"]);
  if (item.schema !== ILLUSTRATION_SNAPSHOT_SCHEMA || item.version !== ILLUSTRATION_SERVICE_VERSION || item.state !== "ready") invalid();
  const source = ownRecord(item.source, ["sha256", "mime", "byteLength", "dimensions", "alpha"]);
  const sourceMime = mime(source.mime);
  if (!boundedPositive(source.byteLength, MAX_ILLUSTRATION_IMAGE_BYTES)) invalid();
  const sourceValue: PublicIllustrationSource = Object.freeze({
    sha256: digest(source.sha256),
    mime: sourceMime,
    byteLength: source.byteLength,
    dimensions: dimensions(source.dimensions, MAX_ILLUSTRATION_IMAGE_DIMENSION, MAX_ILLUSTRATION_IMAGE_PIXELS),
    alpha: sourceAlpha(source.alpha),
  });
  const lineage = ownRecord(item.lineage, ["parentDigest"]);
  if (lineage.parentDigest !== null) digest(lineage.parentDigest);
  const rawDerivatives = ownArray(item.derivatives, MAX_ILLUSTRATION_DERIVATIVE_HANDLES);
  const handles = new Set<string>();
  const ids = new Set<string>();
  const derivatives = rawDerivatives.map((raw) => {
    const derivative = descriptor(raw);
    if (handles.has(derivative.derivativeHandle) || ids.has(derivative.id)) invalid();
    handles.add(derivative.derivativeHandle);
    ids.add(derivative.id);
    return Object.freeze(derivative);
  });
  const capabilities = ownRecord(item.capabilities, ["snapshot", "preview", "authoring", "export", "install"]);
  if (capabilities.snapshot !== true || capabilities.preview !== true || capabilities.authoring !== false
      || capabilities.export !== false || capabilities.install !== false) invalid();
  const operation = item.operation;
  if (operation !== "import" && operation !== "generate" && operation !== "edit") invalid();
  if (!boundedPositive(item.revision, 1_000_000)) invalid();
  return Object.freeze({
    schema: ILLUSTRATION_SNAPSHOT_SCHEMA,
    version: ILLUSTRATION_SERVICE_VERSION,
    illustrationHandle: handle(item.illustrationHandle),
    manifestDigest: digest(item.manifestDigest),
    recordDigest: digest(item.recordDigest),
    illustrationId: identifier(item.illustrationId),
    revision: item.revision,
    operation,
    provider: providerOrModel(item.provider),
    model: providerOrModel(item.model),
    source: sourceValue,
    lineage: Object.freeze({ parentDigest: lineage.parentDigest === null ? null : digest(lineage.parentDigest) }),
    derivatives,
    capabilities: Object.freeze({ snapshot: true, preview: true, authoring: false, export: false, install: false }),
    state: "ready",
  });
}

export function validateIllustrationPreview(value: unknown): PublicIllustrationPreview {
  const item = ownRecord(value, ["schema", "version", "derivativeHandle", "mime", "bytesBase64", "byteLength", "sha256", "width", "height", "alpha", "verification"]);
  if (item.schema !== ILLUSTRATION_PREVIEW_SCHEMA || item.version !== ILLUSTRATION_SERVICE_VERSION) invalid();
  const itemByteLength = boundedPositive(item.byteLength, MAX_ILLUSTRATION_PREVIEW_BYTES) ? item.byteLength : invalid();
  const parsed = previewDescriptor({
    derivativeHandle: item.derivativeHandle,
    mime: item.mime,
    sha256: item.sha256,
    byteLength: itemByteLength,
    width: item.width,
    height: item.height,
    alpha: item.alpha,
    verification: item.verification,
  });
  return Object.freeze({
    schema: ILLUSTRATION_PREVIEW_SCHEMA,
    version: ILLUSTRATION_SERVICE_VERSION,
    derivativeHandle: parsed.derivativeHandle,
    mime: parsed.mime,
    bytesBase64: base64(item.bytesBase64, itemByteLength),
    byteLength: parsed.byteLength,
    sha256: parsed.sha256,
    width: parsed.width,
    height: parsed.height,
    alpha: parsed.alpha,
    verification: parsed.verification,
  });
}

export function validateIllustrationSelection(value: unknown): IllustrationSelectionResult {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid();
  const candidate = value as object;
  let cancelled: PropertyDescriptor | undefined;
  try { cancelled = Object.getOwnPropertyDescriptor(candidate, "cancelled"); } catch { invalid(); }
  if (cancelled === undefined || !Object.hasOwn(cancelled, "value")) invalid();
  if (cancelled.value === true) {
    const item = ownRecord(value, ["cancelled"]);
    if (item.cancelled !== true) invalid();
    return Object.freeze({ cancelled: true });
  }
  const item = ownRecord(value, ["cancelled", "illustration"]);
  if (item.cancelled !== false) invalid();
  return Object.freeze({ cancelled: false, illustration: validateIllustrationSnapshot(item.illustration) });
}

export function previewDescriptorFromSnapshot(value: PublicIllustrationDerivative): Readonly<PublicIllustrationPreviewDescriptor> {
  return Object.freeze({
    derivativeHandle: value.derivativeHandle,
    mime: value.mime,
    sha256: value.sha256,
    byteLength: value.byteLength,
    width: value.width,
    height: value.height,
    alpha: value.alpha,
    verification: value.verification,
  });
}
