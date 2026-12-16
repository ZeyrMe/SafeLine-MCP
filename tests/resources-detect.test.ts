import { deflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import type { ResourceDetection } from "../src/resources/contracts.js";
import { detectResourceString } from "../src/resources/detect.js";
import type { SecretRef } from "../src/security/redaction-policy.js";

const SECRET = ["dtbbto", "Td8aOf9uDsTj"].join("-");
const SECRETS: readonly SecretRef[] = [{ value: SECRET, id: "canary" }];
const LONG_TEXT = "A".repeat(3_000);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = ((CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function uint32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value >>> 0);
  return bytes;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const body = Buffer.concat([typeBytes, Buffer.from(data)]);
  return Buffer.concat([uint32(data.length), body, uint32(crc32(body))]);
}

function ihdrData(
  width: number,
  height: number,
  bitDepth = 8,
  colorType = 6,
  interlace = 0,
): Buffer {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width, 0);
  data.writeUInt32BE(height, 4);
  data[8] = bitDepth;
  data[9] = colorType;
  data[10] = 0;
  data[11] = 0;
  data[12] = interlace;
  return data;
}

function deterministicPixels(length: number): Uint8Array {
  const pixels = new Uint8Array(length);
  let state = 0x9e3779b9;
  for (let index = 0; index < length; index += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    pixels[index] = state >>> 24;
  }
  return pixels;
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

function scanlines(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: number,
  filter: number,
): Buffer {
  const rowBytes = width * channels;
  const raw = Buffer.alloc(height * (rowBytes + 1));
  let at = 0;
  let prior: Uint8Array<ArrayBufferLike> = new Uint8Array(rowBytes);
  for (let rowIndex = 0; rowIndex < height; rowIndex += 1) {
    raw[at] = filter;
    at += 1;
    const row = pixels.subarray(rowIndex * rowBytes, (rowIndex + 1) * rowBytes);
    for (let index = 0; index < rowBytes; index += 1) {
      const left = index >= channels ? (row[index - channels] ?? 0) : 0;
      const up = prior[index] ?? 0;
      const upperLeft = index >= channels ? (prior[index - channels] ?? 0) : 0;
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
      raw[at + index] = ((row[index] ?? 0) - predictor) & 0xff;
    }
    prior = row;
    at += rowBytes;
  }
  return raw;
}

interface PngOptions {
  readonly width?: number;
  readonly height?: number;
  readonly channels?: number;
  readonly bitDepth?: number;
  readonly colorType?: number;
  readonly interlace?: number;
  readonly pixels?: Uint8Array;
  readonly raw?: Uint8Array;
  readonly filter?: number;
  readonly idatChunks?: number;
  readonly idatSuffix?: Uint8Array;
  readonly preChunks?: readonly Buffer[];
  readonly postChunks?: readonly Buffer[];
  readonly iendData?: Uint8Array;
  readonly trailing?: Uint8Array;
  readonly header?: Buffer;
}

function splitBuffer(buffer: Buffer, count: number): Buffer[] {
  const parts: Buffer[] = [];
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    const remaining = count - index;
    const size = Math.ceil((buffer.length - offset) / remaining);
    parts.push(buffer.subarray(offset, offset + size));
    offset += size;
  }
  return parts;
}

function buildPng(options: PngOptions = {}): Buffer {
  const width = options.width ?? 64;
  const height = options.height ?? 64;
  const channels = options.channels ?? 4;
  const colorType =
    options.colorType ?? (channels === 4 ? 6 : channels === 3 ? 2 : channels === 2 ? 4 : 0);
  const bitDepth = options.bitDepth ?? 8;
  const raw =
    options.raw ??
    scanlines(
      options.pixels ?? deterministicPixels(width * height * channels),
      width,
      height,
      channels,
      options.filter ?? 0,
    );
  const compressed = deflateSync(raw);
  const body =
    options.idatSuffix === undefined
      ? compressed
      : Buffer.concat([compressed, Buffer.from(options.idatSuffix)]);
  const idatParts = splitBuffer(body, Math.max(1, options.idatChunks ?? 1));
  const header =
    options.header ??
    chunk("IHDR", ihdrData(width, height, bitDepth, colorType, options.interlace ?? 0));
  return Buffer.concat([
    PNG_SIGNATURE,
    header,
    ...(options.preChunks ?? []),
    ...idatParts.map((part) => chunk("IDAT", part)),
    ...(options.postChunks ?? []),
    chunk("IEND", options.iendData ?? Buffer.alloc(0)),
    ...(options.trailing === undefined ? [] : [Buffer.from(options.trailing)]),
  ]);
}

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function padBase64url(text: string): string {
  return `${text}${"=".repeat((4 - (text.length % 4)) % 4)}`;
}

