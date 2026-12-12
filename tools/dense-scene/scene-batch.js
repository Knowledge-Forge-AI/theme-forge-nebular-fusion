import { createHash } from "node:crypto";
import { once } from "node:events";
import { dispatch } from "./scene-engine.mjs";

const HEADER_LIMIT = 65_536;
const SCENE_LIMIT = 8 * 1024 * 1024;
const SVG_LIMIT = 16_000_000;
const PREVIEW_LIMIT = 4 * 1024 * 1024;
const REQUEST_LIMIT = 16 * 1024 * 1024;
const RESPONSE_LIMIT = 32 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const actions = new Set(["import_svg", "compile", "canonicalize", "split_path"]);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

class FrameRefusal extends Error {}

function requireFrame(condition, code = "SCENE_FRAME_INVALID") {
  if (!condition) throw new FrameRefusal(code);
}

async function readRequest() {
  let received = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    received += chunk.length;
    requireFrame(received <= REQUEST_LIMIT, "SCENE_FRAME_INPUT_LIMIT");
    chunks.push(chunk);
  }
  const frame = Buffer.concat(chunks, received);
  requireFrame(frame.length >= 4);
  const headerLength = frame.readUInt32BE();
  requireFrame(headerLength > 0 && headerLength <= HEADER_LIMIT && frame.length >= 4 + headerLength);
  const headerText = utf8.decode(frame.subarray(4, 4 + headerLength));
  const header = JSON.parse(headerText);
  requireFrame(header && typeof header === "object" && !Array.isArray(header));
  requireFrame(JSON.stringify(header) === headerText);
  requireFrame(header.version === 1 && typeof header.action === "string" && actions.has(header.action));
  const compile = header.action === "compile";
  const split = header.action === "split_path";
  const allowed = new Set(["version", "action", "length", "sha256"]);
  if (compile) {
    allowed.add("dryRun");
    allowed.add("compactPaths");
  }
  if (split) {
    allowed.add("compactPaths");
    allowed.add("splitPath");
  }
  requireFrame(Object.keys(header).every(key => allowed.has(key)));
  const { action, length, sha256, dryRun, compactPaths, splitPath } = header;
  requireFrame(dryRun === undefined || typeof dryRun === "boolean");
  requireFrame(compactPaths === undefined || typeof compactPaths === "boolean");
  // The cut's own limits are Stellar Burst's; this only checks its shape.
  requireFrame(!split || (splitPath !== null && typeof splitPath === "object" && !Array.isArray(splitPath) &&
    typeof splitPath.id === "string" && typeof splitPath.newId === "string" &&
    (Object.keys(splitPath).join() === "id,newId,cutX" && Number.isSafeInteger(splitPath.cutX) ||
     Object.keys(splitPath).join() === "id,newId,cutY" && Number.isSafeInteger(splitPath.cutY))));
  const body = frame.subarray(4 + headerLength);
  const svg = action === "import_svg";
  requireFrame(Number.isSafeInteger(length) && length > 0 && length <= (svg ? SVG_LIMIT : SCENE_LIMIT),
    "SCENE_FRAME_FIELD_LIMIT");
  requireFrame(typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256) &&
    body.length === length && hash(body) === sha256);
  const text = utf8.decode(body);
  return svg ? { action, svgText: text } : {
    action, scene: JSON.parse(text),
    ...(dryRun === undefined ? {} : { dryRun }),
    ...(compactPaths === undefined ? {} : { compactPaths }),
    ...(split ? { splitPath } : {}),
  };
}

function describe(body, limit) {
  requireFrame(body.length <= limit, "SCENE_FRAME_OUTPUT_LIMIT");
  return { length: body.length, sha256: hash(body) };
}

function encodeResponse(response) {
  const canonical = Buffer.from(response.canonicalJson ?? "");
  const svg = Buffer.from(response.svg ?? "");
  const preview = Buffer.from(response.rasterPreview?.bytes ?? "", "base64");
  const metadata = {
    version: 1,
    action: response.action,
    status: response.status,
    valid: response.valid,
    diagnostics: response.diagnostics,
  };
  for (const key of ["receipt", "metrics", "classification", "reasonCodes", "normalizations", "reviewedCompact"]) {
    if (Object.hasOwn(response, key)) metadata[key] = response[key];
  }
  if (response.rasterPreview !== undefined) {
    const { bytes, ...previewReceipt } = response.rasterPreview;
    metadata.preview = previewReceipt;
  }
  metadata.canonicalScene = describe(canonical, SCENE_LIMIT);
  metadata.svg = describe(svg, SVG_LIMIT);
  metadata.previewPng = describe(preview, PREVIEW_LIMIT);
  const header = Buffer.from(JSON.stringify(metadata));
  requireFrame(header.length <= HEADER_LIMIT &&
    4 + header.length + canonical.length + svg.length + preview.length <= RESPONSE_LIMIT,
  "SCENE_FRAME_OUTPUT_LIMIT");
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(header.length);
  return [prefix, header, canonical, svg, preview];
}

function failure(action, code) {
  return { action, status: "error", valid: false,
    diagnostics: [{ code, message: "The dense scene request could not be processed.", severity: "error" }] };
}

let action = "import_svg";
let parts;
try {
  const request = await readRequest();
  action = request.action;
  parts = encodeResponse(await dispatch(request));
} catch (error) {
  parts = encodeResponse(failure(action, error instanceof FrameRefusal ? error.message : "SCENE_FRAME_INVALID"));
}
for (const part of parts) {
  if (!process.stdout.write(part)) await once(process.stdout, "drain");
}
