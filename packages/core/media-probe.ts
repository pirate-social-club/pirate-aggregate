// Pure-TypeScript bounded structural media validators (SPEC.md Section 6, lines 832 & 837):
// Enforces real container structure, checksums, decodable image/video payloads,
// consistent dimensions across headers, and strict pixel limits without native bindings.

import { inflateSync } from "node:zlib";
import { AggregateError, insist } from "./identity.ts";

export type ValidatedImageMediaType = "image/jpeg" | "image/png" | "image/webp";

export interface ValidatedImageInfo {
  readonly mediaType: ValidatedImageMediaType;
  readonly width: number;
  readonly height: number;
}

export interface ValidatedMp4Info {
  readonly width: number;
  readonly height: number;
  readonly brand: string;
}

export const DEFAULT_MAX_IMAGE_WIDTH = 4096;
export const DEFAULT_MAX_IMAGE_HEIGHT = 4096;
export const DEFAULT_MAX_IMAGE_PIXELS = 16_777_216;
export const DEFAULT_MAX_VIDEO_WIDTH = 3840;
export const DEFAULT_MAX_VIDEO_HEIGHT = 2160;

const MAX_JPEG_SEGMENTS = 1024;
const MAX_PNG_CHUNKS = 2048;
const MAX_PNG_INFLATED_BYTES = 64 * 1024 * 1024;
const MAX_WEBP_CHUNKS = 256;
const MAX_MP4_BOXES = 4096;
const MAX_MP4_DEPTH = 16;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32Bytes(bytes: Uint8Array, start = 0, end = bytes.byteLength): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function readU16BE(b: Uint8Array, off: number): number {
  return ((b[off]! << 8) | b[off + 1]!) >>> 0;
}

function readU32BE(b: Uint8Array, off: number): number {
  return (((b[off]! << 24) | (b[off + 1]! << 16) | (b[off + 2]! << 8) | b[off + 3]!) >>> 0);
}

function readU32LE(b: Uint8Array, off: number): number {
  return (((b[off + 3]! << 24) | (b[off + 2]! << 16) | (b[off + 1]! << 8) | b[off]!) >>> 0);
}

function readU24LE(b: Uint8Array, off: number): number {
  return ((b[off + 2]! << 16) | (b[off + 1]! << 8) | b[off]!) >>> 0;
}

function ascii4(b: Uint8Array, off: number): string {
  return String.fromCharCode(b[off]!, b[off + 1]!, b[off + 2]!, b[off + 3]!);
}

function assertBoundedDimensions(
  width: number,
  height: number,
  maxWidth: number,
  maxHeight: number,
  maxPixels: number,
  code: string,
): void {
  insist(
    Number.isSafeInteger(width) &&
      Number.isSafeInteger(height) &&
      width >= 1 &&
      height >= 1 &&
      width <= maxWidth &&
      height <= maxHeight &&
      width * height <= maxPixels,
    code,
    `Decoded dimensions ${width}x${height} outside allowed bounds (${maxWidth}x${maxHeight})`,
  );
}

function isJpegSofMarker(marker: number): boolean {
  return (
    marker === 0xc0 ||
    marker === 0xc1 ||
    marker === 0xc2 ||
    marker === 0xc3 ||
    marker === 0xc5 ||
    marker === 0xc6 ||
    marker === 0xc7 ||
    marker === 0xc9 ||
    marker === 0xca ||
    marker === 0xcb ||
    marker === 0xcd ||
    marker === 0xce ||
    marker === 0xcf
  );
}