function percentEncode(text: string): string {
  let encoded = "";
  for (const byte of Buffer.from(text, "utf8")) {
    encoded += `%${byte.toString(16).padStart(2, "0").toUpperCase()}`;
  }
  return encoded;
}

function textDataUrl(mediaType: string, text: string, base64Payload: boolean): string {
  if (base64Payload) {
    return `data:${mediaType};base64,${Buffer.from(text, "utf8").toString("base64")}`;
  }
  return `data:${mediaType},${percentEncode(text)}`;
}

function offloaded(result: ResourceDetection) {
  expect(result.decision).toBe("offload");
  if (result.decision !== "offload") throw new Error("expected offload");
  return result;
}

function omitted(result: ResourceDetection): string {
  expect(result.decision).toBe("omit");
  if (result.decision !== "omit") throw new Error("expected omit");
  return result.reason;
}

function textOf(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("utf8");
}

function withMixedAlphabet(text: string): string {
  const characters = [...text];
  const positions: number[] = [];
  for (let index = 0; index < characters.length; index += 1) {
    if (characters[index] === "+" || characters[index] === "/") positions.push(index);
  }
  expect(positions.length).toBeGreaterThanOrEqual(2);
  const first = positions[0] ?? 0;
  const second = positions[1] ?? 0;
  characters[first] = "+";
  characters[second] = "_";
  return characters.join("");
}

