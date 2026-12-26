// Pure-TypeScript bounded structural media validators (SPEC.md Section 6, lines 832 & 837):
// Enforces real container structure, checksums, JPEG entropy and AVC sample framing,
// consistent dimensions across headers, exact MP4 sample-span bounds inside mdat,
// and strict pixel limits without native bindings.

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
const MAX_JPEG_BLOCKS = 2_097_152;
const MAX_PNG_CHUNKS = 2048;
// Exact byte size of a 4096x4096 8-bit RGBA PNG scanline buffer (including 1 filter byte/row).
const MAX_PNG_INFLATED_BYTES = DEFAULT_MAX_IMAGE_HEIGHT * (1 + DEFAULT_MAX_IMAGE_WIDTH * 4);
const MAX_WEBP_CHUNKS = 256;
const MAX_MP4_BOXES = 4096;
const MAX_MP4_DEPTH = 16;
const MAX_MP4_TABLE_ENTRIES = 2_000_000;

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

function readI32BE(b: Uint8Array, off: number): number {
  return (b[off]! << 24) | (b[off + 1]! << 16) | (b[off + 2]! << 8) | b[off + 3]!;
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

interface JpegHuffmanTable {
  readonly maxCode: Int32Array;
  readonly valOffset: Int32Array;
  readonly symbols: Uint8Array;
}

function buildJpegHuffmanTable(counts: Uint8Array, symbols: Uint8Array): JpegHuffmanTable {
  const maxCode = new Int32Array(17);
  const valOffset = new Int32Array(17);
  let code = 0;
  let symIdx = 0;
  for (let len = 1; len <= 16; len++) {
    const cnt = counts[len - 1]!;
    if (cnt === 0) {
      maxCode[len] = -1;
      valOffset[len] = 0;
    } else {
      valOffset[len] = symIdx - code;
      insist(code + cnt - 1 < (1 << len), "invalid_jpeg_structure", "Invalid JPEG Huffman code space");
      symIdx += cnt;
      code += cnt;
      maxCode[len] = code - 1;
    }
    code <<= 1;
  }
  return { maxCode, valOffset, symbols };
}

class JpegEntropyBitReader {
  private readonly bytes: Uint8Array;
  pos: number;
  private bitBuf = 0;
  private bitCount = 0;
  bytesRead = 0;

  constructor(bytes: Uint8Array, startOffset: number) {
    this.bytes = bytes;
    this.pos = startOffset;
  }

  private readEntropyByte(): number {
    insist(this.pos < this.bytes.byteLength, "invalid_jpeg_structure", "Truncated JPEG entropy stream");
    const b = this.bytes[this.pos++]!;
    if (b !== 0xff) {
      this.bytesRead++;
      return b;
    }
    insist(this.pos < this.bytes.byteLength, "invalid_jpeg_structure", "Truncated JPEG marker in entropy stream");
    const next = this.bytes[this.pos++]!;
    insist(next === 0x00, "invalid_jpeg_structure", "Unexpected JPEG marker before scan MCU completion");
    this.bytesRead++;
    return 0xff;
  }

  private readBit(): number {
    if (this.bitCount === 0) {
      this.bitBuf = this.readEntropyByte();
      this.bitCount = 8;
    }
    this.bitCount--;
    return (this.bitBuf >>> this.bitCount) & 1;
  }

  decodeSymbol(table: JpegHuffmanTable): number {
    let code = 0;
    for (let len = 1; len <= 16; len++) {
      code = (code << 1) | this.readBit();
      const max = table.maxCode[len]!;
      if (max >= 0 && code <= max) {
        const idx = code + table.valOffset[len]!;
        insist(idx >= 0 && idx < table.symbols.length, "invalid_jpeg_structure", "Invalid JPEG Huffman symbol index");
        return table.symbols[idx]!;
      }
    }
    throw new AggregateError("invalid_jpeg_structure", "Undecodable JPEG Huffman code");
  }

  readBits(count: number): number {
    let n = 0;
    for (let i = 0; i < count; i++) n = (n << 1) | this.readBit();
    return n;
  }

  skipBits(count: number): void {
    let remaining = count;
    while (remaining > 0) {
      if (this.bitCount === 0) {
        this.bitBuf = this.readEntropyByte();
        this.bitCount = 8;
      }
      const take = remaining < this.bitCount ? remaining : this.bitCount;
      this.bitCount -= take;
      remaining -= take;
    }
  }

  consumeRestartMarker(expectedRstIndex: number): void {
    // Discard byte-padding bits (must be 1-padded per ITU-T T.81 F.1.2.3).
    this.bitBuf = 0;
    this.bitCount = 0;
    while (this.pos < this.bytes.byteLength && this.bytes[this.pos] === 0xff) {
      this.pos++;
    }
    insist(this.pos < this.bytes.byteLength, "invalid_jpeg_structure", "Truncated JPEG restart marker");
    const marker = this.bytes[this.pos++]!;
    insist(
      marker === 0xd0 + (expectedRstIndex & 7),
      "invalid_jpeg_structure",
      `Expected JPEG restart marker RST${expectedRstIndex & 7}`,
    );
  }

  finishScanToNextMarker(): number {
    // Discard remaining pad bits in final entropy byte, then advance to the next marker prefix 0xFF.
    this.bitBuf = 0;
    this.bitCount = 0;
    // Skip any trailing stuffed bytes? No — after the final MCU completes, the very next byte must be
    // a JPEG marker (0xFF <non-zero>) or trailing 0xFF fill bytes before a marker.
    insist(this.pos < this.bytes.byteLength, "invalid_jpeg_structure", "Truncated JPEG after entropy scan");
    insist(this.bytes[this.pos] === 0xff, "invalid_jpeg_structure", "Unexpected trailing non-marker bytes after JPEG scan");
    return this.pos;
  }
}

interface JpegSofComponent {
  readonly id: number;
  readonly h: number;
  readonly v: number;
  readonly tq: number;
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
  let sofMarker = 0;
  let sofPrecision = 0;
  let sofCount = 0;
  let restartInterval = 0;
  const sofComponents = new Map<number, JpegSofComponent>();
  const dqtTables = new Set<number>();
  const dcTables = new Map<number, JpegHuffmanTable>();
  const acTables = new Map<number, JpegHuffmanTable>();
  const scannedComponents = new Set<number>();
  const spectralLevels = new Map<number, Int8Array>();
  const nonzero = new Map<number, Uint8Array>();
  let scannedBlocks = 0;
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
    const segEnd = offset + segLen;

    if (marker === 0xdb) {
      // DQT: one or more quantization tables (8-bit or 16-bit precision).
      let pos = offset + 2;
      insist(pos < segEnd, "invalid_jpeg_structure", "Empty JPEG DQT segment");
      while (pos < segEnd) {
        const pqTq = bytes[pos++]!;
        const pq = pqTq >>> 4;
        const tq = pqTq & 0x0f;
        insist((pq === 0 || pq === 1) && tq <= 3, "invalid_jpeg_structure", "Invalid JPEG DQT header");
        const tableBytes = pq === 0 ? 64 : 128;
        insist(pos + tableBytes <= segEnd, "invalid_jpeg_structure", "Truncated JPEG DQT table");
        dqtTables.add(tq);
        pos += tableBytes;
      }
    } else if (marker === 0xdd) {
      // DRI (Define Restart Interval)
      insist(segLen === 4, "invalid_jpeg_structure", "Invalid JPEG DRI segment");
      restartInterval = readU16BE(bytes, offset + 2);
    } else if (marker === 0xc4) {
      // DHT: one or more canonical Huffman tables (DC class 0 or AC class 1).
      let pos = offset + 2;
      insist(pos < segEnd, "invalid_jpeg_structure", "Empty JPEG DHT segment");
      while (pos < segEnd) {
        insist(pos + 17 <= segEnd, "invalid_jpeg_structure", "Truncated JPEG DHT header");
        const tcTh = bytes[pos++]!;
        const tc = tcTh >>> 4;
        const th = tcTh & 0x0f;
        insist((tc === 0 || tc === 1) && th <= 3, "invalid_jpeg_structure", "Invalid JPEG DHT table selector");
        const counts = bytes.subarray(pos, pos + 16);
        pos += 16;
        let symTotal = 0;
        for (let i = 0; i < 16; i++) symTotal += counts[i]!;
        insist(symTotal >= 1 && symTotal <= 256 && pos + symTotal <= segEnd, "invalid_jpeg_structure", "Invalid JPEG DHT symbol table");
        const syms = bytes.subarray(pos, pos + symTotal);
        pos += symTotal;
        const built = buildJpegHuffmanTable(counts, syms);
        if (tc === 0) dcTables.set(th, built);
        else acTables.set(th, built);
      }
    } else if (isJpegSofMarker(marker)) {
      insist(segLen >= 8, "invalid_jpeg_structure", "Truncated JPEG SOF segment");
      const precision = bytes[offset + 2]!;
      insist(precision === 8 || precision === 12 || precision === 16, "invalid_jpeg_structure", "Invalid JPEG bit precision");
      const h = readU16BE(bytes, offset + 3);
      const w = readU16BE(bytes, offset + 5);
      const compCount = bytes[offset + 7]!;
      insist(compCount >= 1 && compCount <= 4 && segLen === 8 + compCount * 3, "invalid_jpeg_structure", "Invalid JPEG SOF component table");
      assertBoundedDimensions(w, h, maxWidth, maxHeight, maxPixels, "image_dimensions_exceeded");
      insist(sofCount === 0, "invalid_jpeg_structure", "Conflicting or duplicate JPEG SOF frame headers");
      sofCount++;
      sofMarker = marker;
      sofPrecision = precision;
      width = w;
      height = h;
      for (let i = 0; i < compCount; i++) {
        const base = offset + 8 + i * 3;
        const id = bytes[base]!;
        const hv = bytes[base + 1]!;
        const hs = hv >>> 4;
        const vs = hv & 0x0f;
        const tq = bytes[base + 2]!;
        insist(
          hs >= 1 && hs <= 4 && vs >= 1 && vs <= 4 && tq <= 3 && !sofComponents.has(id),
          "invalid_jpeg_structure",
          "Invalid JPEG SOF component descriptor",
        );
        sofComponents.set(id, { id, h: hs, v: vs, tq });
      }
      insist(marker === 0xc0 || marker === 0xc1 || marker === 0xc2, "invalid_jpeg_structure", "Unsupported JPEG coding process");
    } else if (marker === 0xda) {
      // SOS (Start of Scan): verify component selectors, quantization & Huffman tables, then decode entropy!
      insist(width !== null && height !== null, "invalid_jpeg_structure", "JPEG SOS appeared before SOF");
      const scanCompCount = bytes[offset + 2]!;
      insist(
        scanCompCount >= 1 && scanCompCount <= sofComponents.size && segLen === 6 + scanCompCount * 2,
        "invalid_jpeg_structure",
        "Invalid JPEG SOS header",
      );
      const scanComps: { readonly comp: JpegSofComponent; readonly td: number; readonly ta: number }[] = [];
      const seenInScan = new Set<number>();
      for (let i = 0; i < scanCompCount; i++) {
        const cs = bytes[offset + 3 + i * 2]!;
        const tdTa = bytes[offset + 4 + i * 2]!;
        const td = tdTa >>> 4;
        const ta = tdTa & 0x0f;
        const comp = sofComponents.get(cs);
        insist(comp !== undefined && !seenInScan.has(cs), "invalid_jpeg_structure", "Unknown or duplicate JPEG SOS component");
        insist(dqtTables.has(comp.tq), "invalid_jpeg_structure", "JPEG SOS component references missing DQT table");
        seenInScan.add(cs);
        scannedComponents.add(cs);
        scanComps.push({ comp, td, ta });
      }
      const ss = bytes[offset + 3 + scanCompCount * 2]!;
      const se = bytes[offset + 4 + scanCompCount * 2]!;
      const ahAl = bytes[offset + 5 + scanCompCount * 2]!;
      insist(ss <= se && se <= 63, "invalid_jpeg_structure", "Invalid JPEG SOS spectral selection");
      sawSos = true;

      const scanStart = segEnd;
      if (sofMarker === 0xc0 || sofMarker === 0xc1) {
        // Sequential Huffman DCT (baseline SOF0 / extended SOF1): full Huffman MCU decode!
        insist(ss === 0 && se === 63 && ahAl === 0, "invalid_jpeg_structure", "Invalid sequential JPEG spectral bounds");
        const maxDcCat = sofMarker === 0xc0 && sofPrecision === 8 ? 11 : 15;
        const maxAcCat = sofMarker === 0xc0 && sofPrecision === 8 ? 10 : 14;
        const dcList: JpegHuffmanTable[] = [];
        const acList: JpegHuffmanTable[] = [];
        for (const sc of scanComps) {
          const dcT = dcTables.get(sc.td);
          const acT = acTables.get(sc.ta);
          insist(dcT !== undefined && acT !== undefined, "invalid_jpeg_structure", "JPEG SOS references missing DC or AC Huffman table");
          dcList.push(dcT);
          acList.push(acT);
        }
        let maxH = 1;
        let maxV = 1;
        for (const c of sofComponents.values()) {
          if (c.h > maxH) maxH = c.h;
          if (c.v > maxV) maxV = c.v;
        }
        let mcuCols: number;
        let mcuRows: number;
        let blocksPerComp: number[];
        if (scanComps.length === 1) {
          const sc = scanComps[0]!.comp;
          const compW = Math.ceil((width * sc.h) / maxH);
          const compH = Math.ceil((height * sc.v) / maxV);
          mcuCols = Math.ceil(compW / 8);
          mcuRows = Math.ceil(compH / 8);
          blocksPerComp = [1];
        } else {
          mcuCols = Math.ceil(width / (8 * maxH));
          mcuRows = Math.ceil(height / (8 * maxV));
          blocksPerComp = scanComps.map((sc) => sc.comp.h * sc.comp.v);
        }
        const totalMcus = mcuCols * mcuRows;
        const blocksPerMcu = blocksPerComp.reduce((a, b) => a + b, 0);
        insist(totalMcus * blocksPerMcu <= MAX_JPEG_BLOCKS, "image_dimensions_exceeded", "JPEG block count exceeds safe cap");

        const reader = new JpegEntropyBitReader(bytes, scanStart);
        let rstCounter = 0;
        for (let mcu = 0; mcu < totalMcus; mcu++) {
          if (restartInterval > 0 && mcu > 0 && mcu % restartInterval === 0) {
            reader.consumeRestartMarker(rstCounter++);
          }
          for (let ci = 0; ci < scanComps.length; ci++) {
            const dcT = dcList[ci]!;
            const acT = acList[ci]!;
            const blkCnt = blocksPerComp[ci]!;
            for (let b = 0; b < blkCnt; b++) {
              const dcCat = reader.decodeSymbol(dcT);
              insist(dcCat <= maxDcCat, "invalid_jpeg_structure", "Invalid JPEG DC Huffman category");
              if (dcCat > 0) reader.skipBits(dcCat);
              let k = 1;
              while (k < 64) {
                const acSym = reader.decodeSymbol(acT);
                if (acSym === 0x00) break; // EOB
                const run = acSym >>> 4;
                const size = acSym & 0x0f;
                if (size === 0) {
                  insist(run === 0x0f, "invalid_jpeg_structure", "Invalid JPEG AC zero-run symbol");
                  k += 16;
                  insist(k <= 64, "invalid_jpeg_structure", "JPEG AC ZRL overflows 8x8 block");
                } else {
                  insist(size <= maxAcCat, "invalid_jpeg_structure", "Invalid JPEG AC category");
                  k += run + 1;
                  insist(k <= 64, "invalid_jpeg_structure", "JPEG AC coefficients overflow 8x8 block");
                  reader.skipBits(size);
                }
              }
            }
          }
        }
        insist(reader.bytesRead > 0, "invalid_jpeg_structure", "JPEG scan contains no entropy data");
        entropyBytes += reader.bytesRead;
        offset = reader.finishScanToNextMarker();
        continue;
      }

      // Progressive Huffman scans need only the nonzero mask for each block
      // to count refinement bits. No pixel or full coefficient buffer is needed.
      const ah = ahAl >>> 4;
      const al = ahAl & 15;
      insist((ss === 0 ? se === 0 : scanCompCount === 1) && al <= 13 && (ah === 0 || ah === al + 1),
        "invalid_jpeg_structure", "Invalid progressive scan parameters");
      const components = [...sofComponents.values()];
      const maxH = Math.max(...components.map((c) => c.h));
      const maxV = Math.max(...components.map((c) => c.v));
      const single = scanComps[0]!.comp;
      const cols = Math.ceil(width * (scanCompCount === 1 ? single.h : 1) / (8 * maxH));
      const rows = Math.ceil(height * (scanCompCount === 1 ? single.v : 1) / (8 * maxV));
      const mcus = rows * cols;
      for (const { comp } of scanComps) {
        scannedBlocks += mcus * (scanCompCount === 1 ? 1 : comp.h * comp.v);
        insist(scannedBlocks <= MAX_JPEG_BLOCKS * 8, "image_dimensions_exceeded", "Progressive scan budget exceeded");
        const levels = spectralLevels.get(comp.id) ?? new Int8Array(64).fill(-1);
        insist(ss === 0 || levels[0]! >= 0, "invalid_jpeg_structure", "AC scan before DC");
        for (let k = ss; k <= se; k++) {
          insist(levels[k] === (ah === 0 ? -1 : ah), "invalid_jpeg_structure", "Out-of-order JPEG refinement");
          levels[k] = al;
        }
        spectralLevels.set(comp.id, levels);
      }
      const reader = new JpegEntropyBitReader(bytes, scanStart);
      let eob = 0;
      let restart = 0;
      const mask = nonzero.get(single.id) ?? new Uint8Array(ss === 0 ? 0 : mcus * 8);
      if (ss > 0) nonzero.set(single.id, mask);
      for (let mcu = 0; mcu < mcus; mcu++) {
        if (restartInterval > 0 && mcu > 0 && mcu % restartInterval === 0) {
          insist(eob === 0, "invalid_jpeg_structure", "JPEG run crosses restart");
          reader.consumeRestartMarker(restart++);
        }
        if (ss === 0) {
          for (const { comp, td } of scanComps) {
            const count = scanCompCount === 1 ? 1 : comp.h * comp.v;
            if (ah > 0) {
              reader.skipBits(count);
              continue;
            }
            const table = dcTables.get(td);
            insist(table !== undefined, "invalid_jpeg_structure", "Missing progressive DC table");
            for (let i = 0; i < count; i++) {
              const size = reader.decodeSymbol(table);
              insist(size <= 15, "invalid_jpeg_structure", "Invalid progressive DC category");
              reader.skipBits(size);
            }
          }
          continue;
        }
        const table = acTables.get(scanComps[0]!.ta);
        insist(table !== undefined, "invalid_jpeg_structure", "Missing progressive AC table");
        let k = ss;
        while (k <= se && eob === 0) {
          const symbol = reader.decodeSymbol(table);
          let run = symbol >>> 4;
          const size = symbol & 15;
          if (size === 0 && run < 15) {
            eob = (1 << run) + reader.readBits(run);
            break;
          }
          insist(size <= (ah ? 1 : 14), "invalid_jpeg_structure", "Invalid progressive AC category");
          reader.skipBits(size);
          // Skip existing coefficients with one correction bit each, counting
          // only zeros toward the run. ZRL consumes exactly sixteen zeros.
          for (;;) {
            insist(k <= se, "invalid_jpeg_structure", "Progressive AC run exceeds band");
            const index = mcu * 8 + (k >> 3);
            const bit = 1 << (k++ & 7);
            if (mask[index]! & bit) reader.skipBits(1);
            else if (run-- === 0) {
              if (size > 0) mask[index] = mask[index]! | bit;
              break;
            }
          }
        }
        if (eob > 0) {
          if (ah > 0) {
            for (; k <= se; k++) {
              if (mask[mcu * 8 + (k >> 3)]! & (1 << (k & 7))) reader.skipBits(1);
            }
          }
          eob--;
        }
      }
      insist(eob === 0, "invalid_jpeg_structure", "JPEG run exceeds scan");
      entropyBytes += reader.bytesRead;
      offset = reader.finishScanToNextMarker();
      continue;
    }

    offset = segEnd;
  }

  insist(
    width !== null &&
      height !== null &&
      dqtTables.size > 0 &&
      dcTables.size > 0 &&
      sawSos &&
      scannedComponents.size === sofComponents.size &&
      entropyBytes > 0 &&
      sawEoi,
    "invalid_jpeg_structure",
    "Incomplete JPEG missing DQT/DHT/SOF/SOS/entropy/EOI",
  );
  if (sofMarker === 0xc2) {
    for (const compId of sofComponents.keys()) {
      insist(
        spectralLevels.get(compId)?.every((level) => level >= 0) === true,
        "invalid_jpeg_structure",
        "Progressive JPEG missing full spectral AC scans",
      );
    }
  }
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
  const tag = readU32LE(bytes, dataStart) & 0xffffff;
  const partition = tag >>> 5;
  insist((tag & 0x10) !== 0 && (tag & 0x0e) <= 6 && partition >= 2 && 10 + partition < chunkSize,
    "invalid_webp_structure", "Invalid VP8 frame or incomplete first partition");
  const width = (bytes[dataStart + 6]! | ((bytes[dataStart + 7]! & 0x3f) << 8)) >>> 0;
  const height = (bytes[dataStart + 8]! | ((bytes[dataStart + 9]! & 0x3f) << 8)) >>> 0;
  return { width, height };
}

