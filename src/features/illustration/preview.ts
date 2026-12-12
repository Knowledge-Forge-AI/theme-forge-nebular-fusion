// Public illustration DTO validation and browser-only preview lifetime.
// The TFSB carrier owner remains authoritative for record and raster semantics.
export const MAX_PREVIEW_BYTES = 4 * 1_048_576;
export const MAX_PREVIEW_DIMENSION = 1024;
export const MAX_PREVIEW_PIXELS = 1_048_576;

export interface PublicIllustrationDerivative {
  readonly derivativeHandle: string;
  readonly mime: "image/png" | "image/webp";
  readonly sha256: string;
  readonly byteLength: number;
  readonly width: number;
  readonly height: number;
  readonly alpha: "opaque" | "has-alpha" | "unknown";
  readonly verification: "png-pixels-decoded" | "webp-header-only";
}

export interface PublicIllustrationPreview extends PublicIllustrationDerivative {
  readonly schema: "tfsb.illustration-service-preview";
  readonly version: 1;
  readonly bytesBase64: string;
}

export class IllustrationPreviewError extends Error {
  constructor() {
    super("The illustration preview is unavailable or invalid.");
    this.name = "IllustrationPreviewError";
  }
}

function invalid(): never { throw new IllustrationPreviewError(); }

const fields = ["schema", "version", "derivativeHandle", "mime", "bytesBase64", "byteLength", "sha256", "width", "height", "alpha", "verification"] as const;
const descriptorFields = ["derivativeHandle", "mime", "sha256", "byteLength", "width", "height", "alpha", "verification"] as const;

function ownRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) invalid();
  const actual = Reflect.ownKeys(value);
  if (actual.length !== keys.length || actual.some((key) => typeof key !== "string" || !keys.includes(key))) invalid();
  const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (property === undefined || !Object.hasOwn(property, "value")) invalid();
    copy[key] = property.value;
  }
  return copy;
}

function boundedPositive(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= maximum;
}

function validateDescriptor(item: Record<string, unknown>): void {
  if (typeof item.derivativeHandle !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(item.derivativeHandle)
      || typeof item.sha256 !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(item.sha256)
      || !boundedPositive(item.byteLength, MAX_PREVIEW_BYTES)
      || !boundedPositive(item.width, MAX_PREVIEW_DIMENSION)
      || !boundedPositive(item.height, MAX_PREVIEW_DIMENSION)
      || item.width * item.height > MAX_PREVIEW_PIXELS
      || !["opaque", "has-alpha", "unknown"].includes(item.alpha as string)) invalid();
  if (item.mime === "image/png") {
    if (item.verification !== "png-pixels-decoded" || item.alpha === "unknown") invalid();
  } else if (item.mime === "image/webp") {
    if (item.verification !== "webp-header-only") invalid();
  } else invalid();
}

/** Match the response to the exact derivative selected from the current snapshot. */
export async function decodeIllustrationPreview(value: unknown, expected: PublicIllustrationDerivative): Promise<Uint8Array<ArrayBuffer>> {
  try {
    const item = ownRecord(value, fields);
    const selected = ownRecord(expected, descriptorFields);
    validateDescriptor(item);
    validateDescriptor(selected);
    if (item.schema !== "tfsb.illustration-service-preview" || item.version !== 1
        || descriptorFields.some((key) => item[key] !== selected[key])
        || typeof item.bytesBase64 !== "string"
        || item.bytesBase64.length !== 4 * Math.ceil((item.byteLength as number) / 3)
        || /[^A-Za-z0-9+/=]/u.test(item.bytesBase64)) invalid();
    const binary = atob(item.bytesBase64);
    if (binary.length !== item.byteLength || btoa(binary) !== item.bytesBase64) invalid();
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.buffer));
    const hex = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    if (`sha256:${hex}` !== item.sha256) invalid();
    // Envelope checks only. PNG parsing belongs to TFSB; browser decode below
    // additionally checks actual decoded dimensions for either MIME.
    if (item.mime === "image/png") {
      if (bytes.length < 24 || ![137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)) invalid();
      const view = new DataView(bytes.buffer);
      if (view.getUint32(16) !== item.width || view.getUint32(20) !== item.height) invalid();
    } else {
      if (bytes.length < 12 || String.fromCharCode(...bytes.subarray(0, 4)) !== "RIFF"
          || String.fromCharCode(...bytes.subarray(8, 12)) !== "WEBP"
          || new DataView(bytes.buffer).getUint32(4, true) + 8 !== bytes.length) invalid();
    }
    return bytes;
  } catch { return invalid(); }
}

export interface PreviewBrowserPort {
  create(blob: Blob): string;
  revoke(url: string): void;
  decode(url: string): Promise<Readonly<{ width: number; height: number }>>;
}

const browserPort: PreviewBrowserPort = {
  create: (blob) => URL.createObjectURL(blob),
  revoke: (url) => URL.revokeObjectURL(url),
  decode: async (url) => {
    const image = new Image();
    image.src = url;
    await image.decode();
    return { width: image.naturalWidth, height: image.naturalHeight };
  },
};

/** A replacement must decode before the current image is revoked. */
export class IllustrationPreviewManager {
  readonly #port: PreviewBrowserPort;
  readonly #candidates = new Set<string>();
  #current: string | null = null;
  #generation = 0;
  #closed = false;

  constructor(port: PreviewBrowserPort = browserPort) { this.#port = port; }
  get currentUrl(): string | null { return this.#current; }

  async replace(value: unknown, expected: PublicIllustrationDerivative, isStillCurrent: () => boolean): Promise<string | null> {
    if (this.#closed) return null;
    const generation = ++this.#generation;
    let candidate: string | undefined;
    const live = () => !this.#closed && generation === this.#generation && isStillCurrent();
    try {
      const selected = Object.freeze(ownRecord(expected, descriptorFields)) as unknown as PublicIllustrationDerivative;
      const bytes = await decodeIllustrationPreview(value, selected);
      if (!live()) return null;
      candidate = this.#port.create(new Blob([bytes.buffer], { type: selected.mime }));
      this.#candidates.add(candidate);
      const dimensions = await this.#port.decode(candidate);
      if (!live()) return null;
      if (dimensions.width !== selected.width || dimensions.height !== selected.height) invalid();
      const previous = this.#current;
      this.#current = candidate;
      this.#candidates.delete(candidate);
      candidate = undefined;
      if (previous !== null) this.#port.revoke(previous);
      return this.#current;
    } catch { throw new IllustrationPreviewError(); }
    finally {
      if (candidate !== undefined && this.#candidates.delete(candidate)) this.#port.revoke(candidate);
    }
  }

  dispose(): void {
    this.#closed = true;
    this.#generation += 1;
    for (const url of this.#candidates) this.#port.revoke(url);
    this.#candidates.clear();
    if (this.#current !== null) this.#port.revoke(this.#current);
    this.#current = null;
  }
}