describe("detectResourceString — text resources", () => {
  it("offloads long JSON, CSV, and plain text data URLs", () => {
    const json = JSON.stringify({ data: LONG_TEXT });
    const jsonResult = offloaded(
      detectResourceString(textDataUrl("application/json;charset=utf-8", json, true), []),
    );
    expect(jsonResult.kind).toBe("text");
    expect(jsonResult.mimeType).toBe("application/json");
    expect(textOf(jsonResult.bytes)).toBe(json);

    const csv = `name,value\nrow,${LONG_TEXT}`;
    const csvResult = offloaded(detectResourceString(textDataUrl("text/csv", csv, false), []));
    expect(csvResult.mimeType).toBe("text/csv");
    expect(textOf(csvResult.bytes)).toBe(csv);
  });

  it("preserves the original UTF-8 spelling of unchanged JSON", () => {
    const json = ` {\n  "data": "${LONG_TEXT},\\u002c中文", "values": [1.00, 1e+3, 9007199254740993]\n}\n`;
    const result = offloaded(detectResourceString(textDataUrl("application/json", json, true), []));
    expect(textOf(result.bytes)).toBe(json);
  });

  it("ignores escaped quotes and delimiters inside strings at the JSON depth limit", () => {
    const value = JSON.stringify('\\",[{'.repeat(1_000));
    const json = `${"[ ".repeat(64)}${value}${" ]".repeat(64)}`;
    const result = offloaded(detectResourceString(textDataUrl("application/json", json, true), []));
    expect(textOf(result.bytes)).toBe(json);
  });

  it.each([false, true])("redacts decoded JSON by field and value (base64=%s)", (encoded) => {
    const escaped = `\\u${SECRET.charCodeAt(0).toString(16).padStart(4, "0")}${SECRET.slice(1)}`;
    const json = `{"data":"${LONG_TEXT}","items":[{"jwt":{"inner":"private"},"to\\u006ben":42,"password":true}],"note":"${escaped}"}`;
    const result = offloaded(
      detectResourceString(textDataUrl("application/json", json, encoded), SECRETS),
    );
    expect(result.mimeType).toBe("application/json");
    expect(JSON.parse(textOf(result.bytes))).toEqual({
      data: LONG_TEXT,
      items: [{ jwt: "[REDACTED]", token: "[REDACTED]", password: "[REDACTED]" }],
      note: "[REDACTED]",
    });
  });

  it("does not restore shadowed JSON fields when preserving formatting", () => {
    const json = `{"data":{"jwt":"private"},"data":"${LONG_TEXT}"}`;
    const result = offloaded(detectResourceString(textDataUrl("application/json", json, true), []));
    expect(textOf(result.bytes)).not.toContain("private");
    expect(JSON.parse(textOf(result.bytes))).toEqual({ data: LONG_TEXT });
  });

  it("omits JSON when a whole-text secret match would break a numeric literal", () => {
    const json = JSON.stringify({ data: LONG_TEXT, id: 12345678 });
    const result = detectResourceString(textDataUrl("application/json", json, true), [
      { id: "numeric", value: "12345678" },
    ]);
    expect(omitted(result)).toBe("unsafe_media");
  });

  it("omits malformed JSON", () => {
    const invalid = `{"data":"${LONG_TEXT}"`;
    expect(omitted(detectResourceString(textDataUrl("application/json", invalid, true), []))).toBe(
      "invalid_media",
    );
  });

  it.each([
    ["excessive depth", `${"[".repeat(65)}"${LONG_TEXT}"${"]".repeat(65)}`],
    ["excessive width", `[${"0,".repeat(49_999)}0]`],
    ["too many nested nodes", `[${'{"id":0},'.repeat(24_999)}{"id":0}]`],
  ])("rejects JSON with %s before parsing", (_reason, json) => {
    const parse = vi.spyOn(JSON, "parse").mockReturnValue(null);
    try {
      const result = detectResourceString(textDataUrl("application/json", json, true), []);
      expect(parse.mock.calls.length).toBe(0);
      expect(omitted(result)).toBe("media_budget");
    } finally {
      parse.mockRestore();
    }
  });

  it("stores sanitized UTF-8 when #9 redacts the complete decoded text", () => {
    const text = `${"A".repeat(9)}${SECRET}${"B".repeat(3_000)}`;
    const result = offloaded(detectResourceString(textDataUrl("text/plain", text, true), SECRETS));
    const sanitized = textOf(result.bytes);
    expect(sanitized).not.toContain(SECRET);
    expect(sanitized).toContain("[REDACTED]");
    expect(sanitized.length).toBeLessThan(text.length);
  });

  it("recognizes case-insensitive data URL schemes", () => {
    const result = detectResourceString(
      `DATA:text/plain;base64,${Buffer.from(LONG_TEXT, "utf8").toString("base64")}`,
      [],
    );
    expect(result.decision).toBe("offload");
  });

  it("decodes the complete percent payload before scanning a secret", () => {
    const text = `${"A".repeat(9)}${SECRET}${"B".repeat(3_000)}`;
    const result = offloaded(detectResourceString(textDataUrl("text/plain", text, false), SECRETS));
    expect(textOf(result.bytes)).not.toContain(SECRET);
    expect(textOf(result.bytes)).toContain("[REDACTED]");
  });

  it("sanitizes a secret that starts on a Base64 quantum boundary", () => {
    const text = `${"A".repeat(6)}${SECRET}${"B".repeat(3_000)}`;
    const result = offloaded(detectResourceString(textDataUrl("text/plain", text, true), SECRETS));
    expect(textOf(result.bytes)).not.toContain(SECRET);
  });

  it("treats HTML, XML, and SVG as inert text/plain", () => {
    const html = `<p>${LONG_TEXT}</p>`;
    expect(offloaded(detectResourceString(textDataUrl("text/html", html, true), [])).mimeType).toBe(
      "text/plain",
    );
    const xml = `<root>${LONG_TEXT}</root>`;
    expect(
      offloaded(detectResourceString(textDataUrl("application/xml", xml, false), [])).mimeType,
    ).toBe("text/plain");
    const svg = `<svg>${LONG_TEXT}</svg>`;
    expect(
      offloaded(detectResourceString(textDataUrl("image/svg+xml", svg, true), [])).mimeType,
    ).toBe("text/plain");
  });

  it("omits unsupported text media and non-UTF-8 charsets", () => {
    expect(omitted(detectResourceString(textDataUrl("text/markdown", LONG_TEXT, true), []))).toBe(
      "unsupported_media",
    );
    expect(
      omitted(
        detectResourceString(
          `data:text/plain;charset=iso-8859-1;base64,${Buffer.from(LONG_TEXT).toString("base64")}`,
          [],
        ),
      ),
    ).toBe("unsupported_media");
  });

  it("omits invalid UTF-8 and malformed percent payloads", () => {
    const invalidUtf8 = Buffer.concat([Buffer.alloc(3_000, 0x41), Buffer.from([0xc3, 0x28])]);
    expect(
      omitted(detectResourceString(`data:text/plain;base64,${invalidUtf8.toString("base64")}`, [])),
    ).toBe("invalid_media");
    expect(omitted(detectResourceString(`data:text/plain,${"%zz"}${"A".repeat(3_000)}`, []))).toBe(
      "invalid_media",
    );
    expect(omitted(detectResourceString(`data:text/plain,${"你好".repeat(1_000)}`, []))).toBe(
      "invalid_media",
    );
  });

  it("omits malformed data-URL headers and payloads", () => {
    expect(omitted(detectResourceString(`data:${"A".repeat(3_000)}`, []))).toBe("invalid_media");
    expect(
      omitted(detectResourceString(`data:text/plain;${"x".repeat(300)},${"A".repeat(3_000)}`, [])),
    ).toBe("invalid_media");
    expect(
      omitted(
        detectResourceString(
          `data:text/plain;base64;base64,${Buffer.from(LONG_TEXT).toString("base64")}`,
          [],
        ),
      ),
    ).toBe("invalid_media");
    expect(
      omitted(
        detectResourceString(
          `data:text/plain;foo=bar;base64,${Buffer.from(LONG_TEXT).toString("base64")}`,
          [],
        ),
      ),
    ).toBe("unsupported_media");
    expect(
      omitted(
        detectResourceString(
          `data:text/plain;base64,${Buffer.from(LONG_TEXT).toString("base64").slice(0, 2_000)}\n${Buffer.from(LONG_TEXT).toString("base64").slice(2_000)}`,
          [],
        ),
      ),
    ).toBe("invalid_media");
  });

  it("handles default media, empty parameters, duplicate charset, and raw controls", () => {
    const payload = Buffer.from(LONG_TEXT).toString("base64");
    expect(offloaded(detectResourceString(`data:;base64,${payload}`, [])).mimeType).toBe(
      "text/plain",
    );
    expect(offloaded(detectResourceString(`data:text/plain;;base64,${payload}`, [])).mimeType).toBe(
      "text/plain",
    );
    expect(
      omitted(
        detectResourceString(`data:text/plain;charset=utf-8;charset=utf-8;base64,${payload}`, []),
      ),
    ).toBe("invalid_media");
    expect(
      omitted(
        detectResourceString(`data:text/plain,${String.fromCharCode(1)}${"A".repeat(3_000)}`, []),
      ),
    ).toBe("invalid_media");
  });

  it("omits when the bounded #9 scan is truncated", () => {
    const secrets: SecretRef[] = [];
    for (let index = 0; index < 60; index += 1) {
      secrets.push({ value: `synthetic-secret-${String(index)}-value`, id: `s-${String(index)}` });
    }
    expect(
      omitted(
        detectResourceString(
          `data:text/plain;base64,${Buffer.from(LONG_TEXT).toString("base64")}`,
          secrets,
        ),
      ),
    ).toBe("media_budget");
  });
});

