import { isDeepStrictEqual } from "node:util";
import { deflateSync, inflateSync } from "node:zlib";
import {
  DEFAULT_REDACTION_BUDGET,
  redactTextDetailed,
  redactValueDetailed,
  type SecretRef,
} from "../security/redaction-policy.js";
import type { ResourceDetection } from "./contracts.js";

const MIN_CANDIDATE_BYTES = 2_048;
const MAX_HEADER_CHARS = 256;
const MAX_ENCODED_BYTES = 4 * 1024 * 1024;
const MAX_DECODED_BYTES = 3 * 1024 * 1024;
const MAX_PNG_PIXEL_BYTES = 1024 * 1024;
const MAX_PNG_CHUNKS = 256;

const REDACTION_BUDGET = { maxTextChars: MAX_DECODED_BYTES } as const;

type OmitReason = Extract<ResourceDetection, { readonly decision: "omit" }>["reason"];
type ChargeInflate = (bytes: number) => boolean;

const KEEP: ResourceDetection = Object.freeze({ decision: "keep" });

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = new Uint8Array([0xff, 0xd8, 0xff]);
const GIF87A_SIGNATURE = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]);
const GIF89A_SIGNATURE = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const RIFF_SIGNATURE = new Uint8Array([0x52, 0x49, 0x46, 0x46]);
const WEBP_SIGNATURE = new Uint8Array([0x57, 0x45, 0x42, 0x50]);
const PDF_SIGNATURE = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
const ZIP_LOCAL_SIGNATURE = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
const ZIP_EMPTY_SIGNATURE = new Uint8Array([0x50, 0x4b, 0x05, 0x06]);
const ZIP_SPANNED_SIGNATURE = new Uint8Array([0x50, 0x4b, 0x07, 0x08]);
const GZIP_SIGNATURE = new Uint8Array([0x1f, 0x8b]);

const BIT_DEPTHS: Readonly<Record<number, readonly number[]>> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  4: [8, 16],
  6: [8, 16],
};

const CHANNELS: Readonly<Record<number, number>> = {
  0: 1,
  2: 3,
  4: 2,
  6: 4,
};

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const UTF8_ENCODER = new TextEncoder();

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let value = 0; value < 256; value += 1) {
    let crc = value;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    table[value] = crc >>> 0;
  }
  return table;
})();

let strictInflateState: boolean | undefined;

interface InflateInfoResult {
  readonly buffer: Buffer;
  readonly engine: { readonly bytesWritten: number };
}

function inflateWithInfo(
  input: Uint8Array,
  options: {
    readonly maxOutputLength?: number;
    readonly rejectGarbageAfterEnd?: boolean;
  },
): InflateInfoResult {
  // @types/node@24.19.4 documents `info` but does not model the `{ buffer, engine }` return.
  return inflateSync(input, { ...options, info: true }) as unknown as InflateInfoResult;
}

function omit(reason: OmitReason): ResourceDetection {
  return { decision: "omit", reason };
}

function encodedByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function startsWith(bytes: Uint8Array, signature: Uint8Array): boolean {
  if (bytes.length < signature.length) return false;
  for (let index = 0; index < signature.length; index += 1) {
    if (bytes[index] !== signature[index]) return false;
  }
  return true;
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let result = "";
  for (let index = 0; index < length; index += 1) {
    result += String.fromCharCode(bytes[offset + index] ?? 0);
  }
  return result;
}