function validateJpeg(
  bytes: Uint8Array,
  maxWidth: number,
  maxHeight: number,
  maxPixels: number,
): ValidatedImageInfo {
  insist(bytes.byteLength >= 32, "invalid_jpeg_structure", "JPEG too short");
  insist(bytes[0] === 0xff && bytes[1] === 0xd8, "invalid_jpeg_structure", "JPEG missing SOI");

  let offset = 2;
  let segments = 0;
  let width: number | null = null;
  let height: number | null = null;
  let sofComponents = 0;
  let sofCount = 0;
  let sawDqt = false;
  let sawDht = false;
  let isArithmeticSof = false;
  let sawSos = false;
  let entropyBytes = 0;
  let sawEoi = false;

  while (offset < bytes.byteLength) {
    segments++;
    insist(segments <= MAX_JPEG_SEGMENTS, "invalid_jpeg_structure", "JPEG segment count exceeded");
    if (bytes[offset] !== 0xff) {
      throw new AggregateError("invalid_jpeg_structure", "Expected JPEG marker prefix");
    }
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset++;
    }
    insist(offset < bytes.byteLength, "invalid_jpeg_structure", "Truncated JPEG marker");
    const marker = bytes[offset]!;
    offset++;

    if (marker === 0xd9) {
      sawEoi = true;
      break;
    }
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    insist(offset + 2 <= bytes.byteLength, "invalid_jpeg_structure", "Truncated JPEG segment length");
    const segLen = readU16BE(bytes, offset);
    insist(segLen >= 2 && offset + segLen <= bytes.byteLength, "invalid_jpeg_structure", "Invalid JPEG segment length");

    if (marker === 0xdb) {
      // DQT (quantization table)
      insist(segLen >= 67, "invalid_jpeg_structure", "Truncated JPEG DQT segment");
      sawDqt = true;
    } else if (marker === 0xc4) {
      // DHT (Huffman table)
      insist(segLen >= 19, "invalid_jpeg_structure", "Truncated JPEG DHT segment");
      sawDht = true;
    } else if (isJpegSofMarker(marker)) {
      insist(segLen >= 8, "invalid_jpeg_structure", "Truncated JPEG SOF segment");
      const precision = bytes[offset + 2]!;
      insist(precision === 8 || precision === 12 || precision === 16, "invalid_jpeg_structure", "Invalid JPEG bit precision");
      const h = readU16BE(bytes, offset + 3);
      const w = readU16BE(bytes, offset + 5);
      const components = bytes[offset + 7]!;
      insist(components >= 1 && components <= 4 && segLen === 8 + components * 3, "invalid_jpeg_structure", "Invalid JPEG SOF component table");
      assertBoundedDimensions(w, h, maxWidth, maxHeight, maxPixels, "image_dimensions_exceeded");
      // Reject conflicting frame headers / duplicate SOF dimensions instead of silently overwriting.
      insist(sofCount === 0, "invalid_jpeg_structure", "Conflicting or duplicate JPEG SOF frame headers");
      sofCount++;
      width = w;
      height = h;
      sofComponents = components;
      if (marker >= 0xc9 && marker <= 0xcf && marker !== 0xcc) {
        isArithmeticSof = true;
      }
    } else if (marker === 0xda) {
      // SOS (start of scan) must follow a valid SOF and declare valid scan component count.
      insist(width !== null && height !== null, "invalid_jpeg_structure", "JPEG SOS appeared before SOF");
      const scanComponents = bytes[offset + 2]!;
      insist(
        scanComponents >= 1 && scanComponents <= sofComponents && segLen === 6 + scanComponents * 2,
        "invalid_jpeg_structure",
        "Invalid JPEG SOS header",
      );
      sawSos = true;
    }

    offset += segLen;

    if (marker === 0xda) {
      let scanPayloadCount = 0;
      while (offset < bytes.byteLength) {
        if (bytes[offset] !== 0xff) {
          offset++;
          scanPayloadCount++;
          continue;
        }
        let nextPos = offset + 1;
        while (nextPos < bytes.byteLength && bytes[nextPos] === 0xff) {
          nextPos++;
        }
        insist(nextPos < bytes.byteLength, "invalid_jpeg_structure", "Truncated JPEG entropy stream");
        const m = bytes[nextPos]!;
        if (m === 0x00) {
          scanPayloadCount++;
          offset = nextPos + 1;
          continue;
        }
        if (m >= 0xd0 && m <= 0xd7) {
          offset = nextPos + 1;
          continue;
        }
        if (m === 0xd9) {
          sawEoi = true;
          offset = nextPos + 1;
          break;
        }
        // Another marker starts here (e.g. progressive JPEG subsequent scan or DHT).
        offset = nextPos - 1;
        break;
      }
      insist(scanPayloadCount > 0, "invalid_jpeg_structure", "JPEG scan contains no entropy data");
      entropyBytes += scanPayloadCount;
      if (sawEoi) break;
    }
  }

  insist(
    width !== null &&
      height !== null &&
      sawDqt &&
      (sawDht || isArithmeticSof) &&
      sawSos &&
      entropyBytes > 0 &&
      sawEoi,
    "invalid_jpeg_structure",
    "Incomplete JPEG missing DQT/DHT/SOF/SOS/entropy/EOI",
  );
  return { mediaType: "image/jpeg", width, height };
}

function pngSamplesPerPixel(colorType: number): number {
  switch (colorType) {
    case 0:
      return 1; // Grayscale
    case 2:
      return 3; // RGB
    case 3:
      return 1; // Indexed palette
    case 4:
      return 2; // Grayscale + alpha
    case 6:
      return 4; // RGBA
    default:
      return 0;
  }
}

function pngExpectedUncompressedLength(
  width: number,
  height: number,
  colorType: number,
  bitDepth: number,
  interlace: number,
): number {
  const spp = pngSamplesPerPixel(colorType);
  const bppBits = spp * bitDepth;
  if (interlace === 0) {
    const rowBytes = Math.ceil((width * bppBits) / 8);
    return height * (1 + rowBytes);
  }
  // Adam7 interlace passes
  const passStartX = [0, 4, 0, 2, 0, 1, 0];
  const passStepX = [8, 8, 4, 4, 2, 2, 1];
  const passStartY = [0, 0, 4, 0, 2, 0, 1];
  const passStepY = [8, 8, 8, 4, 4, 2, 2];
  let total = 0;
  for (let p = 0; p < 7; p++) {
    const pw = Math.ceil((width - passStartX[p]!) / passStepX[p]!);
    const ph = Math.ceil((height - passStartY[p]!) / passStepY[p]!);
    if (pw > 0 && ph > 0) {
      total += ph * (1 + Math.ceil((pw * bppBits) / 8));
    }
  }
  return total;
}

