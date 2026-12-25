// Pure-TypeScript bounded structural media validators (SPEC.md Section 6):
// Enforces real container structure, termination markers, and decoded pixel dimension
// limits for JPEG, PNG, WebP, and ISO BMFF MP4 without native dependencies.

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
const MAX_MP4_BOXES = 4096;
const MAX_MP4_DEPTH = 16;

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
  insist(bytes.byteLength >= 20, "invalid_jpeg_structure", "JPEG too short");
  insist(bytes[0] === 0xff && bytes[1] === 0xd8, "invalid_jpeg_structure", "JPEG missing SOI");

  let offset = 2;
  let segments = 0;
  let width: number | null = null;
  let height: number | null = null;
  let sawSos = false;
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

    if (isJpegSofMarker(marker)) {
      insist(segLen >= 8, "invalid_jpeg_structure", "Truncated JPEG SOF segment");
      const precision = bytes[offset + 2]!;
      insist(precision === 8 || precision === 12 || precision === 16, "invalid_jpeg_structure", "Invalid JPEG bit precision");
      const h = readU16BE(bytes, offset + 3);
      const w = readU16BE(bytes, offset + 5);
      const components = bytes[offset + 7]!;
      insist(components >= 1 && components <= 4 && segLen >= 8 + components * 3, "invalid_jpeg_structure", "Invalid JPEG components");
      width = w;
      height = h;
    }

    offset += segLen;

    if (marker === 0xda) {
      sawSos = true;
      // Scan entropy-coded data until non-stuffed marker (skipping FF 00 and RST0..RST7).
      while (offset < bytes.byteLength) {
        if (bytes[offset] !== 0xff) {
          offset++;
          continue;
        }
        let nextPos = offset + 1;
        while (nextPos < bytes.byteLength && bytes[nextPos] === 0xff) {
          nextPos++;
        }
        insist(nextPos < bytes.byteLength, "invalid_jpeg_structure", "Truncated JPEG entropy stream");
        const m = bytes[nextPos]!;
        if (m === 0x00 || (m >= 0xd0 && m <= 0xd7)) {
          offset = nextPos + 1;
          continue;
        }
        if (m === 0xd9) {
          sawEoi = true;
          offset = nextPos + 1;
          break;
        }
        // Another marker starts here (e.g. progressive JPEG subsequent scan).
        offset = nextPos - 1;
        break;
      }
      if (sawEoi) break;
    }
  }

  insist(width !== null && height !== null && sawSos && sawEoi, "invalid_jpeg_structure", "Incomplete JPEG missing SOF/SOS/EOI");
  assertBoundedDimensions(width, height, maxWidth, maxHeight, maxPixels, "image_dimensions_exceeded");
  return { mediaType: "image/jpeg", width, height };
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
  let sawIdat = false;
  let sawIend = false;

  while (offset < bytes.byteLength) {
    chunks++;
    insist(chunks <= MAX_PNG_CHUNKS, "invalid_png_structure", "PNG chunk limit exceeded");
    insist(offset + 12 <= bytes.byteLength, "invalid_png_structure", "Truncated PNG chunk header");
    const len = readU32BE(bytes, offset);
    insist(len <= 0x7fffffff && offset + 12 + len <= bytes.byteLength, "invalid_png_structure", "Invalid PNG chunk length");
    const type = ascii4(bytes, offset + 4);
    const dataStart = offset + 8;

    if (chunks === 1) {
      insist(type === "IHDR" && len === 13, "invalid_png_structure", "First PNG chunk must be 13-byte IHDR");
      width = readU32BE(bytes, dataStart);
      height = readU32BE(bytes, dataStart + 4);
      const bitDepth = bytes[dataStart + 8]!;
      const colorType = bytes[dataStart + 9]!;
      const compression = bytes[dataStart + 10]!;
      const filter = bytes[dataStart + 11]!;
      const interlace = bytes[dataStart + 12]!;
      insist(
        [1, 2, 4, 8, 16].includes(bitDepth) &&
          [0, 2, 3, 4, 6].includes(colorType) &&
          compression === 0 &&
          filter === 0 &&
          (interlace === 0 || interlace === 1),
        "invalid_png_structure",
        "Invalid PNG IHDR parameters",
      );
    } else if (type === "IDAT") {
      sawIdat = true;
    } else if (type === "IEND") {
      insist(len === 0, "invalid_png_structure", "PNG IEND chunk must have length 0");
      sawIend = true;
      offset += 12 + len;
      break;
    }
    offset += 12 + len;
  }

  insist(width !== null && height !== null && sawIdat && sawIend, "invalid_png_structure", "Incomplete PNG missing IHDR/IDAT/IEND");
  assertBoundedDimensions(width, height, maxWidth, maxHeight, maxPixels, "image_dimensions_exceeded");
  return { mediaType: "image/png", width, height };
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
  insist(riffSize >= 12 && riffSize + 8 <= bytes.byteLength, "invalid_webp_structure", "Truncated WebP RIFF payload");

  const chunkType = ascii4(bytes, 12);
  const chunkSize = readU32LE(bytes, 16);
  insist(20 + chunkSize <= riffSize + 8, "invalid_webp_structure", "Truncated WebP primary chunk");

  let width: number;
  let height: number;
  if (chunkType === "VP8 ") {
    insist(chunkSize >= 10, "invalid_webp_structure", "Truncated VP8 bitstream");
    insist(
      (bytes[20]! & 0x01) === 0 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a,
      "invalid_webp_structure",
      "Invalid VP8 keyframe start code",
    );
    width = (bytes[26]! | ((bytes[27]! & 0x3f) << 8)) >>> 0;
    height = (bytes[28]! | ((bytes[29]! & 0x3f) << 8)) >>> 0;
  } else if (chunkType === "VP8L") {
    insist(chunkSize >= 5 && bytes[20] === 0x2f, "invalid_webp_structure", "Invalid VP8L signature");
    const bits = readU32LE(bytes, 21);
    width = (bits & 0x3fff) + 1;
    height = ((bits >>> 14) & 0x3fff) + 1;
  } else if (chunkType === "VP8X") {
    insist(chunkSize >= 10, "invalid_webp_structure", "Truncated VP8X chunk");
    width = readU24LE(bytes, 24) + 1;
    height = readU24LE(bytes, 27) + 1;
  } else {
    throw new AggregateError("invalid_webp_structure", `Unsupported WebP chunk ${chunkType}`);
  }

  assertBoundedDimensions(width, height, maxWidth, maxHeight, maxPixels, "image_dimensions_exceeded");
  return { mediaType: "image/webp", width, height };
}