function parseVp8lDimensions(bytes: Uint8Array, dataStart: number, chunkSize: number): { width: number; height: number } {
  insist(chunkSize > 5 && bytes[dataStart] === 0x2f, "invalid_webp_structure", "Invalid or empty VP8L bitstream");
  const bits = readU32LE(bytes, dataStart + 1);
  insist((bits >>> 29) === 0, "invalid_webp_structure", "Invalid VP8L version");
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
 * PNG checksums, JPEG entropy, WebP framing, allowlist and bounded dimensions.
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
const VIDEO_CODEC_CONFIG_BOX: Record<string, { readonly boxType: string; readonly minBytes: number; readonly requiredVersion?: number }> = {
  avc1: { boxType: "avcC", minBytes: 7, requiredVersion: 1 },
  avc3: { boxType: "avcC", minBytes: 7, requiredVersion: 1 },
  hvc1: { boxType: "hvcC", minBytes: 23, requiredVersion: 1 },
  hev1: { boxType: "hvcC", minBytes: 23, requiredVersion: 1 },
  vp09: { boxType: "vpcC", minBytes: 12 },
  av01: { boxType: "av1C", minBytes: 4 },
  mp4v: { boxType: "esds", minBytes: 12 },
};

// Validate the AVC decoder record and the framing of each referenced sample.
// This is a bounded bitstream probe, not a pixel decoder.
function avcLengthSize(bytes: Uint8Array, start: number, end: number): number {
  const lengthSize = (bytes[start + 4]! & 3) + 1;
  insist(lengthSize !== 3 && (bytes[start + 4]! & 0xfc) === 0xfc &&
    (bytes[start + 5]! & 0xe0) === 0xe0, "video_mp4_container_invalid", "Invalid AVC configuration flags");
  let p = start + 6;
  const readSets = (count: number, type: number) => {
    insist(count > 0, "video_mp4_container_invalid", "Missing AVC parameter sets");
    for (let i = 0; i < count; i++) {
      insist(p + 2 <= end, "video_mp4_container_invalid", "Truncated AVC parameter set length");
      const size = readU16BE(bytes, p);
      p += 2;
      insist(size >= (type === 7 ? 5 : 2) && p + size <= end && (bytes[p]! & 0x9f) === type,
        "video_mp4_container_invalid", "Invalid AVC parameter set");
      // SPS has profile, constraint and level bytes before seq_parameter_set_id.
      const idByte = bytes[p + (type === 7 ? 4 : 1)]!;
      insist(type !== 7 || idByte >= 4, "video_mp4_container_invalid", "Invalid AVC sequence parameter set ID");
      p += size;
    }
  };
  readSets(bytes[start + 5]! & 31, 7);
  insist(p < end, "video_mp4_container_invalid", "Missing AVC picture parameter set count");
  readSets(bytes[p++]!, 8);
  return lengthSize;
}

interface StscEntry {
  readonly firstChunk: number;
  readonly samplesPerChunk: number;
  readonly sampleDescIdx: number;
}

interface ParsedTrackInfo {
  trackId: number;
  tkhdWidth: number;
  tkhdHeight: number;
  handlerType: string | null;
  stsdWidth: number;
  stsdHeight: number;
  stsdCount: number;
  nalLengthSizes: Map<number, number>;
  defaultSampleSize: number;
  sampleCount: number;
  sampleSizes: Uint32Array | null;
  totalSampleBytes: number;
  stscEntries: StscEntry[];
  chunkOffsets: number[];
}

interface FragmentSampleRun {
  readonly description: number;
  readonly sizes: Uint32Array;
  readonly trackId: number;
  readonly sampleCount: number;
  readonly startOffset: number;
  readonly byteLength: number;
}

/**
 * Bounded structural ISO BMFF MP4 validator (PR2-R3 #10):
 * - Walks top-level and track metadata boxes strictly within buffer bounds with bounded table counts;
 * - Requires leading ftyp, complete moov, and non-empty mdat media payload;
 * - Requires at least one real video track (mdia -> hdlr='vide' -> minf -> stbl) carrying a valid
 *   visual sample entry (stsd) WITH its required codec configuration box (avcC/hvcC/vpcC/av1C/esds)
 *   and consistent tkhd/stsd dimensions;
 * - Proves every referenced classic chunk span (stsc + stsz + stco/co64) AND every fragmented
 *   sample run span (mvex/trex + moof/traf/tfhd/trun) has non-zero length and lies completely
 *   within a single mdat payload using binary-searched sorted mdat spans.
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
  let tableEntries = 0;
  let sawFtyp = false;
  let brand = "";
  let sawMoov = false;
  let sawMvex = false;
  const mdatSpans: { readonly start: number; readonly end: number }[] = [];
  const tracks: ParsedTrackInfo[] = [];
  const trexDescription = new Map<number, number>();
  const trexDefaultSampleSize = new Map<number, number>();
  const fragmentRuns: FragmentSampleRun[] = [];

  function chargeTableEntries(n: number): void {
    tableEntries += n;
    insist(tableEntries <= MAX_MP4_TABLE_ENTRIES, "video_mp4_container_invalid", "MP4 sample/offset table limit exceeded");
  }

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

  function verifyCodecConfigChild(entryType: string, start: number, end: number): number {
    let lengthSize = 0;
    const spec = VIDEO_CODEC_CONFIG_BOX[entryType];
    insist(spec !== undefined, "video_mp4_container_invalid", `Unsupported video sample entry ${entryType}`);
    let cursor = start;
    let found = false;
    while (cursor < end) {
      boxCount++;
      insist(boxCount <= MAX_MP4_BOXES, "video_mp4_container_invalid", "MP4 box count limit exceeded");
      const child = parseBoxHeader(cursor, end);
      if (child.type === spec.boxType) {
        insist(!found, "video_mp4_container_invalid", "Duplicate codec configuration");
        insist(
          child.boxEnd - child.dataStart >= spec.minBytes,
          "video_mp4_container_invalid",
          `Truncated ${spec.boxType} codec configuration box`,
        );
        if (spec.requiredVersion !== undefined) {
          insist(
            bytes[child.dataStart] === spec.requiredVersion,
            "video_mp4_container_invalid",
            `Invalid ${spec.boxType} configuration version`,
          );
        }
        if (child.type === "avcC") lengthSize = avcLengthSize(bytes, child.dataStart, child.boxEnd);
        found = true;
      }
      cursor = child.boxEnd;
    }
    insist(found, "video_mp4_container_invalid", `Video sample entry ${entryType} missing required ${spec.boxType} box`);
    return lengthSize;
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
          if (VIDEO_CODEC_CONFIG_BOX[entry.type] !== undefined) {
            insist(entry.boxEnd - entry.dataStart >= 78, "video_mp4_container_invalid", "Truncated video sample entry");
            const w = readU16BE(bytes, entry.dataStart + 24);
            const h = readU16BE(bytes, entry.dataStart + 26);
            assertBoundedDimensions(w, h, maxWidth, maxHeight, maxWidth * maxHeight, "video_dimensions_exceeded");
            track.nalLengthSizes.set(i + 1, verifyCodecConfigChild(entry.type, entry.dataStart + 78, entry.boxEnd));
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
        chargeTableEntries(sampleCount);
        track.defaultSampleSize = sampleSize;
        track.sampleCount = sampleCount;
        if (sampleSize > 0) {
          track.sampleSizes = null;
          track.totalSampleBytes = sampleSize * sampleCount;
        } else {
          insist(
            boxEnd - (dataStart + 12) >= sampleCount * 4,
            "video_mp4_container_invalid",
            "Truncated stsz sample size table",
          );
          const sizes = new Uint32Array(sampleCount);
          let sum = 0;
          for (let i = 0; i < sampleCount; i++) {
            const sz = readU32BE(bytes, dataStart + 12 + i * 4);
            sizes[i] = sz;
            sum += sz;
          }
          track.sampleSizes = sizes;
          track.totalSampleBytes = sum;
        }
      } else if (type === "stsc") {
        insist(boxEnd - dataStart >= 8, "video_mp4_container_invalid", "Truncated stsc box");
        const entryCount = readU32BE(bytes, dataStart + 4);
        chargeTableEntries(entryCount);
        insist(boxEnd - (dataStart + 8) >= entryCount * 12, "video_mp4_container_invalid", "Truncated stsc table");
        let prevFirstChunk = 0;
        for (let i = 0; i < entryCount; i++) {
          const base = dataStart + 8 + i * 12;
          const firstChunk = readU32BE(bytes, base);
          const samplesPerChunk = readU32BE(bytes, base + 4);
          const sampleDescIdx = readU32BE(bytes, base + 8);
          insist(
            firstChunk >= 1 && firstChunk > prevFirstChunk && samplesPerChunk >= 1 && sampleDescIdx >= 1,
            "video_mp4_container_invalid",
            "Invalid stsc entry ordering or counts",
          );
          prevFirstChunk = firstChunk;
          track.stscEntries.push({ firstChunk, samplesPerChunk, sampleDescIdx });
        }
      } else if (type === "stco") {
        insist(boxEnd - dataStart >= 8, "video_mp4_container_invalid", "Truncated stco box");
        const entryCount = readU32BE(bytes, dataStart + 4);
        chargeTableEntries(entryCount);
        insist(boxEnd - (dataStart + 8) >= entryCount * 4, "video_mp4_container_invalid", "Truncated stco table");
        for (let i = 0; i < entryCount; i++) {
          track.chunkOffsets.push(readU32BE(bytes, dataStart + 8 + i * 4));
        }
      } else if (type === "co64") {
        insist(boxEnd - dataStart >= 8, "video_mp4_container_invalid", "Truncated co64 box");
        const entryCount = readU32BE(bytes, dataStart + 4);
        chargeTableEntries(entryCount);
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
      nalLengthSizes: new Map(),
      defaultSampleSize: 0,
      sampleCount: 0,
      sampleSizes: null,
      totalSampleBytes: 0,
      stscEntries: [],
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

  function inspectMvex(start: number, end: number): void {
    let cursor = start;
    while (cursor < end) {
      boxCount++;
      insist(boxCount <= MAX_MP4_BOXES, "video_mp4_container_invalid", "MP4 box count limit exceeded");
      const { type, dataStart, boxEnd } = parseBoxHeader(cursor, end);
      if (type === "trex") {
        insist(boxEnd - dataStart >= 24, "video_mp4_container_invalid", "Truncated trex box");
        const trackId = readU32BE(bytes, dataStart + 4);
        const defSize = readU32BE(bytes, dataStart + 16);
        if (trackId > 0) {
          trexDefaultSampleSize.set(trackId, defSize);
          trexDescription.set(trackId, readU32BE(bytes, dataStart + 8));
        }
      }
      cursor = boxEnd;
    }
  }

  function inspectTraf(start: number, end: number, moofStart: number, inheritedBase: number, depth: number): number {
    insist(depth <= MAX_MP4_DEPTH, "video_mp4_container_invalid", "MP4 nesting too deep");
    let trackId = 0;
    let tfhdSeen = false;
    let baseDataOffset: number | null = null;
    let description = 0;
    let tfhdDefaultSampleSize: number | null = null;
    let runningOffset = inheritedBase;
    let cursor = start;
    while (cursor < end) {
      boxCount++;
      insist(boxCount <= MAX_MP4_BOXES, "video_mp4_container_invalid", "MP4 box count limit exceeded");
      const { type, dataStart, boxEnd } = parseBoxHeader(cursor, end);
      if (type === "tfhd") {
        insist(boxEnd - dataStart >= 8, "video_mp4_container_invalid", "Truncated tfhd box");
        const flags = ((bytes[dataStart + 1]! << 16) | (bytes[dataStart + 2]! << 8) | bytes[dataStart + 3]!) >>> 0;
        trackId = readU32BE(bytes, dataStart + 4);
        insist(!tfhdSeen, "video_mp4_container_invalid", "Duplicate tfhd");
        tfhdSeen = true;
        description = trexDescription.get(trackId) ?? 1;
        let p = dataStart + 8;
        if ((flags & 0x000001) !== 0) {
          insist(p + 8 <= boxEnd, "video_mp4_container_invalid", "Truncated tfhd base_data_offset");
          const hi = readU32BE(bytes, p);
          const lo = readU32BE(bytes, p + 4);
          baseDataOffset = hi * 0x100000000 + lo;
          insist(Number.isSafeInteger(baseDataOffset), "video_mp4_container_invalid", "Invalid tfhd base_data_offset");
          p += 8;
        }
        if ((flags & 0x000002) !== 0) {
          insist(p + 4 <= boxEnd, "video_mp4_container_invalid", "Truncated tfhd sample_description_index");
          description = readU32BE(bytes, p);
          p += 4;
        }
        if ((flags & 0x000008) !== 0) {
          insist(p + 4 <= boxEnd, "video_mp4_container_invalid", "Truncated tfhd default_sample_duration");
          p += 4;
        }
        if ((flags & 0x000010) !== 0) {
          insist(p + 4 <= boxEnd, "video_mp4_container_invalid", "Truncated tfhd default_sample_size");
          tfhdDefaultSampleSize = readU32BE(bytes, p);
          p += 4;
        }
        if ((flags & 0x000020) !== 0) {
          insist(p + 4 <= boxEnd, "video_mp4_container_invalid", "Truncated tfhd default_sample_flags");
          p += 4;
        }
        baseDataOffset ??= (flags & 0x020000) !== 0 ? moofStart : inheritedBase;
        runningOffset = baseDataOffset;
      } else if (type === "trun") {
        insist(tfhdSeen && trackId > 0, "video_mp4_container_invalid", "trun appeared before tfhd");
        insist(boxEnd - dataStart >= 8, "video_mp4_container_invalid", "Truncated trun box");
        const flags = ((bytes[dataStart + 1]! << 16) | (bytes[dataStart + 2]! << 8) | bytes[dataStart + 3]!) >>> 0;
        const sampleCount = readU32BE(bytes, dataStart + 4);
        chargeTableEntries(sampleCount);
        let p = dataStart + 8;
        let runStart: number;
        if ((flags & 0x000001) !== 0) {
          insist(p + 4 <= boxEnd, "video_mp4_container_invalid", "Truncated trun data_offset");
          const dataOffset = readI32BE(bytes, p);
          p += 4;
          runStart = baseDataOffset! + dataOffset;
        } else {
          runStart = runningOffset;
        }
        if ((flags & 0x000004) !== 0) {
          insist(p + 4 <= boxEnd, "video_mp4_container_invalid", "Truncated trun first_sample_flags");
          p += 4;
        }
        const hasDur = (flags & 0x000100) !== 0;
        const hasSize = (flags & 0x000200) !== 0;
        const hasFlags = (flags & 0x000400) !== 0;
        const hasCts = (flags & 0x000800) !== 0;
        const rowStride = (hasDur ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCts ? 4 : 0);
        insist(p + sampleCount * rowStride <= boxEnd, "video_mp4_container_invalid", "Truncated trun sample table");

        let runBytes = 0;
        const sizes = new Uint32Array(sampleCount);
        const defaultSize = tfhdDefaultSampleSize ?? trexDefaultSampleSize.get(trackId) ?? 0;
        for (let i = 0; i < sampleCount; i++) {
          const size = hasSize ? readU32BE(bytes, p + i * rowStride + (hasDur ? 4 : 0)) : defaultSize;
          insist(size > 0, "video_mp4_container_invalid", "Missing fragment sample size");
          sizes[i] = size;
          runBytes += size;
        }
        if (sampleCount > 0) {
          insist(
            runBytes > 0 && Number.isSafeInteger(runStart) && runStart >= 0,
            "video_mp4_container_invalid",
            "Fragmented MP4 trun has zero sample bytes or invalid offset",
          );
          fragmentRuns.push({ trackId, description, sizes, sampleCount, startOffset: runStart, byteLength: runBytes });
          runningOffset = runStart + runBytes;
        }
      }
      cursor = boxEnd;
    }
    return runningOffset;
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
            inspectMvex(child.dataStart, child.boxEnd);
          }
          mCursor = child.boxEnd;
        }
      } else if (type === "moof") {
        const moofStart = cursor;
        let inheritedBase = moofStart;
        let fCursor = dataStart;
        while (fCursor < boxEnd) {
          boxCount++;
          insist(boxCount <= MAX_MP4_BOXES, "video_mp4_container_invalid", "MP4 box count limit exceeded");
          const child = parseBoxHeader(fCursor, boxEnd);
          if (child.type === "traf") {
            inheritedBase = inspectTraf(child.dataStart, child.boxEnd, moofStart, inheritedBase, 2);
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
  mdatSpans.sort((a, b) => a.start - b.start);
  const totalMdatBytes = mdatSpans.reduce((acc, s) => acc + (s.end - s.start), 0);
  insist(
    sawFtyp && sawMoov && totalMdatBytes > 0,
    "video_mp4_container_invalid",
    "MP4 missing required ftyp, moov, or non-empty mdat media payload",
  );

  function assertSpanInsideMdat(startOffset: number, byteLength: number, label: string): void {
    insist(
      Number.isSafeInteger(startOffset) &&
        Number.isSafeInteger(byteLength) &&
        startOffset >= 0 &&
        byteLength > 0,
      "video_mp4_container_invalid",
      `Invalid ${label} span`,
    );
    const endOffset = startOffset + byteLength;
    let lo = 0;
    let hi = mdatSpans.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const span = mdatSpans[mid]!;
      if (startOffset < span.start) {
        hi = mid - 1;
      } else if (startOffset >= span.end) {
        lo = mid + 1;
      } else {
        insist(
          endOffset <= span.end,
          "video_mp4_container_invalid",
          `${label} span [${startOffset}, ${endOffset}) extends past mdat end ${span.end}`,
        );
        return;
      }
    }
    throw new AggregateError("video_mp4_container_invalid", `${label} offset ${startOffset} lies outside mdat payload`);
  }

  // Bound work even when malicious sample tables reference the same bytes repeatedly.
  let inspectedBytes = 0;
  function inspectSample(track: ParsedTrackInfo, description: number, start: number, size: number): void {
    const lengthSize = track.nalLengthSizes.get(description);
    insist(lengthSize !== undefined && size > 0, "video_mp4_container_invalid", "Invalid video sample description or size");
    if (!lengthSize) return;
    inspectedBytes += size;
    insist(inspectedBytes <= totalMdatBytes, "video_mp4_container_invalid", "AVC samples exceed media size");
    let p = start;
    let slice = false;
    const end = start + size;
    while (p < end) {
      chargeTableEntries(1);
      insist(p + lengthSize <= end, "video_mp4_container_invalid", "Truncated AVC NAL length");
      let length = 0;
      for (let i = 0; i < lengthSize; i++) length = length * 256 + bytes[p++]!;
      insist(length > 0 && p + length <= end && (bytes[p]! & 0x80) === 0,
        "video_mp4_container_invalid", "Invalid AVC NAL span");
      const type = bytes[p]! & 31;
      insist(type > 0 && type < 24, "video_mp4_container_invalid", "Invalid AVC NAL type");
      if (type >= 1 && type <= 5) {
        insist(length >= 3, "video_mp4_container_invalid", "Truncated AVC slice");
        slice = true;
      }
      p += length;
    }
    insist(slice, "video_mp4_container_invalid", "AVC sample contains no picture");
  }

  const fragRunsByTrack = new Map<number, FragmentSampleRun[]>();
  for (const run of fragmentRuns) {
    assertSpanInsideMdat(run.startOffset, run.byteLength, "fragmented sample run");
    const arr = fragRunsByTrack.get(run.trackId);
    if (arr) arr.push(run);
    else fragRunsByTrack.set(run.trackId, [run]);
  }

  let bestW = 0;
  let bestH = 0;
  let validVideoTracks = 0;

  for (const track of tracks) {
    if (track.handlerType !== "vide") continue;
    insist(track.stsdCount >= 1 && track.stsdWidth >= 1 && track.stsdHeight >= 1, "video_mp4_container_invalid", "Video track missing valid stsd visual sample entry");
    if (track.tkhdWidth > 0 || track.tkhdHeight > 0) {
      insist(
        track.tkhdWidth === track.stsdWidth && track.tkhdHeight === track.stsdHeight,
        "video_mp4_container_invalid",
        `Video track tkhd dimensions (${track.tkhdWidth}x${track.tkhdHeight}) disagree with stsd (${track.stsdWidth}x${track.stsdHeight})`,
      );
    }

    const trackFragRuns = sawMvex ? (fragRunsByTrack.get(track.trackId) ?? []) : [];
    for (const run of trackFragRuns) {
      let offset = run.startOffset;
      for (const size of run.sizes) {
        inspectSample(track, run.description, offset, size);
        offset += size;
      }
    }
    const hasFragSamples = trackFragRuns.some((r) => r.sampleCount > 0 && r.byteLength > 0);
    const hasClassicSamples = track.sampleCount > 0;
    insist(!hasClassicSamples || (track.totalSampleBytes > 0 && track.chunkOffsets.length > 0),
      "video_mp4_container_invalid", "Incomplete classic sample table");
    insist(
      hasClassicSamples || hasFragSamples,
      "video_mp4_container_invalid",
      "Video track contains zero valid video samples",
    );

    if (hasClassicSamples) {
      insist(
        track.stscEntries.length > 0 && track.stscEntries[0]!.firstChunk === 1 &&
          track.stscEntries[track.stscEntries.length - 1]!.firstChunk <= track.chunkOffsets.length,
        "video_mp4_container_invalid",
        "Classic MP4 video track missing valid stsc sample-to-chunk table",
      );
      insist(
        track.totalSampleBytes <= totalMdatBytes,
        "video_mp4_container_invalid",
        "Video track sample bytes exceed mdat payload size",
      );
      let sampleIdx = 0;
      let stscIdx = 0;
      for (let chunkNum = 1; chunkNum <= track.chunkOffsets.length; chunkNum++) {
        while (
          stscIdx + 1 < track.stscEntries.length &&
          track.stscEntries[stscIdx + 1]!.firstChunk <= chunkNum
        ) {
          stscIdx++;
        }
        const entry = track.stscEntries[stscIdx]!;
        insist(
          track.nalLengthSizes.has(entry.sampleDescIdx),
          "video_mp4_container_invalid",
          "stsc sample_description_index out of range",
        );
        const remaining = track.sampleCount - sampleIdx;
        insist(remaining > 0, "video_mp4_container_invalid", "stco/stsc references more samples than stsz sampleCount");
        const countHere = entry.samplesPerChunk;
        insist(countHere <= remaining, "video_mp4_container_invalid", "Chunk declares too many samples");
        let chunkBytes = 0;
        if (track.defaultSampleSize > 0) {
          chunkBytes = countHere * track.defaultSampleSize;
        } else {
          for (let j = 0; j < countHere; j++) {
            chunkBytes += track.sampleSizes![sampleIdx + j]!;
          }
        }
        let offset = track.chunkOffsets[chunkNum - 1]!;
        assertSpanInsideMdat(offset, chunkBytes, `chunk ${chunkNum}`);
        for (let j = 0; j < countHere; j++) {
          const size = track.defaultSampleSize || track.sampleSizes![sampleIdx + j]!;
          inspectSample(track, entry.sampleDescIdx, offset, size);
          offset += size;
        }
        sampleIdx += countHere;
      }
      insist(
        sampleIdx === track.sampleCount,
        "video_mp4_container_invalid",
        "stsc/stco chunk map does not cover all stsz samples",
      );
    }

    validVideoTracks++;
    if (track.stsdWidth > bestW) bestW = track.stsdWidth;
    if (track.stsdHeight > bestH) bestH = track.stsdHeight;
  }

  insist(validVideoTracks >= 1 && bestW >= 1 && bestH >= 1, "video_mp4_container_invalid", "MP4 contains no valid video track");
  assertBoundedDimensions(bestW, bestH, maxWidth, maxHeight, maxWidth * maxHeight, "video_dimensions_exceeded");
  return { width: bestW, height: bestH, brand };
}