function validatePngBitDepth(colorType: number, bitDepth: number): boolean {
  switch (colorType) {
    case 0:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
    default:
      return false;
  }
}

function validatePng(
  bytes: Uint8Array,
  maxWidth: number,
  maxHeight: number,
  maxPixels: number,
): ValidatedImageInfo {
  insist(bytes.byteLength >= 33, "invalid_png_structure", "PNG too short");
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) {
    insist(bytes[i] === sig[i], "invalid_png_structure", "Invalid PNG signature");
  }

  let offset = 8;
  let chunks = 0;
  let width: number | null = null;
  let height: number | null = null;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let sawPlte = false;
  let sawIend = false;
  const idatSlices: Uint8Array[] = [];

  while (offset < bytes.byteLength) {
    chunks++;
    insist(chunks <= MAX_PNG_CHUNKS, "invalid_png_structure", "PNG chunk limit exceeded");
    insist(offset + 12 <= bytes.byteLength, "invalid_png_structure", "Truncated PNG chunk header");
    const len = readU32BE(bytes, offset);
    insist(len <= 0x7fffffff && offset + 12 + len <= bytes.byteLength, "invalid_png_structure", "Invalid PNG chunk length");
    const type = ascii4(bytes, offset + 4);
    const dataStart = offset + 8;
    const crcOffset = dataStart + len;
    const expectedCrc = readU32BE(bytes, crcOffset);
    const actualCrc = crc32Bytes(bytes, offset + 4, crcOffset);
    insist(actualCrc === expectedCrc, "invalid_png_structure", `PNG ${type} chunk CRC-32 mismatch`);

    if (chunks === 1) {
      insist(type === "IHDR" && len === 13, "invalid_png_structure", "First PNG chunk must be 13-byte IHDR");
      width = readU32BE(bytes, dataStart);
      height = readU32BE(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      const compression = bytes[dataStart + 10]!;
      const filter = bytes[dataStart + 11]!;
      interlace = bytes[dataStart + 12]!;
      insist(
        validatePngBitDepth(colorType, bitDepth) &&
          compression === 0 &&
          filter === 0 &&
          (interlace === 0 || interlace === 1),
        "invalid_png_structure",
        "Invalid PNG IHDR parameters",
      );
      assertBoundedDimensions(width, height, maxWidth, maxHeight, maxPixels, "image_dimensions_exceeded");
    } else if (type === "PLTE") {
      insist(len > 0 && len % 3 === 0 && len <= 256 * 3, "invalid_png_structure", "Invalid PNG PLTE chunk");
      sawPlte = true;
    } else if (type === "IDAT") {
      if (len > 0) {
        idatSlices.push(bytes.subarray(dataStart, dataStart + len));
      }
    } else if (type === "IEND") {
      insist(len === 0, "invalid_png_structure", "PNG IEND chunk must have length 0");
      sawIend = true;
      offset += 12 + len;
      break;
    }
    offset += 12 + len;
  }

  insist(
    width !== null &&
      height !== null &&
      sawIend &&
      offset === bytes.byteLength &&
      idatSlices.length > 0 &&
      (colorType !== 3 || sawPlte),
    "invalid_png_structure",
    "Incomplete PNG missing valid IHDR/IDAT/IEND",
  );

  // Decompress concatenated IDAT stream under strict byte limit and verify exact scanline geometry + filter bytes.
  const expectedLen = pngExpectedUncompressedLength(width, height, colorType, bitDepth, interlace);
  insist(
    Number.isSafeInteger(expectedLen) && expectedLen > 0 && expectedLen <= MAX_PNG_INFLATED_BYTES,
    "image_dimensions_exceeded",
    "PNG decoded buffer exceeds safe cap",
  );
  const combinedIdat = Buffer.concat(idatSlices);
  let inflated: Buffer;
  try {
    inflated = inflateSync(combinedIdat, { maxOutputLength: expectedLen });
  } catch {
    throw new AggregateError("invalid_png_structure", "PNG IDAT zlib decompression failed");
  }
  insist(inflated.byteLength === expectedLen, "invalid_png_structure", "PNG IDAT decoded length does not match IHDR dimensions");
  if (interlace === 0) {
    const stride = 1 + Math.ceil((width * pngSamplesPerPixel(colorType) * bitDepth) / 8);
    for (let y = 0; y < height; y++) {
      const filterByte = inflated[y * stride]!;
      insist(filterByte <= 4, "invalid_png_structure", `Invalid PNG scanline filter ${filterByte}`);
    }
  }
  return { mediaType: "image/png", width, height };
}