function readUInt32(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let index = start; index < end; index += 1) {
    crc = (CRC_TABLE[(crc ^ (bytes[index] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return UTF8_DECODER.decode(bytes);
  } catch {
    return undefined;
  }
}

function decodeCanonicalBase64(text: string): Uint8Array | undefined {
  const hasStandard = text.includes("+") || text.includes("/");
  const hasUrlSafe = text.includes("-") || text.includes("_");
  if (hasStandard && hasUrlSafe) return undefined;

  const alphabet = hasUrlSafe ? "base64url" : "base64";
  const pattern = hasUrlSafe ? /^[A-Za-z0-9_-]+={0,2}$/u : /^[A-Za-z0-9+/]+={0,2}$/u;
  if (!pattern.test(text)) return undefined;

  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const unpadded = padding === 0 ? text : text.slice(0, -padding);
  if (unpadded.length === 0) return undefined;

  const remainder = unpadded.length % 4;
  if (remainder === 1) return undefined;
  const expectedPadding = remainder === 0 ? 0 : 4 - remainder;
  if (padding !== 0 && (padding !== expectedPadding || text.length % 4 !== 0)) {
    return undefined;
  }

  let bytes: Buffer;
  try {
    bytes = Buffer.from(unpadded, alphabet);
  } catch {
    return undefined;
  }
  const reencoded =
    alphabet === "base64url"
      ? bytes.toString("base64url")
      : bytes.toString("base64").replace(/=+$/u, "");
  if (reencoded !== unpadded) return undefined;
  return bytes;
}

function hexValue(code: number): number | undefined {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return undefined;
}

function decodePercentPayload(payload: string): Uint8Array | undefined {
  const bytes = new Uint8Array(payload.length);
  let length = 0;
  for (let index = 0; index < payload.length; index += 1) {
    const code = payload.charCodeAt(index);
    if (code === 0x25) {
      if (index + 2 >= payload.length) return undefined;
      const high = hexValue(payload.charCodeAt(index + 1));
      const low = hexValue(payload.charCodeAt(index + 2));
      if (high === undefined || low === undefined) return undefined;
      bytes[length] = (high << 4) | low;
      length += 1;
      index += 2;
      continue;
    }
    if (code > 0x7e || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) {
      return undefined;
    }
    bytes[length] = code;
    length += 1;
  }
  return bytes.subarray(0, length);
}

function textMediaType(mediaType: string): string | undefined {
  if (mediaType === "text/plain" || mediaType === "text/csv" || mediaType === "application/json") {
    return mediaType;
  }
  if (
    mediaType === "text/html" ||
    mediaType === "application/xml" ||
    mediaType === "text/xml" ||
    mediaType.endsWith("+xml")
  ) {
    return "text/plain";
  }
  return undefined;
}

interface ParsedDataUrlHeader {
  readonly ok: true;
  readonly mediaType: string;
  readonly base64: boolean;
}

interface RejectedDataUrlHeader {
  readonly ok: false;
  readonly reason: OmitReason;
}

function parseDataUrlHeader(header: string): ParsedDataUrlHeader | RejectedDataUrlHeader {
  const parts = header.split(";");
  const mediaToken = parts[0] ?? "";
  const mediaType = mediaToken.length === 0 ? "text/plain" : mediaToken.toLowerCase();
  if (!/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/u.test(mediaType)) {
    return { ok: false, reason: "invalid_media" };
  }

  let base64 = false;
  let charset: string | undefined;
  for (const part of parts.slice(1)) {
    if (part.length === 0) continue;
    const lower = part.toLowerCase();
    if (lower === "base64") {
      if (base64) return { ok: false, reason: "invalid_media" };
      base64 = true;
      continue;
    }
    const equals = part.indexOf("=");
    if (equals < 1 || equals === part.length - 1) {
      return { ok: false, reason: "invalid_media" };
    }
    const name = part.slice(0, equals).toLowerCase();
    const value = part.slice(equals + 1).toLowerCase();
    if (name !== "charset") return { ok: false, reason: "unsupported_media" };
    if (charset !== undefined) return { ok: false, reason: "invalid_media" };
    if (value !== "utf-8") return { ok: false, reason: "unsupported_media" };
    charset = value;
  }
  return { ok: true, mediaType, base64 };
}

function boundedJsonCommaCount(text: string): number | undefined {
  let quoted = false;
  let firstEntry = false;
  let depth = 0;
  let nodes = 1;
  let commas = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === "\\") index += 1;
      else if (character === '"') quoted = false;
      continue;
    }
    if (text.charCodeAt(index) <= 0x20) continue;
    if (character === "]" || character === "}") {
      firstEntry = false;
      depth -= 1;
      continue;
    }
    if (firstEntry || character === ",") {
      nodes += 1;
      if (nodes > DEFAULT_REDACTION_BUDGET.maxNodes || depth > DEFAULT_REDACTION_BUDGET.maxDepth) {
        return undefined;
      }
    }
    if (character === ",") commas += 1;
    quoted = character === '"';
    firstEntry = character === "[" || character === "{";
    if (firstEntry) depth += 1;
  }
  return commas;
}