describe("detectResourceString — strict PNG resources", () => {
  it("offloads a valid PNG over the 2 KiB candidate threshold", () => {
    const png = buildPng();
    const encoded = base64(png);
    expect(encoded.length).toBeGreaterThanOrEqual(2_048);
    const result = offloaded(detectResourceString(encoded, []));
    expect(result.kind).toBe("binary");
    expect(result.mimeType).toBe("image/png");
    expect(Buffer.from(result.bytes).equals(png)).toBe(true);
  });

  it("keeps a valid PNG below the 2 KiB candidate threshold", () => {
    const small = buildPng({ width: 4, height: 4 });
    expect(base64(small).length).toBeLessThan(2_048);
    expect(detectResourceString(base64(small), [])).toEqual({ decision: "keep" });
  });

  it("charges the full scanlines once per inflate across both PNG encodings", () => {
    const png = base64(buildPng({ width: 32, height: 48, channels: 3, idatChunks: 3 }));
    const charge = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    expect(offloaded(detectResourceString(png, [], charge)).kind).toBe("binary");
    expect(omitted(detectResourceString(`data:image/png;base64,${png}`, [], charge))).toBe(
      "media_budget",
    );
    const inflatedBytes = (32 * 3 + 1) * 48;
    expect(charge.mock.calls).toEqual([[inflatedBytes], [inflatedBytes]]);
  });

  it("rejects a denied inflate before decoding the stream, even if it is invalid", () => {
    const png = base64(buildPng({ idatSuffix: Buffer.from("invalid") }));
    expect(omitted(detectResourceString(png, [], () => false))).toBe("media_budget");
    expect(omitted(detectResourceString(png, [], () => true))).toBe("invalid_media");
  });

  it("accepts data URLs, Sub/Up/Average/Paeth filters, and split IDAT chunks", () => {
    for (const filter of [1, 2, 3, 4]) {
      const png = buildPng({ filter, idatChunks: 3 });
      const result = offloaded(detectResourceString(`data:image/png;base64,${base64(png)}`, []));
      expect(Buffer.from(result.bytes).equals(png)).toBe(true);
    }
  });

  it("accepts grayscale, gray+alpha, and RGB 8-bit PNGs", () => {
    for (const channels of [1, 2, 3]) {
      const png = buildPng({ channels, filter: channels });
      const result = offloaded(detectResourceString(base64(png), []));
      expect(Buffer.from(result.bytes).equals(png)).toBe(true);
    }
  });

  it("accepts exactly 1 MiB of unfiltered pixels and rejects the next row", () => {
    const atCap = buildPng({ width: 512, height: 512 });
    expect(offloaded(detectResourceString(base64(atCap), [])).kind).toBe("binary");
    const overCap = buildPng({
      width: 513,
      height: 512,
      raw: deterministicPixels(4_000),
    });
    expect(omitted(detectResourceString(base64(overCap), []))).toBe("media_budget");
  });

  it("omits a canary in unfiltered pixels, including across IDAT boundaries", () => {
    const pixels = deterministicPixels(64 * 64 * 4);
    Buffer.from(SECRET, "utf8").copy(pixels, 100);
    const png = buildPng({ pixels, filter: 4, idatChunks: 3 });
    expect(omitted(detectResourceString(base64(png), SECRETS))).toBe("unsafe_media");
  });

  it("rejects bytes after IEND and junk after the zlib stream", () => {
    expect(
      omitted(detectResourceString(base64(buildPng({ trailing: Buffer.from("TRAILING") })), [])),
    ).toBe("invalid_media");
    expect(
      omitted(detectResourceString(base64(buildPng({ idatSuffix: Buffer.from("JUNK") })), [])),
    ).toBe("invalid_media");
    expect(
      omitted(
        detectResourceString(
          base64(buildPng({ idatSuffix: deflateSync(Buffer.from("second stream")) })),
          [],
        ),
      ),
    ).toBe("invalid_media");
  });

  it("rejects ancillary and unsupported chunks", () => {
    expect(
      omitted(
        detectResourceString(
          base64(
            buildPng({
              preChunks: [chunk("tEXt", Buffer.from("Comment\0synthetic", "latin1"))],
            }),
          ),
          [],
        ),
      ),
    ).toBe("unsupported_media");
  });

  it("rejects bad CRC, invalid IHDR fields, and truncation", () => {
    const badCrc = Buffer.from(buildPng());
    badCrc[29] = (badCrc[29] ?? 0) ^ 0xff;
    expect(omitted(detectResourceString(base64(badCrc), []))).toBe("invalid_media");
    expect(omitted(detectResourceString(base64(buildPng({ interlace: 1 })), []))).toBe(
      "unsupported_media",
    );
    expect(omitted(detectResourceString(base64(buildPng({ colorType: 3, channels: 1 })), []))).toBe(
      "unsupported_media",
    );
    const truncated = buildPng().subarray(0, 3_000);
    expect(omitted(detectResourceString(base64(truncated), []))).toBe("invalid_media");
  });

  it("rejects decompression bombs, over-pixel PNGs, and expansion", () => {
    expect(
      omitted(
        detectResourceString(
          base64(
            buildPng({
              width: 100_000,
              height: 100_000,
              raw: deterministicPixels(4_000),
            }),
          ),
          [],
        ),
      ),
    ).toBe("media_budget");
    expect(
      omitted(
        detectResourceString(
          base64(
            buildPng({
              width: 1_024,
              height: 1_023,
              raw: deterministicPixels(4_000),
            }),
          ),
          [],
        ),
      ),
    ).toBe("media_budget");
    expect(
      omitted(
        detectResourceString(
          base64(buildPng({ width: 4, height: 4, raw: deterministicPixels(4_000) })),
          [],
        ),
      ),
    ).toBe("media_budget");
  });

  it("rejects invalid filters, duplicate IHDR, and non-empty IEND", () => {
    expect(omitted(detectResourceString(base64(buildPng({ filter: 5 })), []))).toBe(
      "invalid_media",
    );
    expect(
      omitted(
        detectResourceString(
          base64(buildPng({ preChunks: [chunk("IHDR", ihdrData(64, 64))] })),
          [],
        ),
      ),
    ).toBe("invalid_media");
    expect(
      omitted(detectResourceString(base64(buildPng({ iendData: Buffer.from([0]) })), [])),
    ).toBe("invalid_media");
  });

  it("rejects invalid IHDR values, non-letter chunks, and IEND before IDAT", () => {
    const zeroWidth = buildPng({
      header: chunk("IHDR", ihdrData(0, 64)),
      raw: deterministicPixels(4_000),
    });
    expect(omitted(detectResourceString(base64(zeroWidth), []))).toBe("invalid_media");

    const compression = ihdrData(64, 64);
    compression[10] = 1;
    const badCompression = buildPng({
      header: chunk("IHDR", compression),
      raw: deterministicPixels(4_000),
    });
    expect(omitted(detectResourceString(base64(badCompression), []))).toBe("unsupported_media");

    expect(
      omitted(
        detectResourceString(
          base64(buildPng({ colorType: 5, raw: deterministicPixels(4_000) })),
          [],
        ),
      ),
    ).toBe("invalid_media");
    expect(
      omitted(
        detectResourceString(
          base64(buildPng({ colorType: 6, bitDepth: 4, raw: deterministicPixels(4_000) })),
          [],
        ),
      ),
    ).toBe("invalid_media");
    expect(
      omitted(
        detectResourceString(
          base64(
            buildPng({
              preChunks: [chunk("1BAD", Buffer.from("x"))],
              raw: deterministicPixels(4_000),
            }),
          ),
          [],
        ),
      ),
    ).toBe("invalid_media");

    const iendFirst = Buffer.concat([
      PNG_SIGNATURE,
      chunk("IHDR", ihdrData(64, 64)),
      chunk("IEND", Buffer.alloc(0)),
      chunk("IDAT", deterministicPixels(4_000)),
    ]);
    expect(omitted(detectResourceString(base64(iendFirst), []))).toBe("invalid_media");

    const noIend = Buffer.concat([
      PNG_SIGNATURE,
      chunk("IHDR", ihdrData(64, 64)),
      chunk("IDAT", deterministicPixels(4_000)),
    ]);
    expect(omitted(detectResourceString(base64(noIend), []))).toBe("invalid_media");
  });

  it("rejects a recognized PNG signature with an invalid body", () => {
    const fake = Buffer.concat([PNG_SIGNATURE, Buffer.alloc(3_000)]);
    expect(omitted(detectResourceString(base64(fake), []))).toBe("invalid_media");
  });

  it("omits PNG media with a non-PNG body or without Base64", () => {
    expect(
      omitted(
        detectResourceString(`data:image/png;base64,${base64(Buffer.alloc(3_000, 0x41))}`, []),
      ),
    ).toBe("invalid_media");
    expect(omitted(detectResourceString(`data:image/png,${"A".repeat(3_000)}`, []))).toBe(
      "invalid_media",
    );
  });
});