function parseVp8Dimensions(bytes: Uint8Array, dataStart: number, chunkSize: number): { width: number; height: number } {
  insist(chunkSize > 10, "invalid_webp_structure", "Truncated or empty VP8 bitstream");
  insist(
    (bytes[dataStart]! & 0x01) === 0 &&
      bytes[dataStart + 3] === 0x9d &&
      bytes[dataStart + 4] === 0x01 &&
      bytes[dataStart + 5] === 0x2a,
    "invalid_webp_structure",
    "Invalid VP8 keyframe start code",
  );
  const width = (bytes[dataStart + 6]! | ((bytes[dataStart + 7]! & 0x3f) << 8)) >>> 0;
  const height = (bytes[dataStart + 8]! | ((bytes[dataStart + 9]! & 0x3f) << 8)) >>> 0;
  return { width, height };
}

function parseVp8lDimensions(bytes: Uint8Array, dataStart: number, chunkSize: number): { width: number; height: number } {
  insist(chunkSize > 5 && bytes[dataStart] === 0x2f, "invalid_webp_structure", "Invalid or empty VP8L bitstream");
  const bits = readU32LE(bytes, dataStart + 1);
  const width = (bits & 0x3fff) + 1;
  const height = ((bits >>> 14) & 0x3fff) + 1;
  return { width, height };
}

function validateWebp(
  bytes: Uint8Array,
  maxWidth: number,
  maxHeight: number,
  maxPixels: number,
): ValidatedImageInfo {
  insist(bytes.byteLength >= 20, "invalid_webp_structure", "WebP too short");
  insist(ascii4(bytes, 0) === "RIFF" && ascii4(bytes, 8) === "WEBP", "invalid_webp_structure", "Invalid WebP RIFF header");
  const riffSize = readU32LE(bytes, 4);
  const riffEnd = riffSize + 8;
  insist(riffSize >= 12 && riffEnd <= bytes.byteLength, "invalid_webp_structure", "Truncated WebP RIFF payload");

  const chunkType = ascii4(bytes, 12);
  const chunkSize = readU32LE(bytes, 16);
  insist(20 + chunkSize <= riffEnd, "invalid_webp_structure", "Truncated WebP primary chunk");

  let width: number;
  let height: number;
  if (chunkType === "VP8 ") {
    const dim = parseVp8Dimensions(bytes, 20, chunkSize);
    width = dim.width;
    height = dim.height;
  } else if (chunkType === "VP8L") {
    const dim = parseVp8lDimensions(bytes, 20, chunkSize);
    width = dim.width;
    height = dim.height;
  } else if (chunkType === "VP8X") {
    insist(chunkSize === 10, "invalid_webp_structure", "Invalid VP8X chunk size");
    const flags = bytes[20]!;
    const isAnimated = (flags & 0x02) !== 0;
    width = readU24LE(bytes, 24) + 1;
    height = readU24LE(bytes, 27) + 1;
    assertBoundedDimensions(width, height, maxWidth, maxHeight, maxPixels, "image_dimensions_exceeded");

    // VP8X canvas alone is insufficient: require at least one real image bitstream chunk
    // (VP8 / VP8L for still images, or ANMF containing VP8 / VP8L for animated WebP)
    // with dimensions consistent with the VP8X canvas.
    let cursor = 20 + chunkSize + (chunkSize & 1);
    let subChunks = 0;
    let sawImageData = false;
    while (cursor < riffEnd) {
      subChunks++;
      insist(subChunks <= MAX_WEBP_CHUNKS, "invalid_webp_structure", "WebP chunk limit exceeded");
      insist(cursor + 8 <= riffEnd, "invalid_webp_structure", "Truncated WebP subchunk header");
      const subType = ascii4(bytes, cursor);
      const subSize = readU32LE(bytes, cursor + 4);
      const subData = cursor + 8;
      insist(subData + subSize <= riffEnd, "invalid_webp_structure", `Truncated WebP ${subType} subchunk`);

      if (subType === "VP8 " || subType === "VP8L") {
        insist(!isAnimated, "invalid_webp_structure", "Animated VP8X cannot carry bare still image chunk");
        const dim =
          subType === "VP8 "
            ? parseVp8Dimensions(bytes, subData, subSize)
            : parseVp8lDimensions(bytes, subData, subSize);
        insist(
          dim.width === width && dim.height === height,
          "invalid_webp_structure",
          "VP8X canvas dimensions disagree with embedded image bitstream",
        );
        sawImageData = true;
      } else if (subType === "ANMF") {
        insist(isAnimated && subSize >= 16, "invalid_webp_structure", "Invalid WebP ANMF frame");
        const frameW = readU24LE(bytes, subData + 6) + 1;
        const frameH = readU24LE(bytes, subData + 9) + 1;
        insist(frameW <= width && frameH <= height, "invalid_webp_structure", "ANMF frame exceeds VP8X canvas");
        // Walk subchunks inside ANMF payload starting at subData + 16 to verify actual VP8/VP8L frame data.
        let frameCursor = subData + 16;
        const frameEnd = subData + subSize;
        let frameHasBits = false;
        while (frameCursor < frameEnd) {
          insist(frameCursor + 8 <= frameEnd, "invalid_webp_structure", "Truncated ANMF subchunk");
          const ft = ascii4(bytes, frameCursor);
          const fs = readU32LE(bytes, frameCursor + 4);
          const fd = frameCursor + 8;
          insist(fd + fs <= frameEnd, "invalid_webp_structure", "Truncated ANMF image data");
          if (ft === "VP8 " || ft === "VP8L") {
            const dim = ft === "VP8 " ? parseVp8Dimensions(bytes, fd, fs) : parseVp8lDimensions(bytes, fd, fs);
            insist(dim.width === frameW && dim.height === frameH, "invalid_webp_structure", "ANMF frame dimension mismatch");
            frameHasBits = true;
          }
          frameCursor = fd + fs + (fs & 1);
        }
        insist(frameHasBits, "invalid_webp_structure", "ANMF frame missing VP8/VP8L payload");
        sawImageData = true;
      }
      cursor = subData + subSize + (subSize & 1);
    }
    insist(sawImageData, "invalid_webp_structure", "VP8X container has no image bitstream");
  } else {
    throw new AggregateError("invalid_webp_structure", `Unsupported WebP chunk ${chunkType}`);
  }

  assertBoundedDimensions(width, height, maxWidth, maxHeight, maxPixels, "image_dimensions_exceeded");
  return { mediaType: "image/webp", width, height };
}