function classifyText(
  bytes: Uint8Array,
  mimeType: string,
  secrets: readonly SecretRef[],
): ResourceDetection {
  if (bytes.length > MAX_DECODED_BYTES) return omit("media_budget");
  let text = decodeUtf8(bytes);
  if (text === undefined) return omit("invalid_media");
  if (mimeType === "application/json") {
    const commas = boundedJsonCommaCount(text);
    if (commas === undefined) return omit("media_budget");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return omit("invalid_media");
    }
    const report = { truncated: false };
    const safe = redactValueDetailed(parsed, "business", {
      secrets,
      budget: REDACTION_BUDGET,
      report,
    });
    if (report.truncated || safe.truncated) return omit("media_budget");
    const serialized = JSON.stringify(safe.value);
    if (serialized !== text) {
      const shadowedFields = boundedJsonCommaCount(serialized) !== commas;
      if (shadowedFields || !isDeepStrictEqual(parsed, safe.value)) text = serialized;
    }
  }
  const redacted = redactTextDetailed(text, "business", {
    secrets,
    budget: REDACTION_BUDGET,
  });
  if (redacted.truncated) return omit("media_budget");
  if (mimeType === "application/json" && redacted.text !== text) {
    if (boundedJsonCommaCount(redacted.text) === undefined) return omit("media_budget");
    try {
      JSON.parse(redacted.text);
    } catch {
      return omit("unsafe_media");
    }
  }
  const sanitized = UTF8_ENCODER.encode(redacted.text);
  if (sanitized.length > MAX_DECODED_BYTES) return omit("media_budget");
  return { decision: "offload", kind: "text", mimeType, bytes: sanitized };
}

function scanBinaryViews(
  views: readonly Uint8Array[],
  secrets: readonly SecretRef[],
): OmitReason | undefined {
  for (const view of views) {
    if (view.length > MAX_DECODED_BYTES) return "media_budget";
    const latin1 = asBuffer(view).toString("latin1");
    const utf8 = asBuffer(view).toString("utf8");
    for (const text of utf8 === latin1 ? [latin1] : [latin1, utf8]) {
      const redacted = redactTextDetailed(text, "business", {
        secrets,
        budget: REDACTION_BUDGET,
      });
      if (redacted.truncated) return "media_budget";
      if (redacted.text !== text) return "unsafe_media";
    }
  }
  return undefined;
}

function signatureOf(bytes: Uint8Array): string | undefined {
  if (startsWith(bytes, PNG_SIGNATURE)) return "png";
  if (startsWith(bytes, JPEG_SIGNATURE)) return "jpeg";
  if (startsWith(bytes, GIF87A_SIGNATURE) || startsWith(bytes, GIF89A_SIGNATURE)) return "gif";
  if (
    startsWith(bytes, RIFF_SIGNATURE) &&
    bytes.length >= 12 &&
    startsWith(bytes.subarray(8), WEBP_SIGNATURE)
  ) {
    return "webp";
  }
  if (startsWith(bytes, PDF_SIGNATURE)) return "pdf";
  if (
    startsWith(bytes, ZIP_LOCAL_SIGNATURE) ||
    startsWith(bytes, ZIP_EMPTY_SIGNATURE) ||
    startsWith(bytes, ZIP_SPANNED_SIGNATURE)
  ) {
    return "zip";
  }
  if (startsWith(bytes, GZIP_SIGNATURE)) return "gzip";
  return undefined;
}

function encodedPrefixHasSignature(text: string): boolean {
  const sample = text.slice(0, 64);
  if (!/^[A-Za-z0-9+/_-]+$/u.test(sample)) return false;
  const hasStandard = sample.includes("+") || sample.includes("/");
  const hasUrlSafe = sample.includes("-") || sample.includes("_");
  if (hasStandard && hasUrlSafe) return false;
  const alphabet = hasUrlSafe ? "base64url" : "base64";
  const padded = sample + "=".repeat((4 - (sample.length % 4)) % 4);
  return signatureOf(Buffer.from(padded, alphabet)) !== undefined;
}