/**
 * Detects real image type from bytes, validates complete container structure,
 * checks declared allowlist, and enforces bounded decoded pixel dimensions.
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

/**
 * Bounded structural ISO BMFF MP4 validator:
 * - Walks top-level boxes strictly within buffer bounds (rejects truncated/corrupt boxes);
 * - Requires leading ftyp box, complete moov box, and media data (mdat or moof);
 * - Inspects moov -> trak -> tkhd track headers and enforces bounded decoded video dimensions.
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

  insist(bytes.byteLength >= 32, "video_mp4_container_invalid", "MP4 too short");
  let boxCount = 0;
  let sawFtyp = false;
  let brand = "";
  let sawMoov = false;
  let sawMdatOrMoof = false;
  let maxTrackWidth = 0;
  let maxTrackHeight = 0;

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

  function inspectContainer(start: number, end: number, depth: number, inMoov: boolean, inTrak: boolean): void {
    insist(depth <= MAX_MP4_DEPTH, "video_mp4_container_invalid", "MP4 nesting too deep");
    let cursor = start;
    while (cursor < end) {
      boxCount++;
      insist(boxCount <= MAX_MP4_BOXES, "video_mp4_container_invalid", "MP4 box count limit exceeded");
      const { type, dataStart, boxEnd } = parseBoxHeader(cursor, end);

      if (depth === 0) {
        if (boxCount === 1) {
          insist(type === "ftyp" && boxEnd - dataStart >= 8, "video_mp4_container_invalid", "MP4 must begin with valid ftyp box");
          sawFtyp = true;
          brand = ascii4(bytes, dataStart);
          insist(VALID_MP4_BOX_TYPE_RE.test(brand), "video_mp4_container_invalid", "Invalid MP4 major brand");
        } else if (type === "moov") {
          sawMoov = true;
          inspectContainer(dataStart, boxEnd, depth + 1, true, false);
        } else if (type === "mdat" || type === "moof") {
          sawMdatOrMoof = true;
        }
      } else if (inMoov && type === "trak") {
        inspectContainer(dataStart, boxEnd, depth + 1, true, true);
      } else if (inTrak && type === "tkhd") {
        insist(boxEnd - dataStart >= 4, "video_mp4_container_invalid", "Truncated tkhd box");
        const version = bytes[dataStart]!;
        insist(version === 0 || version === 1, "video_mp4_container_invalid", "Unsupported tkhd version");
        const needed = version === 0 ? 84 : 96;
        insist(boxEnd - dataStart >= needed, "video_mp4_container_invalid", "Truncated tkhd payload");
        const dimOffset = dataStart + (version === 0 ? 76 : 88);
        const w = readU32BE(bytes, dimOffset) >>> 16;
        const h = readU32BE(bytes, dimOffset + 4) >>> 16;
        if (w > 0 || h > 0) {
          assertBoundedDimensions(
            w,
            h,
            maxWidth,
            maxHeight,
            maxWidth * maxHeight,
            "video_dimensions_exceeded",
          );
          if (w > maxTrackWidth) maxTrackWidth = w;
          if (h > maxTrackHeight) maxTrackHeight = h;
        }
      }
      cursor = boxEnd;
    }
  }

  inspectContainer(0, bytes.byteLength, 0, false, false);
  insist(
    sawFtyp && sawMoov && sawMdatOrMoof && maxTrackWidth >= 1 && maxTrackHeight >= 1,
    "video_mp4_container_invalid",
    "MP4 missing required ftyp, moov video track dimensions, or mdat/moof",
  );
  return { width: maxTrackWidth, height: maxTrackHeight, brand };
}