/**
 * Detects real image type from bytes, validates complete container structure,
 * checksums, decodable image data, declared allowlist, and bounded pixel dimensions.
 */
export function validateImageBytes(
  bytes: Uint8Array,
  options?: {
    readonly allowedTypes?: readonly ValidatedImageMediaType[];
    readonly maxWidth?: number;
    readonly maxHeight?: number;
    readonly maxPixels?: number;
  },
): ValidatedImageInfo {
  const allowed = options?.allowedTypes ?? (["image/jpeg", "image/png", "image/webp"] as const);
  const maxWidth = options?.maxWidth ?? DEFAULT_MAX_IMAGE_WIDTH;
  const maxHeight = options?.maxHeight ?? DEFAULT_MAX_IMAGE_HEIGHT;
  const maxPixels = options?.maxPixels ?? DEFAULT_MAX_IMAGE_PIXELS;

  insist(bytes.byteLength >= 12, "invalid_image_structure", "Image payload too short");
  let info: ValidatedImageInfo;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    info = validateJpeg(bytes, maxWidth, maxHeight, maxPixels);
  } else if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    info = validatePng(bytes, maxWidth, maxHeight, maxPixels);
  } else if (ascii4(bytes, 0) === "RIFF" && ascii4(bytes, 8) === "WEBP") {
    info = validateWebp(bytes, maxWidth, maxHeight, maxPixels);
  } else {
    throw new AggregateError("unsupported_image_type", "Unrecognized image signature");
  }
  insist(
    allowed.includes(info.mediaType),
    "unsupported_image_type",
    `Image media type ${info.mediaType} not allowed here`,
  );
  return info;
}

const VALID_MP4_BOX_TYPE_RE = /^[\x20-\x7e]{4}$/;
const KNOWN_VIDEO_SAMPLE_ENTRIES = new Set([
  "avc1",
  "avc3",
  "hev1",
  "hvc1",
  "vp09",
  "av01",
  "mp4v",
]);

interface ParsedTrackInfo {
  trackId: number;
  tkhdWidth: number;
  tkhdHeight: number;
  handlerType: string | null;
  stsdWidth: number;
  stsdHeight: number;
  stsdCount: number;
  sampleCount: number;
  totalSampleBytes: number;
  chunkOffsets: number[];
}

/**
 * Bounded structural ISO BMFF MP4 validator:
 * - Walks top-level and track metadata boxes strictly within buffer bounds;
 * - Requires leading ftyp, complete moov, and non-empty mdat media payload;
 * - Requires at least one real video track (mdia -> hdlr='vide' -> minf -> stbl)
 *   carrying a valid visual sample entry (stsd) with consistent tkhd/stsd dimensions
 *   AND real non-empty video samples (either stsz+stco/co64 inside mdat, or fragmented
 *   mvex + moof -> traf -> trun with sampleCount > 0 and non-empty mdat).
 */
