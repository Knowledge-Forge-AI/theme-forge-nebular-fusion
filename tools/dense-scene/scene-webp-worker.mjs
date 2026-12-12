// Nebular's WebP helper. The host runs it with a fixed argument list; the ImageMagick path comes from the
// host's own discovery or the user's choice, never from a page.
//
//   inspect <path>
//     Inspects an ImageMagick 7 install. Emits one JSON line:
//     { ok: true, available: true, path, sha256, version } with the resolved path and digest, or
//     { ok: true, available: false, code, reason }.
//
//   <path> <sha256> <width> <height> <pngSha256> <pngBytes> [quality] [sharp-yuv] [--resize-filter=Name]
//     Reads the PNG from stdin and encodes it with the install bound by path and digest. Emits
//     { ok: true, receipt, webpBase64 } or { ok: false, code }. Closing stdin cancels.
import { createHash } from "node:crypto";
import {
  DERIVATIVE_LIMITS, RasterDerivativeError, inspectLocalMagick, renderSceneWebpWithLocalMagick,
} from "@knowledge-forge-ai/theme-forge-stellar-burst/illustration/derivative";

const DIGEST = /^sha256:[a-f0-9]{64}$/u;
const MAX_WIRE_OUTPUT = 32 * 1024 * 1024;
const MAX_WEBP_BYTES = Math.floor((MAX_WIRE_OUTPUT - 16 * 1024) * 3 / 4);
const MAX_PATH_BYTES = 4096;
const CANCELLED = "PROCESS_CANCELLED";

function emit(result) {
  process.stdin.destroy();
  process.stdout.end(JSON.stringify(result) + "\n");
}

function positiveInteger(text, maximum) {
  if (typeof text !== "string" || !/^[1-9][0-9]{0,7}$/u.test(text)) return null;
  const value = Number(text);
  return value <= maximum ? value : null;
}

function validPath(path) {
  return typeof path === "string" && path.startsWith("/") && !path.includes("\0")
    && Buffer.byteLength(path, "utf8") <= MAX_PATH_BYTES;
}

async function inspect(args) {
  if (args.length !== 1 || !validPath(args[0])) {
    emit({ ok: false, code: "REQUEST_INVALID" });
    return;
  }
  try {
    const found = await inspectLocalMagick(args[0]);
    if (!found.available) {
      emit({ ok: true, available: false, code: found.code, reason: found.reason });
      return;
    }
    emit({
      ok: true, available: true, path: found.authority.path, sha256: found.authority.sha256,
      version: found.processor.version,
    });
  } catch {
    emit({ ok: false, code: "PROCESS_FAILED" });
  }
}

function encode(args) {
  const last = args.at(-1);
  const filterPrefix = "--resize-filter=";
  const filter = last?.startsWith(filterPrefix) ? last.slice(filterPrefix.length) : undefined;
  const positional = filter === undefined ? args : args.slice(0, -1);
  const [path, sha256, widthText, heightText, sourceSha256, sizeText, qualityText = "94", chroma] = positional;
  const width = positiveInteger(widthText, DERIVATIVE_LIMITS.maxDimension);
  const height = positiveInteger(heightText, DERIVATIVE_LIMITS.maxDimension);
  const size = positiveInteger(sizeText, DERIVATIVE_LIMITS.sourceBytes);
  if (positional.length < 6 || positional.length > 8 || !validPath(path)
      || (chroma !== undefined && chroma !== "sharp-yuv")
      || (filter !== undefined && !["Lanczos", "Catrom", "Mitchell"].includes(filter))
      || !["93", "94", "96"].includes(qualityText)
      || !DIGEST.test(sha256) || !DIGEST.test(sourceSha256)
      || width === null || height === null || size === null || width * height > DERIVATIVE_LIMITS.maxPixels) {
    emit({ ok: false, code: "REQUEST_INVALID" });
    return;
  }

  const png = Buffer.allocUnsafe(size);
  const cancellation = new AbortController();
  let received = 0;
  let encoding = false;
  let failed = null;

  function stop(code) {
    if (failed !== null) return;
    failed = code;
    if (encoding) cancellation.abort();
    else emit({ ok: false, code: failed });
  }

  async function run() {
    encoding = true;
    try {
      const actual = "sha256:" + createHash("sha256").update(png).digest("hex");
      if (actual !== sourceSha256) {
        emit({ ok: false, code: "SOURCE_CHECKSUM_MISMATCH" });
        return;
      }
      const { recipe, output, receipt } = await renderSceneWebpWithLocalMagick(
        png, width, height, { path, sha256 }, cancellation.signal, Number(qualityText), chroma === "sharp-yuv", filter,
      );
      if (failed !== null) emit({ ok: false, code: failed });
      else if (filter !== undefined && recipe.output.filter !== filter) emit({ ok: false, code: "PROCESS_FAILED" });
      else if (output.byteLength > MAX_WEBP_BYTES) emit({ ok: false, code: "PROCESS_OUTPUT_LIMIT" });
      else emit({ ok: true, receipt, webpBase64: Buffer.from(output.bytes).toString("base64") });
    } catch (error) {
      const code = error instanceof RasterDerivativeError ? error.code : "PROCESS_FAILED";
      emit({ ok: false, code: failed ?? code });
    }
  }

  process.stdin.on("data", chunk => {
    if (failed !== null) return;
    if (chunk.length > size - received) {
      stop("REQUEST_INVALID");
      return;
    }
    chunk.copy(png, received);
    received += chunk.length;
    if (received === size && !encoding) void run();
  });
  // The host leaves stdin open until a result or cancellation. Closing it cancels the active job.
  process.stdin.once("end", () => stop(CANCELLED));
  process.stdin.once("error", () => stop("PROCESS_FAILED"));
}

const args = process.argv.slice(2);
if (args[0] === "inspect") void inspect(args.slice(1));
else encode(args);