describe("detectResourceString — Base64 forms and signatures", () => {
  it("accepts standard and URL-safe Base64, padded and unpadded", () => {
    const png = buildPng();
    expect(offloaded(detectResourceString(base64(png), [])).kind).toBe("binary");
    expect(offloaded(detectResourceString(base64(png).replace(/=+$/u, ""), [])).kind).toBe(
      "binary",
    );
    expect(offloaded(detectResourceString(base64url(png), [])).kind).toBe("binary");
    expect(offloaded(detectResourceString(padBase64url(base64url(png)), [])).kind).toBe("binary");
    expect(
      offloaded(detectResourceString(`data:image/png;base64,${base64url(png)}`, [])).kind,
    ).toBe("binary");
  });

  it("keeps raw Base64 with whitespace or a mixed alphabet", () => {
    const encoded = base64(buildPng());
    expect(detectResourceString(`${encoded.slice(0, 100)}\n${encoded.slice(100)}`, [])).toEqual({
      decision: "keep",
    });
    expect(detectResourceString(withMixedAlphabet(encoded), [])).toEqual({ decision: "keep" });
    expect(
      omitted(detectResourceString(`data:image/png;base64,${withMixedAlphabet(encoded)}`, [])),
    ).toBe("invalid_media");
  });

  it("keeps malformed raw padding and omits malformed data-URL padding", () => {
    const encoded = base64(buildPng());
    expect(detectResourceString(`${encoded}=`, [])).toEqual({ decision: "keep" });
    expect(omitted(detectResourceString(`data:image/png;base64,${encoded}=`, []))).toBe(
      "invalid_media",
    );
  });

  it("keeps arbitrary Base64 without a recognized signature", () => {
    expect(detectResourceString(Buffer.alloc(3_000, 0x41).toString("base64"), [])).toEqual({
      decision: "keep",
    });
    const falseWebp = Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      Buffer.alloc(4),
      Buffer.from("WEBX", "ascii"),
      Buffer.alloc(3_000),
    ]);
    expect(detectResourceString(base64(falseWebp), [])).toEqual({ decision: "keep" });
  });

  it("omits recognized unsupported binary signatures", () => {
    const signatures = [
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.from("GIF89a", "ascii"),
      Buffer.from("%PDF-", "ascii"),
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.from([0x1f, 0x8b]),
    ];
    for (const signature of signatures) {
      const body = Buffer.concat([signature, Buffer.alloc(3_000)]);
      expect(omitted(detectResourceString(base64(body), []))).toBe("unsupported_media");
    }
  });

  it("omits unsupported binary media types even when the payload is a valid PNG", () => {
    const png = base64(buildPng());
    expect(omitted(detectResourceString(`data:image/jpeg;base64,${png}`, []))).toBe(
      "unsupported_media",
    );
    expect(omitted(detectResourceString(`data:application/octet-stream;base64,${png}`, []))).toBe(
      "unsupported_media",
    );
  });

  it("omits candidates over the encoded budget", () => {
    expect(
      omitted(detectResourceString(`data:text/plain;base64,${"A".repeat(4 * 1024 * 1024)}`, [])),
    ).toBe("media_budget");
  });

  it("bounds PNG chunk objects before building an unbounded IDAT side array", () => {
    expect(omitted(detectResourceString(base64(buildPng({ idatChunks: 257 })), []))).toBe(
      "media_budget",
    );
  });

  it("bounds oversized raw candidates by whether their prefix is a signature", () => {
    const hugePng = `${base64(buildPng())}${"A".repeat(4 * 1024 * 1024)}`;
    expect(omitted(detectResourceString(hugePng, []))).toBe("media_budget");
    expect(detectResourceString("A".repeat(4 * 1024 * 1024 + 1), [])).toEqual({
      decision: "keep",
    });
  });
});