interface PngHeader {
  readonly width: number;
  readonly height: number;
  readonly rowBytes: number;
  readonly pixelBytes: number;
  readonly inflatedBytes: number;
  readonly bytesPerPixel: number;
}

interface ParsedPng {
  readonly ok: true;
  readonly header: PngHeader;
  readonly compressed: Uint8Array;
  readonly pixels: Uint8Array;
}

interface RejectedPng {
  readonly ok: false;
  readonly reason: OmitReason;
}

function failPng(reason: OmitReason): RejectedPng {
  return { ok: false, reason };
}

function parsePngHeader(bytes: Uint8Array, offset: number): PngHeader | OmitReason {
  const width = readUInt32(bytes, offset);
  const height = readUInt32(bytes, offset + 4);
  const bitDepth = bytes[offset + 8] ?? 0;
  const colorType = bytes[offset + 9] ?? 0;
  const compression = bytes[offset + 10] ?? 0;
  const filterMethod = bytes[offset + 11] ?? 0;
  const interlace = bytes[offset + 12] ?? 0;

  if (width === 0 || height === 0) return "invalid_media";
  if (compression !== 0 || filterMethod !== 0 || interlace !== 0) return "unsupported_media";
  if (colorType === 3) return "unsupported_media";
  const channels = CHANNELS[colorType];
  if (channels === undefined) return "invalid_media";
  if (!(BIT_DEPTHS[colorType] ?? []).includes(bitDepth)) return "invalid_media";

  const rowBytes = Math.ceil((width * channels * bitDepth) / 8);
  if (rowBytes > Math.floor(MAX_PNG_PIXEL_BYTES / height)) return "media_budget";
  const pixelBytes = rowBytes * height;
  if (height > Math.floor(MAX_DECODED_BYTES / (rowBytes + 1))) return "media_budget";
  const inflatedBytes = height * (rowBytes + 1);
  return {
    width,
    height,
    rowBytes,
    pixelBytes,
    inflatedBytes,
    bytesPerPixel: Math.max(1, Math.ceil((channels * bitDepth) / 8)),
  };
}

function paeth(left: number, up: number, upperLeft: number): number {
  const estimate = left + up - upperLeft;
  const leftDistance = Math.abs(estimate - left);
  const upDistance = Math.abs(estimate - up);
  const upperLeftDistance = Math.abs(estimate - upperLeft);
  if (leftDistance <= upDistance && leftDistance <= upperLeftDistance) return left;
  if (upDistance <= upperLeftDistance) return up;
  return upperLeft;
}

function unfilter(raw: Uint8Array, header: PngHeader): Uint8Array | undefined {
  const pixels = new Uint8Array(header.pixelBytes);
  let source = 0;
  let target = 0;
  let prior = new Uint8Array(header.rowBytes);
  const { rowBytes, bytesPerPixel } = header;
  for (let rowIndex = 0; rowIndex < header.height; rowIndex += 1) {
    const filter = raw[source];
    source += 1;
    if (filter === undefined || filter > 4) return undefined;
    const row = raw.subarray(source, source + rowBytes);
    if (row.length !== rowBytes) return undefined;
    const output = pixels.subarray(target, target + rowBytes);
    for (let index = 0; index < rowBytes; index += 1) {
      const left = index >= bytesPerPixel ? (output[index - bytesPerPixel] ?? 0) : 0;
      const up = prior[index] ?? 0;
      const upperLeft = index >= bytesPerPixel ? (prior[index - bytesPerPixel] ?? 0) : 0;
      const predictor =
        filter === 0
          ? 0
          : filter === 1
            ? left
            : filter === 2
              ? up
              : filter === 3
                ? Math.floor((left + up) / 2)
                : paeth(left, up, upperLeft);
      output[index] = ((row[index] ?? 0) + predictor) & 0xff;
    }
    prior = output;
    source += rowBytes;
    target += rowBytes;
  }
  if (source !== raw.length) return undefined;
  return pixels;
}