export function validateMp4Bytes(
  bytes: Uint8Array,
  options?: {
    readonly maxWidth?: number;
    readonly maxHeight?: number;
  },
): ValidatedMp4Info {
  const maxWidth = options?.maxWidth ?? DEFAULT_MAX_VIDEO_WIDTH;
  const maxHeight = options?.maxHeight ?? DEFAULT_MAX_VIDEO_HEIGHT;

  insist(bytes.byteLength >= 64, "video_mp4_container_invalid", "MP4 too short");
  let boxCount = 0;
  let sawFtyp = false;
  let brand = "";
  let sawMoov = false;
  let sawMvex = false;
  const mdatSpans: { readonly start: number; readonly end: number }[] = [];
  const tracks: ParsedTrackInfo[] = [];
  const moofSamplesByTrack = new Map<number, number>();

  function parseBoxHeader(start: number, end: number): {
    readonly type: string;
    readonly dataStart: number;
    readonly boxEnd: number;
  } {
    insist(start + 8 <= end, "video_mp4_container_invalid", "Truncated MP4 box header");
    const size32 = readU32BE(bytes, start);
    const type = ascii4(bytes, start + 4);
    insist(VALID_MP4_BOX_TYPE_RE.test(type), "video_mp4_container_invalid", "Invalid MP4 box type");
    let dataStart = start + 8;
    let boxEnd: number;
    if (size32 === 1) {
      insist(start + 16 <= end, "video_mp4_container_invalid", "Truncated MP4 64-bit box size");
      const hi = readU32BE(bytes, start + 8);
      const lo = readU32BE(bytes, start + 12);
      const size64 = hi * 0x100000000 + lo;
      insist(Number.isSafeInteger(size64) && size64 >= 16, "video_mp4_container_invalid", "Invalid MP4 64-bit box size");
      dataStart = start + 16;
      boxEnd = start + size64;
    } else if (size32 === 0) {
      boxEnd = end;
    } else {
      insist(size32 >= 8, "video_mp4_container_invalid", "Invalid MP4 box size < 8");
      boxEnd = start + size32;
    }
    insist(boxEnd <= end, "video_mp4_container_invalid", `MP4 box ${type} extends past parent end`);
    return { type, dataStart, boxEnd };
  }

  function inspectStbl(start: number, end: number, track: ParsedTrackInfo, depth: number): void {
    insist(depth <= MAX_MP4_DEPTH, "video_mp4_container_invalid", "MP4 nesting too deep");
    let cursor = start;
    while (cursor < end) {
      boxCount++;
      insist(boxCount <= MAX_MP4_BOXES, "video_mp4_container_invalid", "MP4 box count limit exceeded");
      const { type, dataStart, boxEnd } = parseBoxHeader(cursor, end);

      if (type === "stsd") {
        insist(boxEnd - dataStart >= 8, "video_mp4_container_invalid", "Truncated stsd box");
        const entryCount = readU32BE(bytes, dataStart + 4);
        insist(entryCount >= 1 && entryCount <= 32, "video_mp4_container_invalid", "Invalid stsd entry count");
        let eCursor = dataStart + 8;
        for (let i = 0; i < entryCount; i++) {
          const entry = parseBoxHeader(eCursor, boxEnd);
          if (KNOWN_VIDEO_SAMPLE_ENTRIES.has(entry.type)) {
            insist(entry.boxEnd - entry.dataStart >= 78, "video_mp4_container_invalid", "Truncated video sample entry");
            const w = readU16BE(bytes, entry.dataStart + 24);
            const h = readU16BE(bytes, entry.dataStart + 26);
            assertBoundedDimensions(w, h, maxWidth, maxHeight, maxWidth * maxHeight, "video_dimensions_exceeded");
            if (track.stsdCount > 0) {
              insist(
                w === track.stsdWidth && h === track.stsdHeight,
                "video_mp4_container_invalid",
                "Conflicting video dimensions across stsd sample entries",
              );
            }
            track.stsdWidth = w;
            track.stsdHeight = h;
            track.stsdCount++;
          }
          eCursor = entry.boxEnd;
        }
      } else if (type === "stsz") {
        insist(boxEnd - dataStart >= 12, "video_mp4_container_invalid", "Truncated stsz box");
        const sampleSize = readU32BE(bytes, dataStart + 4);
        const sampleCount = readU32BE(bytes, dataStart + 8);
        track.sampleCount += sampleCount;
        if (sampleSize > 0) {
          track.totalSampleBytes += sampleSize * sampleCount;
        } else {
          insist(
            boxEnd - (dataStart + 12) >= sampleCount * 4,
            "video_mp4_container_invalid",
            "Truncated stsz sample size table",
          );
          let sum = 0;
          for (let i = 0; i < sampleCount; i++) {
            sum += readU32BE(bytes, dataStart + 12 + i * 4);
          }
          track.totalSampleBytes += sum;
        }
      } else if (type === "stco") {
        insist(boxEnd - dataStart >= 8, "video_mp4_container_invalid", "Truncated stco box");
        const entryCount = readU32BE(bytes, dataStart + 4);
        insist(boxEnd - (dataStart + 8) >= entryCount * 4, "video_mp4_container_invalid", "Truncated stco table");
        for (let i = 0; i < entryCount; i++) {
          track.chunkOffsets.push(readU32BE(bytes, dataStart + 8 + i * 4));
        }
      } else if (type === "co64") {
        insist(boxEnd - dataStart >= 8, "video_mp4_container_invalid", "Truncated co64 box");
        const entryCount = readU32BE(bytes, dataStart + 4);
        insist(boxEnd - (dataStart + 8) >= entryCount * 8, "video_mp4_container_invalid", "Truncated co64 table");
        for (let i = 0; i < entryCount; i++) {
          const hi = readU32BE(bytes, dataStart + 8 + i * 8);
          const lo = readU32BE(bytes, dataStart + 12 + i * 8);
          const off = hi * 0x100000000 + lo;
          insist(Number.isSafeInteger(off), "video_mp4_container_invalid", "Invalid co64 chunk offset");
          track.chunkOffsets.push(off);
        }
      }
      cursor = boxEnd;
    }
  }

  function inspectMinf(start: number, end: number, track: ParsedTrackInfo, depth: number): void {
    insist(depth <= MAX_MP4_DEPTH, "video_mp4_container_invalid", "MP4 nesting too deep");
    let cursor = start;
    while (cursor < end) {
      boxCount++;
      insist(boxCount <= MAX_MP4_BOXES, "video_mp4_container_invalid", "MP4 box count limit exceeded");
      const { type, dataStart, boxEnd } = parseBoxHeader(cursor, end);
      if (type === "stbl") {
        inspectStbl(dataStart, boxEnd, track, depth + 1);
      }
      cursor = boxEnd;
    }
  }

  function inspectMdia(start: number, end: number, track: ParsedTrackInfo, depth: number): void {
    insist(depth <= MAX_MP4_DEPTH, "video_mp4_container_invalid", "MP4 nesting too deep");
    let cursor = start;
    while (cursor < end) {
      boxCount++;
      insist(boxCount <= MAX_MP4_BOXES, "video_mp4_container_invalid", "MP4 box count limit exceeded");
      const { type, dataStart, boxEnd } = parseBoxHeader(cursor, end);
      if (type === "hdlr") {
        insist(boxEnd - dataStart >= 24, "video_mp4_container_invalid", "Truncated hdlr box");
        track.handlerType = ascii4(bytes, dataStart + 8);
      } else if (type === "minf") {
        inspectMinf(dataStart, boxEnd, track, depth + 1);
      }
      cursor = boxEnd;
    }
  }

  function inspectTrak(start: number, end: number, depth: number): void {
    insist(depth <= MAX_MP4_DEPTH, "video_mp4_container_invalid", "MP4 nesting too deep");
    const track: ParsedTrackInfo = {
      trackId: 0,
      tkhdWidth: 0,
      tkhdHeight: 0,
      handlerType: null,
      stsdWidth: 0,
      stsdHeight: 0,
      stsdCount: 0,
      sampleCount: 0,
      totalSampleBytes: 0,
      chunkOffsets: [],
    };
    let cursor = start;
    while (cursor < end) {
      boxCount++;
      insist(boxCount <= MAX_MP4_BOXES, "video_mp4_container_invalid", "MP4 box count limit exceeded");
      const { type, dataStart, boxEnd } = parseBoxHeader(cursor, end);
      if (type === "tkhd") {
        insist(boxEnd - dataStart >= 4, "video_mp4_container_invalid", "Truncated tkhd box");
        const version = bytes[dataStart]!;
        insist(version === 0 || version === 1, "video_mp4_container_invalid", "Unsupported tkhd version");
        const needed = version === 0 ? 84 : 96;
        insist(boxEnd - dataStart >= needed, "video_mp4_container_invalid", "Truncated tkhd payload");
        track.trackId = readU32BE(bytes, dataStart + (version === 0 ? 12 : 20));
        const dimOffset = dataStart + (version === 0 ? 76 : 88);
        const w = readU32BE(bytes, dimOffset) >>> 16;
        const h = readU32BE(bytes, dimOffset + 4) >>> 16;
        if (w > 0 || h > 0) {
          assertBoundedDimensions(w, h, maxWidth, maxHeight, maxWidth * maxHeight, "video_dimensions_exceeded");
        }
        track.tkhdWidth = w;
        track.tkhdHeight = h;
      } else if (type === "mdia") {
        inspectMdia(dataStart, boxEnd, track, depth + 1);
      }
      cursor = boxEnd;
    }
    tracks.push(track);
  }

  function inspectTraf(start: number, end: number, depth: number): void {
    insist(depth <= MAX_MP4_DEPTH, "video_mp4_container_invalid", "MP4 nesting too deep");
    let trackId = 0;
    let samples = 0;
    let cursor = start;
    while (cursor < end) {
      boxCount++;
      insist(boxCount <= MAX_MP4_BOXES, "video_mp4_container_invalid", "MP4 box count limit exceeded");
      const { type, dataStart, boxEnd } = parseBoxHeader(cursor, end);
      if (type === "tfhd") {
        insist(boxEnd - dataStart >= 8, "video_mp4_container_invalid", "Truncated tfhd box");
        trackId = readU32BE(bytes, dataStart + 4);
      } else if (type === "trun") {
        insist(boxEnd - dataStart >= 8, "video_mp4_container_invalid", "Truncated trun box");
        samples += readU32BE(bytes, dataStart + 4);
      }
      cursor = boxEnd;
    }
    if (trackId > 0 && samples > 0) {
      moofSamplesByTrack.set(trackId, (moofSamplesByTrack.get(trackId) ?? 0) + samples);
    }
  }

  function inspectTopLevel(): void {
    let cursor = 0;
    while (cursor < bytes.byteLength) {
      boxCount++;
      insist(boxCount <= MAX_MP4_BOXES, "video_mp4_container_invalid", "MP4 box count limit exceeded");
      const { type, dataStart, boxEnd } = parseBoxHeader(cursor, bytes.byteLength);
      if (boxCount === 1) {
        insist(type === "ftyp" && boxEnd - dataStart >= 8, "video_mp4_container_invalid", "MP4 must begin with valid ftyp box");
        sawFtyp = true;
        brand = ascii4(bytes, dataStart);
        insist(VALID_MP4_BOX_TYPE_RE.test(brand), "video_mp4_container_invalid", "Invalid MP4 major brand");
      } else if (type === "moov") {
        sawMoov = true;
        let mCursor = dataStart;
        while (mCursor < boxEnd) {
          boxCount++;
          insist(boxCount <= MAX_MP4_BOXES, "video_mp4_container_invalid", "MP4 box count limit exceeded");
          const child = parseBoxHeader(mCursor, boxEnd);
          if (child.type === "trak") {
            inspectTrak(child.dataStart, child.boxEnd, 2);
          } else if (child.type === "mvex") {
            sawMvex = true;
          }
          mCursor = child.boxEnd;
        }
      } else if (type === "moof") {
        let fCursor = dataStart;
        while (fCursor < boxEnd) {
          boxCount++;
          insist(boxCount <= MAX_MP4_BOXES, "video_mp4_container_invalid", "MP4 box count limit exceeded");
          const child = parseBoxHeader(fCursor, boxEnd);
          if (child.type === "traf") {
            inspectTraf(child.dataStart, child.boxEnd, 2);
          }
          fCursor = child.boxEnd;
        }
      } else if (type === "mdat") {
        if (boxEnd > dataStart) {
          mdatSpans.push({ start: dataStart, end: boxEnd });
        }
      }
      cursor = boxEnd;
    }
  }

  inspectTopLevel();
  const totalMdatBytes = mdatSpans.reduce((acc, s) => acc + (s.end - s.start), 0);
  insist(
    sawFtyp && sawMoov && totalMdatBytes > 0,
    "video_mp4_container_invalid",
    "MP4 missing required ftyp, moov, or non-empty mdat media payload",
  );

  let bestW = 0;
  let bestH = 0;
  let validVideoTracks = 0;

  for (const track of tracks) {
    if (track.handlerType !== "vide") continue;
    insist(track.stsdCount >= 1 && track.stsdWidth >= 1 && track.stsdHeight >= 1, "video_mp4_container_invalid", "Video track missing valid stsd visual sample entry");
    // Require tkhd dimensions (when present) to agree with stsd coded dimensions.
    if (track.tkhdWidth > 0 || track.tkhdHeight > 0) {
      insist(
        track.tkhdWidth === track.stsdWidth && track.tkhdHeight === track.stsdHeight,
        "video_mp4_container_invalid",
        `Video track tkhd dimensions (${track.tkhdWidth}x${track.tkhdHeight}) disagree with stsd (${track.stsdWidth}x${track.stsdHeight})`,
      );
    }

    const fragSamples = sawMvex ? (moofSamplesByTrack.get(track.trackId) ?? 0) : 0;
    const hasClassicSamples = track.sampleCount > 0 && track.totalSampleBytes > 0 && track.chunkOffsets.length > 0;
    insist(
      hasClassicSamples || fragSamples > 0,
      "video_mp4_container_invalid",
      "Video track contains zero video samples",
    );
    if (hasClassicSamples) {
      insist(
        track.totalSampleBytes <= totalMdatBytes,
        "video_mp4_container_invalid",
        "Video track sample bytes exceed mdat payload size",
      );
      // Verify every chunk offset points inside an mdat payload span.
      for (const off of track.chunkOffsets) {
        const insideMdat = mdatSpans.some((s) => off >= s.start && off < s.end);
        insist(insideMdat, "video_mp4_container_invalid", "Video chunk offset points outside mdat payload");
      }
    }

    validVideoTracks++;
    if (track.stsdWidth > bestW) bestW = track.stsdWidth;
    if (track.stsdHeight > bestH) bestH = track.stsdHeight;
  }

  insist(validVideoTracks >= 1 && bestW >= 1 && bestH >= 1, "video_mp4_container_invalid", "MP4 contains no valid video track");
  assertBoundedDimensions(bestW, bestH, maxWidth, maxHeight, maxWidth * maxHeight, "video_dimensions_exceeded");
  return { width: bestW, height: bestH, brand };
}