function strictInflateAvailable(): boolean {
  if (strictInflateState === undefined) {
    try {
      const probe = deflateSync(Buffer.from("safeline-resource-detect", "utf8"));
      const input = Buffer.concat([probe, Buffer.from("JUNK", "utf8")]);
      const inflated = inflateWithInfo(input, {});
      strictInflateState = inflated.engine.bytesWritten === probe.length;
    } catch {
      strictInflateState = false;
    }
  }
  return strictInflateState;
}

function parseStrictPng(bytes: Uint8Array, chargeInflate?: ChargeInflate): ParsedPng | RejectedPng {
  if (bytes.length > MAX_DECODED_BYTES) return failPng("media_budget");
  if (!startsWith(bytes, PNG_SIGNATURE)) return failPng("invalid_media");
  if (!strictInflateAvailable()) return failPng("unsupported_media");

  let offset = PNG_SIGNATURE.length;
  let header: PngHeader | undefined;
  let sawIdat = false;
  let sawIend = false;
  const idatParts: Uint8Array[] = [];
  let idatLength = 0;
  let chunks = 0;

  while (offset < bytes.length) {
    if (++chunks > MAX_PNG_CHUNKS) return failPng("media_budget");
    if (sawIend) return failPng("invalid_media");
    if (bytes.length - offset < 12) return failPng("invalid_media");
    const length = readUInt32(bytes, offset);
    if (length > MAX_DECODED_BYTES) return failPng("media_budget");
    const typeOffset = offset + 4;
    const dataOffset = offset + 8;
    const dataEnd = dataOffset + length;
    if (dataEnd > bytes.length || dataEnd + 4 > bytes.length) {
      return failPng("invalid_media");
    }
    const type = asciiAt(bytes, typeOffset, 4);
    if (!/^[A-Za-z]{4}$/u.test(type)) return failPng("invalid_media");
    if (crc32(bytes, typeOffset, dataEnd) !== readUInt32(bytes, dataEnd)) {
      return failPng("invalid_media");
    }

    if (header === undefined) {
      if (type !== "IHDR" || length !== 13) return failPng("invalid_media");
      const parsed = parsePngHeader(bytes, dataOffset);
      if (typeof parsed === "string") return failPng(parsed);
      header = parsed;
    } else if (type === "IHDR") {
      return failPng("invalid_media");
    } else if (type === "IDAT") {
      if (idatLength + length > MAX_DECODED_BYTES) return failPng("media_budget");
      idatParts.push(bytes.subarray(dataOffset, dataEnd));
      idatLength += length;
      sawIdat = true;
    } else if (type === "IEND") {
      if (length !== 0 || !sawIdat) return failPng("invalid_media");
      sawIend = true;
    } else {
      return failPng("unsupported_media");
    }
    offset = dataEnd + 4;
  }

  if (header === undefined || !sawIdat || !sawIend) return failPng("invalid_media");
  if (chargeInflate?.(header.inflatedBytes) === false) return failPng("media_budget");

  const compressed =
    idatParts.length === 1 && idatParts[0] !== undefined
      ? idatParts[0]
      : concatParts(idatParts, idatLength);
  let raw: Uint8Array;
  try {
    const inflated = inflateWithInfo(compressed, {
      maxOutputLength: header.inflatedBytes,
      rejectGarbageAfterEnd: true,
    });
    if (inflated.engine.bytesWritten !== compressed.length) {
      return failPng("invalid_media");
    }
    if (inflated.buffer.length !== header.inflatedBytes) {
      return failPng("media_budget");
    }
    raw = new Uint8Array(
      inflated.buffer.buffer,
      inflated.buffer.byteOffset,
      inflated.buffer.byteLength,
    );
  } catch (error) {
    return failPng(errorCode(error) === "ERR_BUFFER_TOO_LARGE" ? "media_budget" : "invalid_media");
  }

  const pixels = unfilter(raw, header);
  if (pixels === undefined) return failPng("invalid_media");
  return { ok: true, header, compressed, pixels };
}

function concatParts(parts: readonly Uint8Array[], length: number): Uint8Array {
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function classifyPng(
  bytes: Uint8Array,
  secrets: readonly SecretRef[],
  chargeInflate?: ChargeInflate,
): ResourceDetection {
  const parsed = parseStrictPng(bytes, chargeInflate);
  if (!parsed.ok) return omit(parsed.reason);
  const unsafe = scanBinaryViews([bytes, parsed.compressed, parsed.pixels], secrets);
  if (unsafe !== undefined) return omit(unsafe);
  return {
    decision: "offload",
    kind: "binary",
    mimeType: "image/png",
    bytes: Uint8Array.from(bytes),
  };
}

function detectDataUrl(
  text: string,
  secrets: readonly SecretRef[],
  chargeInflate?: ChargeInflate,
): ResourceDetection {
  if (encodedByteLength(text) > MAX_ENCODED_BYTES) return omit("media_budget");
  const comma = text.indexOf(",");
  if (comma < 0) return omit("invalid_media");
  if (comma - 5 > MAX_HEADER_CHARS) return omit("invalid_media");

  const header = parseDataUrlHeader(text.slice(5, comma));
  if (!header.ok) return omit(header.reason);
  const payload = text.slice(comma + 1);

  if (header.mediaType === "image/png") {
    if (!header.base64) return omit("invalid_media");
    const decoded = decodeCanonicalBase64(payload);
    if (decoded === undefined) return omit("invalid_media");
    if (decoded.length > MAX_DECODED_BYTES) return omit("media_budget");
    if (!startsWith(decoded, PNG_SIGNATURE)) return omit("invalid_media");
    return classifyPng(decoded, secrets, chargeInflate);
  }

  const mediaType = textMediaType(header.mediaType);
  if (mediaType === undefined) return omit("unsupported_media");
  if (header.base64) {
    const decoded = decodeCanonicalBase64(payload);
    if (decoded === undefined) return omit("invalid_media");
    return classifyText(decoded, mediaType, secrets);
  }
  const decoded = decodePercentPayload(payload);
  if (decoded === undefined) return omit("invalid_media");
  return classifyText(decoded, mediaType, secrets);
}

function detectRawBase64(
  text: string,
  secrets: readonly SecretRef[],
  chargeInflate?: ChargeInflate,
): ResourceDetection {
  // Inspect only a fixed prefix before allocating a full decoded candidate.
  if (!encodedPrefixHasSignature(text)) return KEEP;
  if (encodedByteLength(text) > MAX_ENCODED_BYTES) {
    return encodedPrefixHasSignature(text) ? omit("media_budget") : KEEP;
  }
  const decoded = decodeCanonicalBase64(text);
  if (decoded === undefined) return KEEP;
  if (decoded.length > MAX_DECODED_BYTES) return omit("media_budget");
  const signature = signatureOf(decoded);
  if (signature === undefined) return KEEP;
  if (signature !== "png") return omit("unsupported_media");
  return classifyPng(decoded, secrets, chargeInflate);
}

/** URI schemes are case insensitive; payload and media syntax remain untouched. */
function isDataUrl(text: string): boolean {
  return /^[dD][aA][tT][aA]:/u.test(text);
}

/**
 * Bounded prefix check for admission planning after the per-output decode quota is used.
 * It does not allocate a complete decoded payload or certify its format.
 */
export function estimateResourceDecodeBytes(text: string): number | undefined {
  if (encodedByteLength(text) < MIN_CANDIDATE_BYTES) return undefined;
  if (!isDataUrl(text)) {
    return encodedPrefixHasSignature(text) ? Math.ceil((text.length * 3) / 4) : undefined;
  }
  const comma = text.slice(0, 5 + MAX_HEADER_CHARS + 1).indexOf(",");
  if (comma < 0) return 0;
  const header = text.slice(5, comma).toLowerCase();
  const payload = text.length - comma - 1;
  return header.split(";").includes("base64") ? Math.ceil((payload * 3) / 4) : payload;
}

export function detectResourceString(
  text: string,
  secrets: readonly SecretRef[],
  chargeInflate?: ChargeInflate,
): ResourceDetection {
  if (encodedByteLength(text) < MIN_CANDIDATE_BYTES) return KEEP;
  if (isDataUrl(text)) return detectDataUrl(text, secrets, chargeInflate);
  return detectRawBase64(text, secrets, chargeInflate);
}
