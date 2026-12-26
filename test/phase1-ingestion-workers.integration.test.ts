import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { encodeAbiParameters, encodeEventTopics, keccak256, type Address, type Hex } from "viem";
import {
  COMMUNITY_DIRECTORY_V3_ABI,
  COMMUNITY_DIRECTORY_V3_COMPACT_ABI_JSON,
  COMMUNITY_POSTS_V1_ABI,
  communityIdFor,
  decodeDirectoryRawLog,
  decodePostsRawLog,
  extractAdverseHoldFromTipLog,
} from "../packages/core/chain-abi.ts";
import {
  parseDeploymentRegistry,
  type AdmittedDeploymentConfig,
} from "../packages/core/deployments.ts";
import {
  buildAuthorUrl,
  buildPracticeUrls,
  buildSongUrl,
} from "../packages/core/eligibility.ts";
import {
  AggregateError,
  canonicalJson,
  hashJson,
  sha256Hex,
  songKeyOf,
  videoPostIdOf,
} from "../packages/core/identity.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
  computeIpfsUnixfsUri,
  parseAndVerifyConfigManifest,
  parseAndVerifySongManifest,
  parseAndVerifyVideoManifest,
  parseAndVerifyVideoManifestImmutable,
  probeMp3Audio48k,
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
  verifyIpfsBytes,
} from "../packages/core/manifests.ts";
import { crc32Bytes, validateImageBytes, validateMp4Bytes } from "../packages/core/media-probe.ts";
import {
  admitDeployment,
  commitFencedConfigHydration,
  commitFencedHydration,
  commitScannedBlockBatch,
  deferPostHydrationRetry,
  freezeDeployment,
  invalidateCommunityDiscovery,
  recordAdverseHold,
  recordModerationOverride,
  resetUnservedScannedSuffixFenced,
  tryAcquireWorkerLease,
  releaseWorkerLease,
  upsertVerifiedBlobInTx,
  withTransaction,
  type PgPool,
} from "../packages/db/store.ts";
import {
  assertIndependentSources,
  reopenFrozenDeploymentAfterRecovery,
  syncDeploymentCycle,
} from "../packages/ingestor/scanner.ts";
import {
  classifyRpcError,
  scanLogsAdaptive,
  type ChainSource,
  type DirectoryCommunityStateRead,
  type PostsRevisionStateRead,
  type ProofAuthorityRead,
  type RpcBlockHeader,
  type RpcRawLog,
  type RpcTxReceipt,
} from "../packages/ingestor/rpc.ts";
import { runTipWatcherPass } from "../packages/ingestor/tip-watcher.ts";
import {
  assertAllowedEgressUrl,
  createEgressClient,
  isForbiddenIpAddress,
  type EgressResponse,
} from "../packages/net/egress.ts";
import {
  createDiscoveryPoller,
  pollCommunityAuthors,
  pollCommunityImages,
  pollSongArtwork,
} from "../packages/worker/discovery-poller.ts";
import {
  createFileBlobStorage,
  createMemoryBlobStorage,
  fetchVerifiedIpfsBlob,
  hydratePendingConfigRevisions,
  hydratePendingPostRevisions,
} from "../packages/worker/hydrator.ts";
import {
  buildSyntheticLowStartDeployment,
  openIsolatedTestDatabase,
} from "./fixtures/isolated-deployments.ts";

const COMMUNITY_KEY_A = `0x${"1".repeat(64)}` as Hex;
const COMMUNITY_KEY_B = `0x${"2".repeat(64)}` as Hex;
const COMMUNITY_KEY_C = `0x${"3".repeat(63)}c` as Hex;
const COMMUNITY_A = communityIdFor(6343, COMMUNITY_KEY_A);
const COMMUNITY_B = communityIdFor(6343, COMMUNITY_KEY_B);
const COMMUNITY_C = communityIdFor(6343, COMMUNITY_KEY_C);
const INSTALL_A = `0x${"3".repeat(64)}` as Hex;
const INSTALL_B = `0x${"4".repeat(64)}` as Hex;
const INSTALL_C = `0x${"5".repeat(64)}` as Hex;
const CONTROLLER_A = `0x${"9".repeat(40)}` as Address;
const PUBLISHER_A = `0x${"8".repeat(40)}` as Address;
const PUBLISHER_B = `0x${"7".repeat(40)}` as Address;
const PUBLISHER_C = `0x${"6".repeat(39)}c` as Address;
const MOD_SIGNER = `0x${"6".repeat(40)}` as Address;
const REC_SIGNER = `0x${"5".repeat(40)}` as Address;
const VERIFIER_INIT = `0x${"a".repeat(40)}` as Address;
const VERIFIER_WEB2_NEW = `0x${"b".repeat(40)}` as Address;
const VERIFIER_HNS_NEW = `0x${"c".repeat(40)}` as Address;
const LISTING_AUTH = `0x${"d".repeat(40)}` as Address;
const HNS_REGISTRY = `0x${"e".repeat(40)}` as Address;
const ROGUE_CONTRACT = `0x${"f".repeat(40)}` as Address;
const ZERO_ADDRESS = `0x${"0".repeat(40)}` as Address;
const ZERO_BYTES32 = `0x${"0".repeat(64)}` as Hex;
const AUTHOR_A = `0x${"a".repeat(63)}1` as Hex;
const AUTHOR_B = `0x${"a".repeat(63)}2` as Hex;
const SONG_POST_A = `0x${"b".repeat(63)}1` as Hex;
const SONG_POST_B = `0x${"b".repeat(63)}2` as Hex;
const VIDEO_UUID_1 = "550e8400-e29b-41d4-a716-446655440000";
const VIDEO_POST_1 = videoPostIdOf(COMMUNITY_A, VIDEO_UUID_1);
const VIDEO_UUID_2 = "660e8400-e29b-41d4-a716-446655440001";
const VIDEO_POST_2 = videoPostIdOf(COMMUNITY_A, VIDEO_UUID_2);
const ORIGIN_A = "https://community-a.example.invalid";
const ORIGIN_B = "https://community-b.example.invalid";
const ORIGIN_C = "https://community-c.example.invalid";
const GEN_1 = "b9f44d0e-3f47-4a38-8d2e-9b4f1b0a1c7d";
const GEN_2 = "c8e55e1f-4a58-4b49-9e3f-0c5a2c1b2d8e";
const GEN_3 = "d7f66f20-5b69-4c5a-af40-1d6b3d2c3e9f";

/** Builds a valid synthetic MPEG-1 Layer III MP3 frame stream at 44.1 kHz or 48 kHz (128 kbps, stereo). */
function buildSyntheticMp3(sampleRateHz: 44_100 | 48_000, frameCount: number): Uint8Array {
  const b2 = (9 << 4) | ((sampleRateHz === 44_100 ? 0 : 1) << 2);
  const frameLen = Math.floor((144 * 128_000) / sampleRateHz);
  const out = new Uint8Array(frameLen * frameCount);
  for (let i = 0; i < frameCount; i++) {
    const off = i * frameLen;
    out[off] = 0xff;
    out[off + 1] = 0xfb;
    out[off + 2] = b2;
    out[off + 3] = 0x00;
  }
  return out;
}

/** Builds a genuinely Huffman-decodable baseline SOF0 JPEG (DQT + SOF0 + DC&AC DHT + full MCU bitstream + EOI). */
function buildValidJpeg(width = 640, height = 480, variantByte = 0x01): Uint8Array {
  const dqtTable = new Array<number>(64).fill(16);
  // DC table 0: len-1 code `0` -> sym 0x00 (DC diff=0); len-2 code `10` -> sym 0x08 (8-bit DC diff)
  const dcCounts = [1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const dcSyms = [0x00, 0x08];
  // AC table 0: len-1 code `0` -> sym 0x00 (EOB)
  const acCounts = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const acSyms = [0x00];

  const mcuCols = Math.ceil(width / 8);
  const mcuRows = Math.ceil(height / 8);
  const totalMcus = mcuCols * mcuRows;

  const entropy: number[] = [];
  let bitBuf = 0;
  let bitCount = 0;
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bitBuf = (bitBuf << 1) | ((val >>> i) & 1);
      bitCount++;
      if (bitCount === 8) {
        entropy.push(bitBuf);
        if (bitBuf === 0xff) entropy.push(0x00); // JPEG byte stuffing
        bitBuf = 0;
        bitCount = 0;
      }
    }
  };
  // Block 0: DC category 8 (`10`) + 8-bit variantByte + AC EOB (`0`).
  pushBits(0b10, 2);
  pushBits(variantByte & 0xff, 8);
  pushBits(0, 1);
  // Remaining MCUs: DC diff 0 (`0`) + AC EOB (`0`).
  for (let i = 1; i < totalMcus; i++) {
    pushBits(0, 2);
  }
  if (bitCount > 0) {
    // ITU-T T.81 F.1.2.3: pad final byte with 1-bits.
    const pad = 8 - bitCount;
    pushBits((1 << pad) - 1, pad);
  }

  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xdb, 0x00, 0x43, 0x00, ...dqtTable, // DQT (len 67)
    0xff, 0xc0, 0x00, 0x0b, // SOF0 (len 11)
    0x08, // 8-bit precision
    (height >>> 8) & 0xff, height & 0xff,
    (width >>> 8) & 0xff, width & 0xff,
    0x01, // 1 component
    0x01, 0x11, 0x00,
    0xff, 0xc4, 0x00, 0x15, 0x00, ...dcCounts, ...dcSyms, // DHT DC 0 (len 21)
    0xff, 0xc4, 0x00, 0x14, 0x10, ...acCounts, ...acSyms, // DHT AC 0 (len 20)
    0xff, 0xda, 0x00, 0x08, // SOS (len 8)
    0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    ...entropy,
    0xff, 0xd9, // EOI
  ]);
}

/** Builds a genuinely decodable PNG with real CRC-32 checksums and zlib-compressed RGB scanlines. */
function buildValidPng(width = 64, height = 64, variantByte = 0x42): Uint8Array {
  const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.byteLength);
    out.set(u32(data.byteLength), 0);
    out[4] = type.charCodeAt(0);
    out[5] = type.charCodeAt(1);
    out[6] = type.charCodeAt(2);
    out[7] = type.charCodeAt(3);
    out.set(data, 8);
    const crc = crc32Bytes(out, 4, 8 + data.byteLength);
    out.set(u32(crc), 8 + data.byteLength);
    return out;
  };
  const ihdr = new Uint8Array([...u32(width), ...u32(height), 8, 2, 0, 0, 0]);
  const stride = 1 + width * 3;
  const rawScanlines = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    rawScanlines[y * stride] = 0; // filter None
    rawScanlines.fill(variantByte, y * stride + 1, (y + 1) * stride);
  }
  const compressed = deflateSync(rawScanlines);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", compressed),
      chunk("IEND", new Uint8Array(0)),
    ]),
  );
}

/** Truncated VP8 with a zero-length first partition. */
function buildStubWebp(width = 64, height = 64, extended = false): Uint8Array {
  const u32le = (n: number) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
  const u24le = (n: number) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff];
  const vp8Payload = new Uint8Array([
    0x10, 0x00, 0x00, // keyframe tag (bit 0 = 0)
    0x9d, 0x01, 0x2a, // VP8 start code
    width & 0xff, (width >>> 8) & 0x3f,
    height & 0xff, (height >>> 8) & 0x3f,
    0x01, 0x02, 0x03, 0x04, // non-empty bitstream payload
  ]);
  const vp8Chunk = new Uint8Array([
    ...Buffer.from("VP8 ", "latin1"),
    ...u32le(vp8Payload.byteLength),
    ...vp8Payload,
  ]);
  const chunks = extended
    ? Buffer.concat([
        Buffer.from("VP8X", "latin1"),
        Buffer.from(u32le(10)),
        Buffer.from([0x00, 0x00, 0x00, 0x00, ...u24le(width - 1), ...u24le(height - 1)]),
        vp8Chunk,
      ])
    : Buffer.from(vp8Chunk);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from("RIFF", "latin1"),
      Buffer.from(u32le(4 + chunks.byteLength)),
      Buffer.from("WEBP", "latin1"),
      chunks,
    ]),
  );
}

// Single silent black frames encoded with libx264, without metadata or SEI.
// The fragmented file uses tfhd default sample size and a moof-relative trun.
function buildValidMp4(width = 720, height = 1280): Uint8Array {
  const bytes = Buffer.from(
    "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAOVtZGF0AAAA2WWIhAAV//73gb8yy2Q/qslx+ed9LKzP" +
    "POQ8cl2JrrjQAAADAAADAAADAfvAv4EgnM/WdCAAAAMDOgCQgTcEfBVgjgOUGeDeCCBfBHg4wAAAAwAAAwAAAwAAAwAAAwAAAwAA" +
    "AwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAA" +
    "AwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAAwAAFvEAAALzbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD" +
    "6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
    "AAAAAAAAAAAAAgAAAkJ0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAA" +
    "AAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAtAAAAUAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAAAAABAAAAAAG6" +
    "bWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAAQABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hh" +
    "bmRsZXIAAAABZW1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAASVz" +
    "dGJsAAAAwXN0c2QAAAAAAAAAAQAAALFhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAtAFAABIAAAASAAAAAAAAAABDExhdmMg" +
    "bGlieDI2NAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAN2F2Y0MBZAAf/+EAGmdkAB+s2UC0ChsBEAAAAwAQAAADACDxgxlgAQAG" +
    "aOviSyLA/fj4AAAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAAAboAAAG6AAAABhzdHRzAAAAAAAAAAEAAAABAABAAAAAABxz" +
    "dHNjAAAAAAAAAAEAAAABAAAAAQAAAAEAAAAUc3RzegAAAAAAAADdAAAAAQAAABRzdGNvAAAAAAAAAAEAAAAwAAAAPXVkdGEAAAA1" +
    "bWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAIaWxzdA==",
    "base64",
  );
  const tkhd = bytes.indexOf("tkhd");
  bytes.writeUInt32BE(width * 65536, tkhd + 80);
  bytes.writeUInt32BE(height * 65536, tkhd + 84);
  return bytes;
}

function fragmentedMp4() {
  return Buffer.from(
    "AAAAHGZ0eXBpc29tAAACAGlzb21pc282bXA0MQAAAsttb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAAAAABAAABAAAAAAAA" +
    "AAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAB8nRy" +
    "YWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAA" +
    "AAAAAAAAAEAAAAACgAAAAWgAAAAAAY5tZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAAEAAAAAAAFXEAAAAAAAtaGRscgAAAAAAAAAA" +
    "dmlkZQAAAAAAAAAAAAAAAFZpZGVvSGFuZGxlcgAAAAE5bWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAA" +
    "AAAAAAABAAAADHVybCAAAAABAAAA+XN0YmwAAACtc3RzZAAAAAAAAAABAAAAnWF2YzEAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAC" +
    "gAFoAEgAAABIAAAAAAAAAAEMTGF2YyBsaWJ4MjY0AAAAAAAAAAAAAAAAAAAAAAAAAAAY//8AAAA3YXZjQwFkABb/4QAaZ2QAFqzZ" +
    "QKAv+XARAAADAAEAAAMAAg8WLZYBAAZo6+JLIsD9+PgAAAAAEHBhc3AAAAABAAAAAQAAABBzdHRzAAAAAAAAAAAAAAAQc3RzYwAA" +
    "AAAAAAAAAAAAFHN0c3oAAAAAAAAAAAAAAAAAAAAQc3RjbwAAAAAAAAAAAAAAKG12ZXgAAAAgdHJleAAAAAAAAAABAAAAAQAAAAAA" +
    "AAAAAAAAAAAAAD11ZHRhAAAANW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAACGlsc3QAAABobW9v" +
    "ZgAAABBtZmhkAAAAAAAAAAEAAABQdHJhZgAAABx0ZmhkAAIAOAAAAAEAAEAAAAAAXgEBAAAAAAAUdGZkdAEAAAAAAAAAAAAAAAAA" +
    "ABh0cnVuAAAABQAAAAEAAABwAgAAAAAAAGZtZGF0AAAAWmWIhAAV//73gb8yy2Q/qslx+ed9LKzPPOQ8cl2JrrjQAAADAAADAAA/" +
    "yP425VR62BLgAAAE7ADSBMQpAdQXAagd4oI6hTCAEAAAAwAAAwAAAwAAAwAAAwAW8QAAAENtZnJhAAAAK3RmcmEBAAAAAAAAAQAA" +
    "AAAAAAABAAAAAAAAAAAAAAAAAAAC5wEBAQAAABBtZnJvAAAAAAAAAEM=",
    "base64",
  );
}

function buildRecognitionProfile() {
  const payload = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: `0x${"f".repeat(63)}1` as Hex,
    origin: "https://recognition.example.invalid",
    signer: REC_SIGNER,
    providerBindingSha256: `0x${"f".repeat(63)}2` as Hex,
  };
  return { ...payload, sha256: hashJson(payload) };
}

function buildCanonicalConfigManifest(input: {
  readonly chainId: number;
  readonly directory: Address;
  readonly postsContract: Address;
  readonly communityKey: Hex;
  readonly communityId: Hex;
  readonly installationId: Hex;
  readonly configurationRevision: number;
  readonly controller: Address;
  readonly publisher: Address;
  readonly origin: string;
  readonly revocations?: readonly { readonly postsContract: Address; readonly publisher: Address; readonly fromBlock: string }[];
  readonly catalogPolicy?: boolean;
}) {
  const rec = input.catalogPolicy !== false ? buildRecognitionProfile() : undefined;
  const doc = {
    schema: "pirate.community-config/4" as const,
    chainId: input.chainId,
    directory: input.directory,
    communityId: input.communityId,
    communityKey: input.communityKey,
    installationId: input.installationId,
    configurationRevision: input.configurationRevision,
    postsContract: input.postsContract,
    controller: input.controller,
    publisher: input.publisher,
    operatorPayments: ZERO_ADDRESS,
    learningRecords: ZERO_ADDRESS,
    app: { label: "community-a", origin: input.origin },
    feed: { endpoint: `${input.origin}/api/feed`, signingKeyId: "key-1" },
    policies: rec
      ? {
          admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
          moderationSigner: MOD_SIGNER,
          recognition: rec,
        }
      : {
          admission: { version: UNREGISTERED_OWNER_POLICY_VERSION, sha256: UNREGISTERED_OWNER_POLICY_HASH },
          moderationSigner: MOD_SIGNER,
        },
    publisherRevocations: [...(input.revocations ?? [])],
  };
  const text = canonicalJson(doc);
  return { doc, bytes: Buffer.from(text, "utf8"), sha256: sha256Hex(text), recognition: rec };
}

interface SyntheticBlockSpec {
  readonly number: bigint;
  readonly hash: Hex;
  readonly parentHash: Hex;
  readonly timestampSec: number;
  readonly receipts: readonly RpcTxReceipt[];
  readonly codeOverrides?: ReadonlyMap<string, Hex>;
}

/**
 * Deterministic in-memory chain source supporting adaptive span limits, MegaETH 4444 pruning,
 * reorgs, per-contract code deployment heights, adversarial emitter/receipt/sibling faults,
 * and live on-chain Directory/Posts state derivation with optional discrepancy overrides.
 */
class SyntheticChainSource implements ChainSource {
  readonly name: string;
  readonly providerGroup: string;
  readonly chainId: number;
  readonly directoryAddress: Address;
  readonly postsAddress: Address;
  readonly blocks = new Map<bigint, SyntheticBlockSpec>();
  readonly defaultCodes = new Map<string, Hex>();
  readonly codeStartByAddress = new Map<string, bigint>();
  readonly overrideCommunityState = new Map<string, DirectoryCommunityStateRead | null>();
  readonly overridePostState = new Map<string, PostsRevisionStateRead | null>();
  readonly extraLogsAtBlock = new Map<bigint, RpcRawLog[]>();
  readonly omitLogKeysInGetLogs = new Set<string>();
  readonly duplicateReceiptIndexTxs = new Set<string>();
  overrideSafeHeader: RpcBlockHeader | null = null;
  onGetLogsHook: (() => void | Promise<void>) | null = null;
  failHeaderAtBlock: bigint | null = null;
  safeBlockNumber = 0n;
  latestBlockNumber = 0n;
  maxLogWindow: bigint | null = null;
  prunedBelowBlock: bigint | null = null;
  prunedCodeAtBlock: bigint | null = null;
  dropLogsAtBlock: bigint | null = null;

  constructor(input: {
    readonly name: string;
    readonly providerGroup: string;
    readonly chainId: number;
    readonly genesisHash: Hex;
    readonly directoryAddress: Address;
    readonly directoryCode: Hex;
    readonly directoryStartBlock?: bigint;
    readonly postsAddress: Address;
    readonly postsCode: Hex;
    readonly postsStartBlock?: bigint;
  }) {
    this.name = input.name;
    this.providerGroup = input.providerGroup;
    this.chainId = input.chainId;
    this.directoryAddress = input.directoryAddress;
    this.postsAddress = input.postsAddress;
    this.defaultCodes.set(input.directoryAddress.toLowerCase(), input.directoryCode);
    this.defaultCodes.set(input.postsAddress.toLowerCase(), input.postsCode);
    this.codeStartByAddress.set(input.directoryAddress.toLowerCase(), input.directoryStartBlock ?? 98n);
    this.codeStartByAddress.set(input.postsAddress.toLowerCase(), input.postsStartBlock ?? 98n);
    this.blocks.set(0n, {
      number: 0n,
      hash: input.genesisHash,
      parentHash: ZERO_BYTES32,
      timestampSec: 1_766_600_000,
      receipts: [],
    });
  }

  addBlock(spec: SyntheticBlockSpec, markSafe = true): void {
    this.blocks.set(spec.number, spec);
    if (spec.number > this.latestBlockNumber) this.latestBlockNumber = spec.number;
    if (markSafe && spec.number > this.safeBlockNumber) this.safeBlockNumber = spec.number;
  }

  /** Appends an empty unconfirmed tip block immediately above safeBlockNumber so safe < latest. */
  addUnconfirmedTip(blockNumber: bigint, hash: Hex, parentHash: Hex, timestampSec: number, receipts: readonly RpcTxReceipt[] = []): void {
    this.blocks.set(blockNumber, { number: blockNumber, hash, parentHash, timestampSec, receipts });
    if (blockNumber > this.latestBlockNumber) this.latestBlockNumber = blockNumber;
  }

  async getChainId(): Promise<number> {
    return this.chainId;
  }

  async getBlockByNumber(blockNumber: bigint): Promise<RpcBlockHeader | null> {
    if (this.failHeaderAtBlock !== null && blockNumber === this.failHeaderAtBlock) {
      throw new Error("temporary RPC transport timeout");
    }
    if (this.prunedBelowBlock !== null && blockNumber > 0n && blockNumber < this.prunedBelowBlock) {
      throw Object.assign(new Error("MegaETH RPC error 4444: pruned historical state"), { code: 4444 });
    }
    const b = this.blocks.get(blockNumber);
    if (!b) return null;
    return { number: b.number, hash: b.hash, parentHash: b.parentHash, timestampSec: b.timestampSec };
  }

  async getSafeBlock(): Promise<RpcBlockHeader> {
    if (this.overrideSafeHeader !== null) return this.overrideSafeHeader;
    const b = this.blocks.get(this.safeBlockNumber);
    assert.ok(b, `Missing safe block ${this.safeBlockNumber}`);
    return { number: b.number, hash: b.hash, parentHash: b.parentHash, timestampSec: b.timestampSec };
  }

  async getLatestBlock(): Promise<RpcBlockHeader> {
    const b = this.blocks.get(this.latestBlockNumber);
    assert.ok(b, `Missing latest block ${this.latestBlockNumber}`);
    return { number: b.number, hash: b.hash, parentHash: b.parentHash, timestampSec: b.timestampSec };
  }

  async getCode(address: Address, blockNumber: bigint): Promise<Hex> {
    if (
      (this.prunedBelowBlock !== null && blockNumber < this.prunedBelowBlock) ||
      (this.prunedCodeAtBlock !== null && blockNumber === this.prunedCodeAtBlock)
    ) {
      throw Object.assign(new Error("RPC error 4444: pruned historical state"), { code: 4444 });
    }
    const low = address.toLowerCase();
    const b = this.blocks.get(blockNumber);
    if (b?.codeOverrides?.has(low)) {
      return b.codeOverrides.get(low)!;
    }
    const start = this.codeStartByAddress.get(low) ?? 98n;
    if (blockNumber < start) return "0x";
    return this.defaultCodes.get(low) ?? "0x";
  }

  async getLogs(params: { readonly address: Address; readonly fromBlock: bigint; readonly toBlock: bigint }): Promise<readonly RpcRawLog[]> {
    if (this.onGetLogsHook !== null) {
      await this.onGetLogsHook();
    }
    if (this.prunedBelowBlock !== null && params.fromBlock < this.prunedBelowBlock) {
      throw Object.assign(new Error("RPC error 4444: pruned historical state"), { code: 4444 });
    }
    if (this.maxLogWindow !== null && params.toBlock - params.fromBlock + 1n > this.maxLogWindow) {
      throw new Error(`block range is too wide: limit to ${this.maxLogWindow} blocks`);
    }
    const out: RpcRawLog[] = [];
    const targetAddr = params.address.toLowerCase();
    for (let h = params.fromBlock; h <= params.toBlock; h++) {
      if (this.dropLogsAtBlock !== null && h === this.dropLogsAtBlock) continue;
      const extras = this.extraLogsAtBlock.get(h);
      if (extras) {
        out.push(...extras);
      }
      const b = this.blocks.get(h);
      if (!b) continue;
      for (const receipt of b.receipts) {
        if (receipt.status !== "success") continue;
        for (const log of receipt.logs) {
          if (log.address.toLowerCase() === targetAddr) {
            if (this.omitLogKeysInGetLogs.has(`${log.transactionHash}:${log.logIndex}`)) continue;
            out.push(log);
          }
        }
      }
    }
    if (this.onGetLogsHook) this.onGetLogsHook();
    return out;
  }

  async getTransactionReceipt(txHash: Hex): Promise<RpcTxReceipt | null> {
    for (const b of this.blocks.values()) {
      for (const r of b.receipts) {
        if (r.transactionHash === txHash) {
          if (this.prunedBelowBlock !== null && b.number < this.prunedBelowBlock) {
            throw Object.assign(new Error("RPC error 4444: pruned historical state"), { code: 4444 });
          }
          if (this.duplicateReceiptIndexTxs.has(txHash) && r.logs.length > 0) {
            return { ...r, logs: [...r.logs, r.logs[0]!] };
          }
          return r;
        }
      }
    }
    return null;
  }

  async getPostsDirectory(_postsAddress: Address, blockNumber: bigint): Promise<Address> {
    if (this.prunedBelowBlock !== null && blockNumber < this.prunedBelowBlock) {
      throw Object.assign(new Error("RPC error 4444: pruned historical state"), { code: 4444 });
    }
    return this.directoryAddress;
  }

  private replayStateUpTo(blockNumber: bigint) {
    let web2Auth: ProofAuthorityRead = { verifier: VERIFIER_INIT, generation: 1n, invalidatedAtSec: 0 };
    let hnsAuth: ProofAuthorityRead = { verifier: VERIFIER_INIT, generation: 1n, invalidatedAtSec: 0 };
    const comms = new Map<string, {
      communityKey: Hex;
      installationId: Hex;
      configurationRevision: bigint;
      controller: Address;
      publisher: Address;
      configSha256: Hex;
      configUri: string;
      listingRevision: bigint;
      listed: boolean;
      originSha256: Hex | null;
      originRevision: bigint;
      controllerRevision: bigint;
      web2Revision: bigint;
      web2OriginRevision: bigint;
      web2ControllerRevision: bigint;
      web2ObservedAtSec: number;
      web2ValidUntilSec: number;
      web2AcceptedGen: bigint;
      hnsRevision: bigint;
      hnsRegistry: Address | null;
      hnsControllerRevision: bigint;
      hnsObservedAtSec: number;
      hnsValidUntilSec: number;
      hnsAcceptedGen: bigint;
    }>();
    const posts = new Map<string, PostsRevisionStateRead>();

    const heights = [...this.blocks.keys()].filter((h) => h > 0n && h <= blockNumber).sort((a, b) => (a < b ? -1 : 1));
    for (const h of heights) {
      const b = this.blocks.get(h)!;
      const receipts = [...b.receipts].sort((a, b2) => a.transactionIndex - b2.transactionIndex);
      for (const r of receipts) {
        if (r.status !== "success") continue;
        const logs = [...r.logs].sort((a, b2) => a.logIndex - b2.logIndex);
        for (const l of logs) {
          if (l.address.toLowerCase() === this.directoryAddress.toLowerCase()) {
            const ev = decodeDirectoryRawLog({ topics: l.topics, data: l.data });
            if (!ev) continue;
            if (ev.eventName === "Web2ProofsInvalidated") {
              web2Auth = { verifier: ev.newVerifier, generation: ev.generation, invalidatedAtSec: ev.invalidatedAtSec };
            } else if (ev.eventName === "HnsProofsInvalidated") {
              hnsAuth = { verifier: ev.newVerifier, generation: ev.generation, invalidatedAtSec: ev.invalidatedAtSec };
            } else if (ev.eventName === "VerificationRolesChanged") {
              web2Auth = { ...web2Auth, verifier: ev.web2Verifier };
              hnsAuth = { ...hnsAuth, verifier: ev.namespaceVerifier };
            } else if (ev.eventName === "CommunityBound") {
              comms.set(ev.communityId.toLowerCase(), {
                communityKey: ev.communityKey,
                installationId: ev.installationId,
                configurationRevision: 0n,
                controller: ZERO_ADDRESS,
                publisher: ZERO_ADDRESS,
                configSha256: ZERO_BYTES32,
                configUri: "",
                listingRevision: 0n,
                listed: false,
                originSha256: null,
                originRevision: 0n,
                controllerRevision: 0n,
                web2Revision: 0n,
                web2OriginRevision: 0n,
                web2ControllerRevision: 0n,
                web2ObservedAtSec: 0,
                web2ValidUntilSec: 0,
                web2AcceptedGen: 0n,
                hnsRevision: 0n,
                hnsRegistry: null,
                hnsControllerRevision: 0n,
                hnsObservedAtSec: 0,
                hnsValidUntilSec: 0,
                hnsAcceptedGen: 0n,
              });
            } else if (ev.eventName === "OriginConfigured") {
              const c = comms.get(ev.communityId.toLowerCase());
              if (c) {
                if (ev.controllerRevision > c.controllerRevision) c.listed = false;
                c.originSha256 = ev.originSha256;
                c.originRevision = ev.originRevision;
                c.controllerRevision = ev.controllerRevision;
              }
            } else if (ev.eventName === "ConfigurationPublished") {
              const c = comms.get(ev.communityId.toLowerCase());
              if (c) {
                c.configurationRevision = ev.revision;
                c.controller = ev.controller;
                c.publisher = ev.publisher;
                c.configSha256 = ev.sha256Digest;
                c.configUri = ev.uri;
              }
            } else if (ev.eventName === "ListingChanged") {
              const c = comms.get(ev.communityId.toLowerCase());
              if (c) {
                c.listed = ev.listed;
                c.listingRevision = ev.revision;
              }
            } else if (ev.eventName === "Web2Verified") {
              const c = comms.get(ev.communityId.toLowerCase());
              if (c) {
                c.web2Revision = ev.verificationRevision;
                c.web2OriginRevision = ev.originRevision;
                c.web2ControllerRevision = ev.controllerRevision;
                c.web2ObservedAtSec = ev.observedAtSec;
                c.web2ValidUntilSec = ev.validUntilSec;
              }
            } else if (ev.eventName === "Web2ProofGenerationAccepted") {
              const c = comms.get(ev.communityId.toLowerCase());
              if (c) c.web2AcceptedGen = ev.generation;
            } else if (ev.eventName === "Web2Revoked") {
              const c = comms.get(ev.communityId.toLowerCase());
              if (c) {
                c.web2Revision = ev.verificationRevision;
                c.web2ValidUntilSec = 0;
              }
            } else if (ev.eventName === "HnsAttached") {
              const c = comms.get(ev.communityId.toLowerCase());
              if (c) {
                c.hnsRevision = ev.attachmentRevision;
                c.hnsRegistry = ev.registry;
                c.hnsControllerRevision = ev.controllerRevision;
                c.hnsObservedAtSec = ev.observedAtSec;
                c.hnsValidUntilSec = ev.validUntilSec;
              }
            } else if (ev.eventName === "HnsProofGenerationAccepted") {
              const c = comms.get(ev.communityId.toLowerCase());
              if (c) c.hnsAcceptedGen = ev.generation;
            } else if (ev.eventName === "HnsRevoked") {
              const c = comms.get(ev.communityId.toLowerCase());
              if (c) {
                c.hnsRevision = ev.attachmentRevision;
                c.hnsValidUntilSec = 0;
              }
            }
          } else if (l.address.toLowerCase() === this.postsAddress.toLowerCase()) {
            const pev = decodePostsRawLog({ topics: l.topics, data: l.data });
            if (pev) {
              posts.set(`${pev.communityId.toLowerCase()}:${pev.postId.toLowerCase()}`, {
                authorId: pev.authorId,
                kind: pev.kind,
                revision: pev.revision,
                configurationRevision: pev.configurationRevision,
                manifestSha256: pev.manifestSha256,
                manifestUri: pev.manifestUri,
              });
            }
          }
        }
      }
    }
    return { web2Auth, hnsAuth, comms, posts };
  }

  async getProofAuthority(
    _directoryAddress: Address,
    proofType: "web2" | "hns",
    blockNumber: bigint,
  ): Promise<ProofAuthorityRead> {
    if (this.prunedBelowBlock !== null && blockNumber < this.prunedBelowBlock) {
      throw Object.assign(new Error("RPC error 4444: pruned historical state"), { code: 4444 });
    }
    const s = this.replayStateUpTo(blockNumber);
    return proofType === "web2" ? s.web2Auth : s.hnsAuth;
  }

  async getDirectoryCommunityState(
    _directoryAddress: Address,
    communityId: Hex,
    blockNumber: bigint,
  ): Promise<DirectoryCommunityStateRead | null> {
    if (this.prunedBelowBlock !== null && blockNumber < this.prunedBelowBlock) {
      throw Object.assign(new Error("RPC error 4444: pruned historical state"), { code: 4444 });
    }
    const key = communityId.toLowerCase();
    if (this.overrideCommunityState.has(key)) {
      return this.overrideCommunityState.get(key) ?? null;
    }
    const s = this.replayStateUpTo(blockNumber);
    return s.comms.get(key) ?? null;
  }

  async getPostsRevisionState(
    _postsAddress: Address,
    communityId: Hex,
    postId: Hex,
    blockNumber: bigint,
  ): Promise<PostsRevisionStateRead | null> {
    if (this.prunedBelowBlock !== null && blockNumber < this.prunedBelowBlock) {
      throw Object.assign(new Error("RPC error 4444: pruned historical state"), { code: 4444 });
    }
    const key = `${communityId.toLowerCase()}:${postId.toLowerCase()}`;
    if (this.overridePostState.has(key)) {
      return this.overridePostState.get(key) ?? null;
    }
    const s = this.replayStateUpTo(blockNumber);
    return s.posts.get(key) ?? null;
  }
}

function encodeDirLog(
  address: Address,
  blockNumber: bigint,
  blockHash: Hex,
  txHash: Hex,
  txIndex: number,
  logIndex: number,
  eventName: string,
  indexedArgs: Record<string, unknown>,
  nonIndexedTypes: readonly { readonly type: string; readonly components?: readonly { readonly name: string; readonly type: string }[] }[],
  nonIndexedValues: readonly unknown[],
): RpcRawLog {
  const topics = encodeEventTopics({
    abi: COMMUNITY_DIRECTORY_V3_ABI,
    eventName: eventName as never,
    args: indexedArgs as never,
  }) as Hex[];
  const data =
    nonIndexedTypes.length > 0
      ? encodeAbiParameters(nonIndexedTypes as never, nonIndexedValues as never)
      : ("0x" as Hex);
  return {
    address,
    blockNumber,
    blockHash,
    transactionHash: txHash,
    transactionIndex: txIndex,
    logIndex,
    topics,
    data,
  };
}

function encodePostsLog(
  address: Address,
  blockNumber: bigint,
  blockHash: Hex,
  txHash: Hex,
  txIndex: number,
  logIndex: number,
  args: {
    readonly communityId: Hex;
    readonly postId: Hex;
    readonly authorId: Hex;
    readonly kindCode: 0 | 1;
    readonly revision: bigint;
    readonly configurationRevision: bigint;
    readonly manifestSha256: Hex;
    readonly manifestUri: string;
  },
): RpcRawLog {
  const topics = encodeEventTopics({
    abi: COMMUNITY_POSTS_V1_ABI,
    eventName: "PostRevisionPublished",
    args: {
      communityId: args.communityId,
      postId: args.postId,
      authorId: args.authorId,
    },
  }) as Hex[];
  const data = encodeAbiParameters(
    [
      { type: "uint8" },
      { type: "uint64" },
      { type: "uint64" },
      { type: "bytes32" },
      { type: "string" },
    ],
    [args.kindCode, args.revision, args.configurationRevision, args.manifestSha256, args.manifestUri],
  );
  return {
    address,
    blockNumber,
    blockHash,
    transactionHash: txHash,
    transactionIndex: txIndex,
    logIndex,
    topics,
    data,
  };
}

const bh = (n: number, branch = "0"): Hex =>
  `0x${branch.repeat(60)}${n.toString(16).padStart(4, "0")}` as Hex;
const tx = (tag: string): Hex => `0x${tag.padEnd(64, "0")}` as Hex;

test("Phase 1 PR #2: Unit & contract invariants (SSRF/deadline, media probes, ABI/manifests/NUL/zero-digest, 4444 classifier, cache hit & atomic file store)", async () => {
  // 1. Pinned Directory V3 compact ABI SHA-256 matches config/deployments.v1.json verbatim (Finding 1).
  assert.equal(
    sha256Hex(COMMUNITY_DIRECTORY_V3_COMPACT_ABI_JSON),
    "0x4fba8e677f4acd83f77151dde8f5cc39900b2b427f809892dfea8369f6972935",
  );

  // 2. SSRF IP classification: private/loopback/link-local/CGNAT/IPv4-mapped IPv6/NAT64/ULA rejected.
  for (const bad of [
    "127.0.0.1", "10.0.0.1", "172.16.5.1", "192.168.1.10", "169.254.169.254",
    "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fc00::1", "fe80::1",
    "::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:10.0.0.5", "64:ff9b::1", "2001:db8::1",
  ]) {
    assert.equal(isForbiddenIpAddress(bad), true, `Expected ${bad} to be forbidden`);
  }
  assert.equal(isForbiddenIpAddress("93.184.216.34"), false);
  assert.equal(isForbiddenIpAddress("2606:2800:220:1:248:1893:25c8:1946"), false);

  // 3. Egress URL allowlister + 32-ID authors limit + encoded slash rejection.
  assertAllowedEgressUrl(`${ORIGIN_A}/api/public/discovery/v1?mode=snapshot&limit=100`, {
    kind: "community",
    verifiedOrigin: ORIGIN_A,
  });
  assertAllowedEgressUrl(`${ORIGIN_A}/api/public/posts/${SONG_POST_A}/artwork`, {
    kind: "community",
    verifiedOrigin: ORIGIN_A,
  });
  assertAllowedEgressUrl(`${ORIGIN_A}/api/public/authors?ids=${AUTHOR_A}`, {
    kind: "community",
    verifiedOrigin: ORIGIN_A,
  });
  // > 32 author IDs or duplicate author IDs rejected (Finding 14).
  assert.throws(
    () =>
      assertAllowedEgressUrl(`${ORIGIN_A}/api/public/authors?ids=${AUTHOR_A},${AUTHOR_A}`, {
        kind: "community",
        verifiedOrigin: ORIGIN_A,
      }),
    (err: unknown) => err instanceof AggregateError && err.code === "egress_query_not_allowed",
  );
  for (const rejected of [
    `${ORIGIN_A}/api/private/secret`,
    `${ORIGIN_A}:8443/api/public/discovery/v1`,
    `${ORIGIN_B}/api/public/discovery/v1`,
    `${ORIGIN_A}/api/public/community/avatar.jpg?foo=1`,
    `${ORIGIN_A}/api/public/community%2favatar.jpg`,
    `http://community-a.example.invalid/api/public/discovery/v1`,
  ]) {
    assert.throws(
      () => assertAllowedEgressUrl(rejected, { kind: "community", verifiedOrigin: ORIGIN_A }),
      (err: unknown) => err instanceof AggregateError,
    );
  }

  // 4. DNS-rebind-proof egress + total wall-clock deadline spanning slow DNS & slowloris transfer (Finding 20).
  const mixedEgress = createEgressClient({
    lookupAll: async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "::ffff:127.0.0.1", family: 6 },
    ],
    transport: async () => ({ status: 200, headers: {}, body: new Uint8Array([1]) }),
  });
  await assert.rejects(
    () =>
      mixedEgress.fetch({
        url: `${ORIGIN_A}/api/public/community/avatar.jpg`,
        policy: { kind: "community", verifiedOrigin: ORIGIN_A },
        maxBytes: 1024,
        timeoutMs: 1_000,
      }),
    (err: unknown) => err instanceof AggregateError && err.code === "egress_ip_forbidden",
  );

  // Slow DNS exceeds single total wall-clock timeout and frees concurrency slot immediately!
  let slowDnsCalls = 0;
  const slowDnsEgress = createEgressClient({
    maxConcurrentPerOrigin: 1,
    lookupAll: async () => {
      slowDnsCalls++;
      if (slowDnsCalls === 1) {
        await new Promise((r) => setTimeout(r, 400));
      }
      return [{ address: "93.184.216.34", family: 4 }];
    },
    transport: async () => ({ status: 200, headers: {}, body: buildValidJpeg(64, 64) }),
  });
  await assert.rejects(
    () =>
      slowDnsEgress.fetch({
        url: `${ORIGIN_A}/api/public/community/avatar.jpg`,
        policy: { kind: "community", verifiedOrigin: ORIGIN_A },
        maxBytes: 1024,
        timeoutMs: 60,
      }),
    (err: unknown) => err instanceof AggregateError && err.code === "egress_timeout",
  );
  // Concurrency slot must be free right after timeout!
  const recoveredFetch = await slowDnsEgress.fetch({
    url: `${ORIGIN_A}/api/public/community/avatar.jpg`,
    policy: { kind: "community", verifiedOrigin: ORIGIN_A },
    maxBytes: 1024,
    timeoutMs: 500,
  });
  assert.equal(recoveredFetch.status, 200);

  // Slowloris transfer aborted by single wall-clock signal!
  let sawAbortSignal = false;
  const slowTransferEgress = createEgressClient({
    lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async ({ signal }) => {
      await new Promise<void>((resolve) => {
        signal?.addEventListener("abort", () => {
          sawAbortSignal = true;
          resolve();
        });
      });
      throw new AggregateError("egress_timeout", "aborted", 504);
    },
  });
  await assert.rejects(
    () =>
      slowTransferEgress.fetch({
        url: `${ORIGIN_A}/api/public/community/avatar.jpg`,
        policy: { kind: "community", verifiedOrigin: ORIGIN_A },
        maxBytes: 1024,
        timeoutMs: 60,
      }),
    (err: unknown) => err instanceof AggregateError && err.code === "egress_timeout",
  );
  assert.equal(sawAbortSignal, true, "Total wall-clock timeout must abort in-flight transport");

  // Check media framing and dimensions against encoded images and silent video samples.
  const okJpeg = buildValidJpeg(800, 600);
  const okPng = buildValidPng(64, 64);
  // 64 by 64 black frames from libwebp and a progressive JPEG encoder.
  const okWebp = Buffer.from(
    "UklGRjoAAABXRUJQVlA4IC4AAACQAwCdASpAAEAAPpFIoEwlpCMiIggAsBIJaQAAEDdTUAV4hbkAAP74zvV4AAAA",
    "base64",
  );
  const progressive = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAx" +
    "NDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIy" +
    "MjIyMjIyMjL/wgARCABAAEADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/9oA" +
    "DAMBAAIQAxAAAAGfgAAAAAAAAAAAAAAA/8QAFBABAAAAAAAAAAAAAAAAAAAAYP/aAAgBAQABBQIB/8QAFBEBAAAAAAAAAAAAAAAA" +
    "AAAAQP/aAAgBAwEBPwEH/8QAFBEBAAAAAAAAAAAAAAAAAAAAQP/aAAgBAgEBPwEH/8QAFBABAAAAAAAAAAAAAAAAAAAAYP/aAAgB" +
    "AQAGPwIB/8QAFBABAAAAAAAAAAAAAAAAAAAAYP/aAAgBAQABPyEB/9oADAMBAAIAAwAAABAAAAAAAAAAAAAAAAD/xAAUEQEAAAAA" +
    "AAAAAAAAAAAAAABA/9oACAEDAQE/EAf/xAAUEQEAAAAAAAAAAAAAAAAAAABA/9oACAECAQE/EAf/xAAUEAEAAAAAAAAAAAAAAAAA" +
    "AABg/9oACAEBAAE/EAH/2Q==",
    "base64",
  );
  assert.deepEqual(validateImageBytes(progressive), { mediaType: "image/jpeg", width: 64, height: 64 });
  for (const extended of [false, true]) {
    assert.throws(() => validateImageBytes(buildStubWebp(64, 64, extended)),
      (err: unknown) => err instanceof AggregateError && err.code === "invalid_webp_structure");
  }
  const okMp4 = buildValidMp4(720, 1280);
  assert.deepEqual(validateImageBytes(okJpeg), { mediaType: "image/jpeg", width: 800, height: 600 });
  assert.deepEqual(validateImageBytes(okPng), { mediaType: "image/png", width: 64, height: 64 });
  assert.deepEqual(validateImageBytes(okWebp), { mediaType: "image/webp", width: 64, height: 64 });
  assert.deepEqual(validateMp4Bytes(okMp4), { width: 720, height: 1280, brand: "isom" });
  assert.throws(
    () => validateImageBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])),
    (err: unknown) => err instanceof AggregateError && err.code === "invalid_image_structure",
  );
  // Conflicting duplicate SOF dimensions in JPEG must fail closed!
  const dupSofJpeg = new Uint8Array(
    Buffer.concat([
      Buffer.from(okJpeg.subarray(0, 84)), // SOI + DQT + first SOF0 (800x600)
      Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0x00, 0x01, 0x00, 0x01, 0x01, 0x11, 0x00]), // second SOF0 (256x256)
      Buffer.from(okJpeg.subarray(84)),
    ]),
  );
  assert.throws(
    () => validateImageBytes(dupSofJpeg),
    (err: unknown) => err instanceof AggregateError && err.code === "invalid_jpeg_structure",
  );
  // PR2-R3 #10: Truncated 640x480 JPEG with only 2 entropy bytes (or missing AC DHT) MUST fail closed!
  const truncatedJpeg = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xdb, 0x00, 0x43, 0x00, ...new Array<number>(64).fill(16),
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xc4, 0x00, 0x14, 0x00, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00,
    0xff, 0xc4, 0x00, 0x14, 0x10, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0x00, 0x00, // only 2 bytes for 4800 MCUs!
    0xff, 0xd9,
  ]);
  assert.throws(
    () => validateImageBytes(truncatedJpeg),
    (err: unknown) => err instanceof AggregateError && err.code === "invalid_jpeg_structure",
  );
  const truncatedProgressive = Buffer.from(truncatedJpeg);
  truncatedProgressive[truncatedProgressive.indexOf(Buffer.from([0xff, 0xc0])) + 1] = 0xc2;
  assert.throws(() => validateImageBytes(truncatedProgressive),
    (err: unknown) => err instanceof AggregateError && err.code === "invalid_jpeg_structure");
  // Fake PNG with zero CRC & bogus IDAT bytes must fail closed!
  const fakePng = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 8, 0, 0, 0, 8, 8, 2, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 4, 0x49, 0x44, 0x41, 0x54, 1, 2, 3, 4, 0, 0, 0, 0,
    0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0, 0, 0, 0,
  ]);
  assert.throws(
    () => validateImageBytes(fakePng),
    (err: unknown) => err instanceof AggregateError && err.code === "invalid_png_structure",
  );
  // Bare WebP VP8X canvas without an image bitstream must fail closed!
  const bareVp8x = new Uint8Array([
    ...Buffer.from("RIFF", "latin1"), 22, 0, 0, 0,
    ...Buffer.from("WEBP", "latin1"),
    ...Buffer.from("VP8X", "latin1"), 10, 0, 0, 0,
    0, 0, 0, 0, 63, 0, 0, 63, 0, 0,
  ]);
  assert.throws(
    () => validateImageBytes(bareVp8x),
    (err: unknown) => err instanceof AggregateError && err.code === "invalid_webp_structure",
  );
  assert.throws(
    () => validateImageBytes(buildValidJpeg(5000, 5000)),
    (err: unknown) => err instanceof AggregateError && err.code === "image_dimensions_exceeded",
  );
  assert.throws(
    () => validateMp4Bytes(Buffer.from("00000010ftypisom00000008moov")),
    (err: unknown) => err instanceof AggregateError && err.code === "video_mp4_container_invalid",
  );
  // Stub MP4 carrying only tkhd without mdia/stbl/video samples must fail closed!
  const stubTkhdMp4 = (() => {
    const mk = (t: string, p: Uint8Array) => {
      const o = new Uint8Array(8 + p.byteLength);
      new DataView(o.buffer).setUint32(0, o.byteLength, false);
      o.set(Buffer.from(t, "latin1"), 4);
      o.set(p, 8);
      return o;
    };
    const tk = new Uint8Array(84);
    new DataView(tk.buffer).setUint32(76, 720 << 16, false);
    new DataView(tk.buffer).setUint32(80, 1280 << 16, false);
    return new Uint8Array(Buffer.concat([
      mk("ftyp", Buffer.from("isom\0\0\0\0", "latin1")),
      mk("moov", mk("trak", mk("tkhd", tk))),
      mk("mdat", new Uint8Array([1, 2, 3, 4])),
    ]));
  })();
  assert.throws(
    () => validateMp4Bytes(stubTkhdMp4),
    (err: unknown) => err instanceof AggregateError && err.code === "video_mp4_container_invalid",
  );
  assert.throws(
    () => validateMp4Bytes(buildValidMp4(5000, 3000)),
    (err: unknown) => err instanceof AggregateError && err.code === "video_dimensions_exceeded",
  );
  // PR2-R3 #10: Classic MP4 whose sample starts at the LAST byte of mdat (extending past mdat end) MUST fail closed!
  const overrunMp4 = new Uint8Array(okMp4);
  const stcoIdx = Buffer.from(overrunMp4).indexOf(Buffer.from("stco", "latin1"));
  assert.ok(stcoIdx > 0);
  const mdatStart = Buffer.from(overrunMp4).indexOf("mdat") - 4;
  const view = new DataView(overrunMp4.buffer);
  view.setUint32(stcoIdx + 12, mdatStart + view.getUint32(mdatStart) - 1);
  assert.throws(
    () => validateMp4Bytes(overrunMp4),
    (err: unknown) => err instanceof AggregateError && err.code === "video_mp4_container_invalid",
  );
  // PR2-R3 #10: Fragmented MP4 with trun claiming sampleCount=1 without sample sizes or valid mdat span MUST fail closed,
  // while a valid fragmented MP4 with trex/tfhd/trun inside mdat succeeds!
  const badMp4 = (bytes: Uint8Array) => assert.throws(
    () => validateMp4Bytes(bytes),
    (err: unknown) => err instanceof AggregateError && err.code === "video_mp4_container_invalid",
  );
  const overfull = Buffer.from(okMp4);
  overfull.writeUInt32BE(2, overfull.indexOf("stsc") + 16);
  badMp4(overfull);
  const truncatedSps = Buffer.from(okMp4);
  truncatedSps.writeUInt16BE(4, truncatedSps.indexOf("avcC") + 10);
  badMp4(truncatedSps);
  const missingSize = fragmentedMp4();
  missingSize.writeUInt32BE(0, missingSize.indexOf("tfhd") + 16);
  badMp4(missingSize);
  const invalidNal = fragmentedMp4();
  invalidNal.fill(0x41, invalidNal.indexOf("mdat") + 4, invalidNal.indexOf("mdat") + 16);
  badMp4(invalidNal);
  const invalidDescription = fragmentedMp4();
  invalidDescription.writeUInt32BE(2, invalidDescription.indexOf("trex") + 12);
  badMp4(invalidDescription);
  // A second traf without a base inherits the previous data end. Its
  // positive offset would land inside mdat only if misread from moof.
  const inherited = fragmentedMp4();
  const moof = inherited.indexOf("moof") - 4;
  const traf = inherited.indexOf("traf") - 4;
  const mdat = inherited.indexOf("mdat") - 4;
  const second = Buffer.from(inherited.subarray(traf, mdat));
  second[second.indexOf("tfhd") + 5] = 0;
  inherited.writeUInt32BE(mdat - moof + second.length, moof);
  inherited.writeUInt32BE(mdat - moof + second.length + 8, inherited.indexOf("trun") + 12);
  second.writeUInt32BE(mdat - moof + second.length + 8, second.indexOf("trun") + 12);
  badMp4(Buffer.concat([inherited.subarray(0, mdat), second, inherited.subarray(mdat)]));
  assert.deepEqual(validateMp4Bytes(fragmentedMp4()), { width: 640, height: 360, brand: "isom" });

  // 5b. Recognition profile rejects zero namespace / zero providerBindingSha256 even with self-consistent hash (PR2-R2 #15, Neon #8).
  for (const zeroField of ["namespace", "providerBindingSha256"] as const) {
    const badRecPayload = {
      schema: "pirate.recognition-profile/1" as const,
      namespace: zeroField === "namespace" ? ZERO_BYTES32 : (`0x${"f".repeat(63)}1` as Hex),
      origin: "https://recognition.example.invalid",
      signer: REC_SIGNER,
      providerBindingSha256: zeroField === "providerBindingSha256" ? ZERO_BYTES32 : (`0x${"f".repeat(63)}2` as Hex),
    };
    const badRec = { ...badRecPayload, sha256: hashJson(badRecPayload) };
    const badCfgObj = {
      schema: "pirate.community-config/4" as const,
      chainId: 6343,
      directory: "0x1111111111111111111111111111111111111111" as Address,
      communityId: COMMUNITY_A,
      communityKey: COMMUNITY_KEY_A,
      installationId: INSTALL_A,
      configurationRevision: 1,
      postsContract: "0x2222222222222222222222222222222222222222" as Address,
      controller: CONTROLLER_A,
      publisher: PUBLISHER_A,
      operatorPayments: ZERO_ADDRESS,
      learningRecords: ZERO_ADDRESS,
      app: { label: "zero-rec", origin: ORIGIN_A },
      feed: { endpoint: `${ORIGIN_A}/api/feed`, signingKeyId: "k1" },
      policies: {
        admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
        moderationSigner: MOD_SIGNER,
        recognition: badRec,
      },
      publisherRevocations: [],
    };
    const badCfgBytes = Buffer.from(canonicalJson(badCfgObj), "utf8");
    assert.throws(
      () =>
        parseAndVerifyConfigManifest(badCfgBytes, {
          chainId: 6343,
          directoryAddress: "0x1111111111111111111111111111111111111111" as Address,
          postsAddress: "0x2222222222222222222222222222222222222222" as Address,
          communityId: COMMUNITY_A,
          communityKey: COMMUNITY_KEY_A,
          installationId: INSTALL_A,
          configRevision: 1n,
          controller: CONTROLLER_A,
          publisher: PUBLISHER_A,
          operatorPayments: ZERO_ADDRESS,
          learningRecords: ZERO_ADDRESS,
          originSha256: sha256Hex(ORIGIN_A),
          manifestSha256: sha256Hex(badCfgBytes),
          eventBlockNumber: 98n,
        }),
      (err: unknown) =>
        err instanceof AggregateError &&
        err.code === "invalid_bytes32" &&
        err.message.includes("Zero bytes32 forbidden"),
    );
  }

  // 6. RPC 4444 classifier does NOT treat arbitrary block number 4444 as pruned state (Finding 9).
  assert.equal(classifyRpcError({ code: 4444, message: "pruned" }), "pruned_4444");
  assert.equal(classifyRpcError(new Error("RPC error 4444: historical state pruned")), "pruned_4444");
  assert.equal(classifyRpcError(new Error("block 4444 execution reverted")), "fatal");
  assert.equal(classifyRpcError(new Error("limit of 10000 logs exceeded")), "results");
  assert.equal(classifyRpcError(new Error("block range is too wide")), "span");

  // 7. UnixFS CIDv1 verification, 44.1 kHz MP3 -> 48 kHz normalization, zero-digest & NUL-byte rejection (Finding 18).
  const mp3_44100 = buildSyntheticMp3(44_100, 300);
  const probed = probeMp3Audio48k(mp3_44100);
  assert.equal(probed.sourceSampleRateHz, 44_100);
  assert.equal(probed.frames, 300);
  assert.equal(probed.samples48k, Number((300n * 1152n * 48_000n) / 44_100n));
  const audioUri = (await computeIpfsUnixfsUri(mp3_44100)).uri;
  const checkedBlob = await verifyIpfsBytes({
    uri: audioUri,
    expectedSha256: sha256Hex(mp3_44100),
    bytes: mp3_44100,
    maxBytes: 1024 * 1024,
    expectedByteLength: mp3_44100.byteLength,
  });
  assert.equal(checkedBlob.sha256, sha256Hex(mp3_44100));

  // Verify zero evidenceSha256 and escaped \u0000 NUL in song title are rejected BEFORE Postgres!
  const postsAddrTest = `0x${"4".repeat(40)}` as Address;
  const dirAddrTest = `0x${"3".repeat(40)}` as Address;
  const recProf = buildRecognitionProfile();
  const baseSongObj = {
    schema: "pirate.community-post/4",
    chainId: 6343,
    postsContract: postsAddrTest,
    communityId: COMMUNITY_A,
    postId: SONG_POST_A,
    authorId: AUTHOR_A,
    kind: "song",
    revision: 1,
    configurationRevision: 1,
    publishedAt: 1_766_660_000,
    title: "Valid Song",
    language: "en",
    rating: "general",
    media: [{ role: "audio", uri: audioUri, sha256: sha256Hex(mp3_44100), byteLength: mp3_44100.byteLength, mediaType: "audio/mpeg" }],
    registration: { status: "absent", reason: "deferred_for_launch" },
    admission: {
      policyVersion: CATALOG_OWNER_POLICY_VERSION,
      policySha256: CATALOG_OWNER_POLICY_HASH,
      decision: "publish",
      rating: "general",
      coverDisplayed: false,
      evidenceSha256: `0x${"9".repeat(64)}` as Hex,
      automatedContent: "deferred",
      declarationSource: "operator_declared",
    },
    terms: { revision: 1, allowsDerivatives: true },
    recognition: {
      namespace: recProf.namespace,
      profileSha256: recProf.sha256,
      intentSha256: `0x${"1".repeat(64)}` as Hex,
      reservationId: `0x${"2".repeat(64)}` as Hex,
      recordingId: `0x${"3".repeat(64)}` as Hex,
    },
  };
  const badZeroEvidence = Buffer.from(
    canonicalJson({ ...baseSongObj, admission: { ...baseSongObj.admission, evidenceSha256: ZERO_BYTES32 } }),
    "utf8",
  );
  const badSongUri = (await computeIpfsUnixfsUri(badZeroEvidence)).uri;
  assert.throws(
    () =>
      parseAndVerifySongManifest(badZeroEvidence, {
        chainId: 6343,
        postsContract: postsAddrTest,
        communityId: COMMUNITY_A,
        postId: SONG_POST_A,
        authorId: AUTHOR_A,
        revision: 1n,
        configurationRevision: 1n,
        manifestSha256: sha256Hex(badZeroEvidence),
        manifestUri: badSongUri,
        issuingConfig: {
          admissionVersion: CATALOG_OWNER_POLICY_VERSION,
          admissionSha256: CATALOG_OWNER_POLICY_HASH,
          recognitionNamespace: recProf.namespace,
          recognitionProfileSha256: recProf.sha256,
        },
      }),
    (err: unknown) => err instanceof AggregateError && err.code === "invalid_bytes32",
  );
  const badNulTitle = Buffer.from(
    canonicalJson({ ...baseSongObj, title: "Bad\u0000Title" }),
    "utf8",
  );
  const badNulUri = (await computeIpfsUnixfsUri(badNulTitle)).uri;
  assert.throws(
    () =>
      parseAndVerifySongManifest(badNulTitle, {
        chainId: 6343,
        postsContract: postsAddrTest,
        communityId: COMMUNITY_A,
        postId: SONG_POST_A,
        authorId: AUTHOR_A,
        revision: 1n,
        configurationRevision: 1n,
        manifestSha256: sha256Hex(badNulTitle),
        manifestUri: badNulUri,
        issuingConfig: {
          admissionVersion: CATALOG_OWNER_POLICY_VERSION,
          admissionSha256: CATALOG_OWNER_POLICY_HASH,
          recognitionNamespace: recProf.namespace,
          recognitionProfileSha256: recProf.sha256,
        },
      }),
    (err: unknown) => err instanceof AggregateError && err.code === "invalid_text",
  );

  // 8. Verified IPFS cache hit NEVER rewrites file; createFileBlobStorage writes atomically via temp+rename (Finding 21).
  const tmpBlobRoot = await mkdtemp(join(tmpdir(), "pirate-agg-blob-"));
  try {
    const fileStore = createFileBlobStorage(tmpBlobRoot);
    let putCalls = 0;
    const countedStore = {
      pathOf: (k: string) => fileStore.pathOf(k),
      get: (k: string) => fileStore.get(k),
      put: async (k: string, b: Uint8Array) => {
        putCalls++;
        return fileStore.put(k, b);
      },
    };
    const gwOrigin = "https://ipfs.filebase.io";
    const ipfsEgress = createEgressClient({
      lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
      transport: async () => ({ status: 200, headers: {}, body: mp3_44100 }),
    });
    const missFetch = await fetchVerifiedIpfsBlob({
      uri: audioUri,
      expectedSha256: sha256Hex(mp3_44100),
      maxBytes: 1024 * 1024,
      egress: ipfsEgress,
      blobStore: countedStore,
      gatewayOrigins: [gwOrigin],
    });
    assert.equal(missFetch.fromCache, false);
    assert.equal(putCalls, 1);
    const hitFetch = await fetchVerifiedIpfsBlob({
      uri: audioUri,
      expectedSha256: sha256Hex(mp3_44100),
      maxBytes: 1024 * 1024,
      egress: ipfsEgress,
      blobStore: countedStore,
      gatewayOrigins: [gwOrigin],
    });
    assert.equal(hitFetch.fromCache, true);
    assert.equal(putCalls, 1, "Verified cache hit must NEVER rewrite the final file");
  } finally {
    await rm(tmpBlobRoot, { recursive: true, force: true });
  }

  // 9. ControllerTransferCleared alone emits no hold; outbound link builders reject malformed IDs (Finding 3).
  const clearedLog = encodeDirLog(
    dirAddrTest, 100n, bh(100), tx("1"), 0, 0,
    "ControllerTransferCleared",
    { communityId: COMMUNITY_A },
    [{ type: "uint64" }],
    [1n],
  );
  assert.equal(extractAdverseHoldFromTipLog("directory", { topics: clearedLog.topics, data: clearedLog.data }), null);

  const linkCtx = {
    deploymentId: "megaeth-6343-v1",
    canonicalOrigin: ORIGIN_A,
    httpsVerified: true,
    chainId: 6343,
    postsAddress: postsAddrTest,
    communityId: COMMUNITY_A,
    features: { study: true, karaoke: true, dance: true, rewards: true, live: true, videos: true },
  };
  const validSongDecision = {
    deploymentId: "megaeth-6343-v1",
    communityId: COMMUNITY_A,
    postId: SONG_POST_A,
    kind: "song" as const,
    visible: true,
    mediaAllowed: true,
    artworkAllowed: true,
    displayedRev: 1n,
    manifestSha256: ZERO_BYTES32,
    deadlineMs: 2_000_000_000_000,
  };
  assert.throws(
    () => buildSongUrl(linkCtx, "0xbad" as Hex, validSongDecision, 1_000_000_000_000),
    (err: unknown) => err instanceof AggregateError && err.code === "invalid_bytes32",
  );
  assert.throws(
    () =>
      buildAuthorUrl(
        linkCtx,
        "not-bytes32" as Hex,
        {
          deploymentId: "megaeth-6343-v1",
          communityId: COMMUNITY_A,
          authorId: AUTHOR_A,
          visible: true,
          deadlineMs: 2_000_000_000_000,
        },
        1_000_000_000_000,
      ),
    (err: unknown) => err instanceof AggregateError && err.code === "invalid_bytes32",
  );
  assert.throws(
    () =>
      buildPracticeUrls(linkCtx, {
        postId: "0x1234" as Hex,
        songDecision: validSongDecision,
        catalogState: "published",
        activities: { study: true, karaoke: true, dance: true },
        drawDecision: {
          deploymentId: "megaeth-6343-v1",
          communityId: COMMUNITY_A,
          postId: SONG_POST_A,
          songKey: ZERO_BYTES32,
          visible: false,
          deadlineMs: null,
        },
        nowMs: 1_000_000_000_000,
      }),
    (err: unknown) => err instanceof AggregateError && err.code === "invalid_bytes32",
  );
});

test("Phase 1 PR #2: Dual-source chain ingestion, pin checks, emitter/sibling/state reconciliation, 4444 failover, tip watcher, hydration, backing-song recovery, and reorgs", async (t) => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    t.skip("DATABASE_URL not set");
    return;
  }
  const iso = await openIsolatedTestDatabase(dbUrl);
  const pool: PgPool = iso.pool;
  t.after(async () => {
    await iso.close();
  });

  const rawRegistry = await readFile(new URL("../config/deployments.v1.json", import.meta.url), "utf8");
  const registry = parseDeploymentRegistry(rawRegistry);
  const prod6343 = registry.deployments.find((d): d is AdmittedDeploymentConfig => d.enabled);
  assert.ok(prod6343);

  const dirCode = "0x6001600055" as Hex;
  const postsCode = "0x6002600055" as Hex;
  const hnsRegCode = "0x6003600055" as Hex;
  const baseLow = buildSyntheticLowStartDeployment(prod6343, 98n);
  // Posts starts at 99 while Directory starts at 98 so we test capped Directory-only first cycle + Posts pre-start check (Finding 1)!
  const dep: AdmittedDeploymentConfig = {
    ...baseLow,
    directory: { ...baseLow.directory, deploymentBlock: 98n, runtimeHash: keccak256(dirCode) },
    posts: { ...baseLow.posts, deploymentBlock: 99n, runtimeHash: keccak256(postsCode) },
  };
  await admitDeployment(pool, dep);

  const primary = new SyntheticChainSource({
    name: "primary-rpc",
    providerGroup: "provider-alpha",
    chainId: 6343,
    genesisHash: dep.genesisHash,
    directoryAddress: dep.directory.address,
    directoryCode: dirCode,
    directoryStartBlock: 98n,
    postsAddress: dep.posts.address,
    postsCode,
    postsStartBlock: 99n,
  });
  const secondary = new SyntheticChainSource({
    name: "secondary-archive",
    providerGroup: "provider-beta",
    chainId: 6343,
    genesisHash: dep.genesisHash,
    directoryAddress: dep.directory.address,
    directoryCode: dirCode,
    directoryStartBlock: 98n,
    postsAddress: dep.posts.address,
    postsCode,
    postsStartBlock: 99n,
  });
  primary.defaultCodes.set(HNS_REGISTRY.toLowerCase(), hnsRegCode);
  secondary.defaultCodes.set(HNS_REGISTRY.toLowerCase(), hnsRegCode);

  assert.throws(
    () =>
      assertIndependentSources({
        primary,
        secondary: new SyntheticChainSource({
          name: "dup",
          providerGroup: "PROVIDER-ALPHA",
          chainId: 6343,
          genesisHash: dep.genesisHash,
          directoryAddress: dep.directory.address,
          directoryCode: dirCode,
          postsAddress: dep.posts.address,
          postsCode,
        }),
      }),
    (err: unknown) => err instanceof AggregateError && err.code === "dual_source_same_provider_group",
  );

  // Build real IPFS manifests & verified media blobs.
  const cfg1 = buildCanonicalConfigManifest({
    chainId: 6343,
    directory: dep.directory.address,
    postsContract: dep.posts.address,
    communityKey: COMMUNITY_KEY_A,
    communityId: COMMUNITY_A,
    installationId: INSTALL_A,
    configurationRevision: 1,
    controller: CONTROLLER_A,
    publisher: PUBLISHER_A,
    origin: ORIGIN_A,
  });
  const cfg1Uri = (await computeIpfsUnixfsUri(cfg1.bytes)).uri;

  const cfg2 = buildCanonicalConfigManifest({
    chainId: 6343,
    directory: dep.directory.address,
    postsContract: dep.posts.address,
    communityKey: COMMUNITY_KEY_A,
    communityId: COMMUNITY_A,
    installationId: INSTALL_A,
    configurationRevision: 2,
    controller: CONTROLLER_A,
    publisher: PUBLISHER_B,
    origin: ORIGIN_A,
    revocations: [{ postsContract: dep.posts.address, publisher: PUBLISHER_A, fromBlock: "100" }],
  });
  const cfg2Uri = (await computeIpfsUnixfsUri(cfg2.bytes)).uri;

  const mp3Bytes = buildSyntheticMp3(44_100, 400);
  const mp3Uri = (await computeIpfsUnixfsUri(mp3Bytes)).uri;
  const mp4Bytes = buildValidMp4(720, 1280);
  const mp4Uri = (await computeIpfsUnixfsUri(mp4Bytes)).uri;
  const song1Doc = {
    schema: "pirate.community-post/4",
    chainId: 6343,
    postsContract: dep.posts.address,
    communityId: COMMUNITY_A,
    postId: SONG_POST_A,
    authorId: AUTHOR_A,
    kind: "song",
    revision: 1,
    configurationRevision: 1,
    publishedAt: 1_766_660_100,
    title: "Testnet Track One",
    language: "en",
    rating: "general",
    media: [
      { role: "audio", uri: mp3Uri, sha256: sha256Hex(mp3Bytes), byteLength: mp3Bytes.byteLength, mediaType: "audio/mpeg" },
    ],
    registration: { status: "absent", reason: "deferred_for_launch" },
    admission: {
      policyVersion: CATALOG_OWNER_POLICY_VERSION,
      policySha256: CATALOG_OWNER_POLICY_HASH,
      decision: "publish",
      rating: "general",
      coverDisplayed: false,
      evidenceSha256: `0x${"4".repeat(64)}` as Hex,
      automatedContent: "deferred",
      declarationSource: "operator_declared",
    },
    terms: { revision: 1, allowsDerivatives: true },
    recognition: {
      namespace: cfg1.recognition!.namespace,
      profileSha256: cfg1.recognition!.sha256,
      intentSha256: `0x${"1".repeat(64)}` as Hex,
      reservationId: `0x${"2".repeat(64)}` as Hex,
      recordingId: `0x${"3".repeat(64)}` as Hex,
    },
  };
  const song1Bytes = Buffer.from(canonicalJson(song1Doc), "utf8");
  const song1Sha = sha256Hex(song1Bytes);
  const song1Uri = (await computeIpfsUnixfsUri(song1Bytes)).uri;

  // Song rev 2 whose bytes will initially be unavailable on IPFS (SPEC line 817 song 'missing' recovery!).
  const song2Doc = { ...song1Doc, revision: 2, title: "Testnet Track Two" };
  const song2Bytes = Buffer.from(canonicalJson(song2Doc), "utf8");
  const song2Sha = sha256Hex(song2Bytes);
  const song2Uri = (await computeIpfsUnixfsUri(song2Bytes)).uri;

  const video1Doc = {
    chainId: 6343,
    postsContract: dep.posts.address,
    communityId: COMMUNITY_A,
    postId: VIDEO_POST_1,
    authorId: AUTHOR_A,
    kind: 1,
    revision: 1,
    configurationRevision: 1,
    schema: "pirate.community-video/1",
    visibility: "public",
    video: { uri: mp4Uri, byteLength: mp4Bytes.byteLength, sha256: sha256Hex(mp4Bytes), mediaType: "video/mp4" },
    song: {
      postId: SONG_POST_A,
      manifestSha256: song1Sha,
      revision: 1,
      audioSha256: sha256Hex(mp3Bytes),
      startSample: 0,
      durationSamples: 288_000,
      sampleRate: 48_000,
    },
    clip: "song",
    referenceId: null,
  };
  const video1Bytes = Buffer.from(canonicalJson(video1Doc), "utf8");
  const video1Sha = sha256Hex(video1Bytes);
  const video1Uri = (await computeIpfsUnixfsUri(video1Bytes)).uri;

  const videoHideDoc = {
    chainId: 6343,
    postsContract: dep.posts.address,
    communityId: COMMUNITY_A,
    postId: VIDEO_POST_1,
    authorId: AUTHOR_A,
    kind: 1,
    revision: 2,
    configurationRevision: 1,
    schema: "pirate.community-video/1",
    visibility: "hidden",
  };
  const videoHideBytes = Buffer.from(canonicalJson(videoHideDoc), "utf8");
  const videoHideSha = sha256Hex(videoHideBytes);
  const videoHideUri = (await computeIpfsUnixfsUri(videoHideBytes)).uri;

  const gatewayOrigin = "https://ipfs.filebase.io";
  const ipfsMap = new Map<string, Uint8Array>();
  for (const [uri, bytes] of [
    [cfg1Uri, cfg1.bytes],
    [cfg2Uri, cfg2.bytes],
    [mp3Uri, mp3Bytes],
    [mp4Uri, mp4Bytes],
    [song1Uri, song1Bytes],
    [video1Uri, video1Bytes],
    [videoHideUri, videoHideBytes],
  ] as const) {
    ipfsMap.set(`/ipfs/${uri.slice(7)}`, bytes);
  }
  const ipfsEgress = createEgressClient({
    lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async ({ url }): Promise<EgressResponse> => {
      const bytes = ipfsMap.get(url.pathname);
      if (!bytes) return { status: 404, headers: {}, body: new Uint8Array() };
      return { status: 200, headers: { "content-type": "application/octet-stream" }, body: bytes };
    },
  });
  const blobStore = createMemoryBlobStorage();

  // Block 97 (pre-start anchor) & Block 98 (Directory registration + cfg1 + RegistryAdmitted + Web2Verified + HnsAttached + ListingChanged).
  const block97: SyntheticBlockSpec = { number: 97n, hash: bh(97), parentHash: bh(96), timestampSec: 1_766_660_097, receipts: [] };
  const originASha = sha256Hex(ORIGIN_A);
  const block98: SyntheticBlockSpec = {
    number: 98n,
    hash: bh(98),
    parentHash: bh(97),
    timestampSec: 1_766_660_098,
    receipts: [
      {
        transactionHash: tx("a9801"),
        blockNumber: 98n,
        blockHash: bh(98),
        transactionIndex: 0,
        status: "success",
        logs: [
          encodeDirLog(
            dep.directory.address, 98n, bh(98), tx("a9801"), 0, 0,
            "RegistryAdmitted",
            { registry: HNS_REGISTRY },
            [{ type: "tuple", components: [{ name: "runtimeCodeHash", type: "bytes32" }, { name: "sourceCommit", type: "bytes20" }, { name: "abiSha256", type: "bytes32" }] }],
            [{ runtimeCodeHash: keccak256(hnsRegCode), sourceCommit: `0x${"1".repeat(40)}`, abiSha256: `0x${"2".repeat(64)}` }],
          ),
        ],
      },
      {
        transactionHash: tx("a9802"),
        blockNumber: 98n,
        blockHash: bh(98),
        transactionIndex: 1,
        status: "success",
        logs: [
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("a9802"), 1, 0, "CommunityRegistered", { communityId: COMMUNITY_A, registry: ZERO_ADDRESS }, [{ type: "bytes32" }], [ZERO_BYTES32]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("a9802"), 1, 1, "CommunityBound", { communityId: COMMUNITY_A }, [{ type: "tuple", components: [{ name: "communityKey", type: "bytes32" }, { name: "installationId", type: "bytes32" }] }], [{ communityKey: COMMUNITY_KEY_A, installationId: INSTALL_A }]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("a9802"), 1, 2, "OriginConfigured", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "tuple", components: [{ name: "sha256Digest", type: "bytes32" }, { name: "revision", type: "uint64" }, { name: "controllerRevision", type: "uint64" }] }], [1n, { sha256Digest: originASha, revision: 1n, controllerRevision: 1n }]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("a9802"), 1, 3, "ConfigurationPublished", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "string" }], [1n, CONTROLLER_A, PUBLISHER_A, ZERO_ADDRESS, ZERO_ADDRESS, cfg1.sha256, cfg1Uri]),
        ],
      },
      {
        transactionHash: tx("a9803"),
        blockNumber: 98n,
        blockHash: bh(98),
        transactionIndex: 2,
        status: "success",
        logs: [
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("a9803"), 2, 0, "ListingChanged", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "bool" }, { type: "bytes32" }], [1n, true, ZERO_BYTES32]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("a9803"), 2, 1, "Web2Verified", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "tuple", components: [{ name: "originRevision", type: "uint64" }, { name: "controllerRevision", type: "uint64" }, { name: "observedAt", type: "uint64" }, { name: "validUntil", type: "uint64" }, { name: "evidenceSha256", type: "bytes32" }] }], [1n, { originRevision: 1n, controllerRevision: 1n, observedAt: 1_766_660_050n, validUntil: 1_766_760_050n, evidenceSha256: `0x${"5".repeat(64)}` }]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("a9803"), 2, 2, "Web2ProofGenerationAccepted", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "uint64" }], [1n, 1n]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("a9803"), 2, 3, "HnsAttached", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "tuple", components: [{ name: "registry", type: "address" }, { name: "namespaceId", type: "bytes32" }, { name: "namespaceAuthorizationHash", type: "bytes32" }, { name: "namespaceAuthorizationRevision", type: "uint64" }, { name: "controllerRevision", type: "uint64" }, { name: "hnsHeight", type: "uint64" }, { name: "hnsBlockHash", type: "bytes32" }, { name: "observedAt", type: "uint64" }, { name: "validUntil", type: "uint64" }, { name: "evidenceSha256", type: "bytes32" }] }], [1n, { registry: HNS_REGISTRY, namespaceId: `0x${"7".repeat(64)}`, namespaceAuthorizationHash: `0x${"8".repeat(64)}`, namespaceAuthorizationRevision: 1n, controllerRevision: 1n, hnsHeight: 1000n, hnsBlockHash: `0x${"9".repeat(64)}`, observedAt: 1_766_660_050n, validUntil: 1_766_700_050n, evidenceSha256: `0x${"6".repeat(64)}` }]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("a9803"), 2, 4, "HnsProofGenerationAccepted", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "uint64" }], [1n, 1n]),
        ],
      },
    ],
  };

  // Block 99 (Posts enters scope + VerificationRolesChanged rotating BOTH verifiers).
  const block99: SyntheticBlockSpec = {
    number: 99n,
    hash: bh(99),
    parentHash: bh(98),
    timestampSec: 1_766_660_099,
    receipts: [
      {
        transactionHash: tx("a9901"),
        blockNumber: 99n,
        blockHash: bh(99),
        transactionIndex: 0,
        status: "success",
        logs: [
          encodeDirLog(dep.directory.address, 99n, bh(99), tx("a9901"), 0, 0, "VerificationRolesChanged", {}, [{ type: "address" }, { type: "address" }, { type: "address" }], [VERIFIER_WEB2_NEW, VERIFIER_HNS_NEW, LISTING_AUTH]),
        ],
      },
    ],
  };

  // Block 100 (Song rev 1 + Video rev 1 published).
  const block100: SyntheticBlockSpec = {
    number: 100n,
    hash: bh(100),
    parentHash: bh(99),
    timestampSec: 1_766_660_100,
    receipts: [
      {
        transactionHash: tx("a10001"),
        blockNumber: 100n,
        blockHash: bh(100),
        transactionIndex: 0,
        status: "success",
        logs: [
          encodePostsLog(dep.posts.address, 100n, bh(100), tx("a10001"), 0, 0, {
            communityId: COMMUNITY_A, postId: SONG_POST_A, authorId: AUTHOR_A,
            kindCode: 0, revision: 1n, configurationRevision: 1n,
            manifestSha256: song1Sha, manifestUri: song1Uri,
          }),
          encodePostsLog(dep.posts.address, 100n, bh(100), tx("a10001"), 0, 1, {
            communityId: COMMUNITY_A, postId: VIDEO_POST_1, authorId: AUTHOR_A,
            kindCode: 1, revision: 1n, configurationRevision: 1n,
            manifestSha256: video1Sha, manifestUri: video1Uri,
          }),
        ],
      },
    ],
  };

  for (const b of [block97, block98]) {
    primary.addBlock(b);
    secondary.addBlock(b);
  }

  // Finding 8: safe === tip (latest === 98, safe === 98) MUST wait for confirmations and never publish at tip!
  const waitRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(waitRes.status, "waiting_for_confirmations");
  assert.equal(
    (await pool.query<{ served_block: string | null }>(`SELECT served_block FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]?.served_block,
    null,
  );

  // Add blocks 99, 100 (safe=100) AND an unconfirmed tip block 101 (so safe < latest!).
  for (const b of [block99, block100]) {
    primary.addBlock(b, true);
    secondary.addBlock(b, true);
  }
  primary.addUnconfirmedTip(101n, bh(101), bh(100), 1_766_660_101);
  secondary.addUnconfirmedTip(101n, bh(101), bh(100), 1_766_660_101);

  // Finding 1: Capped Directory-only first cycle (block 98 only) checks Directory pins,
  // then when block 99 enters Posts scope with bad pre-start Posts code at block 98 it MUST freeze!
  const cap98 = await syncDeploymentCycle(pool, dep, { primary, secondary }, { maxBlocksPerCycle: 1n });
  assert.equal(cap98.status, "synced");
  assert.equal(cap98.servedBlock, 98n);

  // Temporarily inject non-empty Posts code at block 98 (postsStart - 1) on BOTH sources -> MUST freeze!
  primary.blocks.set(98n, { ...block98, codeOverrides: new Map([[dep.posts.address.toLowerCase(), postsCode]]) });
  secondary.blocks.set(98n, { ...block98, codeOverrides: new Map([[dep.posts.address.toLowerCase(), postsCode]]) });
  const badPostsPreRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(badPostsPreRes.status, "frozen");
  assert.equal(badPostsPreRes.freezeReason, "posts_code_before_start");
  // Restore clean block 98 and reopen cleanly at safe block 98 via fenced recovery helper (Finding 10)!
  primary.blocks.set(98n, block98);
  secondary.blocks.set(98n, block98);
  primary.safeBlockNumber = 98n;
  secondary.safeBlockNumber = 98n;
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });
  primary.safeBlockNumber = 100n;
  secondary.safeBlockNumber = 100n;

  // Finding 9: Single-source 4444 on getCode (and adaptive window + log failover) fails over cleanly to archive!
  primary.prunedCodeAtBlock = 98n;
  primary.maxLogWindow = 1n;
  const sync100 = await syncDeploymentCycle(pool, dep, { primary, secondary }, { scanOptions: { initialWindowBlocks: 10n } });
  assert.equal(sync100.status, "synced");
  assert.equal(sync100.servedBlock, 100n);
  assert.equal(sync100.usedArchiveFailover, true);
  primary.prunedCodeAtBlock = null;
  primary.maxLogWindow = null;

  // Verify worker_pending_jobs were staged atomically with the scan batch (Finding 17)!
  assert.equal(
    (await pool.query(`SELECT 1 FROM worker_pending_jobs WHERE deployment_id = $1 AND job_kind = 'config_hydrate' AND status = 'pending'`, [dep.deploymentId])).rowCount,
    1,
  );
  assert.equal(
    (await pool.query(`SELECT 1 FROM worker_pending_jobs WHERE deployment_id = $1 AND job_kind = 'post_hydrate' AND status = 'pending'`, [dep.deploymentId])).rowCount,
    2,
  );

  // Finding 16: Hydrate Video rev 1 FIRST while community config policy is still 'pending' (so backing song
  // has displayed_rev=NULL!) -> video hydrates as immutably 'ok' with displayed_rev=NULL (NOT permanently suppressed),
  // then config backup fails transiently (Finding 15: stays 'missing', NOT 'invalid'!), then config backup succeeds,
  // song hydrates, AND BOTH song AND video automatically become displayed_rev=1!
  const vidBeforePolicy = await hydratePendingPostRevisions(pool, {
    deploymentId: dep.deploymentId,
    egress: ipfsEgress,
    blobStore,
    gatewayOrigins: [gatewayOrigin],
    nowMs: 1_766_660_200_000,
  });
  assert.equal(vidBeforePolicy.hydrated, 1, "Valid video rev 1 must hydrate immutably during policy gap");
  const vidDuringGap = (
    await pool.query<{ displayed_rev: string | null; recovery_state: string }>(
      `SELECT displayed_rev::text AS displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`,
      [dep.deploymentId, VIDEO_POST_1],
    )
  ).rows[0]!;
  assert.equal(vidDuringGap.displayed_rev, null, "Video stays withheld while policy/song pending");

  // Finding 15: Failed off-host backup defers config without marking it invalid; retry succeeds!
  let failBackupOnce = true;
  let backupCount = 0;
  const cfgFailBackup = await hydratePendingConfigRevisions(pool, {
    deploymentId: dep.deploymentId,
    egress: ipfsEgress,
    blobStore,
    gatewayOrigins: [gatewayOrigin],
    nowMs: 1_766_660_200_000,
    retryBackoffMs: 100,
    backupConfigManifest: async () => {
      if (failBackupOnce) {
        failBackupOnce = false;
        throw new Error("backup bucket temporarily unavailable");
      }
      backupCount++;
    },
  });
  assert.equal(cfgFailBackup.deferred, 1);
  assert.equal(cfgFailBackup.invalid, 0);
  assert.equal(
    (await pool.query<{ validation_state: string }>(`SELECT validation_state FROM config_revisions WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 1`, [dep.deploymentId, COMMUNITY_A])).rows[0]?.validation_state,
    "missing",
    "Failed backup must leave valid config missing, never invalid",
  );

  // Retry after backoff -> succeeds!
  const cfgOk = await hydratePendingConfigRevisions(pool, {
    deploymentId: dep.deploymentId,
    egress: ipfsEgress,
    blobStore,
    gatewayOrigins: [gatewayOrigin],
    nowMs: 1_766_660_200_200,
    backupConfigManifest: async () => {
      backupCount++;
    },
  });
  assert.equal(cfgOk.hydrated, 1);
  assert.equal(backupCount, 1);

  // Now hydrate Song rev 1 -> BOTH song AND dependent video rev 1 automatically recover to displayed_rev=1!
  const songOk = await hydratePendingPostRevisions(pool, {
    deploymentId: dep.deploymentId,
    egress: ipfsEgress,
    blobStore,
    gatewayOrigins: [gatewayOrigin],
    nowMs: 1_766_660_200_300,
  });
  assert.equal(songOk.hydrated, 1);
  const postsAfterRecovery = await pool.query<{ post_id: Hex; displayed_rev: string | null; recovery_state: string }>(
    `SELECT post_id, displayed_rev::text AS displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 ORDER BY kind ASC`,
    [dep.deploymentId],
  );
  assert.deepEqual(postsAfterRecovery.rows, [
    { post_id: SONG_POST_A, displayed_rev: "1", recovery_state: "ok" },
    { post_id: VIDEO_POST_1, displayed_rev: "1", recovery_state: "ok" },
  ]);

  // Finding 21: Concurrent shared blob_objects insert across two transactions with the same new digest succeeds cleanly!
  const sharedDigest = sha256Hex("shared-concurrent-blob-bytes");
  await Promise.all([
    withTransaction(pool, (client) =>
      upsertVerifiedBlobInTx(client, dep.deploymentId, COMMUNITY_A, {
        ownerKind: "artwork",
        ownerId: SONG_POST_A,
        ownerRev: 1n,
        storageKey: sharedDigest,
        sha256: sharedDigest,
        cid: null,
        mediaType: "image/jpeg",
        byteLength: 27,
        storagePath: `mem://${sharedDigest}`,
      }),
    ),
    withTransaction(pool, (client) =>
      upsertVerifiedBlobInTx(client, dep.deploymentId, COMMUNITY_A, {
        ownerKind: "community_cover",
        ownerId: COMMUNITY_A,
        ownerRev: 1n,
        storageKey: sharedDigest,
        sha256: sharedDigest,
        cid: null,
        mediaType: "image/jpeg",
        byteLength: 27,
        storagePath: `mem://${sharedDigest}`,
      }),
    ),
  ]);

  // Finding 11: Tip watcher pass records unconfirmed delist hold at block 101, rejects same-height replacement
  // during scan, and rejects delayed/overtaken concurrent passes!
  const tip101WithDelist: SyntheticBlockSpec = {
    number: 101n,
    hash: bh(101, "1"),
    parentHash: bh(100),
    timestampSec: 1_766_660_101,
    receipts: [
      {
        transactionHash: tx("a101del"),
        blockNumber: 101n,
        blockHash: bh(101, "1"),
        transactionIndex: 0,
        status: "success",
        logs: [
          encodeDirLog(dep.directory.address, 101n, bh(101, "1"), tx("a101del"), 0, 0, "ListingChanged", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "bool" }, { type: "bytes32" }], [2n, false, ZERO_BYTES32]),
        ],
      },
    ],
  };
  primary.blocks.set(101n, tip101WithDelist);
  secondary.blocks.set(101n, tip101WithDelist);

  // Finding 4 (tip watcher wrong emitter): rogue emitter log rejected without advancing last_ok_at!
  primary.extraLogsAtBlock.set(101n, [
    { ...tip101WithDelist.receipts[0]!.logs[0]!, address: ROGUE_CONTRACT },
  ]);
  const rogueTipRes = await runTipWatcherPass(pool, dep, primary, { nowMs: 1_766_660_201_000 });
  assert.equal(rogueTipRes.status, "parent_mismatch");
  assert.equal(rogueTipRes.reason, "log_emitter_mismatch");
  primary.extraLogsAtBlock.clear();

  // Normal tip watcher pass at T=202_000 records block-101 delist hold and stamps observedAtMs=202_000.
  const tipPassOk = await runTipWatcherPass(pool, dep, primary, { nowMs: 1_766_660_202_000 });
  assert.equal(tipPassOk.status, "ok");
  assert.equal(tipPassOk.recordedHolds, 1);

  // Finding 11 (delayed pass overtaken by newer pass): pass starts at T=201_000 (older than 202_000) -> stale_pass!
  const staleTipPass = await runTipWatcherPass(pool, dep, primary, { nowMs: 1_766_660_201_500 });
  assert.equal(staleTipPass.status, "stale_pass");

  // Finding 11 (same-height empty-log branch replacement mid-scan): fails closed with tip_replaced_during_scan!
  primary.onGetLogsHook = () => {
    primary.blocks.set(101n, { number: 101n, hash: bh(101, "9"), parentHash: bh(100), timestampSec: 1_766_660_101, receipts: [] });
  };
  const replacedTipPass = await runTipWatcherPass(pool, dep, primary, { nowMs: 1_766_660_203_000 });
  assert.equal(replacedTipPass.status, "parent_mismatch");
  assert.equal(replacedTipPass.reason, "tip_replaced_during_scan");
  primary.onGetLogsHook = null;
  primary.blocks.set(101n, tip101WithDelist);

  // Finding 17 (SPEC line 817 song 'missing' recovery) + Finding 6 (numeric ancestor 101 vs 99):
  // Block 101: cfg rev 2 (revoking PUBLISHER_A) + song rev 2 (unavailable IPFS bytes -> 'missing' -> stays recovered on rev 1 when not revoked; here let's test block 101 song rev 2 BEFORE block 102 revoking cfg rev 2!).
  const block101: SyntheticBlockSpec = {
    number: 101n,
    hash: bh(101),
    parentHash: bh(100),
    timestampSec: 1_766_660_101,
    receipts: [
      {
        transactionHash: tx("a101s2"),
        blockNumber: 101n,
        blockHash: bh(101),
        transactionIndex: 0,
        status: "success",
        logs: [
          encodePostsLog(dep.posts.address, 101n, bh(101), tx("a101s2"), 0, 0, {
            communityId: COMMUNITY_A, postId: SONG_POST_A, authorId: AUTHOR_A,
            kindCode: 0, revision: 2n, configurationRevision: 1n,
            manifestSha256: song2Sha, manifestUri: song2Uri,
          }),
        ],
      },
    ],
  };
  const block102A: SyntheticBlockSpec = {
    number: 102n,
    hash: bh(102, "1"),
    parentHash: bh(101),
    timestampSec: 1_766_660_102,
    receipts: [
      {
        transactionHash: tx("a102cfg2"),
        blockNumber: 102n,
        blockHash: bh(102, "1"),
        transactionIndex: 0,
        status: "success",
        logs: [
          encodeDirLog(dep.directory.address, 102n, bh(102, "1"), tx("a102cfg2"), 0, 0, "OriginConfigured", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "tuple", components: [{ name: "sha256Digest", type: "bytes32" }, { name: "revision", type: "uint64" }, { name: "controllerRevision", type: "uint64" }] }], [2n, { sha256Digest: originASha, revision: 1n, controllerRevision: 1n }]),
          encodeDirLog(dep.directory.address, 102n, bh(102, "1"), tx("a102cfg2"), 0, 1, "ConfigurationPublished", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "string" }], [2n, CONTROLLER_A, PUBLISHER_B, ZERO_ADDRESS, ZERO_ADDRESS, cfg2.sha256, cfg2Uri]),
        ],
      },
    ],
  };
  for (const b of [block101, block102A]) {
    primary.addBlock(b, true);
    secondary.addBlock(b, true);
  }
  primary.addUnconfirmedTip(103n, bh(103, "1"), bh(102, "1"), 1_766_660_103);
  secondary.addUnconfirmedTip(103n, bh(103, "1"), bh(102, "1"), 1_766_660_103);

  // Sync through 101 first (capped to 1 block) to verify SPEC line 817 song 'missing' recovery!
  const sync101 = await syncDeploymentCycle(pool, dep, { primary, secondary }, { maxBlocksPerCycle: 1n });
  assert.equal(sync101.status, "synced");
  assert.equal(sync101.servedBlock, 101n);
  // Orphaned block-101 delist hold (hash bh(101,"1") vs canonical bh(101)) must clear cleanly!
  assert.equal(sync101.resolvedHolds, 1);

  // Song rev 2 bytes are unavailable on IPFS -> marks 'missing' and falls back to earlier validated rev 1 ('recovered')!
  const missingS2 = await hydratePendingPostRevisions(pool, {
    deploymentId: dep.deploymentId,
    egress: ipfsEgress,
    blobStore,
    gatewayOrigins: [gatewayOrigin],
    nowMs: 1_766_660_205_000,
    retryBackoffMs: 100,
  });
  assert.equal(missingS2.deferred, 1);
  const songRecRow = (
    await pool.query<{ displayed_rev: string | null; recovery_state: string }>(
      `SELECT displayed_rev::text AS displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`,
      [dep.deploymentId, SONG_POST_A],
    )
  ).rows[0]!;
  assert.equal(songRecRow.displayed_rev, "1", "Missing newest song rev 2 must recover to earlier validated rev 1 (SPEC.md:817)");
  assert.equal(songRecRow.recovery_state, "recovered");

  // Now sync 102A (blocks 98..102 persisted; only 102 will be replaced -> Finding 6 MUST pick ancestor 101, NOT 99!).
  const sync102A = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(sync102A.status, "synced");
  assert.equal(sync102A.servedBlock, 102n);

  // Finding 6: A merely lagging safe tag (safe=101 < scanned=102) whose hashes STILL match canonical chain
  // returns stale_safe_head without triggering a false reorg!
  primary.safeBlockNumber = 101n;
  secondary.safeBlockNumber = 101n;
  const lagSafeRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(lagSafeRes.status, "stale_safe_head");
  primary.safeBlockNumber = 102n;
  secondary.safeBlockNumber = 102n;

  // Hydrate cfg2 -> PUBLISHER_A revoked at block 100 -> song AND dependent video suppressed!
  await hydratePendingConfigRevisions(pool, {
    deploymentId: dep.deploymentId,
    egress: ipfsEgress,
    blobStore,
    gatewayOrigins: [gatewayOrigin],
    nowMs: 1_766_660_206_000,
  });
  assert.equal(
    (await pool.query<{ displayed_rev: string | null }>(`SELECT displayed_rev::text AS displayed_rev FROM posts WHERE deployment_id = $1 AND post_id = $2`, [dep.deploymentId, VIDEO_POST_1])).rows[0]?.displayed_rev,
    null,
  );

  // Finding 6 (numeric ancestor order): replace ONLY block 102 (blocks 98..101 stay identical) ->
  // MUST pick ancestor 101 (NOT 99!) and persist pre-walk freeze!
  const block102B: SyntheticBlockSpec = { number: 102n, hash: bh(102, "2"), parentHash: bh(101), timestampSec: 1_766_660_102, receipts: [] };
  primary.blocks.set(102n, block102B);
  secondary.blocks.set(102n, block102B);
  primary.blocks.set(103n, { number: 103n, hash: bh(103, "2"), parentHash: bh(102, "2"), timestampSec: 1_766_660_103, receipts: [] });
  secondary.blocks.set(103n, { number: 103n, hash: bh(103, "2"), parentHash: bh(102, "2"), timestampSec: 1_766_660_103, receipts: [] });

  const reorg101 = await syncDeploymentCycle(pool, dep, { primary, secondary }, { ancestorWalkPageSize: 2 });
  assert.equal(reorg101.status, "reorg_rolled_back");
  assert.equal(reorg101.ancestorBlockNumber, 101n, "Numeric DESC ancestor walk must pick 101, not lexicographic 99");
  assert.equal(reorg101.ancestorBlockHash, bh(101));

  // Unfreeze via fenced recovery helper (Finding 10), then verify song & video restored!
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });
  const songAfterReorg = (
    await pool.query<{ displayed_rev: string | null }>(`SELECT displayed_rev::text AS displayed_rev FROM posts WHERE deployment_id = $1 AND post_id = $2`, [dep.deploymentId, SONG_POST_A])
  ).rows[0]!;
  assert.equal(songAfterReorg.displayed_rev, "1");
  const vidAfterReorg = (
    await pool.query<{ displayed_rev: string | null }>(`SELECT displayed_rev::text AS displayed_rev FROM posts WHERE deployment_id = $1 AND post_id = $2`, [dep.deploymentId, VIDEO_POST_1])
  ).rows[0]!;
  assert.equal(vidAfterReorg.displayed_rev, "1", "Reorging away revoking cfg2 restores backing song and dependent video");

  // Finding 9 (damaged persisted scan_ranges on idle cycle): corrupt scan_ranges -> idle cycle freezes!
  await syncDeploymentCycle(pool, dep, { primary, secondary }); // syncs empty 102B
  await pool.query(
    `DELETE FROM scan_ranges WHERE deployment_id = $1 AND contract_address = $2 AND to_block = 102`,
    [dep.deploymentId, dep.posts.address],
  );
  const damagedIdleRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(damagedIdleRes.status, "frozen");
  assert.equal(damagedIdleRes.freezeReason, "scan_range_coverage_gap");

  // Restore missing range & reopen cleanly.
  await pool.query(
    `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
     VALUES ($1,$2,102,102,$3,$3,0,TRUE)`,
    [dep.deploymentId, dep.posts.address, bh(102, "2")],
  );
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });

  // Finding 4 (duplicate logIndex in receipt & missing sibling log) + Finding 5 (on-chain state reconciliation mismatch):
  const block103Events: SyntheticBlockSpec = {
    number: 103n,
    hash: bh(103, "3"),
    parentHash: bh(102, "2"),
    timestampSec: 1_766_660_103,
    receipts: [
      {
        transactionHash: tx("a103sib"),
        blockNumber: 103n,
        blockHash: bh(103, "3"),
        transactionIndex: 0,
        status: "success",
        logs: [
          encodePostsLog(dep.posts.address, 103n, bh(103, "3"), tx("a103sib"), 0, 0, {
            communityId: COMMUNITY_A, postId: VIDEO_POST_1, authorId: AUTHOR_A,
            kindCode: 1, revision: 2n, configurationRevision: 1n,
            manifestSha256: videoHideSha, manifestUri: videoHideUri,
          }),
          encodeDirLog(dep.directory.address, 103n, bh(103, "3"), tx("a103sib"), 0, 1, "ListingChanged", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "bool" }, { type: "bytes32" }], [2n, false, ZERO_BYTES32]),
        ],
      },
    ],
  };
  primary.addBlock(block103Events, true);
  secondary.addBlock(block103Events, true);
  primary.addUnconfirmedTip(104n, bh(104, "3"), bh(103, "3"), 1_766_660_104);
  secondary.addUnconfirmedTip(104n, bh(104, "3"), bh(103, "3"), 1_766_660_104);

  // 4a. Wrong emitter address in getLogs freezes with log_emitter_mismatch!
  const reopenAt102 = async () => {
    primary.safeBlockNumber = 102n;
    secondary.safeBlockNumber = 102n;
    await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });
    primary.safeBlockNumber = 103n;
    secondary.safeBlockNumber = 103n;
  };
  primary.extraLogsAtBlock.set(103n, [{ ...block103Events.receipts[0]!.logs[0]!, address: ROGUE_CONTRACT }]);
  const wrongEmitRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(wrongEmitRes.status, "frozen");
  assert.equal(wrongEmitRes.freezeReason, "log_emitter_mismatch");
  primary.extraLogsAtBlock.clear();
  await reopenAt102();

  // 4b. Duplicate logIndex in receipt freezes with receipt_duplicate_log_index!
  primary.duplicateReceiptIndexTxs.add(tx("a103sib"));
  secondary.duplicateReceiptIndexTxs.add(tx("a103sib"));
  const dupIdxRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(dupIdxRes.status, "frozen");
  assert.equal(dupIdxRes.freezeReason, "receipt_duplicate_log_index");
  primary.duplicateReceiptIndexTxs.clear();
  secondary.duplicateReceiptIndexTxs.clear();
  await reopenAt102();

  // 4c. Missing sibling Directory log omitted from BOTH getLogs calls freezes with receipt_sibling_log_missing!
  primary.omitLogKeysInGetLogs.add(`${tx("a103sib")}:1`);
  secondary.omitLogKeysInGetLogs.add(`${tx("a103sib")}:1`);
  const missSibRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(missSibRes.status, "frozen");
  assert.equal(missSibRes.freezeReason, "receipt_sibling_log_missing");
  primary.omitLogKeysInGetLogs.clear();
  secondary.omitLogKeysInGetLogs.clear();
  await reopenAt102();

  // 4d. Stale safe anchor hash mismatch (Finding 8) freezes with stale_safe_anchor_mismatch!
  primary.overrideSafeHeader = { number: 103n, hash: bh(103, "8"), parentHash: bh(102, "2"), timestampSec: 1_766_660_103 };
  const staleAnchorRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(staleAnchorRes.status, "frozen");
  assert.equal(staleAnchorRes.freezeReason, "stale_safe_anchor_mismatch");
  primary.overrideSafeHeader = null;
  await reopenAt102();

  // 5a. Skipped intermediate post revision (video rev 1 -> rev 3 skipping rev 2) freezes with post_revision_gap!
  const block103Gap: SyntheticBlockSpec = {
    number: 103n,
    hash: bh(103, "4"),
    parentHash: bh(102, "2"),
    timestampSec: 1_766_660_103,
    receipts: [
      {
        transactionHash: tx("a103gap"),
        blockNumber: 103n,
        blockHash: bh(103, "4"),
        transactionIndex: 0,
        status: "success",
        logs: [
          encodePostsLog(dep.posts.address, 103n, bh(103, "4"), tx("a103gap"), 0, 0, {
            communityId: COMMUNITY_A, postId: VIDEO_POST_1, authorId: AUTHOR_A,
            kindCode: 1, revision: 3n, configurationRevision: 1n,
            manifestSha256: videoHideSha, manifestUri: videoHideUri,
          }),
        ],
      },
    ],
  };
  primary.blocks.set(103n, block103Gap);
  secondary.blocks.set(103n, block103Gap);
  primary.blocks.set(104n, { number: 104n, hash: bh(104, "4"), parentHash: bh(103, "4"), timestampSec: 1_766_660_104, receipts: [] });
  secondary.blocks.set(104n, { number: 104n, hash: bh(104, "4"), parentHash: bh(103, "4"), timestampSec: 1_766_660_104, receipts: [] });
  const gapRevRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(gapRevRes.status, "frozen");
  assert.equal(gapRevRes.freezeReason, "post_revision_gap");
  primary.blocks.set(103n, block103Events);
  secondary.blocks.set(103n, block103Events);
  primary.blocks.set(104n, { number: 104n, hash: bh(104, "3"), parentHash: bh(103, "3"), timestampSec: 1_766_660_104, receipts: [] });
  secondary.blocks.set(104n, { number: 104n, hash: bh(104, "3"), parentHash: bh(103, "3"), timestampSec: 1_766_660_104, receipts: [] });
  // Recovery discards suspect unserved block-103 scan WHILE FROZEN and reopens cleanly at 102!
  await reopenAt102();

  // 5b. BOTH RPC histories omit ALL logs at block 103 while on-chain getPost / getCommunity reflect the hide/delist ->
  //     on-chain state reconciliation freezes with onchain_state_reconciliation_mismatch and withholds publication!
  primary.dropLogsAtBlock = 103n;
  secondary.dropLogsAtBlock = 103n;
  const stateMismatchRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(stateMismatchRes.status, "frozen");
  assert.equal(stateMismatchRes.freezeReason, "onchain_state_reconciliation_mismatch");
  assert.equal(
    (await pool.query<{ served_block: string | null }>(`SELECT served_block FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]?.served_block,
    "102",
    "State mismatch must withhold publication",
  );
  // A second empty scan at the same hash must stay frozen and require another refetch.
  await assert.rejects(
    () => reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary }),
    (err: unknown) => err instanceof AggregateError && err.code === "onchain_state_reconciliation_mismatch",
  );
  const failedRepair = await pool.query(
    `SELECT scanned_block::text, served_block::text, freeze_reason FROM deployments WHERE deployment_id = $1`,
    [dep.deploymentId],
  );
  assert.deepEqual(failedRepair.rows[0], {
    scanned_block: "103",
    served_block: "102",
    freeze_reason: "onchain_state_reconciliation_mismatch",
  });
  primary.dropLogsAtBlock = null;
  secondary.dropLogsAtBlock = null;

  // PR2-R2 #1: Same-hash recovery after restoring block 103 logs MUST discard the bad empty unserved suffix
  // while frozen, refetch block 103, reconcile, publish served_block=103 + unfreeze, AND apply the actual
  // COMMUNITY_A delist and VIDEO_POST_1 rev 2 hide before any later fork!
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });
  const afterSameHashRec = (
    await pool.query<{ served_block: string | null; freeze_reason: string | null }>(
      `SELECT served_block::text AS served_block, freeze_reason FROM deployments WHERE deployment_id = $1`,
      [dep.deploymentId],
    )
  ).rows[0]!;
  assert.equal(afterSameHashRec.served_block, "103", "Same-hash recovery must refetch and publish block 103");
  assert.equal(afterSameHashRec.freeze_reason, null);
  const commADelisted = (
    await pool.query<{ listed_at_block: boolean; listing_revision: string }>(
      `SELECT listed_at_block, listing_revision::text AS listing_revision FROM communities WHERE deployment_id = $1 AND community_id = $2`,
      [dep.deploymentId, COMMUNITY_A],
    )
  ).rows[0]!;
  assert.equal(commADelisted.listed_at_block, false, "Same-hash recovery must apply restored COMMUNITY_A delist");
  assert.equal(commADelisted.listing_revision, "2");
  await hydratePendingPostRevisions(pool, {
    deploymentId: dep.deploymentId,
    egress: ipfsEgress,
    blobStore,
    gatewayOrigins: [gatewayOrigin],
    nowMs: 1_766_660_208_000,
  });
  const vidHidden103 = (
    await pool.query<{ displayed_rev: string | null; recovery_state: string }>(
      `SELECT displayed_rev::text AS displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`,
      [dep.deploymentId, VIDEO_POST_1],
    )
  ).rows[0]!;
  assert.equal(vidHidden103.displayed_rev, null, "Same-hash recovery must apply restored video rev 2 hide");
  assert.equal(vidHidden103.recovery_state, "hidden");

  // Finding 15: Attempt to downgrade already-verified cfg1 via invalid write -> refused (applied=false)!
  const verBeforeRevTest = BigInt(
    (await pool.query<{ reconciliation_version: string }>(`SELECT reconciliation_version FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]!.reconciliation_version,
  );
  // Attempt to downgrade already-verified cfg1 via invalid write -> refused (applied=false, Finding 15)!
  const noDowngradeCfg1 = await commitFencedConfigHydration(pool, {
    deploymentId: dep.deploymentId,
    expectedReconciliationVersion: verBeforeRevTest,
    expectedBlockHash: bh(98),
    expectedTxHash: tx("a9802"),
    expectedLogIndex: 3,
    communityId: COMMUNITY_A,
    configRevision: 1n,
    rawManifestBytes: Buffer.from("corrupt"),
    validationState: "invalid",
    revocations: [],
  });
  assert.equal(noDowngradeCfg1.applied, false);
  assert.equal(noDowngradeCfg1.policyState, "ok");

  // Finding 7 & 10: Seed discovery watermark + observed digest + tombstone + moderation override on COMMUNITY_A,
  // then reorg ALL the way back before block 98 (pre-start rewind to block 97) ->
  // MUST succeed cleanly without FK error, preserve moderation_overrides, drop proof_authority_baselines,
  // and after reopening & re-scanning block 98 (with zero verifier rotations) restore BOTH baselines and live proof_authorities!
  await pool.query(
    `INSERT INTO community_generation_watermarks (deployment_id, community_id, generation, max_response_version, max_issued_at_ms, max_head_seq, max_compaction_floor_seq, retired)
     VALUES ($1,$2,$3,5,1766660200000,10,0,FALSE)`,
    [dep.deploymentId, COMMUNITY_A, GEN_1],
  );
  await pool.query(
    `INSERT INTO discovery_observed_event_digests (deployment_id, community_id, generation, event_seq, event_sha256)
     VALUES ($1,$2,$3,1,$4)`,
    [dep.deploymentId, COMMUNITY_A, GEN_1, `0x${"1".repeat(64)}`],
  );
  await pool.query(
    `INSERT INTO discovery_post_tombstones (deployment_id, community_id, generation, post_id, removed_at_seq, restored_at_seq)
     VALUES ($1,$2,$3,$4,1,NULL)`,
    [dep.deploymentId, COMMUNITY_A, GEN_1, SONG_POST_A],
  );
  await recordModerationOverride(pool, {
    deploymentId: dep.deploymentId,
    scopeKind: "community",
    communityId: COMMUNITY_A,
    targetId: COMMUNITY_A,
    action: "hide",
    reasonCode: "operator_audit_hold",
  });

  // Replace block 98 so common ancestor is pre-start block 97!
  const block98New: SyntheticBlockSpec = {
    number: 98n,
    hash: bh(98, "9"),
    parentHash: bh(97),
    timestampSec: 1_766_660_098,
    receipts: [],
  };
  const block99New: SyntheticBlockSpec = {
    number: 99n,
    hash: bh(99, "9"),
    parentHash: bh(98, "9"),
    timestampSec: 1_766_660_099,
    receipts: [],
  };
  primary.blocks.clear();
  secondary.blocks.clear();
  for (const src of [primary, secondary]) {
    src.blocks.set(0n, { number: 0n, hash: dep.genesisHash, parentHash: ZERO_BYTES32, timestampSec: 1_766_600_000, receipts: [] });
    src.blocks.set(97n, block97);
    src.blocks.set(98n, block98New);
    src.blocks.set(99n, block99New);
    src.safeBlockNumber = 98n;
    src.latestBlockNumber = 99n;
  }
  const preStartReorg = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(preStartReorg.status, "reorg_rolled_back");
  assert.equal(preStartReorg.ancestorBlockNumber, 97n, "Pre-start rollback must succeed cleanly even with watermarks & tombstones");
  assert.equal(
    (await pool.query(`SELECT 1 FROM communities WHERE deployment_id = $1`, [dep.deploymentId])).rowCount,
    0,
  );
  assert.equal(
    (await pool.query(`SELECT 1 FROM moderation_overrides WHERE deployment_id = $1`, [dep.deploymentId])).rowCount,
    1,
    "Moderation overrides must be preserved across rollback",
  );
  assert.equal(
    (await pool.query(`SELECT 1 FROM proof_authority_baselines WHERE deployment_id = $1`, [dep.deploymentId])).rowCount,
    0,
    "Orphaned proof_authority_baselines must be cleared on pre-start rewind",
  );

  // Reopen cleanly via fenced recovery helper and re-scan empty block 98 with zero verifier rotations ->
  // BOTH baselines AND live proof_authorities are cleanly re-established (Finding 10)!
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });
  const rescanAfterPreStart = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(rescanAfterPreStart.status, "synced");
  assert.equal(
    (await pool.query(`SELECT 1 FROM proof_authorities WHERE deployment_id = $1`, [dep.deploymentId])).rowCount,
    2,
    "Live proof_authorities must be restored after pre-start rewind without verifier rotations",
  );

  // Finding 17: Crash between commitScannedBlockBatch and publishSafeStateAndResolveHolds leaves pending reconcile_block job
  // and recovers cleanly on the next syncDeploymentCycle!
  const block99Safe = { ...block99New };
  primary.addBlock(block99Safe, true);
  secondary.addBlock(block99Safe, true);
  primary.addUnconfirmedTip(100n, bh(100, "9"), bh(99, "9"), 1_766_660_100);
  secondary.addUnconfirmedTip(100n, bh(100, "9"), bh(99, "9"), 1_766_660_100);
  const curVer = BigInt(
    (await pool.query<{ reconciliation_version: string }>(`SELECT reconciliation_version FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]!.reconciliation_version,
  );
  await commitScannedBlockBatch(pool, {
    deploymentId: dep.deploymentId,
    expectedReconciliationVersion: curVer,
    headers: [{ blockNumber: 99n, blockHash: bh(99, "9"), parentHash: bh(98, "9"), blockTimestampSec: 1_766_660_099 }],
    rawLogs: [],
    scanRanges: [
      { contractAddress: dep.directory.address, fromBlock: 99n, toBlock: 99n, fromBlockHash: bh(99, "9"), toBlockHash: bh(99, "9"), logCount: 0 },
      { contractAddress: dep.posts.address, fromBlock: 99n, toBlock: 99n, fromBlockHash: bh(99, "9"), toBlockHash: bh(99, "9"), logCount: 0 },
    ],
    pendingJobs: [
      { jobKind: "reconcile_block", communityId: ZERO_BYTES32, targetId: "99", targetRev: 0n, blockNumber: 99n, blockHash: bh(99, "9"), txHash: ZERO_BYTES32, logIndex: 0 },
    ],
  });
  const recoveredCrash = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(recoveredCrash.status, "synced");
  assert.equal(recoveredCrash.servedBlock, 99n);
  assert.equal(
    (await pool.query<{ status: string }>(`SELECT status FROM worker_pending_jobs WHERE deployment_id = $1 AND job_kind = 'reconcile_block' AND block_number = 99`, [dep.deploymentId])).rows[0]?.status,
    "done",
  );
});

test("Phase 1 PR #2: Discovery poller (eligibility/moderation, moving clock, HTTP 200 drift invalidation, silent meta drift, real profiles wire format, song artwork & community image fencing)", async (t) => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    t.skip("DATABASE_URL not set");
    return;
  }
  const iso = await openIsolatedTestDatabase(dbUrl);
  const pool: PgPool = iso.pool;
  t.after(async () => {
    await iso.close();
  });

  const rawRegistry = await readFile(new URL("../config/deployments.v1.json", import.meta.url), "utf8");
  const registry = parseDeploymentRegistry(rawRegistry);
  const prod6343 = registry.deployments.find((d): d is AdmittedDeploymentConfig => d.enabled);
  assert.ok(prod6343);
  const dep = buildSyntheticLowStartDeployment(prod6343, 98n);
  await admitDeployment(pool, dep);

  let fakeNowMs = 1_766_660_400_000;
  const NOW_SEC = Math.floor(fakeNowMs / 1000);
  const cfgShaA = `0x${"3".repeat(64)}` as Hex;
  const cfgShaB = `0x${"4".repeat(64)}` as Hex;
  const cfgShaC = `0x${"5".repeat(64)}` as Hex;
  const manifestShaSong = `0x${"c".repeat(64)}` as Hex;
  const manifestShaVid = `0x${"f".repeat(64)}` as Hex;
  const songKeyA = songKeyOf({ chainId: 6343, posts: dep.posts.address, communityId: COMMUNITY_A, postId: SONG_POST_A });

  const artPngV1 = buildValidPng(64, 64, 0x11);
  const artShaV1 = sha256Hex(artPngV1);
  const artPngV2 = buildValidPng(64, 64, 0x22);
  const artShaV2 = sha256Hex(artPngV2);
  const avatarJpegV1 = buildValidJpeg(400, 400, 0x11);
  const avatarJpegV2 = buildValidJpeg(400, 400, 0x22);
  const coverJpegV1 = buildValidJpeg(800, 400, 0x33);

  await pool.query(
    `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
     VALUES ($1, 100, $2, $3, $4, TRUE)`,
    [dep.deploymentId, bh(100), ZERO_BYTES32, NOW_SEC - 10],
  );
  await pool.query(
    `UPDATE deployments
        SET scanned_block = 100, scanned_block_hash = $2,
            reconciled_block = 100, reconciled_block_hash = $2, reconciled_block_ts = $3,
            served_block = 100, served_block_hash = $2, served_block_ts = $3
      WHERE deployment_id = $1`,
    [dep.deploymentId, bh(100), NOW_SEC - 10],
  );
  await pool.query(
    `UPDATE tip_watcher_state
        SET observed_tip_block = 100, observed_tip_hash = $2, covered_from_block = 98,
            last_ok_at = to_timestamp($3::double precision), observed_at_ms = $4, last_error = NULL
      WHERE deployment_id = $1`,
    [dep.deploymentId, bh(100), (fakeNowMs - 2_000) / 1000, fakeNowMs - 2_000],
  );
  await pool.query(
    `INSERT INTO proof_authorities (deployment_id, proof_type, verifier, generation, invalidated_at, block_number)
     VALUES ($1,'web2',$2,1,0,98), ($1,'hns',$2,1,0,98)`,
    [dep.deploymentId, VERIFIER_INIT],
  );
  // Community A: healthy Web2; Community B: HNS-only; Community C: Web2 but hidden by moderation_overrides!
  await pool.query(
    `INSERT INTO communities (
       deployment_id, community_id, community_key, installation_id, controller, publisher,
       origin_url, origin_sha256, origin_revision, controller_revision, config_revision, config_sha256, config_uri,
       listed_at_block, listing_revision,
       web2_verified_at_block, web2_revision, web2_accepted_gen, web2_observed_at, web2_valid_until,
       web2_bound_origin_rev, web2_bound_controller_rev,
       hns_verified_at_block, hns_revision, hns_accepted_gen, hns_observed_at, hns_valid_until,
       hns_bound_controller_rev, hns_registry, hns_registry_valid,
       policy_state
     ) VALUES
       ($1,$2,$3,$4,$5,$6,$7,$8,1,1,1,$9,'ipfs://bafy-test3-cfg-a',TRUE,1, TRUE,1,1,$10,$11,1,1, FALSE,0,0,NULL,NULL,0,NULL,FALSE, 'ok'),
       ($1,$12,$13,$14,$5,$6,$15,$16,1,1,1,$17,'ipfs://bafy-test3-cfg-b',TRUE,1, FALSE,0,0,NULL,NULL,0,0, TRUE,1,1,$10,$18,1,$19,TRUE, 'ok'),
       ($1,$20,$21,$22,$5,$6,$23,$24,1,1,1,$25,'ipfs://bafy-test3-cfg-c',TRUE,1, TRUE,1,1,$10,$11,1,1, FALSE,0,0,NULL,NULL,0,NULL,FALSE, 'ok')`,
    [
      dep.deploymentId,
      COMMUNITY_A, COMMUNITY_KEY_A, INSTALL_A, CONTROLLER_A, PUBLISHER_A,
      ORIGIN_A, sha256Hex(ORIGIN_A), cfgShaA, NOW_SEC - 100, NOW_SEC + 86_400,
      COMMUNITY_B, COMMUNITY_KEY_B, INSTALL_B, ORIGIN_B, sha256Hex(ORIGIN_B), cfgShaB,
      NOW_SEC + 3_600, HNS_REGISTRY,
      COMMUNITY_C, COMMUNITY_KEY_C, INSTALL_C, ORIGIN_C, sha256Hex(ORIGIN_C), cfgShaC,
    ],
  );
  await recordModerationOverride(pool, {
    deploymentId: dep.deploymentId,
    scopeKind: "community",
    communityId: COMMUNITY_C,
    targetId: COMMUNITY_C,
    action: "hide",
    reasonCode: "policy_hide",
  });
  await withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO config_revisions (
         deployment_id, community_id, config_revision, block_number, block_hash, tx_hash,
         tx_index, log_index, publisher, controller, origin_url, origin_sha256,
         origin_revision, controller_revision, manifest_uri, manifest_sha256, validation_state
       ) VALUES ($1,$2,1,100,$3,$4,0,0,$5,$6,$7,$8,1,1,'ipfs://bafy-test3-cfg-a',$9,'ok')`,
      [
        dep.deploymentId,
        COMMUNITY_A,
        bh(100),
        tx("c3001"),
        PUBLISHER_A,
        CONTROLLER_A,
        ORIGIN_A,
        sha256Hex(ORIGIN_A),
        cfgShaA,
      ],
    );
    await client.query(
      `INSERT INTO posts (
         deployment_id, community_id, post_id, song_key, author_id, kind,
         chain_latest_rev, displayed_rev, recovery_state, first_block_number, first_tx_index, first_log_index, first_block_ts
       ) VALUES ($1,$2,$3,$4,$5,'song',1,1,'ok',100,0,1,$6)`,
      [dep.deploymentId, COMMUNITY_A, SONG_POST_A, songKeyA, AUTHOR_A, NOW_SEC - 10],
    );
    await client.query(
      `INSERT INTO post_revisions (
         deployment_id, community_id, post_id, revision, config_revision,
         block_number, block_hash, tx_hash, tx_index, log_index,
         manifest_uri, manifest_sha256, rating, hydration_state
       ) VALUES ($1,$2,$3,1,1,100,$4,$5,0,1,'ipfs://bafy-test3-song-a',$6,'general','ok')`,
      [dep.deploymentId, COMMUNITY_A, SONG_POST_A, bh(100), tx("p3001"), manifestShaSong],
    );
  });

  const bindingObj = (commId: Hex, installId: Hex, cfgSha: Hex, origin: string) => ({
    chainId: 6343,
    directoryAddress: dep.directory.address,
    postsAddress: dep.posts.address,
    communityId: commId,
    installationId: installId,
    configurationRevision: "1",
    configurationSha256: cfgSha,
    controllerRevision: "1",
    originRevision: "1",
    canonicalOrigin: origin,
  });

  const featuresA = { study: true, karaoke: true, dance: false, rewards: true, live: true, videos: true };
  let currentAvatarUrl: string | null = "/api/public/community/avatar.jpg";
  let currentArtworkSha: Hex = artShaV1;
  let currentArtworkBytes: Uint8Array = artPngV1;
  let currentAvatarBytes: Uint8Array = avatarJpegV1;
  const displayA = () => ({
    name: "Community A",
    description: "Public songs.",
    lang: "en",
    dir: "ltr",
    avatarUrl: currentAvatarUrl,
    coverUrl: null,
    reportUrl: `${ORIGIN_A}/report`,
  });

  let httpHits = 0;
  let forceSilentFeatureDrift = false;
  let forceHttp200GenDrift = false;
  let transitAdvanceMs = 0;
  let emitAuthorsRev = 2;
  let omitAuthorB = false;
  let activeGen = GEN_1;
  let respVer = 1n;
  let snapSeq = 0;

  const mockEgress = createEgressClient({
    lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async ({ url }): Promise<EgressResponse> => {
      httpHits++;
      if (transitAdvanceMs > 0) {
        fakeNowMs += transitAdvanceMs;
      }
      if (url.pathname === "/api/public/community/avatar.jpg") {
        return { status: 200, headers: { "content-type": "image/jpeg" }, body: currentAvatarBytes };
      }
      if (url.pathname === "/api/public/community/cover.jpg") {
        return { status: 200, headers: { "content-type": "image/jpeg" }, body: coverJpegV1 };
      }
      if (url.pathname === `/api/public/posts/${SONG_POST_A}/artwork`) {
        return { status: 200, headers: { "content-type": "image/png" }, body: currentArtworkBytes };
      }
      if (url.pathname === "/api/public/authors") {
        const ids = (url.searchParams.get("ids") ?? "").split(",");
        assert.ok(ids.length <= 32, "Authors request must never exceed 32 IDs");
        assert.ok(url.toString().length <= 2048, "Authors URL must fit within 2048 chars");
        const longBio = "Singer bio ".repeat(60).trim(); // > 600 chars, valid <= 2000 Unicode code points!
        const avHash = "a".repeat(64);
        const cvHash = "b".repeat(64);
        const profiles = ids
          .filter((id) => !(omitAuthorB && id === AUTHOR_B))
          .map((id) => ({
            schema: "pirate.community-profile/1",
            communityId: COMMUNITY_A,
            authorId: id,
            revision: emitAuthorsRev,
            displayName: id === AUTHOR_A ? `Artist A rev ${emitAuthorsRev}` : "Artist B",
            bio: longBio,
            avatarRef: `/api/public/authors/${id}/media/avatar/${avHash}.png`,
            coverRef: id === AUTHOR_A ? `/api/public/authors/${id}/media/cover/${cvHash}.png` : null,
          }));
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              schema: "pirate.community-profile-list/1",
              communityId: COMMUNITY_A,
              profiles,
            }),
          ),
        };
      }

      const mode = url.searchParams.get("mode");
      if (mode === "snapshot") {
        respVer++;
        snapSeq++;
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              schema: "pirate.community-discovery/1",
              mode: "snapshot",
              binding: bindingObj(COMMUNITY_A, INSTALL_A, cfgShaA, ORIGIN_A),
              generation: activeGen,
              snapshotId: `snap-${snapSeq}`,
              baseSeq: "10",
              headSeq: "10",
              compactionFloorSeq: "0",
              responseVersion: respVer.toString(),
              offset: 0,
              totalCount: 1,
              issuedAtMs: fakeNowMs,
              expiresAtMs: fakeNowMs + 30_000,
              complete: true,
              nextCursor: null,
              features: featuresA,
              communityDisplay: displayA(),
              posts: [
                {
                  postId: SONG_POST_A,
                  songKey: songKeyA,
                  kind: "song",
                  chainRevision: "1",
                  manifestSha256: manifestShaSong,
                  visible: true,
                  withdrawn: false,
                  lostFiles: false,
                  catalogState: "published",
                  titleOverride: null,
                  artistOverride: "Band A",
                  hasArtwork: true,
                  artworkSha256: currentArtworkSha,
                  approvedForDisplay: true,
                  activities: { study: true, karaoke: true, dance: false },
                  expiresAtMs: null,
                },
              ],
              livePostsComplete: true,
              livePosts: [],
              openDrawsComplete: true,
              openDraws: [],
            }),
          ),
        };
      }

      // Delta mode
      const since = BigInt(url.searchParams.get("since") ?? "0");
      respVer++;
      if (forceHttp200GenDrift) {
        forceHttp200GenDrift = false;
        activeGen = GEN_2;
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              schema: "pirate.community-discovery/1",
              mode: "delta",
              binding: bindingObj(COMMUNITY_A, INSTALL_A, cfgShaA, ORIGIN_A),
              generation: GEN_2, // drifted generation on HTTP 200!
              since: since.toString(),
              seq: since.toString(),
              headSeq: since.toString(),
              compactionFloorSeq: "0",
              responseVersion: respVer.toString(),
              hasMore: false,
              issuedAtMs: fakeNowMs,
              expiresAtMs: fakeNowMs + 30_000,
              features: featuresA,
              communityDisplay: displayA(),
              events: [],
              livePostsComplete: true,
              livePosts: [],
              openDrawsComplete: true,
              openDraws: [],
            }),
          ),
        };
      }
      if (forceSilentFeatureDrift) {
        forceSilentFeatureDrift = false;
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              schema: "pirate.community-discovery/1",
              mode: "delta",
              binding: bindingObj(COMMUNITY_A, INSTALL_A, cfgShaA, ORIGIN_A),
              generation: activeGen,
              since: since.toString(),
              seq: since.toString(),
              headSeq: since.toString(),
              compactionFloorSeq: "0",
              responseVersion: respVer.toString(),
              hasMore: false,
              issuedAtMs: fakeNowMs,
              expiresAtMs: fakeNowMs + 30_000,
              features: { ...featuresA, karaoke: false }, // silent feature change WITHOUT meta_replaced!
              communityDisplay: displayA(),
              events: [],
              livePostsComplete: true,
              livePosts: [],
              openDrawsComplete: true,
              openDraws: [],
            }),
          ),
        };
      }

      return {
        status: 200,
        headers: {},
        body: Buffer.from(
          JSON.stringify({
            schema: "pirate.community-discovery/1",
            mode: "delta",
            binding: bindingObj(COMMUNITY_A, INSTALL_A, cfgShaA, ORIGIN_A),
            generation: activeGen,
            since: since.toString(),
            seq: since.toString(),
            headSeq: since.toString(),
            compactionFloorSeq: "0",
            responseVersion: respVer.toString(),
            hasMore: false,
            issuedAtMs: fakeNowMs,
            expiresAtMs: fakeNowMs + 30_000,
            features: featuresA,
            communityDisplay: displayA(),
            events: [],
            livePostsComplete: true,
            livePosts: [],
            openDrawsComplete: true,
            openDraws: [],
          }),
        ),
      };
    },
  });

  const poller = createDiscoveryPoller({ egress: mockEgress, clock: () => fakeNowMs });

  // Finding 2: HNS-only Community B AND moderation-hidden Community C MUST be skipped (0 HTTP hits),
  // while healthy Web2 Community A polls cleanly (and Moving Clock transit advance of +250ms succeeds — Finding 12!).
  const skipB = await poller.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_B, clock: () => fakeNowMs });
  assert.equal(skipB.status, "skipped_ineligible");
  const skipC = await poller.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_C, clock: () => fakeNowMs });
  assert.equal(skipC.status, "skipped_ineligible");
  assert.equal(httpHits, 0);

  transitAdvanceMs = 250; // Producer issues response 250ms AFTER request started -> post-receipt sampling accepts!
  const snapA = await poller.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_A, clock: () => fakeNowMs });
  assert.equal(snapA.status, "ok");
  assert.equal(snapA.mode, "snapshot");
  assert.equal(snapA.generation, GEN_1);
  transitAdvanceMs = 0;

  // Finding 13 (silent feature change without meta_replaced): rejected with delta_meta_mismatch AND invalidates grant!
  forceSilentFeatureDrift = true;
  const silentDriftRes = await poller.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_A, clock: () => fakeNowMs });
  assert.equal(silentDriftRes.status, "ok"); // invalidated GEN_1 and recovered via snapshot+catch-up!
  assert.equal(silentDriftRes.mode, "snapshot");

  // Finding 13 (HTTP 200 drifted generation): immediately invalidates GEN_1 and resyncs onto GEN_2!
  forceHttp200GenDrift = true;
  const http200Drift = await poller.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_A, clock: () => fakeNowMs });
  assert.equal(http200Drift.status, "ok");
  assert.equal(http200Drift.mode, "snapshot");
  assert.equal(http200Drift.generation, GEN_2);

  // Finding 14 (real pirate.community-profile-list/1 format, URL/32 batching, omitted deletion, older-reply guard):
  const manyAuthorIds: Hex[] = [AUTHOR_A, AUTHOR_B];
  for (let i = 3; i <= 35; i++) {
    manyAuthorIds.push(`0x${"a".repeat(60)}${i.toString(16).padStart(4, "0")}` as Hex);
  }
  const authRes1 = await pollCommunityAuthors(pool, {
    deploymentId: dep.deploymentId,
    communityId: COMMUNITY_A,
    authorIds: manyAuthorIds,
    egress: mockEgress,
    clock: () => fakeNowMs,
  });
  assert.equal(authRes1.updated, 35);
  // Stale lower-revision reply (rev 1 < rev 2) must NOT overwrite rev 2!
  emitAuthorsRev = 1;
  await pollCommunityAuthors(pool, {
    deploymentId: dep.deploymentId,
    communityId: COMMUNITY_A,
    authorIds: [AUTHOR_A],
    egress: mockEgress,
    clock: () => fakeNowMs,
  });
  assert.equal(
    (await pool.query<{ display_name: string }>(`SELECT display_name FROM community_authors WHERE deployment_id = $1 AND community_id = $2 AND author_id = $3`, [dep.deploymentId, COMMUNITY_A, AUTHOR_A])).rows[0]?.display_name,
    "Artist A rev 2",
  );
  // Omitting AUTHOR_B from a successful response deletes AUTHOR_B cleanly!
  emitAuthorsRev = 3;
  omitAuthorB = true;
  const authDelRes = await pollCommunityAuthors(pool, {
    deploymentId: dep.deploymentId,
    communityId: COMMUNITY_A,
    authorIds: [AUTHOR_A, AUTHOR_B],
    egress: mockEgress,
    clock: () => fakeNowMs,
  });
  assert.equal(authDelRes.deleted, 1);
  assert.equal(
    (await pool.query(`SELECT 1 FROM community_authors WHERE deployment_id = $1 AND community_id = $2 AND author_id = $3`, [dep.deploymentId, COMMUNITY_A, AUTHOR_B])).rowCount,
    0,
  );

  // Finding 19 (local song artwork /api/public/posts/<id>/artwork + mutable community avatar replacement & clearing):
  const imgStore = createMemoryBlobStorage();
  const artRes1 = await pollSongArtwork(pool, {
    deploymentId: dep.deploymentId,
    communityId: COMMUNITY_A,
    postId: SONG_POST_A,
    egress: mockEgress,
    blobStore: imgStore,
    clock: () => fakeNowMs,
  });
  assert.equal(artRes1.updated, true);
  assert.equal(
    (await pool.query<{ sha256: string }>(`SELECT sha256 FROM blob_refs WHERE deployment_id = $1 AND owner_kind = 'artwork' AND owner_id = $2`, [dep.deploymentId, SONG_POST_A])).rows[0]?.sha256,
    artShaV1,
  );

  // Replace community avatar with V2 -> old V1 ref is replaced so ONLY 1 active ref exists!
  const av1 = await pollCommunityImages(pool, {
    deploymentId: dep.deploymentId,
    communityId: COMMUNITY_A,
    egress: mockEgress,
    blobStore: imgStore,
    clock: () => fakeNowMs,
  });
  assert.equal(av1.avatarUpdated, true);
  currentAvatarBytes = avatarJpegV2;
  const av2 = await pollCommunityImages(pool, {
    deploymentId: dep.deploymentId,
    communityId: COMMUNITY_A,
    egress: mockEgress,
    blobStore: imgStore,
    clock: () => fakeNowMs,
  });
  assert.equal(av2.avatarUpdated, true);
  const avatarRefs = await pool.query<{ sha256: string }>(
    `SELECT sha256 FROM blob_refs WHERE deployment_id = $1 AND community_id = $2 AND owner_kind = 'community_avatar'`,
    [dep.deploymentId, COMMUNITY_A],
  );
  assert.equal(avatarRefs.rowCount, 1, "Updated mutable avatar must replace prior ref, never coexist");
  assert.equal(avatarRefs.rows[0]!.sha256, sha256Hex(avatarJpegV2));

  // Suppress artwork mismatch: serving V2 bytes while overlay still attests V1 digest MUST fail!
  currentArtworkBytes = artPngV2;
  const mismatchedArt = await pollSongArtwork(pool, {
    deploymentId: dep.deploymentId,
    communityId: COMMUNITY_A,
    postId: SONG_POST_A,
    egress: mockEgress,
    blobStore: imgStore,
    clock: () => fakeNowMs,
  });
  assert.equal(mismatchedArt.updated, false);
  assert.equal(mismatchedArt.reason, "artwork_sha256_mismatch");
  assert.equal(artShaV2 !== artShaV1, true);

  // Finding 19: Removing community avatar clears blob_refs, and a stale image fetch after removal is rejected!
  currentAvatarUrl = null;
  await pool.query(
    `UPDATE community_discovery_state
        SET display_json = jsonb_set(display_json, '{avatarUrl}', 'null'::jsonb)
      WHERE deployment_id = $1 AND community_id = $2`,
    [dep.deploymentId, COMMUNITY_A],
  );
  const clearedAv = await pollCommunityImages(pool, {
    deploymentId: dep.deploymentId,
    communityId: COMMUNITY_A,
    egress: mockEgress,
    blobStore: imgStore,
    clock: () => fakeNowMs,
  });
  assert.equal(clearedAv.avatarUpdated, false);
  assert.equal(
    (await pool.query(`SELECT 1 FROM blob_refs WHERE deployment_id = $1 AND community_id = $2 AND owner_kind = 'community_avatar'`, [dep.deploymentId, COMMUNITY_A])).rowCount,
    0,
    "Removing avatarUrl must clear existing community_avatar blob_refs",
  );

  // Finding 12: Proof expiry aborts discovery polling immediately (zero further promotion)!
  await pool.query(
    `UPDATE communities SET web2_valid_until = $3 WHERE deployment_id = $1 AND community_id = $2`,
    [dep.deploymentId, COMMUNITY_A, Math.floor(fakeNowMs / 1000) - 1],
  );
  const expiredProofPoll = await poller.pollCommunity({
    pool,
    deploymentId: dep.deploymentId,
    communityId: COMMUNITY_A,
    clock: () => fakeNowMs,
  });
  assert.equal(expiredProofPoll.status, "skipped_ineligible");
});

test("Phase 1 PR #2: Round 2 scanner proof reconciliation, lagging-safe RPC error, concurrent cycles, 65-block anchor linkage & 4444 backfill, and tip-watcher regressions", async (t) => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    t.skip("DATABASE_URL not set");
    return;
  }
  const iso = await openIsolatedTestDatabase(dbUrl);
  const pool: PgPool = iso.pool;
  t.after(async () => {
    await iso.close();
  });

  const rawRegistry = await readFile(new URL("../config/deployments.v1.json", import.meta.url), "utf8");
  const registry = parseDeploymentRegistry(rawRegistry);
  const prod6343 = registry.deployments.find((d): d is AdmittedDeploymentConfig => d.enabled);
  assert.ok(prod6343);

  const dirCode = "0x608060405200aa01" as Hex;
  const postsCode = "0x608060405200bb02" as Hex;
  const depBase = buildSyntheticLowStartDeployment(prod6343, 98n);
  const dep: AdmittedDeploymentConfig = {
    ...depBase,
    directory: { ...depBase.directory, deploymentBlock: 98n, runtimeHash: keccak256(dirCode) },
    posts: { ...depBase.posts, deploymentBlock: 98n, runtimeHash: keccak256(postsCode) },
  };
  await admitDeployment(pool, dep);

  const makeSource = (name: string, group: string) =>
    new SyntheticChainSource({
      name,
      providerGroup: group,
      chainId: 6343,
      genesisHash: dep.genesisHash,
      directoryAddress: dep.directory.address,
      directoryCode: dirCode,
      directoryStartBlock: 98n,
      postsAddress: dep.posts.address,
      postsCode,
      postsStartBlock: 98n,
    });
  const primary = makeSource("primary-r2", "group-alpha");
  const secondary = makeSource("secondary-r2", "group-beta");

  const cfg1 = buildCanonicalConfigManifest({
    chainId: 6343,
    directory: dep.directory.address,
    postsContract: dep.posts.address,
    communityKey: COMMUNITY_KEY_A,
    communityId: COMMUNITY_A,
    installationId: INSTALL_A,
    configurationRevision: 1,
    controller: CONTROLLER_A,
    publisher: PUBLISHER_A,
    origin: ORIGIN_A,
  });
  const cfg1Uri = (await computeIpfsUnixfsUri(cfg1.bytes)).uri;

  // PR2-R2 #6 (replaced dirStart after baseline initialization before first scan):
  const block97: SyntheticBlockSpec = { number: 97n, hash: bh(97), parentHash: bh(96), timestampSec: 1_766_660_097, receipts: [] };
  const block98Orig: SyntheticBlockSpec = {
    number: 98n,
    hash: bh(98),
    parentHash: bh(97),
    timestampSec: 1_766_660_098,
    receipts: [
      {
        transactionHash: tx("2980"),
        blockNumber: 98n,
        blockHash: bh(98),
        transactionIndex: 0,
        status: "success",
        logs: [
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("2980"), 0, 0, "CommunityRegistered", { communityId: COMMUNITY_A, registry: ZERO_ADDRESS }, [{ type: "bytes32" }], [ZERO_BYTES32]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("2980"), 0, 1, "CommunityBound", { communityId: COMMUNITY_A }, [{ type: "tuple", components: [{ name: "communityKey", type: "bytes32" }, { name: "installationId", type: "bytes32" }] }], [{ communityKey: COMMUNITY_KEY_A, installationId: INSTALL_A }]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("2980"), 0, 2, "OriginConfigured", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "tuple", components: [{ name: "sha256Digest", type: "bytes32" }, { name: "revision", type: "uint64" }, { name: "controllerRevision", type: "uint64" }] }], [1n, { sha256Digest: sha256Hex(ORIGIN_A), revision: 1n, controllerRevision: 1n }]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("2980"), 0, 3, "ConfigurationPublished", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "string" }], [1n, CONTROLLER_A, PUBLISHER_A, ZERO_ADDRESS, ZERO_ADDRESS, cfg1.sha256, cfg1Uri]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("2980"), 0, 4, "ListingChanged", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "bool" }, { type: "bytes32" }], [1n, true, ZERO_BYTES32]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("2980"), 0, 5, "Web2Verified", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "tuple", components: [{ name: "originRevision", type: "uint64" }, { name: "controllerRevision", type: "uint64" }, { name: "observedAt", type: "uint64" }, { name: "validUntil", type: "uint64" }, { name: "evidenceSha256", type: "bytes32" }] }], [1n, { originRevision: 1n, controllerRevision: 1n, observedAt: 1_766_660_000n, validUntil: 1_766_800_000n, evidenceSha256: `0x${"5".repeat(64)}` }]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("2980"), 0, 6, "Web2ProofGenerationAccepted", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "uint64" }], [1n, 1n]),
        ],
      },
    ],
  };
  const block99: SyntheticBlockSpec = { number: 99n, hash: bh(99), parentHash: bh(98), timestampSec: 1_766_660_099, receipts: [] };
  const block100: SyntheticBlockSpec = { number: 100n, hash: bh(100), parentHash: bh(99), timestampSec: 1_766_660_100, receipts: [] };
  const block101: SyntheticBlockSpec = { number: 101n, hash: bh(101), parentHash: bh(100), timestampSec: 1_766_660_101, receipts: [] };
  const block102: SyntheticBlockSpec = { number: 102n, hash: bh(102), parentHash: bh(101), timestampSec: 1_766_660_102, receipts: [] };
  const block103: SyntheticBlockSpec = { number: 103n, hash: bh(103), parentHash: bh(102), timestampSec: 1_766_660_103, receipts: [] };

  for (const s of [primary, secondary]) {
    s.addBlock(block97, false);
    s.addBlock(block98Orig, true);
    s.addUnconfirmedTip(99n, bh(99), bh(98), 1_766_660_099);
  }

  // Seed orphaned baseline at dirStart with stale hash while scanned_block IS NULL -> MUST freeze with conflicting_proof_baseline!
  await pool.query(
    `INSERT INTO proof_authority_baselines (deployment_id, proof_type, verifier, generation, invalidated_at, block_number, block_hash)
     VALUES ($1,'web2',$2,1,0,98,$3), ($1,'hns',$2,1,0,98,$3)`,
    [dep.deploymentId, VERIFIER_INIT, bh(98, "d")],
  );
  await pool.query(
    `INSERT INTO proof_authorities (deployment_id, proof_type, verifier, generation, invalidated_at, block_number)
     VALUES ($1,'web2',$2,1,0,98), ($1,'hns',$2,1,0,98)`,
    [dep.deploymentId, VERIFIER_INIT],
  );
  const replacedStartRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(replacedStartRes.status, "frozen");
  assert.equal(replacedStartRes.freezeReason, "conflicting_proof_baseline");
  // PR2-R3 #6 & Neon-R3 #3: Recovery MUST clear orphaned pre-first-scan baselines automatically
  // under the recovery fence with ZERO manual SQL deletion!
  const recoveredBase = await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });
  assert.equal(recoveredBase.unfrozen, true);

  // PR2-R2 #2: Identical providers agreeing on earlier web2ValidUntil OR different bound originRevision
  // vs stored DB state MUST fail closed on idle publication AND block recovery until reconciled!
  await pool.query(
    `UPDATE communities SET web2_valid_until = 1766999999 WHERE deployment_id = $1 AND community_id = $2`,
    [dep.deploymentId, COMMUNITY_A],
  );
  const idleProofDrift = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(idleProofDrift.status, "frozen");
  assert.equal(idleProofDrift.freezeReason, "onchain_state_reconciliation_mismatch");
  await assert.rejects(
    () => reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary }),
    (err: unknown) => err instanceof AggregateError && err.code === "onchain_state_reconciliation_mismatch",
  );
  // Restore valid_until, then tamper ONLY web2_bound_origin_rev -> STILL rejected on recovery!
  await pool.query(
    `UPDATE communities SET web2_valid_until = 1766800000, web2_bound_origin_rev = 99 WHERE deployment_id = $1 AND community_id = $2`,
    [dep.deploymentId, COMMUNITY_A],
  );
  await assert.rejects(
    () => reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary }),
    (err: unknown) => err instanceof AggregateError && err.code === "onchain_state_reconciliation_mismatch",
  );
  await pool.query(
    `UPDATE communities SET web2_bound_origin_rev = 1 WHERE deployment_id = $1 AND community_id = $2`,
    [dep.deploymentId, COMMUNITY_A],
  );
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });

  // Advance cleanly to safe block 102 (tip 103).
  for (const s of [primary, secondary]) {
    s.addBlock(block99, true);
    s.addBlock(block100, true);
    s.addBlock(block101, true);
    s.addBlock(block102, true);
    s.addUnconfirmedTip(103n, bh(103), bh(102), 1_766_660_103);
  }
  const sync102 = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(sync102.status, "synced");
  assert.equal(sync102.servedBlock, 102n);

  // PR2-R2 #5 & Neon #5: Lagging safe tag (100) + transient RPC error at scanned 102 ->
  // MUST freeze with evidence intact (NO rollback of 101..102!), then recover original 102 cleanly!
  primary.safeBlockNumber = 100n;
  secondary.safeBlockNumber = 100n;
  primary.failHeaderAtBlock = 102n;
  const lagRpcErr = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(lagRpcErr.status, "frozen");
  assert.equal(lagRpcErr.freezeReason, "history_source_unavailable");
  assert.equal(
    (await pool.query<{ scanned_block: string | null }>(`SELECT scanned_block::text AS scanned_block FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]?.scanned_block,
    "102",
    "Transient RPC failure at lagging safe head must NOT roll back canonical blocks 101..102",
  );
  primary.failHeaderAtBlock = null;
  primary.safeBlockNumber = 102n;
  secondary.safeBlockNumber = 102n;
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });
  assert.equal(
    (await pool.query<{ served_block: string | null; freeze_reason: string | null }>(`SELECT served_block::text AS served_block, freeze_reason FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]?.served_block,
    "102",
  );

  // PR2-R2 #6: Concurrent same-cursor scanner cycles (102 -> 103) -> one succeeds, one returns stale_worker,
  // and deployment remains UNFROZEN at 103!
  for (const s of [primary, secondary]) {
    s.addBlock(block103, true);
    s.addUnconfirmedTip(104n, bh(104), bh(103), 1_766_660_104);
  }
  const [c1, c2] = await Promise.all([
    syncDeploymentCycle(pool, dep, { primary, secondary }),
    syncDeploymentCycle(pool, dep, { primary, secondary }),
  ]);
  const statuses = [c1.status, c2.status].sort();
  assert.ok(
    statuses.includes("synced") && !statuses.includes("frozen"),
    `Concurrent same-cursor scans must never freeze deployment (got ${statuses.join(", ")})`,
  );
  assert.equal(
    (await pool.query<{ served_block: string | null; freeze_reason: string | null }>(`SELECT served_block::text AS served_block, freeze_reason FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]?.freeze_reason,
    null,
  );

  // PR2-R2 #7 & Neon #4: Build 66 blocks (104..169, safe=168, tip=169) and test:
  // (a) Disconnected 65-block gap (corrupt parentHash at block 135) -> MUST freeze with stale_safe_anchor_mismatch!
  for (let n = 104; n <= 168; n++) {
    const blk: SyntheticBlockSpec = {
      number: BigInt(n),
      hash: bh(n),
      parentHash: bh(n - 1),
      timestampSec: 1_766_660_000 + n,
      receipts: [],
    };
    primary.addBlock(blk, true);
    secondary.addBlock(blk, true);
  }
  primary.addUnconfirmedTip(169n, bh(169), bh(168), 1_766_660_169);
  secondary.addUnconfirmedTip(169n, bh(169), bh(168), 1_766_660_169);

  const orig135 = primary.blocks.get(135n)!;
  const broken135: SyntheticBlockSpec = { ...orig135, parentHash: bh(134, "f") };
  primary.blocks.set(135n, broken135);
  secondary.blocks.set(135n, broken135);
  const disconn65 = await syncDeploymentCycle(pool, dep, { primary, secondary }, { maxBlocksPerCycle: 1n });
  assert.equal(disconn65.status, "frozen");
  assert.equal(disconn65.freezeReason, "stale_safe_anchor_mismatch");
  primary.blocks.set(135n, orig135);
  secondary.blocks.set(135n, orig135);

  // (b) Single-source MegaETH 4444 pruning ABOVE the capped historical target (primary pruned below 150,
  //     capped target = 104, live safe anchor = 168) -> recovery + sync succeed via archive secondary!
  primary.prunedBelowBlock = 150n;
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary }, { maxBlocksPerCycle: 1n });
  const cappedPrunedSync = await syncDeploymentCycle(pool, dep, { primary, secondary }, { maxBlocksPerCycle: 1n });
  assert.equal(cappedPrunedSync.status, "synced");
  assert.equal(cappedPrunedSync.servedBlock, 105n);
  assert.equal(cappedPrunedSync.usedArchiveFailover, true);
  primary.prunedBelowBlock = null;

  // PR2-R2 #8: Tip watcher lagging height regression + overlapping pass suspended across rollback cannot reinstate hold!
  const twNow = 1_766_660_500_000;
  primary.latestBlockNumber = 108n;
  const twOk = await runTipWatcherPass(pool, dep, primary, { nowMs: twNow });
  assert.equal(twOk.status, "ok");
  assert.equal(twOk.observedTipBlock, 108n);

  // Lagging provider reports tip 106 after 108 was observed -> MUST refuse renewal (tip_height_regressed)!
  primary.latestBlockNumber = 106n;
  const twLag = await runTipWatcherPass(pool, dep, primary, { nowMs: twNow + 5_000 });
  assert.equal(twLag.status, "stale_pass");
  assert.equal(twLag.reason, "tip_height_regressed");
  const twAfterLag = (
    await pool.query<{ observed_tip_block: string; observed_at_ms: string }>(
      `SELECT observed_tip_block::text AS observed_tip_block, observed_at_ms::text AS observed_at_ms
         FROM tip_watcher_state WHERE deployment_id = $1`,
      [dep.deploymentId],
    )
  ).rows[0]!;
  assert.equal(twAfterLag.observed_tip_block, "108");
  assert.equal(Number(twAfterLag.observed_at_ms), twNow, "Lagging tip regression must not renew freshness");

  // Overlapping tip watcher pass suspended across a reconciliation_version bump (e.g. rollback/recovery)
  // carrying an adverse ListingChanged(false) log MUST NOT reinstate an orphan hold!
  const delistLog109 = encodeDirLog(
    dep.directory.address, 109n, bh(109), tx("2109"), 0, 0,
    "ListingChanged",
    { communityId: COMMUNITY_A },
    [{ type: "uint64" }, { type: "bool" }, { type: "bytes32" }],
    [2n, false, ZERO_BYTES32],
  );
  primary.blocks.set(109n, {
    number: 109n,
    hash: bh(109),
    parentHash: bh(108),
    timestampSec: 1_766_660_109,
    receipts: [{ transactionHash: tx("2109"), blockNumber: 109n, blockHash: bh(109), transactionIndex: 0, status: "success", logs: [delistLog109] }],
  });
  primary.latestBlockNumber = 109n;
  let bumpedDuringTw = false;
  primary.onGetLogsHook = async () => {
    if (!bumpedDuringTw) {
      bumpedDuringTw = true;
      // Simulate rollback/recovery advancing reconciliation_version while watcher is suspended.
      await pool.query(
        `UPDATE deployments SET reconciliation_version = reconciliation_version + 1 WHERE deployment_id = $1`,
        [dep.deploymentId],
      );
    }
  };
  const suspendedTw = await runTipWatcherPass(pool, dep, primary, { nowMs: twNow + 6_000 });
  primary.onGetLogsHook = null;
  assert.equal(suspendedTw.status, "stale_pass");
  assert.equal(
    (await pool.query(`SELECT 1 FROM adverse_holds WHERE deployment_id = $1 AND cleared_at IS NULL`, [dep.deploymentId])).rowCount,
    0,
    "Suspended watcher pass across reconciliation_version change must NOT reinstate orphan hold",
  );
});

test("Phase 1 PR #2: Round 2 numeric 11-rev config repair, video offset isolation, non-starving hydration, concurrent song+video, post-lock discovery expiry, malformed binding, ordered profiles, artwork & deadlock freedom", async (t) => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    t.skip("DATABASE_URL not set");
    return;
  }
  const iso = await openIsolatedTestDatabase(dbUrl);
  const pool: PgPool = iso.pool;
  t.after(async () => {
    await iso.close();
  });

  const rawRegistry = await readFile(new URL("../config/deployments.v1.json", import.meta.url), "utf8");
  const registry = parseDeploymentRegistry(rawRegistry);
  const prod6343 = registry.deployments.find((d): d is AdmittedDeploymentConfig => d.enabled);
  assert.ok(prod6343);
  const dep = buildSyntheticLowStartDeployment(prod6343, 98n);
  await admitDeployment(pool, dep);

  let fakeNowMs = 1_766_660_600_000;
  const NOW_SEC = Math.floor(fakeNowMs / 1000);
  const gatewayOrigin = "https://ipfs.filebase.io";

  await pool.query(
    `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
     VALUES ($1, 100, $2, $3, $4, TRUE), ($1, 101, $5, $2, $6, TRUE)`,
    [dep.deploymentId, bh(100), ZERO_BYTES32, NOW_SEC - 20, bh(101), NOW_SEC - 10],
  );
  await pool.query(
    `UPDATE deployments
        SET scanned_block = 101, scanned_block_hash = $2,
            reconciled_block = 101, reconciled_block_hash = $2, reconciled_block_ts = $3,
            served_block = 101, served_block_hash = $2, served_block_ts = $3
      WHERE deployment_id = $1`,
    [dep.deploymentId, bh(101), NOW_SEC - 10],
  );
  await pool.query(
    `UPDATE tip_watcher_state
        SET observed_tip_block = 101, observed_tip_hash = $2, covered_from_block = 98,
            last_ok_at = to_timestamp($3::double precision), observed_at_ms = $4, last_error = NULL
      WHERE deployment_id = $1`,
    [dep.deploymentId, bh(101), (fakeNowMs - 2_000) / 1000, fakeNowMs - 2_000],
  );
  await pool.query(
    `INSERT INTO proof_authorities (deployment_id, proof_type, verifier, generation, invalidated_at, block_number)
     VALUES ($1,'web2',$2,1,0,98), ($1,'hns',$2,1,0,98)`,
    [dep.deploymentId, VERIFIER_INIT],
  );

  // 1. PR2-R2 #3: 11-revision config history testing numeric ordering (1, 2, ..., 10, 11 vs text 1, 10, 11, 2)!
  //    Rev 1..2 use PUBLISHER_A & PUBLISHER_B; rev 3 is initially 'missing'; rev 10 (PUBLISHER_C) revokes PUBLISHER_B
  //    (first seen at rev 2!), rev 11 carries it forward. Late repair of rev 3 MUST keep rev 10 & 11 'ok'!
  const cfgBytesByRev = new Map<number, { bytes: Buffer; sha: Hex; uri: string; pub: Address }>();
  const revPublishers = (rev: number): Address => (rev === 1 ? PUBLISHER_A : rev <= 9 ? PUBLISHER_B : PUBLISHER_C);
  for (let r = 1; r <= 11; r++) {
    const pub = revPublishers(r);
    const revoc = r >= 10 ? [{ postsContract: dep.posts.address, publisher: PUBLISHER_B, fromBlock: "100" }] : [];
    const built = buildCanonicalConfigManifest({
      chainId: 6343,
      directory: dep.directory.address,
      postsContract: dep.posts.address,
      communityKey: COMMUNITY_KEY_A,
      communityId: COMMUNITY_A,
      installationId: INSTALL_A,
      configurationRevision: r,
      controller: CONTROLLER_A,
      publisher: pub,
      origin: ORIGIN_A,
      revocations: revoc,
    });
    cfgBytesByRev.set(r, { bytes: built.bytes, sha: built.sha256, uri: (await computeIpfsUnixfsUri(built.bytes)).uri, pub });
  }
  const cfg11 = cfgBytesByRev.get(11)!;
  await pool.query(
    `INSERT INTO communities (
       deployment_id, community_id, community_key, installation_id, controller, publisher,
       origin_url, origin_sha256, origin_revision, controller_revision, config_revision, config_sha256, config_uri,
       listed_at_block, listing_revision,
       web2_verified_at_block, web2_revision, web2_accepted_gen, web2_observed_at, web2_valid_until,
       web2_bound_origin_rev, web2_bound_controller_rev,
       hns_verified_at_block, hns_revision, hns_accepted_gen, hns_observed_at, hns_valid_until,
       hns_bound_controller_rev, hns_registry, hns_registry_valid,
       policy_state
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,1,11,$9,$10,TRUE,1, TRUE,1,1,$11,$12,1,1, FALSE,0,0,NULL,NULL,0,NULL,FALSE, 'pending')`,
    [
      dep.deploymentId, COMMUNITY_A, COMMUNITY_KEY_A, INSTALL_A, CONTROLLER_A, PUBLISHER_C,
      ORIGIN_A, sha256Hex(ORIGIN_A), cfg11.sha, cfg11.uri, NOW_SEC - 100, NOW_SEC + 86_400,
    ],
  );
  for (let r = 1; r <= 11; r++) {
    const info = cfgBytesByRev.get(r)!;
    const txHash = tx(`c110${r.toString(16).padStart(2, "0")}`);
    const rawLog = encodeDirLog(
      dep.directory.address, 100n, bh(100), txHash, r, 0,
      "ConfigurationPublished",
      { communityId: COMMUNITY_A },
      [{ type: "uint64" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "string" }],
      [BigInt(r), CONTROLLER_A, info.pub, ZERO_ADDRESS, ZERO_ADDRESS, info.sha, info.uri],
    );
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES ($1,$2,$3,$4,0,100,$5,$6,$7,$8::jsonb,$9,TRUE)`,
      [dep.deploymentId, dep.directory.address, bh(100), txHash, ZERO_BYTES32, r, rawLog.topics[0]!, JSON.stringify(rawLog.topics), rawLog.data],
    );
    const isMissing = r === 3;
    await pool.query(
      `INSERT INTO config_revisions (
         deployment_id, community_id, config_revision, block_number, block_hash, tx_hash,
         tx_index, log_index, publisher, controller, origin_url, origin_sha256,
         origin_revision, controller_revision, manifest_uri, manifest_sha256,
         raw_manifest_bytes, verified_revocations_json, validation_state
       ) VALUES ($1,$2,$3,100,$4,$5,$6,0,$7,$8,$9,$10,1,1,$11,$12,$13,$14::jsonb,$15)`,
      [
        dep.deploymentId, COMMUNITY_A, r, bh(100), txHash, r, info.pub, CONTROLLER_A,
        ORIGIN_A, sha256Hex(ORIGIN_A), info.uri, info.sha,
        isMissing ? null : info.bytes,
        isMissing ? null : JSON.stringify(r >= 10 ? [`${PUBLISHER_B.toLowerCase()}:100`] : []),
        isMissing ? "missing" : "ok",
      ],
    );
    if (!isMissing && r >= 10) {
      await pool.query(
        `INSERT INTO publisher_revocations (deployment_id, community_id, posts_address, publisher, from_block, authorized_config_rev)
         VALUES ($1,$2,$3,$4,100,$5)`,
        [dep.deploymentId, COMMUNITY_A, dep.posts.address, PUBLISHER_B.toLowerCase(), r],
      );
    }
  }
  const fenceVer = BigInt((await pool.query<{ reconciliation_version: string }>(`SELECT reconciliation_version FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]!.reconciliation_version);
  const repairRev3 = await commitFencedConfigHydration(pool, {
    deploymentId: dep.deploymentId,
    expectedReconciliationVersion: fenceVer,
    expectedBlockHash: bh(100),
    expectedTxHash: tx("c11003"),
    expectedLogIndex: 0,
    communityId: COMMUNITY_A,
    configRevision: 3n,
    originUrl: ORIGIN_A,
    rawManifestBytes: cfgBytesByRev.get(3)!.bytes,
    validationState: "ok",
    revocations: [],
  });
  assert.equal(repairRev3.applied, true);
  assert.equal(repairRev3.policyState, "ok", "Numeric config ordering must keep rev 10 & 11 valid after repairing rev 3");
  const rev10State = (await pool.query<{ validation_state: string }>(`SELECT validation_state FROM config_revisions WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 10`, [dep.deploymentId, COMMUNITY_A])).rows[0]?.validation_state;
  assert.equal(rev10State, "ok");

  // Also test dropped cutoff (later rev omits earlier revocation) AND revoking a never-authorized publisher!
  const neverPub = `0x${"4".repeat(40)}` as Address;
  await pool.query(
    `INSERT INTO communities (
       deployment_id, community_id, community_key, installation_id, controller, publisher,
       origin_url, origin_sha256, origin_revision, controller_revision, config_revision, config_sha256, config_uri,
       listed_at_block, listing_revision,
       web2_verified_at_block, web2_revision, web2_accepted_gen, web2_observed_at, web2_valid_until,
       web2_bound_origin_rev, web2_bound_controller_rev,
       hns_verified_at_block, hns_revision, hns_accepted_gen, hns_observed_at, hns_valid_until,
       hns_bound_controller_rev, hns_registry, hns_registry_valid,
       policy_state
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,1,4,$9,'ipfs://bafy-b4',TRUE,1, TRUE,1,1,$10,$11,1,1, FALSE,0,0,NULL,NULL,0,NULL,FALSE, 'pending')`,
    [
      dep.deploymentId, COMMUNITY_B, COMMUNITY_KEY_B, INSTALL_B, CONTROLLER_A, PUBLISHER_B,
      ORIGIN_B, sha256Hex(ORIGIN_B), cfg11.sha, NOW_SEC - 100, NOW_SEC + 86_400,
    ],
  );
  const seedCommBCfg = async (rev: number, pub: Address, valState: "ok" | "missing", rawBytes: Buffer, revocs: readonly { publisher: Address; fromBlock: bigint }[]) => {
    const txh = tx(`cb0${rev.toString(16)}`);
    const sha = sha256Hex(rawBytes);
    const lg = encodeDirLog(
      dep.directory.address, 100n, bh(100), txh, 20 + rev, 0,
      "ConfigurationPublished",
      { communityId: COMMUNITY_B },
      [{ type: "uint64" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "string" }],
      [BigInt(rev), CONTROLLER_A, pub, ZERO_ADDRESS, ZERO_ADDRESS, sha, `ipfs://bafy-cb-${rev}`],
    );
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES ($1,$2,$3,$4,0,100,$5,$6,$7,$8::jsonb,$9,TRUE)`,
      [dep.deploymentId, dep.directory.address, bh(100), txh, ZERO_BYTES32, 20 + rev, lg.topics[0]!, JSON.stringify(lg.topics), lg.data],
    );
    await pool.query(
      `INSERT INTO config_revisions (
         deployment_id, community_id, config_revision, block_number, block_hash, tx_hash,
         tx_index, log_index, publisher, controller, origin_url, origin_sha256,
         origin_revision, controller_revision, manifest_uri, manifest_sha256,
         raw_manifest_bytes, verified_revocations_json, validation_state
       ) VALUES ($1,$2,$3,100,$4,$5,$6,0,$7,$8,$9,$10,1,1,$11,$12,$13,$14::jsonb,$15)`,
      [
        dep.deploymentId, COMMUNITY_B, rev, bh(100), txh, 20 + rev, pub, CONTROLLER_A,
        ORIGIN_B, sha256Hex(ORIGIN_B), `ipfs://bafy-cb-${rev}`, sha,
        valState === "ok" ? rawBytes : null,
        valState === "ok" ? JSON.stringify(revocs.map((x) => `${x.publisher.toLowerCase()}:${x.fromBlock}`)) : null,
        valState,
      ],
    );
    for (const rv of revocs) {
      await pool.query(
        `INSERT INTO publisher_revocations (deployment_id, community_id, posts_address, publisher, from_block, authorized_config_rev)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [dep.deploymentId, COMMUNITY_B, dep.posts.address, rv.publisher.toLowerCase(), rv.fromBlock.toString(), rev],
      );
    }
    return txh;
  };
  await seedCommBCfg(1, PUBLISHER_A, "ok", Buffer.from("cb1"), []);
  const txCb2 = await seedCommBCfg(2, PUBLISHER_B, "missing", Buffer.from("cb2"), []);
  await seedCommBCfg(3, PUBLISHER_B, "ok", Buffer.from("cb3"), []); // drops rev 2's cutoff!
  // Repair rev 2 with a never-authorized publisher -> MUST be marked 'invalid'!
  const txCb2Never = await seedCommBCfg(4, PUBLISHER_B, "missing", Buffer.from("cb4"), []);
  const invNeverRes = await commitFencedConfigHydration(pool, {
    deploymentId: dep.deploymentId,
    expectedReconciliationVersion: fenceVer,
    expectedBlockHash: bh(100),
    expectedTxHash: txCb2Never,
    expectedLogIndex: 0,
    communityId: COMMUNITY_B,
    configRevision: 4n,
    originUrl: ORIGIN_B,
    rawManifestBytes: Buffer.from("cb4"),
    validationState: "ok",
    revocations: [{ publisher: neverPub, fromBlock: 100n }],
  });
  assert.equal(invNeverRes.applied, true);
  assert.equal(
    (await pool.query<{ validation_state: string }>(`SELECT validation_state FROM config_revisions WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 4`, [dep.deploymentId, COMMUNITY_B])).rows[0]?.validation_state,
    "invalid",
    "Revoking a never-authorized publisher must mark config invalid",
  );
  // Now repair rev 2 introducing legitimate revocation of PUBLISHER_A -> rev 3 (which dropped it) MUST become 'invalid'!
  await commitFencedConfigHydration(pool, {
    deploymentId: dep.deploymentId,
    expectedReconciliationVersion: fenceVer,
    expectedBlockHash: bh(100),
    expectedTxHash: txCb2,
    expectedLogIndex: 0,
    communityId: COMMUNITY_B,
    configRevision: 2n,
    originUrl: ORIGIN_B,
    rawManifestBytes: Buffer.from("cb2"),
    validationState: "ok",
    revocations: [{ publisher: PUBLISHER_A, fromBlock: 100n }],
  });
  assert.equal(
    (await pool.query<{ validation_state: string }>(`SELECT validation_state FROM config_revisions WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 3`, [dep.deploymentId, COMMUNITY_B])).rows[0]?.validation_state,
    "invalid",
    "Later config dropping an earlier revocation cutoff must be invalidated on late repair",
  );

  // 2. PR2-R2 #4, #12, #13, #14 & Neon #2:
  //    - Video startSample = 2147483648 / 3000000000 rejected cleanly without crashing batch, while a valid
  //      song in COMMUNITY_C completes in the SAME pass!
  //    - Concurrent first hydration of song + referencing video promotes BOTH cleanly (PR2-R2 #13)!
  //    - Late 'missing' cannot downgrade 'ok', and stale branch deferral cannot defer replacement branch (PR2-R2 #12)!
  //    - Permanently missing prefix of 9 configs / 17 songs never starves later reachable items or videos (PR2-R2 #14)!
  const mp3Bytes = buildSyntheticMp3(48_000, 1000); // 1,152,000 samples (24s)
  const mp3Uri = (await computeIpfsUnixfsUri(mp3Bytes)).uri;
  const mp3Sha = sha256Hex(mp3Bytes);
  const mp4Bytes = buildValidMp4(720, 1280);
  const mp4Uri = (await computeIpfsUnixfsUri(mp4Bytes)).uri;
  const mp4Sha = sha256Hex(mp4Bytes);

  const cfgC1 = buildCanonicalConfigManifest({
    chainId: 6343,
    directory: dep.directory.address,
    postsContract: dep.posts.address,
    communityKey: COMMUNITY_KEY_C,
    communityId: COMMUNITY_C,
    installationId: INSTALL_C,
    configurationRevision: 1,
    controller: CONTROLLER_A,
    publisher: PUBLISHER_A,
    origin: ORIGIN_C,
    catalogPolicy: false,
  });
  const cfgC1Uri = (await computeIpfsUnixfsUri(cfgC1.bytes)).uri;
  const parsedCfgC1 = JSON.parse(cfgC1.bytes.toString("utf8")) as Record<string, unknown>;
  await pool.query(
    `INSERT INTO communities (
       deployment_id, community_id, community_key, installation_id, controller, publisher,
       origin_url, origin_sha256, origin_revision, controller_revision, config_revision, config_sha256, config_uri,
       listed_at_block, listing_revision,
       web2_verified_at_block, web2_revision, web2_accepted_gen, web2_observed_at, web2_valid_until,
       web2_bound_origin_rev, web2_bound_controller_rev,
       hns_verified_at_block, hns_revision, hns_accepted_gen, hns_observed_at, hns_valid_until,
       hns_bound_controller_rev, hns_registry, hns_registry_valid,
       policy_state
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,1,1,$9,$10,TRUE,1, TRUE,1,1,$11,$12,1,1, FALSE,0,0,NULL,NULL,0,NULL,FALSE, 'ok')`,
    [dep.deploymentId, COMMUNITY_C, COMMUNITY_KEY_C, INSTALL_C, CONTROLLER_A, PUBLISHER_A, ORIGIN_C, sha256Hex(ORIGIN_C), cfgC1.sha256, cfgC1Uri, NOW_SEC - 100, NOW_SEC + 86_400],
  );
  await pool.query(
    `INSERT INTO config_revisions (
       deployment_id, community_id, config_revision, block_number, block_hash, tx_hash,
       tx_index, log_index, publisher, controller, origin_url, origin_sha256,
       origin_revision, controller_revision, manifest_uri, manifest_sha256,
       raw_manifest_bytes, parsed_manifest_json, verified_revocations_json, validation_state
     ) VALUES ($1,$2,1,100,$3,$4,50,0,$5,$6,$7,$8,1,1,$9,$10,$11,$12::jsonb,'[]'::jsonb,'ok')`,
    [dep.deploymentId, COMMUNITY_C, bh(100), tx("cc01"), PUBLISHER_A, CONTROLLER_A, ORIGIN_C, sha256Hex(ORIGIN_C), cfgC1Uri, cfgC1.sha256, cfgC1.bytes, JSON.stringify(parsedCfgC1)],
  );

  // Also ensure COMMUNITY_A rev 1 has parsed_manifest_json so songs under COMMUNITY_A can hydrate.
  const cfgA1Parsed = JSON.parse(cfgBytesByRev.get(1)!.bytes.toString("utf8")) as Record<string, unknown>;
  await pool.query(
    `UPDATE config_revisions SET parsed_manifest_json = $3::jsonb
      WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 1`,
    [dep.deploymentId, COMMUNITY_A, JSON.stringify(cfgA1Parsed)],
  );

  const songCGood = {
    schema: "pirate.community-post/3",
    chainId: 6343,
    postsContract: dep.posts.address,
    communityId: COMMUNITY_C,
    postId: SONG_POST_B,
    authorId: AUTHOR_A,
    kind: "song",
    revision: 1,
    configurationRevision: 1,
    publishedAt: NOW_SEC - 20,
    title: "Valid Song C",
    language: "en",
    rating: "general",
    media: [
      { role: "audio", uri: mp3Uri, sha256: mp3Sha, byteLength: mp3Bytes.byteLength, mediaType: "audio/mpeg" },
    ],
    registration: { status: "absent", reason: "deferred_for_launch" },
    admission: {
      policyVersion: UNREGISTERED_OWNER_POLICY_VERSION,
      policySha256: UNREGISTERED_OWNER_POLICY_HASH,
      decision: "publish",
      rating: "general",
      coverDisplayed: false,
      evidenceSha256: `0x${"7".repeat(64)}` as Hex,
      automatedContent: "deferred",
      declarationSource: "operator_declared",
    },
  };
  const songCGoodBytes = Buffer.from(canonicalJson(songCGood), "utf8");
  const songCGoodSha = sha256Hex(songCGoodBytes);
  const songCGoodUri = (await computeIpfsUnixfsUri(songCGoodBytes)).uri;

  // Adversarial video with startSample = 3_000_000_000 (> 32-bit INTEGER max AND > 15-min song max)!
  const badVidDoc = {
    chainId: 6343,
    postsContract: dep.posts.address,
    communityId: COMMUNITY_A,
    postId: VIDEO_POST_1,
    authorId: AUTHOR_A,
    kind: 1,
    revision: 1,
    configurationRevision: 1,
    schema: "pirate.community-video/1",
    visibility: "public",
    video: { uri: mp4Uri, byteLength: mp4Bytes.byteLength, sha256: mp4Sha, mediaType: "video/mp4" },
    song: {
      postId: SONG_POST_A,
      manifestSha256: songCGoodSha,
      revision: 1,
      audioSha256: mp3Sha,
      startSample: 3_000_000_000,
      durationSamples: 288_000,
      sampleRate: 48_000,
    },
    clip: "song",
    referenceId: null,
  };
  const badVidBytes = Buffer.from(canonicalJson(badVidDoc), "utf8");
  const badVidSha = sha256Hex(badVidBytes);
  const badVidUri = (await computeIpfsUnixfsUri(badVidBytes)).uri;

  const seedPendingPost = async (opts: {
    communityId: Hex;
    postId: Hex;
    kind: "song" | "video";
    txHash: Hex;
    logIdx: number;
    uri: string;
    sha: Hex;
  }) => {
    const rawLog = encodePostsLog(dep.posts.address, 100n, bh(100), opts.txHash, 60 + opts.logIdx, opts.logIdx, {
      communityId: opts.communityId,
      postId: opts.postId,
      authorId: AUTHOR_A,
      kindCode: opts.kind === "song" ? 0 : 1,
      revision: 1n,
      configurationRevision: 1n,
      manifestSha256: opts.sha,
      manifestUri: opts.uri,
    });
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES ($1,$2,$3,$4,$5,100,$6,$7,$8,$9::jsonb,$10,TRUE)`,
      [dep.deploymentId, dep.posts.address, bh(100), opts.txHash, opts.logIdx, ZERO_BYTES32, 60 + opts.logIdx, rawLog.topics[0]!, JSON.stringify(rawLog.topics), rawLog.data],
    );
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO posts (
           deployment_id, community_id, post_id, song_key, author_id, kind,
           chain_latest_rev, displayed_rev, recovery_state, first_block_number, first_tx_index, first_log_index, first_block_ts
         ) VALUES ($1,$2,$3,$4,$5,$6,1,NULL,'pending',100,$7,$8,$9)`,
        [
          dep.deploymentId, opts.communityId, opts.postId,
          opts.kind === "song" ? songKeyOf({ chainId: 6343, posts: dep.posts.address, communityId: opts.communityId, postId: opts.postId }) : null,
          AUTHOR_A, opts.kind, 60 + opts.logIdx, opts.logIdx, NOW_SEC - 20,
        ],
      );
      await client.query(
        `INSERT INTO post_revisions (
           deployment_id, community_id, post_id, revision, config_revision,
           block_number, block_hash, tx_hash, tx_index, log_index,
           manifest_uri, manifest_sha256, hydration_state
         ) VALUES ($1,$2,$3,1,1,100,$4,$5,$6,$7,$8,$9,'pending')`,
        [dep.deploymentId, opts.communityId, opts.postId, bh(100), opts.txHash, 60 + opts.logIdx, opts.logIdx, opts.uri, opts.sha],
      );
      await client.query(
        `INSERT INTO projection_applied_events (
           deployment_id, contract_address, block_hash, tx_hash, log_index,
           block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
         ) VALUES ($1,$2,$3,$4,$5,100,$6,'post_revision_applied',$7,$8,'{"revision":"1"}'::jsonb,$9)`,
        [dep.deploymentId, dep.posts.address, bh(100), opts.txHash, opts.logIdx, 60 + opts.logIdx, opts.communityId, opts.postId, fenceVer.toString()],
      );
    });
  };
  await seedPendingPost({ communityId: COMMUNITY_A, postId: VIDEO_POST_1, kind: "video", txHash: tx("bad01"), logIdx: 1, uri: badVidUri, sha: badVidSha });
  await seedPendingPost({ communityId: COMMUNITY_C, postId: SONG_POST_B, kind: "song", txHash: tx("0c5c1"), logIdx: 2, uri: songCGoodUri, sha: songCGoodSha });

  // Also verify boundary 2^31 (2_147_483_648) is rejected cleanly by parseAndVerifyVideoManifestImmutable (PR2-R2 #4)!
  const edgeOffsetDoc = { ...badVidDoc, song: { ...badVidDoc.song, startSample: 2_147_483_648 } };
  const edgeOffsetBytes = Buffer.from(canonicalJson(edgeOffsetDoc), "utf8");
  const edgeOffsetRes = parseAndVerifyVideoManifestImmutable(edgeOffsetBytes, {
    chainId: 6343,
    postsContract: dep.posts.address,
    communityId: COMMUNITY_A,
    postId: VIDEO_POST_1,
    authorId: AUTHOR_A,
    revision: 1n,
    configurationRevision: 1n,
    manifestSha256: sha256Hex(edgeOffsetBytes),
    manifestUri: (await computeIpfsUnixfsUri(edgeOffsetBytes)).uri,
  });
  assert.equal(edgeOffsetRes.kind, "suppressed");

  const blobMap = new Map<string, Uint8Array>([
    [`/ipfs/${mp3Uri.slice(7)}`, mp3Bytes],
    [`/ipfs/${mp4Uri.slice(7)}`, mp4Bytes],
    [`/ipfs/${songCGoodUri.slice(7)}`, songCGoodBytes],
    [`/ipfs/${badVidUri.slice(7)}`, badVidBytes],
  ]);
  const ipfsEgress = createEgressClient({
    lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async ({ url }): Promise<EgressResponse> => {
      const b = blobMap.get(url.pathname);
      if (!b) return { status: 404, headers: {}, body: new Uint8Array() };
      return { status: 200, headers: { "content-type": "application/octet-stream" }, body: b };
    },
  });
  const blobStore = createMemoryBlobStorage();
  const hydrOut = await hydratePendingPostRevisions(pool, {
    deploymentId: dep.deploymentId,
    egress: ipfsEgress,
    blobStore,
    gatewayOrigins: [gatewayOrigin],
    clock: () => fakeNowMs,
  });
  assert.equal(hydrOut.invalidOrSuppressed, 1, "Out-of-range video startSample must be suppressed without aborting pass");
  assert.equal(hydrOut.hydrated, 1, "Valid song in another community must still complete in the same pass");

  // PR2-R2 #12: Late 'missing' cannot overwrite 'ok', and stale-branch deferPostHydrationRetry is fenced!
  const lateMiss = await commitFencedHydration(pool, {
    deploymentId: dep.deploymentId,
    expectedReconciliationVersion: fenceVer,
    expectedBlockHash: bh(100),
    expectedTxHash: tx("0c5c1"),
    expectedLogIndex: 2,
    communityId: COMMUNITY_C,
    postId: SONG_POST_B,
    revision: 1n,
    hydrationState: "missing",
    hydrationReason: "late_timeout",
    retryAfterMs: fakeNowMs + 15_000,
  });
  assert.equal(lateMiss.applied, false, "Late missing result must NOT overwrite already-hydrated song");
  const staleDefer = await deferPostHydrationRetry(pool, {
    deploymentId: dep.deploymentId,
    expectedReconciliationVersion: fenceVer + 99n,
    expectedBlockHash: bh(100),
    expectedTxHash: tx("0c5c1"),
    expectedLogIndex: 2,
    communityId: COMMUNITY_C,
    postId: SONG_POST_B,
    revision: 1n,
    retryAfterMs: fakeNowMs + 60_000,
    lastError: "stale_branch_error",
  });
  assert.equal(staleDefer.deferred, false, "Stale-version deferral must not affect replacement branch");

  // PR2-R2 #13: Concurrent first hydration of song + referencing video MUST promote BOTH without stranding!
  const concSongId = `0x${"d".repeat(63)}1` as Hex;
  const concVidUuid = "770e8400-e29b-41d4-a716-446655440099";
  const concVidId = videoPostIdOf(COMMUNITY_C, concVidUuid);
  const concSongSha = `0x${"d".repeat(63)}2` as Hex;
  const concVidSha = `0x${"d".repeat(63)}3` as Hex;
  await seedPendingPost({ communityId: COMMUNITY_C, postId: concSongId, kind: "song", txHash: tx("c50a1"), logIdx: 3, uri: "ipfs://bafy-csong", sha: concSongSha });
  await seedPendingPost({ communityId: COMMUNITY_C, postId: concVidId, kind: "video", txHash: tx("c50b1"), logIdx: 4, uri: "ipfs://bafy-cvid", sha: concVidSha });
  await Promise.all([
    commitFencedHydration(pool, {
      deploymentId: dep.deploymentId,
      expectedReconciliationVersion: fenceVer,
      expectedBlockHash: bh(100),
      expectedTxHash: tx("c50a1"),
      expectedLogIndex: 3,
      communityId: COMMUNITY_C,
      postId: concSongId,
      revision: 1n,
      hydrationState: "ok",
      hydrationReason: null,
      schemaName: "pirate.community-post/4",
      rating: "general",
      language: "en",
      originalTitle: "Concurrent Backing Song",
      audioDurationSamples48k: 1_152_000,
      allowsDerivatives: true,
      blobs: [
        { ownerKind: "audio", ownerId: concSongId, ownerRev: 1n, storageKey: mp3Sha, sha256: mp3Sha, cid: null, mediaType: "audio/mpeg", byteLength: mp3Bytes.byteLength, storagePath: "mem://mp3" },
      ],
    }),
    commitFencedHydration(pool, {
      deploymentId: dep.deploymentId,
      expectedReconciliationVersion: fenceVer,
      expectedBlockHash: bh(100),
      expectedTxHash: tx("c50b1"),
      expectedLogIndex: 4,
      communityId: COMMUNITY_C,
      postId: concVidId,
      revision: 1n,
      hydrationState: "ok",
      hydrationReason: null,
      schemaName: "pirate.community-video/1",
      backingSongPostId: concSongId,
      backingSongRev: 1n,
      backingSongManifestSha256: concSongSha,
      backingAudioSha256: mp3Sha,
      backingStartSample: 0,
      backingDurationSamples: 288_000,
    }),
  ]);
  const concVidState = (await pool.query<{ displayed_rev: string | null; recovery_state: string }>(`SELECT displayed_rev::text AS displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`, [dep.deploymentId, concVidId])).rows[0]!;
  assert.equal(concVidState.displayed_rev, "1", "Concurrent first hydration must promote valid video without stranding");
  assert.equal(concVidState.recovery_state, "ok");

  // PR2-R2 #14: Permanently missing prefix of 4 songs (exceeding maxPerCommunity=2) + later reachable song + untouched video ->
  // across slow passes (clock jumps > backoff!), BOTH the reachable song AND the untouched video hydrate without starvation!
  for (let i = 1; i <= 4; i++) {
    await seedPendingPost({
      communityId: COMMUNITY_C,
      postId: `0x${"e".repeat(62)}${i.toString(16).padStart(2, "0")}` as Hex,
      kind: "song",
      txHash: tx(`a155${i.toString(16).padStart(2, "0")}`),
      logIdx: 10 + i,
      uri: `ipfs://bafy-missing-song-${i}`,
      sha: `0x${"e".repeat(62)}${i.toString(16).padStart(2, "0")}` as Hex,
    });
  }
  const reachableSongId = `0x${"e".repeat(62)}05` as Hex;
  const reachableSongDoc = { ...songCGood, postId: reachableSongId, title: "Reachable After Prefix" };
  const reachableSongBytes = Buffer.from(canonicalJson(reachableSongDoc), "utf8");
  const reachableSongSha = sha256Hex(reachableSongBytes);
  const reachableSongUri = (await computeIpfsUnixfsUri(reachableSongBytes)).uri;
  blobMap.set(`/ipfs/${reachableSongUri.slice(7)}`, reachableSongBytes);
  await seedPendingPost({ communityId: COMMUNITY_C, postId: reachableSongId, kind: "song", txHash: tx("a15599"), logIdx: 15, uri: reachableSongUri, sha: reachableSongSha });

  const starvVidId = videoPostIdOf(COMMUNITY_C, "880e8400-e29b-41d4-a716-446655440001");
  const starvVidDoc = {
    ...badVidDoc,
    communityId: COMMUNITY_C,
    postId: starvVidId,
    song: { ...badVidDoc.song, postId: SONG_POST_B, manifestSha256: songCGoodSha, startSample: 0 },
  };
  const starvVidBytes = Buffer.from(canonicalJson(starvVidDoc), "utf8");
  const starvVidSha = sha256Hex(starvVidBytes);
  const starvVidUri = (await computeIpfsUnixfsUri(starvVidBytes)).uri;
  blobMap.set(`/ipfs/${starvVidUri.slice(7)}`, starvVidBytes);
  await seedPendingPost({ communityId: COMMUNITY_C, postId: starvVidId, kind: "video", txHash: tx("a155aa"), logIdx: 16, uri: starvVidUri, sha: starvVidSha });

  // Run 3 slow passes (each jumping +30s > 15s backoff, maxPerCommunity=2, limit=3):
  // The first pass shares the cap with video. The next two can spend both slots on songs.
  let totalStarvHydr = 0;
  for (let p = 0; p < 3; p++) {
    fakeNowMs += 30_000;
    const r = await hydratePendingPostRevisions(pool, {
      deploymentId: dep.deploymentId,
      egress: ipfsEgress,
      blobStore,
      gatewayOrigins: [gatewayOrigin],
      maxPerCommunity: 2,
      limit: 3,
      clock: () => fakeNowMs,
      retryBackoffMs: 15_000,
    });
    totalStarvHydr += r.hydrated;
  }
  assert.equal(totalStarvHydr, 2, "Permanently missing prefix must NOT starve later reachable song or untouched video across slow passes");

  // 3. PR2-R2 #9, #10, #11, #16 & Neon #1, #3:
  //    Discovery post-lock expiry, HTTP 200 malformed binding invalidation vs older reply protection,
  //    safe-integer profile revision + BOTH out-of-order omission/resurrection orders,
  //    image per-request reauthorization, shared artwork predicate, and deadlock-free concurrency!
  const bindingC = {
    chainId: 6343,
    directoryAddress: dep.directory.address,
    postsAddress: dep.posts.address,
    communityId: COMMUNITY_C,
    installationId: INSTALL_C,
    configurationRevision: "1",
    configurationSha256: cfgC1.sha256,
    controllerRevision: "1",
    originRevision: "1",
    canonicalOrigin: ORIGIN_C,
  };
  const featuresC = { study: true, karaoke: true, dance: false, rewards: false, live: false, videos: true };
  const displayC = {
    name: "Community C",
    description: "Desc",
    lang: "en",
    dir: "ltr",
    avatarUrl: "/api/public/community/avatar.jpg",
    coverUrl: "/api/public/community/cover.jpg",
    reportUrl: `${ORIGIN_C}/report`,
  };
  const artPng = buildValidPng(64, 64, 0x33);
  const artSha = sha256Hex(artPng);
  const avJpeg = buildValidJpeg(320, 320, 0x15);
  const cvJpeg = buildValidJpeg(640, 320, 0x25);
  let discSnapCount = 0;
  let discRespVer = 1n;
  let injectMalformedBinding = false;
  let failSnapshotResync = false;
  let injectStaleMalformedVer: bigint | null = null;
  let overlayArtManifestSha: Hex = songCGoodSha;
  let overlayItemExpiresAtMs: number | null = null;
  let artContentType = "image/png";
  let coverFetched = false;
  let revokeWeb2AfterAvatar = false;
  const songKeyC = songKeyOf({ chainId: 6343, posts: dep.posts.address, communityId: COMMUNITY_C, postId: SONG_POST_B });

  const discEgress = createEgressClient({
    lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async ({ url }): Promise<EgressResponse> => {
      if (url.pathname === "/api/public/community/avatar.jpg") {
        if (revokeWeb2AfterAvatar) {
          revokeWeb2AfterAvatar = false;
          await pool.query(
            `UPDATE communities SET web2_verified_at_block = FALSE WHERE deployment_id = $1 AND community_id = $2`,
            [dep.deploymentId, COMMUNITY_C],
          );
        }
        return { status: 200, headers: { "content-type": "image/jpeg" }, body: avJpeg };
      }
      if (url.pathname === "/api/public/community/cover.jpg") {
        coverFetched = true;
        return { status: 200, headers: { "content-type": "image/jpeg" }, body: cvJpeg };
      }
      if (url.pathname === `/api/public/posts/${SONG_POST_B}/artwork`) {
        return { status: 200, headers: artContentType ? { "content-type": artContentType } : {}, body: artPng };
      }
      const mode = url.searchParams.get("mode");
      if (mode === "snapshot") {
        if (failSnapshotResync) {
          return { status: 503, headers: {}, body: new Uint8Array() };
        }
        discSnapCount++;
        discRespVer++;
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              schema: "pirate.community-discovery/1",
              mode: "snapshot",
              binding: bindingC,
              generation: GEN_1,
              snapshotId: `c-snap-${discSnapCount}`,
              baseSeq: "10",
              headSeq: "10",
              compactionFloorSeq: "0",
              responseVersion: discRespVer.toString(),
              offset: 0,
              totalCount: 1,
              issuedAtMs: fakeNowMs,
              expiresAtMs: fakeNowMs + 30_000,
              complete: true,
              nextCursor: null,
              features: featuresC,
              communityDisplay: displayC,
              posts: [
                {
                  postId: SONG_POST_B,
                  songKey: songKeyC,
                  kind: "song",
                  chainRevision: "1",
                  manifestSha256: overlayArtManifestSha,
                  visible: true,
                  withdrawn: false,
                  lostFiles: false,
                  catalogState: "published",
                  titleOverride: null,
                  artistOverride: null,
                  hasArtwork: true,
                  artworkSha256: artSha,
                  approvedForDisplay: true,
                  activities: { study: true, karaoke: true, dance: false },
                  expiresAtMs: overlayItemExpiresAtMs,
                },
              ],
              livePostsComplete: true,
              livePosts: [],
              openDrawsComplete: true,
              openDraws: [],
            }),
          ),
        };
      }
      // Delta mode
      const since = url.searchParams.get("since") ?? "10";
      if (injectStaleMalformedVer !== null) {
        const staleVer = injectStaleMalformedVer;
        injectStaleMalformedVer = null;
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              schema: "pirate.community-discovery/1",
              mode: "delta",
              binding: { ...bindingC, configurationSha256: "not-hex" },
              generation: GEN_1,
              since,
              seq: since,
              headSeq: since,
              compactionFloorSeq: "0",
              responseVersion: staleVer.toString(),
              hasMore: false,
              issuedAtMs: fakeNowMs,
              expiresAtMs: fakeNowMs + 30_000,
              features: featuresC,
              communityDisplay: displayC,
              events: [],
              livePostsComplete: true,
              livePosts: [],
              openDrawsComplete: true,
              openDraws: [],
            }),
          ),
        };
      }
      discRespVer++;
      if (injectMalformedBinding) {
        injectMalformedBinding = false;
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              schema: "pirate.community-discovery/1",
              mode: "delta",
              binding: { ...bindingC, configurationSha256: "not-a-bytes32-digest" },
              generation: GEN_1,
              since,
              seq: since,
              headSeq: since,
              compactionFloorSeq: "0",
              responseVersion: discRespVer.toString(),
              hasMore: false,
              issuedAtMs: fakeNowMs,
              expiresAtMs: fakeNowMs + 30_000,
              features: featuresC,
              communityDisplay: displayC,
              events: [],
              livePostsComplete: true,
              livePosts: [],
              openDrawsComplete: true,
              openDraws: [],
            }),
          ),
        };
      }
      return {
        status: 200,
        headers: {},
        body: Buffer.from(
          JSON.stringify({
            schema: "pirate.community-discovery/1",
            mode: "delta",
            binding: bindingC,
            generation: GEN_1,
            since,
            seq: since,
            headSeq: since,
            compactionFloorSeq: "0",
            responseVersion: discRespVer.toString(),
            hasMore: false,
            issuedAtMs: fakeNowMs,
            expiresAtMs: fakeNowMs + 30_000,
            features: featuresC,
            communityDisplay: displayC,
            events: [],
            livePostsComplete: true,
            livePosts: [],
            openDrawsComplete: true,
            openDraws: [],
          }),
        ),
      };
    },
  });

  // Refresh watcher freshness so COMMUNITY_C is eligible at current fakeNowMs!
  await pool.query(
    `UPDATE tip_watcher_state SET last_ok_at = to_timestamp($2::double precision), observed_at_ms = $3 WHERE deployment_id = $1`,
    [dep.deploymentId, (fakeNowMs - 1_000) / 1000, fakeNowMs - 1_000],
  );
  await pool.query(
    `UPDATE deployments SET served_block_ts = $2 WHERE deployment_id = $1`,
    [dep.deploymentId, Math.floor(fakeNowMs / 1000) - 5],
  );
  const pollerC = createDiscoveryPoller({ egress: discEgress, clock: () => fakeNowMs });
  const initSnapC = await pollerC.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_C, clock: () => fakeNowMs });
  assert.equal(initSnapC.status, "ok");

  // PR2-R2 #10a: Older malformed reply (responseVersion <= active) MUST NOT revoke active grant!
  injectStaleMalformedVer = 1n;
  const staleMalRes = await pollerC.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_C, clock: () => fakeNowMs });
  assert.equal(staleMalRes.status, "error");
  assert.equal(staleMalRes.code, "stale_response_version");
  const stillActiveAfterStale = (await pool.query<{ resync_required: boolean; grant_expires_at_ms: string }>(`SELECT resync_required, grant_expires_at_ms::text AS grant_expires_at_ms FROM community_discovery_state WHERE deployment_id = $1 AND community_id = $2`, [dep.deploymentId, COMMUNITY_C])).rows[0]!;
  assert.equal(stillActiveAfterStale.resync_required, false);
  assert.ok(Number(stillActiveAfterStale.grant_expires_at_ms) > fakeNowMs);

  // PR2-R2 #10b: Fresh malformed binding on HTTP 200 with failing resync MUST immediately revoke active grant!
  injectMalformedBinding = true;
  failSnapshotResync = true;
  const malBindRes = await pollerC.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_C, clock: () => fakeNowMs });
  assert.equal(malBindRes.status, "error");
  const revokedAfterMal = (await pool.query<{ resync_required: boolean; grant_expires_at_ms: string }>(`SELECT resync_required, grant_expires_at_ms::text AS grant_expires_at_ms FROM community_discovery_state WHERE deployment_id = $1 AND community_id = $2`, [dep.deploymentId, COMMUNITY_C])).rows[0]!;
  assert.equal(revokedAfterMal.resync_required, true, "Malformed HTTP 200 binding must immediately mark resync_required");
  assert.equal(Number(revokedAfterMal.grant_expires_at_ms), 0, "Malformed HTTP 200 binding must immediately clear active grant");
  failSnapshotResync = false;
  const recoverSnapC = await pollerC.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_C, clock: () => fakeNowMs });
  assert.equal(recoverSnapC.status, "ok");

  // PR2-R2 #9: Expiry during DB lock wait MUST reject promotion via post-lock clock resampling!
  const lockerClient = await pool.connect();
  try {
    await lockerClient.query("BEGIN");
    // Acquire the competing lock after dispatch so this still exercises promotion.
    let received!: () => void;
    const responseReady = new Promise<void>((resolve) => { received = resolve; });
    const lockedPoller = createDiscoveryPoller({
      egress: { async fetch(input) {
        const response = await discEgress.fetch(input);
        await lockerClient.query(
          `SELECT 1 FROM communities WHERE deployment_id = $1 AND community_id = $2 FOR UPDATE`,
          [dep.deploymentId, COMMUNITY_C],
        );
        received();
        return response;
      } },
    });
    const pendingDeltaPromise = lockedPoller.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_C, clock: () => fakeNowMs });
    await Promise.race([responseReady, pendingDeltaPromise.then(() => assert.fail("Expected a delta request"))]);
    await new Promise((r) => setTimeout(r, 120));
    fakeNowMs += 31_000;
    await lockerClient.query("COMMIT");
    const lockedExpiryRes = await pendingDeltaPromise;
    assert.equal(lockedExpiryRes.status, "error", "Expired grant during lock wait must be rejected after acquiring lock");
  } finally {
    lockerClient.release();
  }
  // Restore freshness & grant after lock test.
  await pool.query(
    `UPDATE tip_watcher_state SET last_ok_at = to_timestamp($2::double precision), observed_at_ms = $3 WHERE deployment_id = $1`,
    [dep.deploymentId, (fakeNowMs - 1_000) / 1000, fakeNowMs - 1_000],
  );
  await pool.query(
    `UPDATE deployments SET served_block_ts = $2 WHERE deployment_id = $1`,
    [dep.deploymentId, Math.floor(fakeNowMs / 1000) - 5],
  );
  await pollerC.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_C, clock: () => fakeNowMs });

  // PR2-R2 #11 & Neon #1: Safe-integer profile_revision (3_000_000_000 > 32-bit INTEGER) + BOTH out-of-order
  // completion orders for overlapping author polls!
  let releaseFirstAuth!: () => void;
  const firstAuthGate = new Promise<void>((r) => { releaseFirstAuth = r; });
  let authCallIdx = 0;
  const avHash1 = "1".repeat(64);
  const outOfOrderAuthEgress = createEgressClient({
    lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async (): Promise<EgressResponse> => {
      const idx = ++authCallIdx;
      if (idx === 1) {
        await firstAuthGate;
        // Older poll (pollSeq 1) finishes SECOND omitting AUTHOR_B!
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ schema: "pirate.community-profile-list/1", communityId: COMMUNITY_C, profiles: [] })),
        };
      }
      // Newer poll (pollSeq 2) finishes FIRST with safe-integer revision 3_000_000_000!
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: Buffer.from(
          JSON.stringify({
            schema: "pirate.community-profile-list/1",
            communityId: COMMUNITY_C,
            profiles: [
              {
                schema: "pirate.community-profile/1",
                communityId: COMMUNITY_C,
                authorId: AUTHOR_B,
                revision: 3_000_000_000,
                displayName: "High Rev Artist",
                bio: "B".repeat(750),
                avatarRef: `/api/public/authors/${AUTHOR_B}/media/avatar/${avHash1}.png`,
                coverRef: null,
              },
            ],
          }),
        ),
      };
    },
  });
  const pAuth1 = pollCommunityAuthors(pool, { deploymentId: dep.deploymentId, communityId: COMMUNITY_C, authorIds: [AUTHOR_B], egress: outOfOrderAuthEgress, clock: () => fakeNowMs });
  await new Promise((r) => setTimeout(r, 40));
  const pAuth2 = await pollCommunityAuthors(pool, { deploymentId: dep.deploymentId, communityId: COMMUNITY_C, authorIds: [AUTHOR_B], egress: outOfOrderAuthEgress, clock: () => fakeNowMs });
  assert.equal(pAuth2.updated, 1);
  releaseFirstAuth();
  await pAuth1;
  const authBAfterLateOmit = (await pool.query<{ profile_revision: string }>(`SELECT profile_revision::text AS profile_revision FROM community_authors WHERE deployment_id = $1 AND community_id = $2 AND author_id = $3`, [dep.deploymentId, COMMUNITY_C, AUTHOR_B])).rows[0];
  assert.equal(authBAfterLateOmit?.profile_revision, "3000000000", "Late older omission must NOT delete newer safe-integer profile");

  // Reverse completion order: newer poll omits AUTHOR_B first (tombstones), then older poll returns stale profile -> MUST stay deleted!
  let releaseOldResurrect!: () => void;
  const oldResurrectGate = new Promise<void>((r) => { releaseOldResurrect = r; });
  let authCallIdx2 = 0;
  const reverseOrderEgress = createEgressClient({
    lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async (): Promise<EgressResponse> => {
      const idx = ++authCallIdx2;
      if (idx === 1) {
        await oldResurrectGate;
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              schema: "pirate.community-profile-list/1",
              communityId: COMMUNITY_C,
              profiles: [
                {
                  schema: "pirate.community-profile/1",
                  communityId: COMMUNITY_C,
                  authorId: AUTHOR_B,
                  revision: 2,
                  displayName: "Stale Ghost",
                  bio: null,
                  avatarRef: null,
                  coverRef: null,
                },
              ],
            }),
          ),
        };
      }
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: Buffer.from(JSON.stringify({ schema: "pirate.community-profile-list/1", communityId: COMMUNITY_C, profiles: [] })),
      };
    },
  });
  const pOldProf = pollCommunityAuthors(pool, { deploymentId: dep.deploymentId, communityId: COMMUNITY_C, authorIds: [AUTHOR_B], egress: reverseOrderEgress, clock: () => fakeNowMs });
  await new Promise((r) => setTimeout(r, 40));
  const pNewDel = await pollCommunityAuthors(pool, { deploymentId: dep.deploymentId, communityId: COMMUNITY_C, authorIds: [AUTHOR_B], egress: reverseOrderEgress, clock: () => fakeNowMs });
  assert.equal(pNewDel.deleted, 1);
  releaseOldResurrect();
  await pOldProf;
  assert.equal(
    (await pool.query(`SELECT 1 FROM community_authors WHERE deployment_id = $1 AND community_id = $2 AND author_id = $3`, [dep.deploymentId, COMMUNITY_C, AUTHOR_B])).rowCount,
    0,
    "Older profile response arriving after newer omission must NOT resurrect deleted author",
  );

  // PR2-R2 #16 & Neon #11: Song artwork shared eligibility predicate (empty Content-Type, active post hold,
  // changed manifest_sha256 at same revision, expired item) + per-request image reauthorization!
  artContentType = "";
  const noCtArt = await pollSongArtwork(pool, { deploymentId: dep.deploymentId, communityId: COMMUNITY_C, postId: SONG_POST_B, egress: discEgress, blobStore, clock: () => fakeNowMs });
  assert.equal(noCtArt.updated, false);
  assert.equal(noCtArt.reason, "artwork_content_type_mismatch");
  artContentType = "image/png";

  // Active post hold blocks artwork!
  const postHold = await recordAdverseHold(pool, {
    deploymentId: dep.deploymentId,
    scopeKind: "post",
    communityId: COMMUNITY_C,
    targetId: SONG_POST_B,
    reasonCode: "post_tip_update",
    observedBlockNumber: 102n,
    observedBlockHash: bh(102),
    logIdentity: `${tx("f102")}:0`,
  });
  const heldArt = await pollSongArtwork(pool, { deploymentId: dep.deploymentId, communityId: COMMUNITY_C, postId: SONG_POST_B, egress: discEgress, blobStore, clock: () => fakeNowMs });
  assert.equal(heldArt.updated, false);
  assert.equal(heldArt.reason, "artwork_not_approved");
  await pool.query(`UPDATE adverse_holds SET cleared_at = now(), cleared_reason = 'test' WHERE hold_id = $1`, [postHold.holdId]);

  // Manifest digest mismatch at same revision blocks artwork!
  await pool.query(
    `UPDATE community_post_overlays SET manifest_sha256 = $3 WHERE deployment_id = $1 AND community_id = $2 AND post_id = $4`,
    [dep.deploymentId, COMMUNITY_C, `0x${"9".repeat(64)}`, SONG_POST_B],
  );
  const badManifestArt = await pollSongArtwork(pool, { deploymentId: dep.deploymentId, communityId: COMMUNITY_C, postId: SONG_POST_B, egress: discEgress, blobStore, clock: () => fakeNowMs });
  assert.equal(badManifestArt.updated, false);
  assert.equal(badManifestArt.reason, "artwork_not_approved");
  await pool.query(
    `UPDATE community_post_overlays SET manifest_sha256 = $3, item_expires_at_ms = $4 WHERE deployment_id = $1 AND community_id = $2 AND post_id = $5`,
    [dep.deploymentId, COMMUNITY_C, songCGoodSha, fakeNowMs - 1, SONG_POST_B],
  );
  const expiredItemArt = await pollSongArtwork(pool, { deploymentId: dep.deploymentId, communityId: COMMUNITY_C, postId: SONG_POST_B, egress: discEgress, blobStore, clock: () => fakeNowMs });
  assert.equal(expiredItemArt.updated, false);
  assert.equal(expiredItemArt.reason, "artwork_not_approved");

  // Only the item expires between the initial decision and dispatch.
  // Moving the clock back after the live check must not revive it either.
  await pool.query(
    `UPDATE community_post_overlays SET item_expires_at_ms = $4 WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
    [dep.deploymentId, COMMUNITY_C, SONG_POST_B, fakeNowMs + 1],
  );
  for (const [dispatchOffset, reason] of [[2, "eligibility_lost"], [0, "discovery_clock_regressed"]] as const) {
    let requests = 0;
    let reads = 0;
    const result = await pollSongArtwork(pool, {
      deploymentId: dep.deploymentId, communityId: COMMUNITY_C, postId: SONG_POST_B, blobStore,
      clock: () => fakeNowMs + ([0, 2][reads++] ?? dispatchOffset),
      egress: { async fetch(input) {
        requests++;
        return discEgress.fetch(input);
      } },
    });
    assert.equal(requests, 0);
    assert.deepEqual(result, { updated: false, reason });
  }

  await pool.query(
    `UPDATE community_post_overlays SET item_expires_at_ms = NULL WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
    [dep.deploymentId, COMMUNITY_C, SONG_POST_B],
  );
  const validArtOk = await pollSongArtwork(pool, { deploymentId: dep.deploymentId, communityId: COMMUNITY_C, postId: SONG_POST_B, egress: discEgress, blobStore, clock: () => fakeNowMs });
  assert.equal(validArtOk.updated, true, "Eligible song artwork with matching digest and Content-Type must commit cleanly");

  // Neon #3: Concurrent discovery invalidation + artwork + community images + authors MUST NOT deadlock (40P01)!
  await Promise.all([
    invalidateCommunityDiscovery(pool, { deploymentId: dep.deploymentId, communityId: COMMUNITY_C, reason: "concurrent_stress" }),
    pollSongArtwork(pool, { deploymentId: dep.deploymentId, communityId: COMMUNITY_C, postId: SONG_POST_B, egress: discEgress, blobStore, clock: () => fakeNowMs }),
    pollCommunityImages(pool, { deploymentId: dep.deploymentId, communityId: COMMUNITY_C, egress: discEgress, blobStore, clock: () => fakeNowMs }),
    pollCommunityAuthors(pool, { deploymentId: dep.deploymentId, communityId: COMMUNITY_C, authorIds: [AUTHOR_A], egress: outOfOrderAuthEgress, clock: () => fakeNowMs }),
  ]);

  // Re-establish clean discovery grant, then lose Web2 authority between avatar.jpg and cover.jpg ->
  // avatar updates, cover MUST NOT be fetched!
  await pollerC.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_C, clock: () => fakeNowMs });
  coverFetched = false;
  revokeWeb2AfterAvatar = true;
  const splitImg = await pollCommunityImages(pool, {
    deploymentId: dep.deploymentId,
    communityId: COMMUNITY_C,
    egress: discEgress,
    blobStore,
    clock: () => fakeNowMs,
  });
  assert.equal(splitImg.avatarUpdated, false, "Avatar commit must fail closed once Web2 revoked before commit");
  assert.equal(splitImg.coverUpdated, false);
  assert.equal(coverFetched, false, "Cover must NOT be fetched once Web2 authority was lost during avatar fetch");
});

test("Phase 1 PR #2: Round 3 cold-start deep backfill, start-block invalidation, recovery qualification, Step 5/6 fencing, idle recheck, suffix clamping, discovery leases/missing keys/blocked authors, and hydrator rotation", async (t) => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    t.skip("DATABASE_URL not set");
    return;
  }
  const iso = await openIsolatedTestDatabase(dbUrl);
  const pool: PgPool = iso.pool;
  t.after(async () => {
    await iso.close();
  });

  const rawRegistry = await readFile(new URL("../config/deployments.v1.json", import.meta.url), "utf8");
  const registry = parseDeploymentRegistry(rawRegistry);
  const prod6343 = registry.deployments.find((d): d is AdmittedDeploymentConfig => d.enabled);
  assert.ok(prod6343);

  const dirCode = "0x608060405200cc01" as Hex;
  const postsCode = "0x608060405200dd02" as Hex;
  const depBase = buildSyntheticLowStartDeployment(prod6343, 98n);
  const dep: AdmittedDeploymentConfig = {
    ...depBase,
    directory: { ...depBase.directory, deploymentBlock: 98n, runtimeHash: keccak256(dirCode) },
    posts: { ...depBase.posts, deploymentBlock: 98n, runtimeHash: keccak256(postsCode) },
  };
  await admitDeployment(pool, dep);

  const makeSource = (name: string, group: string, chainId = 6343, genesisHash = dep.genesisHash) =>
    new SyntheticChainSource({
      name,
      providerGroup: group,
      chainId,
      genesisHash,
      directoryAddress: dep.directory.address,
      directoryCode: dirCode,
      directoryStartBlock: 98n,
      postsAddress: dep.posts.address,
      postsCode,
      postsStartBlock: 98n,
    });
  const primary = makeSource("primary-r3", "group-r3-a");
  const secondary = makeSource("secondary-r3", "group-r3-b");

  const cfg1 = buildCanonicalConfigManifest({
    chainId: 6343,
    directory: dep.directory.address,
    postsContract: dep.posts.address,
    communityKey: COMMUNITY_KEY_A,
    communityId: COMMUNITY_A,
    installationId: INSTALL_A,
    configurationRevision: 1,
    controller: CONTROLLER_A,
    publisher: PUBLISHER_A,
    origin: ORIGIN_A,
    catalogPolicy: false,
  });
  const cfg1Uri = (await computeIpfsUnixfsUri(cfg1.bytes)).uri;

  // 1. PR2-R3 #14 (start-block Web2ProofsInvalidated) + PR2-R3 #1 & Neon-R3 #1 (deep cold-start backfill):
  //    Build 20 blocks (98..117 safe, 118 unconfirmed tip), with Web2ProofsInvalidated(gen=2) in block 98 itself!
  //    Run with maxBlocksPerCycle=2n, maxAnchorWalkBlocks=4 (gap 117-99 = 18 >> 4, modeling 6343's >2.86M gap)!
  const block97: SyntheticBlockSpec = { number: 97n, hash: bh(97), parentHash: bh(96), timestampSec: 1_766_670_097, receipts: [] };
  const block98: SyntheticBlockSpec = {
    number: 98n,
    hash: bh(98),
    parentHash: bh(97),
    timestampSec: 1_766_670_098,
    receipts: [
      {
        transactionHash: tx("3980"),
        blockNumber: 98n,
        blockHash: bh(98),
        transactionIndex: 0,
        status: "success",
        logs: [
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("3980"), 0, 0, "Web2ProofsInvalidated", { previousVerifier: VERIFIER_INIT, newVerifier: VERIFIER_WEB2_NEW }, [{ type: "uint64" }, { type: "uint64" }], [2n, 1_766_670_098n]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("3980"), 0, 1, "CommunityRegistered", { communityId: COMMUNITY_A, registry: ZERO_ADDRESS }, [{ type: "bytes32" }], [ZERO_BYTES32]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("3980"), 0, 2, "CommunityBound", { communityId: COMMUNITY_A }, [{ type: "tuple", components: [{ name: "communityKey", type: "bytes32" }, { name: "installationId", type: "bytes32" }] }], [{ communityKey: COMMUNITY_KEY_A, installationId: INSTALL_A }]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("3980"), 0, 3, "OriginConfigured", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "tuple", components: [{ name: "sha256Digest", type: "bytes32" }, { name: "revision", type: "uint64" }, { name: "controllerRevision", type: "uint64" }] }], [1n, { sha256Digest: sha256Hex(ORIGIN_A), revision: 1n, controllerRevision: 1n }]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("3980"), 0, 4, "ConfigurationPublished", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "string" }], [1n, CONTROLLER_A, PUBLISHER_A, ZERO_ADDRESS, ZERO_ADDRESS, cfg1.sha256, cfg1Uri]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("3980"), 0, 5, "ListingChanged", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "bool" }, { type: "bytes32" }], [1n, true, ZERO_BYTES32]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("3980"), 0, 6, "Web2Verified", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "tuple", components: [{ name: "originRevision", type: "uint64" }, { name: "controllerRevision", type: "uint64" }, { name: "observedAt", type: "uint64" }, { name: "validUntil", type: "uint64" }, { name: "evidenceSha256", type: "bytes32" }] }], [1n, { originRevision: 1n, controllerRevision: 1n, observedAt: 1_766_670_099n, validUntil: 1_766_900_000n, evidenceSha256: `0x${"5".repeat(64)}` }]),
          encodeDirLog(dep.directory.address, 98n, bh(98), tx("3980"), 0, 7, "Web2ProofGenerationAccepted", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "uint64" }], [1n, 2n]),
        ],
      },
    ],
  };
  for (const s of [primary, secondary]) {
    s.addBlock(block97, false);
    s.addBlock(block98, true);
    for (let n = 99; n <= 117; n++) {
      s.addBlock({ number: BigInt(n), hash: bh(n), parentHash: bh(n - 1), timestampSec: 1_766_670_000 + n, receipts: [] }, true);
    }
    s.addUnconfirmedTip(118n, bh(118), bh(117), 1_766_670_118);
  }

  // First 3 batches advance scanned_block to 103 while keeping served_block NULL (unproved history never served!).
  for (let i = 0; i < 3; i++) {
    const bRes = await syncDeploymentCycle(pool, dep, { primary, secondary }, { maxBlocksPerCycle: 2n, maxAnchorWalkBlocks: 4 });
    assert.equal(bRes.status, "backfilling");
    assert.equal(bRes.scannedBlock, BigInt(99 + i * 2));
  }
  const midBackfillRow = (await pool.query<{ scanned_block: string | null; served_block: string | null }>(`SELECT scanned_block::text AS scanned_block, served_block::text AS served_block FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]!;
  assert.equal(midBackfillRow.scanned_block, "103");
  assert.equal(midBackfillRow.served_block, null, "Deep backfill must keep unproved history out of served_block");

  // A disagreement before writing a batch must leave the verified prefix intact.
  const twoBlocks = { maxBlocksPerCycle: 2n, maxAnchorWalkBlocks: 4 };
  const oneBlock = { ...twoBlocks, maxBlocksPerCycle: 1n };
  const injectExtraLog = (height: number) => {
    primary.extraLogsAtBlock.set(BigInt(height), [{
      ...block98.receipts[0]!.logs[0]!, blockNumber: BigInt(height), blockHash: bh(height), transactionHash: tx("5105"),
    }]);
  };
  injectExtraLog(104);
  const mismatch = await syncDeploymentCycle(pool, dep, { primary, secondary }, twoBlocks);
  assert.deepEqual(mismatch, { status: "frozen", freezeReason: "dual_source_log_mismatch" });
  primary.extraLogsAtBlock.clear();
  assert.deepEqual(await syncDeploymentCycle(pool, dep, { primary, secondary }, twoBlocks), mismatch);

  // Resuming still requires agreement on the live hash at the stored cursor.
  const orig103 = secondary.blocks.get(103n)!;
  secondary.blocks.set(103n, { ...orig103, hash: bh(103, "f") });
  await assert.rejects(
    () => reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary }, oneBlock),
    (err: unknown) => err instanceof AggregateError && err.code === "dual_source_header_mismatch",
  );
  secondary.blocks.set(103n, orig103);

  // No response at 104 is an availability failure, even if the only
  // remaining archive after a 4444 response has no header either.
  const orig104 = primary.blocks.get(104n)!;
  primary.blocks.delete(104n);
  secondary.blocks.delete(104n);
  const expectUnavailable = async () => {
    await assert.rejects(
      () => reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary }, twoBlocks),
      (err: unknown) => err instanceof AggregateError && err.code === "history_source_unavailable",
    );
    const cursor = await pool.query(
      `SELECT scanned_block::text, served_block, freeze_reason FROM deployments WHERE deployment_id = $1`,
      [dep.deploymentId],
    );
    assert.deepEqual(cursor.rows[0], { scanned_block: "103", served_block: null, freeze_reason: "recovery_resume:history_source_unavailable" });
  };
  await expectUnavailable();
  primary.blocks.set(104n, orig104);
  await expectUnavailable(); // Only one source returned a header.
  primary.prunedBelowBlock = 105n;
  await expectUnavailable();
  primary.prunedBelowBlock = null;
  secondary.blocks.set(104n, orig104);
  primary.failHeaderAtBlock = 105n;
  await expectUnavailable();
  primary.failHeaderAtBlock = null;
  const resumed = await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary }, oneBlock);
  assert.equal(resumed.scannedBlock, 104n);
  assert.equal(resumed.backfilling, true);

  // Corrupt parent link at block 105 midway -> MUST freeze with scan_parent_mismatch without skipping broken link!
  const orig105 = primary.blocks.get(105n)!;
  const broken105: SyntheticBlockSpec = { ...orig105, parentHash: bh(104, "e") };
  primary.blocks.set(105n, broken105);
  secondary.blocks.set(105n, broken105);
  await assert.rejects(
    () => reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary }, { maxBlocksPerCycle: 2n, maxAnchorWalkBlocks: 4 }),
    (err: unknown) => err instanceof AggregateError && err.code === "scan_parent_mismatch",
  );
  primary.blocks.set(105n, orig105);
  secondary.blocks.set(105n, orig105);

  // Two actual different headers must still fail as a disagreement.
  secondary.blocks.set(105n, { ...orig105, hash: bh(105, "f") });
  await assert.rejects(
    () => reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary }, twoBlocks),
    (err: unknown) => err instanceof AggregateError && err.code === "dual_source_header_mismatch",
  );
  secondary.blocks.set(105n, orig105);

  injectExtraLog(105);
  await assert.rejects(
    () => reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary }, twoBlocks),
    (err: unknown) => err instanceof AggregateError && err.code === "dual_source_log_mismatch",
  );
  primary.extraLogsAtBlock.clear();

  // None of the rejected batches at 105 should force a replay from 98.
  const recStep1 = await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary }, oneBlock);
  assert.equal(recStep1.unfrozen, false);
  assert.equal(recStep1.backfilling, true);
  assert.equal(recStep1.scannedBlock, 105n);

  // At 113 only the lower anchor is in reach. Resume the four batches from 105
  // without discarding progress or publishing until both walks fit the bound.
  for (const s of [primary, secondary]) s.addUnconfirmedTip(119n, bh(119), bh(118), 1_766_670_119);
  secondary.safeBlockNumber = 118n;
  const atBoundary = await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary }, {
    ...twoBlocks, maxBackfillCycles: 4,
  });
  assert.equal(atBoundary.backfilling, true);
  assert.equal(atBoundary.scannedBlock, 113n);
  assert.equal(atBoundary.reconciliationVersion, recStep1.reconciliationVersion);
  const unpublished = await pool.query(
    `SELECT served_block, freeze_reason FROM deployments WHERE deployment_id = $1`, [dep.deploymentId],
  );
  assert.deepEqual(unpublished.rows[0], { served_block: null, freeze_reason: "recovery_backfilling" });

  // Lose the lease during validation after committing 114. A new worker
  // must revalidate from the retained cursor before publishing 115.
  let validationClock = 1_766_670_200_000;
  const readForValidation = primary.getDirectoryCommunityState.bind(primary);
  const validationHeights = new Set<bigint>();
  primary.getDirectoryCommunityState = async (address, id, height) => {
    validationHeights.add(height);
    validationClock += 2_000;
    return readForValidation(address, id, height);
  };
  await assert.rejects(
    () => reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary }, {
      ...oneBlock, clock: () => validationClock, leaseTtlMs: 1_000,
    }),
    (err: unknown) => err instanceof AggregateError && err.code === "reconciliation_version_mismatch",
  );
  const interrupted = await pool.query(
    `SELECT scanned_block::text, served_block, freeze_reason FROM deployments WHERE deployment_id = $1`,
    [dep.deploymentId],
  );
  assert.deepEqual(interrupted.rows[0], { scanned_block: "114", served_block: null, freeze_reason: "recovery_validating" });
  const recFinish = await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary }, oneBlock);
  primary.getDirectoryCommunityState = readForValidation;
  assert.deepEqual([...validationHeights], [114n, 115n]);
  assert.equal(recFinish.reconciliationVersion, atBoundary.reconciliationVersion);
  assert.equal(recFinish.unfrozen, true);
  assert.equal((await pool.query(
    `SELECT served_block::text FROM deployments WHERE deployment_id = $1`, [dep.deploymentId],
  )).rows[0]?.served_block, "115");

  // Expiry without a replacement must already prevent a scan commit.
  let forkClockMs = 1_766_670_300_000;
  const leaseOptions = { clock: () => forkClockMs, leaseTtlMs: 1_000 };
  primary.onGetLogsHook = () => { forkClockMs += 1_000; };
  const expiredScan = await syncDeploymentCycle(pool, dep, { primary, secondary }, leaseOptions);
  primary.onGetLogsHook = null;
  assert.equal(expiredScan.status, "stale_worker");
  const beforeFork = await pool.query(
    `SELECT scanned_block::text, served_block::text, freeze_reason FROM deployments WHERE deployment_id = $1`,
    [dep.deploymentId],
  );
  assert.deepEqual(beforeFork.rows[0], { scanned_block: "115", served_block: "115", freeze_reason: null });

  // Pause the old worker on its fork check at 115. A new owner publishes 117
  // at the same reconciliation version before the old worker can freeze it.
  const forkPrimary = makeSource("fork-primary", "fork-a");
  const forkSecondary = makeSource("fork-secondary", "fork-b");
  for (const source of [forkPrimary, forkSecondary]) {
    for (let n = 97; n <= 119; n++) {
      const block = primary.blocks.get(BigInt(n))!;
      source.addBlock(n < 115 ? block : {
        ...block, hash: bh(n, "f"), parentHash: n === 115 ? bh(114) : bh(n - 1, "f"),
      }, n <= 117);
    }
  }
  const readFork = forkPrimary.getBlockByNumber.bind(forkPrimary);
  forkPrimary.getBlockByNumber = async (height) => {
    if (height === 115n) {
      forkPrimary.getBlockByNumber = readFork;
      forkClockMs += 1_000;
      const winner = await syncDeploymentCycle(pool, dep, { primary, secondary }, leaseOptions);
      assert.equal(winner.status, "synced");
      assert.equal(winner.servedBlock, 117n);
    }
    return readFork(height);
  };
  const overtaken = await syncDeploymentCycle(pool, dep, { primary: forkPrimary, secondary: forkSecondary }, leaseOptions);
  assert.equal(overtaken.status, "stale_worker");
  const afterFork = await pool.query(
    `SELECT scanned_block::text, served_block::text, freeze_reason, reconciliation_version::text
       FROM deployments WHERE deployment_id = $1`,
    [dep.deploymentId],
  );
  assert.deepEqual(afterFork.rows[0], {
    scanned_block: "117", served_block: "117", freeze_reason: null,
    reconciliation_version: recFinish.reconciliationVersion.toString(),
  });
  secondary.safeBlockNumber = 117n;
  const web2GenAfterStartInv = (await pool.query<{ generation: string; verifier: string }>(`SELECT generation::text AS generation, verifier FROM proof_authorities WHERE deployment_id = $1 AND proof_type = 'web2'`, [dep.deploymentId])).rows[0]!;
  assert.equal(web2GenAfterStartInv.generation, "2", "Start-block Web2ProofsInvalidated must replay cleanly to gen 2");
  assert.equal(web2GenAfterStartInv.verifier, VERIFIER_WEB2_NEW.toLowerCase());

  // 2. PR2-R3 #3: Recovery MUST refuse healthy unfrozen deployment AND agreeing wrong-network sources without rewinding!
  await assert.rejects(
    () => reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary }),
    (err: unknown) => err instanceof AggregateError && err.code === "deployment_not_frozen",
  );
  // Freeze deployment, then pass TWO agreeing wrong-network sources -> zero writes/rewinds!
  await pool.query(`UPDATE deployments SET freeze_reason = 'manual_audit_freeze', reconciliation_version = reconciliation_version + 1 WHERE deployment_id = $1`, [dep.deploymentId]);
  const beforeWrongNet = (await pool.query<{ served_block: string; scanned_block: string; reconciliation_version: string; freeze_reason: string }>(`SELECT served_block::text AS served_block, scanned_block::text AS scanned_block, reconciliation_version::text AS reconciliation_version, freeze_reason FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]!;
  const wrongPrimary = makeSource("wrong-p", "group-w-a", 99999, bh(999, "a"));
  const wrongSecondary = makeSource("wrong-s", "group-w-b", 99999, bh(999, "a"));
  for (const ws of [wrongPrimary, wrongSecondary]) {
    ws.addBlock({ number: 117n, hash: bh(117, "w"), parentHash: bh(116, "w"), timestampSec: 1_766_670_117, receipts: [] }, true);
    ws.addUnconfirmedTip(118n, bh(118, "w"), bh(117, "w"), 1_766_670_118);
  }
  await assert.rejects(
    () => reopenFrozenDeploymentAfterRecovery(pool, dep, { primary: wrongPrimary, secondary: wrongSecondary }),
    (err: unknown) => err instanceof AggregateError && err.code === "deployment_pin_mismatch",
  );
  const afterWrongNet = (await pool.query<{ served_block: string; scanned_block: string; reconciliation_version: string; freeze_reason: string }>(`SELECT served_block::text AS served_block, scanned_block::text AS scanned_block, reconciliation_version::text AS reconciliation_version, freeze_reason FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]!;
  assert.deepEqual(afterWrongNet, beforeWrongNet, "Agreeing wrong-network sources must NOT rewind or mutate any DB state");

  // 3. PR2-R3 #5: Idle recovery MUST recheck live safe hash after state reads so same-height replacement stays frozen!
  const orig117 = primary.blocks.get(117n)!;
  const origGetCommState = primary.getDirectoryCommunityState.bind(primary);
  let swappedDuringIdle = false;
  primary.getDirectoryCommunityState = async (dirAddr, commId, blk) => {
    const res = await origGetCommState(dirAddr, commId, blk);
    if (!swappedDuringIdle) {
      swappedDuringIdle = true;
      const replaced117: SyntheticBlockSpec = { ...orig117, hash: bh(117, "r") };
      primary.blocks.set(117n, replaced117);
      secondary.blocks.set(117n, replaced117);
    }
    return res;
  };
  await assert.rejects(
    () => reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary }),
    (err: unknown) => err instanceof AggregateError && err.code === "safe_head_changed_during_publish",
  );
  primary.getDirectoryCommunityState = origGetCommState;
  primary.blocks.set(117n, orig117);
  secondary.blocks.set(117n, orig117);
  assert.notEqual(
    (await pool.query<{ freeze_reason: string | null }>(`SELECT freeze_reason FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]?.freeze_reason,
    null,
    "Same-height replacement during idle recovery must leave deployment frozen",
  );
  // Clean recovery succeeds once honest 117 is restored!
  assert.equal((await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary })).unfrozen, true);

  // 4. PR2-R3 #4 & Neon-R3 #2:
  //    (a) Malformed known Directory ListingChanged log freezes BEFORE advancing scanned_block past 117!
  const malformedListingLog: RpcRawLog = {
    address: dep.directory.address,
    blockNumber: 118n,
    blockHash: bh(118),
    transactionHash: tx("3118"),
    transactionIndex: 0,
    logIndex: 0,
    topics: encodeEventTopics({ abi: COMMUNITY_DIRECTORY_V3_ABI, eventName: "ListingChanged", args: { communityId: COMMUNITY_A } }) as Hex[],
    data: "0x1234" as Hex, // malformed non-indexed ABI payload!
  };
  const badBlock118: SyntheticBlockSpec = {
    number: 118n,
    hash: bh(118),
    parentHash: bh(117),
    timestampSec: 1_766_670_118,
    receipts: [{ transactionHash: tx("3118"), blockNumber: 118n, blockHash: bh(118), transactionIndex: 0, status: "success", logs: [malformedListingLog] }],
  };
  for (const s of [primary, secondary]) {
    s.addBlock(badBlock118, true);
    s.addUnconfirmedTip(119n, bh(119), bh(118), 1_766_670_119);
  }
  const malLogRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(malLogRes.status, "frozen");
  assert.equal(
    (await pool.query<{ scanned_block: string | null }>(`SELECT scanned_block::text AS scanned_block FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]?.scanned_block,
    "117",
    "Malformed known ListingChanged event must freeze BEFORE advancing scanned_block",
  );

  //    (b) Step 5 -> Step 6 interleaving: Cycle 1 pauses after committing 118 while lease expires;
  //        Cycle 2 takes over and publishes 118 AND 119; Cycle 1 resumes Step 6 -> returns stale_worker
  //        and NEVER freezes the healthy winning deployment at 119!
  const goodBlock118: SyntheticBlockSpec = { number: 118n, hash: bh(118), parentHash: bh(117), timestampSec: 1_766_670_118, receipts: [] };
  const goodBlock119: SyntheticBlockSpec = { number: 119n, hash: bh(119), parentHash: bh(118), timestampSec: 1_766_670_119, receipts: [] };
  for (const s of [primary, secondary]) {
    s.addBlock(goodBlock118, true);
    s.addBlock(goodBlock119, false);
    s.safeBlockNumber = 118n;
    s.latestBlockNumber = 119n;
  }
  // Unfreeze at 117 via recovery (first pull safe back to 117, reopen cleanly, then advance safe to 118!).
  primary.safeBlockNumber = 117n;
  secondary.safeBlockNumber = 117n;
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });
  primary.safeBlockNumber = 118n;
  secondary.safeBlockNumber = 118n;

  const preRaceDep = (await pool.query<{ reconciliation_version: string; projection_version: string }>(`SELECT reconciliation_version::text AS reconciliation_version, projection_version::text AS projection_version FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]!;
  let scanClockMs = 1_766_670_500_000;
  const cycle1Outcome = await syncDeploymentCycle(pool, dep, { primary, secondary }, {
    clock: () => scanClockMs,
    leaseTtlMs: 1_000,
    onAfterScanCommit: async () => {
      // Simulate long pause expiring Cycle 1's lease while Cycle 2 advances & publishes 118 -> 119!
      scanClockMs += 5_000;
      for (const s of [primary, secondary]) {
        s.safeBlockNumber = 119n;
        s.addUnconfirmedTip(120n, bh(120), bh(119), 1_766_670_120);
      }
      const c2 = await syncDeploymentCycle(pool, dep, { primary, secondary }, { clock: () => scanClockMs });
      assert.equal(c2.status, "synced");
      assert.equal(c2.servedBlock, 119n);
    },
  });
  assert.equal(cycle1Outcome.status, "stale_worker", "Overtaken Cycle 1 paused between Step 5 and Step 6 must return stale_worker");
  // Also prove DB-layer freezeDeployment refuses a stale Step 6 error even at the SAME reconciliation_version
  // once projection_version / served_block / scanned_block advanced!
  const staleStep6Freeze = await freezeDeployment(pool, dep.deploymentId, "late_step6_error", {
    expectedReconciliationVersion: BigInt(preRaceDep.reconciliation_version),
    expectedProjectionVersion: BigInt(preRaceDep.projection_version),
    expectedScannedBlock: 118n,
    expectedServedBlock: 117n,
  });
  assert.equal(staleStep6Freeze.frozen, false, "Stale Step 6 freeze must be refused after winner published");
  const winnerRow = (await pool.query<{ served_block: string | null; freeze_reason: string | null }>(`SELECT served_block::text AS served_block, freeze_reason FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]!;
  assert.equal(winnerRow.served_block, "119");
  assert.equal(winnerRow.freeze_reason, null, "Overtaken Cycle 1 must NEVER freeze winning deployment");

  // 5. PR2-R3 #11: resetUnservedScannedSuffixFenced with served=117 < reconciled=118 < scanned=119 AND crossing range [116..119]
  //    clamps BOTH reconciled_block and scanned_block to 117 while preserving verified prefix [116..117]!
  await pool.query(
    `UPDATE deployments
        SET served_block = 117, served_block_hash = $2, served_block_ts = 1766670117,
            reconciled_block = 118, reconciled_block_hash = $3, reconciled_block_ts = 1766670118,
            scanned_block = 119, scanned_block_hash = $4,
            freeze_reason = 'test_suffix_clamp'
      WHERE deployment_id = $1`,
    [dep.deploymentId, bh(117), bh(118), bh(119)],
  );
  await pool.query(`DELETE FROM scan_ranges WHERE deployment_id = $1 AND from_block >= 116`, [dep.deploymentId]);
  await pool.query(
    `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
     VALUES ($1,$2,116,119,$3,$4,0,TRUE), ($1,$5,116,119,$3,$4,0,TRUE)`,
    [dep.deploymentId, dep.directory.address, bh(116), bh(119), dep.posts.address],
  );
  const verBeforeClamp = BigInt((await pool.query<{ reconciliation_version: string }>(`SELECT reconciliation_version FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]!.reconciliation_version);
  await resetUnservedScannedSuffixFenced(pool, {
    deploymentId: dep.deploymentId,
    expectedReconciliationVersion: verBeforeClamp,
  });
  const afterClamp = (await pool.query<{ served_block: string; reconciled_block: string; scanned_block: string }>(`SELECT served_block::text AS served_block, reconciled_block::text AS reconciled_block, scanned_block::text AS scanned_block FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]!;
  assert.deepEqual(afterClamp, { served_block: "117", reconciled_block: "117", scanned_block: "117" });
  const trimmedPrefix = await pool.query<{ to_block: string; to_block_hash: string }>(
    `SELECT to_block::text AS to_block, to_block_hash FROM scan_ranges
      WHERE deployment_id = $1 AND canonical = TRUE AND from_block = 116`,
    [dep.deploymentId],
  );
  assert.equal(trimmedPrefix.rowCount, 2, "Both contracts must retain verified trimmed [116..117] prefix");
  for (const row of trimmedPrefix.rows) {
    assert.equal(row.to_block, "117");
    assert.equal(row.to_block_hash, bh(117));
  }
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });

  // 6. PR2-R3 #7, #8, #9, #14 & Neon-R3 #5, #6:
  //    Discovery synchronous local lease + cross-instance 35s snapshot lease + missing top-level binding/generation
  //    invalidation + blocked author allocation followed by hold (0 HTTP hits) + MAX_SAFE_INTEGER profile revision!
  let fakeNowMs = 1_766_670_200_000;
  await pool.query(
    `UPDATE communities SET policy_state = 'ok', origin_url = $3 WHERE deployment_id = $1 AND community_id = $2`,
    [dep.deploymentId, COMMUNITY_A, ORIGIN_A],
  );
  await pool.query(
    `UPDATE config_revisions SET validation_state = 'ok', origin_url = $3, raw_manifest_bytes = $4, parsed_manifest_json = $5::jsonb
      WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 1`,
    [dep.deploymentId, COMMUNITY_A, ORIGIN_A, cfg1.bytes, JSON.stringify(cfg1.doc)],
  );
  await pool.query(
    `UPDATE deployments SET served_block_ts = $2 WHERE deployment_id = $1`,
    [dep.deploymentId, Math.floor(fakeNowMs / 1000) - 5],
  );
  await pool.query(
    `UPDATE tip_watcher_state SET observed_tip_block = 119, observed_tip_hash = $2, covered_from_block = 98, last_ok_at = to_timestamp($3::double precision), observed_at_ms = $4, last_error = NULL WHERE deployment_id = $1`,
    [dep.deploymentId, bh(119), (fakeNowMs - 1_000) / 1000, fakeNowMs - 1_000],
  );

  const bindingA = {
    chainId: 6343,
    directoryAddress: dep.directory.address,
    postsAddress: dep.posts.address,
    communityId: COMMUNITY_A,
    installationId: INSTALL_A,
    configurationRevision: "1",
    configurationSha256: cfg1.sha256,
    controllerRevision: "1",
    originRevision: "1",
    canonicalOrigin: ORIGIN_A,
  };
  const featuresA = { study: true, karaoke: true, dance: false, rewards: false, live: false, videos: true };
  const displayA = { name: "Community A", description: "R3", lang: "en", dir: "ltr", avatarUrl: null, coverUrl: null, reportUrl: `${ORIGIN_A}/report` };
  let r3RespVer = 1n;
  let r3SnapId = 0;
  let holdSnapPage1!: () => void;
  let snapPage1Entered!: () => void;
  const snapPage1Gate = new Promise<void>((r) => { holdSnapPage1 = r; });
  const snapPage1Ready = new Promise<void>((r) => { snapPage1Entered = r; });
  let pauseFirstSnap = true;
  let omitTopKey: "binding" | "generation" | "events" | null = null;
  let blockResync = false;
  let snapHits = 0;
  let authorHttpHits = 0;

  const r3Egress = createEgressClient({
    lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async ({ url }): Promise<EgressResponse> => {
      if (url.pathname === "/api/public/authors") {
        authorHttpHits++;
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              schema: "pirate.community-profile-list/1",
              communityId: COMMUNITY_A,
              profiles: [
                {
                  schema: "pirate.community-profile/1",
                  communityId: COMMUNITY_A,
                  authorId: AUTHOR_A,
                  revision: Number.MAX_SAFE_INTEGER,
                  displayName: "Max Safe Rev",
                  bio: null,
                  avatarRef: null,
                  coverRef: null,
                },
              ],
            }),
          ),
        };
      }
      const mode = url.searchParams.get("mode");
      if (mode === "snapshot") {
        if (blockResync) return { status: 503, headers: {}, body: new Uint8Array() };
        snapHits++;
        if (pauseFirstSnap) {
          pauseFirstSnap = false;
          snapPage1Entered();
          await snapPage1Gate;
        }
        r3SnapId++;
        r3RespVer++;
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              schema: "pirate.community-discovery/1",
              mode: "snapshot",
              binding: bindingA,
              generation: GEN_1,
              snapshotId: `r3-snap-${r3SnapId}`,
              baseSeq: "1",
              headSeq: "1",
              compactionFloorSeq: "0",
              responseVersion: r3RespVer.toString(),
              offset: 0,
              totalCount: 0,
              issuedAtMs: fakeNowMs,
              expiresAtMs: fakeNowMs + 30_000,
              complete: true,
              nextCursor: null,
              features: featuresA,
              communityDisplay: displayA,
              posts: [],
              livePostsComplete: true,
              livePosts: [],
              openDrawsComplete: true,
              openDraws: [],
            }),
          ),
        };
      }
      r3RespVer++;
      const deltaObj: Record<string, unknown> = {
        schema: "pirate.community-discovery/1",
        mode: "delta",
        binding: bindingA,
        generation: GEN_1,
        since: "1",
        seq: "1",
        headSeq: "1",
        compactionFloorSeq: "0",
        responseVersion: r3RespVer.toString(),
        hasMore: false,
        issuedAtMs: fakeNowMs,
        expiresAtMs: fakeNowMs + 30_000,
        features: featuresA,
        communityDisplay: displayA,
        events: [],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      };
      if (omitTopKey !== null) {
        delete deltaObj[omitTopKey];
        omitTopKey = null;
      }
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(deltaObj)) };
    },
  });

  const poller1 = createDiscoveryPoller({ egress: r3Egress, clock: () => fakeNowMs, workerOwnerId: "inst-1" });
  const poller2 = createDiscoveryPoller({ egress: r3Egress, clock: () => fakeNowMs, workerOwnerId: "inst-2" });

  // Simultaneous calls on the SAME instance -> synchronous inFlight reservation blocks second immediately!
  const p1A = poller1.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_A, clock: () => fakeNowMs });
  const p1B = poller1.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_A, clock: () => fakeNowMs });
  assert.equal((await p1B).status, "skipped_in_flight");
  await Promise.race([
    snapPage1Ready,
    p1A.then((res) => {
      throw new Error(`p1A exited before entering snapshot: ${JSON.stringify(res)}`);
    }),
  ]);
  assert.equal(snapHits, 1);

  // Advance clock by +35s (> 30s old TTL, < 60s snapshot lifetime) while poller1 is still running ->
  // second poller instance MUST STILL be blocked by poller1's 68s+ lease!
  fakeNowMs += 35_000;
  await pool.query(`UPDATE tip_watcher_state SET last_ok_at = to_timestamp($2::double precision), observed_at_ms = $3 WHERE deployment_id = $1`, [dep.deploymentId, (fakeNowMs - 1_000) / 1000, fakeNowMs - 1_000]);
  await pool.query(`UPDATE deployments SET served_block_ts = $2 WHERE deployment_id = $1`, [dep.deploymentId, Math.floor(fakeNowMs / 1000) - 5]);
  const p2During = await poller2.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_A, clock: () => fakeNowMs });
  assert.equal(p2During.status, "skipped_in_flight", "Second instance at +35s must be blocked during active 60s snapshot");
  holdSnapPage1();
  assert.equal((await p1A).status, "ok");

  const pollInput = { pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_A, clock: () => fakeNowMs };
  const refreshPollTime = async () => {
    fakeNowMs += 69_000;
    await pool.query(`UPDATE tip_watcher_state SET last_ok_at = to_timestamp($2::double precision), observed_at_ms = $3 WHERE deployment_id = $1`,
      [dep.deploymentId, (fakeNowMs - 1_000) / 1000, fakeNowMs - 1_000]);
    await pool.query(`UPDATE deployments SET served_block_ts = $2 WHERE deployment_id = $1`,
      [dep.deploymentId, Math.floor(fakeNowMs / 1000) - 5]);
  };

  // Hold the last authorization read until a replacement owns the lease.
  const pollKey = `discovery_poll:${dep.deploymentId}:${COMMUNITY_A}`;
  const gate = await pool.connect();
  const gatePid = (await gate.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
  const waitForGate = async () => {
    let blocked = false;
    for (let i = 0; i < 100 && !blocked; i++) {
      const waiters = await pool.query(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`, [gatePid]);
      blocked = waiters.rows.length > 0;
      if (!blocked) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(blocked);
  };
  let staleRequests = 0;
  try {
    await gate.query("BEGIN");
    await gate.query(`SELECT 1 FROM communities WHERE deployment_id = $1 AND community_id = $2 FOR UPDATE`, [dep.deploymentId, COMMUNITY_A]);
    const waiting = createDiscoveryPoller({ egress: { async fetch(input) {
      staleRequests++;
      return r3Egress.fetch(input);
    } } }).pollCommunity(pollInput);
    await waitForGate();
    assert.equal(await tryAcquireWorkerLease(pool, {
      leaseKey: pollKey, ownerId: "replacement", nowMs: fakeNowMs + 69_000, ttlMs: 68_000,
    }), true);
    await gate.query("COMMIT");
    const stale = await waiting;
    assert.equal(stale.status, "error");
    assert.equal(stale.code, "worker_lease_lost");
    assert.equal(staleRequests, 0);

    await releaseWorkerLease(pool, pollKey, "replacement");
    // The lease stays valid, but the Web2 proof expires while the query
    // waits. A legacy timestamp on an untyped input cannot pin the clock.
    for (const kind of ["page", "author"] as const) {
      await pool.query(
        `UPDATE communities SET web2_valid_until = $3 WHERE deployment_id = $1 AND community_id = $2`,
        [dep.deploymentId, COMMUNITY_A, Math.floor(fakeNowMs / 1000) + 2],
      );
      await gate.query("BEGIN");
      await gate.query(`SELECT 1 FROM communities WHERE deployment_id = $1 AND community_id = $2 FOR UPDATE`, [dep.deploymentId, COMMUNITY_A]);
      const legacy = { pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_A, nowMs: fakeNowMs };
      const egress = { async fetch(): Promise<EgressResponse> {
        staleRequests++;
        return { status: 503, headers: {}, body: new Uint8Array() };
      } };
      const pending = kind === "page"
        ? createDiscoveryPoller({ egress, clock: () => fakeNowMs }).pollCommunity(legacy)
        : pollCommunityAuthors(pool, { ...legacy, authorIds: [AUTHOR_A], egress, clock: () => fakeNowMs });
      await waitForGate();
      fakeNowMs += 3_000;
      await gate.query("COMMIT");
      const result = await pending;
      if ("status" in result) {
        assert.equal(result.status, "error");
        assert.equal(result.code, "community_not_eligible_for_discovery");
      } else {
        assert.equal(result.updated, 0);
        assert.equal(result.skippedReason, "discovery_not_ready");
      }
      assert.equal(staleRequests, 0, "Expired proof must stop dispatch after the lock wait");
    }
    await pool.query(
      `UPDATE communities SET web2_valid_until = 1766900000 WHERE deployment_id = $1 AND community_id = $2`,
      [dep.deploymentId, COMMUNITY_A],
    );
  } finally {
    await gate.query("ROLLBACK");
    gate.release();
    await releaseWorkerLease(pool, pollKey, "replacement");
  }

  // Delay an old 409 until the successor has staged a snapshot and entered
  // catch-up. Its first page must survive the old response unchanged.
  let sendOld409!: () => void;
  const oldGate = new Promise<void>((resolve) => { sendOld409 = resolve; });
  let oldEntered!: () => void;
  const oldReady = new Promise<void>((resolve) => { oldEntered = resolve; });
  const conflict = { status: 409, headers: {}, body: new Uint8Array() };
  const late = createDiscoveryPoller({ egress: { async fetch() {
    oldEntered();
    await oldGate;
    return conflict;
  } } }).pollCommunity(pollInput);
  await Promise.race([oldReady, late.then(() => assert.fail("Expected the old request"))]);
  await refreshPollTime();
  let requests = 0;
  const successor = createDiscoveryPoller({ egress: { async fetch(input) {
    requests++;
    if (requests === 1) return conflict;
    if (requests === 3) {
      sendOld409();
      const old = await late;
      assert.equal(old.status, "error");
      assert.equal(old.code, "worker_lease_lost");
    }
    return r3Egress.fetch(input);
  } } });
  const caughtUp = await successor.pollCommunity(pollInput);
  assert.equal(caughtUp.status, "ok");
  assert.equal(caughtUp.mode, "snapshot");
  assert.equal(requests, 3);

  // PR2-R3 #8: Omitting unrelated top-level key ('events') does NOT revoke active grant,
  // while omitting top-level 'binding' OR top-level 'generation' immediately revokes active grant!
  blockResync = true;
  omitTopKey = "events";
  const omitEventsRes = await poller1.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_A, clock: () => fakeNowMs });
  assert.equal(omitEventsRes.status, "error");
  assert.equal(
    (await pool.query<{ resync_required: boolean }>(`SELECT resync_required FROM community_discovery_state WHERE deployment_id = $1 AND community_id = $2`, [dep.deploymentId, COMMUNITY_A])).rows[0]?.resync_required,
    false,
    "Unrelated missing key must NOT revoke active grant",
  );

  for (const key of ["binding", "generation"] as const) {
    omitTopKey = key;
    const omitRes = await poller1.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_A, clock: () => fakeNowMs });
    assert.equal(omitRes.status, "error");
    const st = (await pool.query<{ resync_required: boolean; grant_expires_at_ms: string }>(`SELECT resync_required, grant_expires_at_ms::text AS grant_expires_at_ms FROM community_discovery_state WHERE deployment_id = $1 AND community_id = $2`, [dep.deploymentId, COMMUNITY_A])).rows[0]!;
    assert.equal(st.resync_required, true, `Missing top-level ${key} must immediately mark resync_required`);
    assert.equal(Number(st.grant_expires_at_ms), 0, `Missing top-level ${key} must immediately clear active grant`);
    blockResync = false;
    assert.equal((await poller1.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_A, clock: () => fakeNowMs })).status, "ok");
    blockResync = true;
  }
  blockResync = false;

  // PR2-R3 #14: Profile with revision = Number.MAX_SAFE_INTEGER succeeds cleanly!
  const maxRevAuth = await pollCommunityAuthors(pool, {
    deploymentId: dep.deploymentId,
    communityId: COMMUNITY_A,
    authorIds: [AUTHOR_A],
    egress: r3Egress,
    clock: () => fakeNowMs,
  });
  assert.equal(maxRevAuth.updated, 1);
  assert.equal(
    (await pool.query<{ profile_revision: string }>(`SELECT profile_revision::text AS profile_revision FROM community_authors WHERE deployment_id = $1 AND community_id = $2 AND author_id = $3`, [dep.deploymentId, COMMUNITY_A, AUTHOR_A])).rows[0]?.profile_revision,
    String(Number.MAX_SAFE_INTEGER),
  );

  // PR2-R3 #9: Blocked author pollSeq allocation followed by an adverse community hold -> ZERO HTTP requests!
  authorHttpHits = 0;
  const authLockClient = await pool.connect();
  try {
    await authLockClient.query("BEGIN");
    await authLockClient.query(`SELECT 1 FROM communities WHERE deployment_id = $1 AND community_id = $2 FOR UPDATE`, [dep.deploymentId, COMMUNITY_A]);
    const blockedAuthorPoll = pollCommunityAuthors(pool, {
      deploymentId: dep.deploymentId,
      communityId: COMMUNITY_A,
      authorIds: [AUTHOR_A],
      egress: r3Egress,
      clock: () => fakeNowMs,
    });
    await new Promise((r) => setTimeout(r, 80));
    await recordAdverseHold(pool, {
      deploymentId: dep.deploymentId,
      scopeKind: "community",
      communityId: COMMUNITY_A,
      reasonCode: "community_delist_tip",
      observedBlockNumber: 120n,
      observedBlockHash: bh(120),
      logIdentity: `${tx("3120")}:0`,
    });
    await authLockClient.query("COMMIT");
    const blockedRes = await blockedAuthorPoll;
    assert.equal(blockedRes.updated, 0);
    assert.equal(authorHttpHits, 0, "Blocked author allocation followed by adverse hold must issue ZERO HTTP requests");
  } finally {
    authLockClient.release();
  }
  await pool.query(`UPDATE adverse_holds SET cleared_at = now(), cleared_reason = 'test' WHERE deployment_id = $1`, [dep.deploymentId]);

  // 7. PR2-R3 #12 & #13: Hydrator limit=1 rotation across songs & videos + combined maxPerCommunity + invalid config counter!
  const mp3R3 = buildSyntheticMp3(48_000, 1000);
  const mp3R3Uri = (await computeIpfsUnixfsUri(mp3R3)).uri;
  const mp3R3Sha = sha256Hex(mp3R3);
  const mp4R3 = buildValidMp4(720, 1280);
  const mp4R3Uri = (await computeIpfsUnixfsUri(mp4R3)).uri;
  const mp4R3Sha = sha256Hex(mp4R3);
  const r3BlobMap = new Map<string, Uint8Array>([
    [`/ipfs/${mp3R3Uri.slice(7)}`, mp3R3],
    [`/ipfs/${mp4R3Uri.slice(7)}`, mp4R3],
  ]);
  const r3IpfsEgress = createEgressClient({
    lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async ({ url }): Promise<EgressResponse> => {
      const b = r3BlobMap.get(url.pathname);
      if (!b) return { status: 404, headers: {}, body: new Uint8Array() };
      return { status: 200, headers: { "content-type": "application/octet-stream" }, body: b };
    },
  });
  const r3Store = createMemoryBlobStorage();
  const r3FenceVer = BigInt((await pool.query<{ reconciliation_version: string }>(`SELECT reconciliation_version FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]!.reconciliation_version);

  const seedR3Post = async (postId: Hex, kind: "song" | "video", txTag: string, logIdx: number, doc: Record<string, unknown>) => {
    const bytes = Buffer.from(canonicalJson(doc), "utf8");
    const sha = sha256Hex(bytes);
    const uri = (await computeIpfsUnixfsUri(bytes)).uri;
    r3BlobMap.set(`/ipfs/${uri.slice(7)}`, bytes);
    const rawLog = encodePostsLog(dep.posts.address, 118n, bh(118), tx(txTag), 10 + logIdx, logIdx, {
      communityId: COMMUNITY_A, postId, authorId: AUTHOR_A, kindCode: kind === "song" ? 0 : 1,
      revision: 1n, configurationRevision: 1n, manifestSha256: sha, manifestUri: uri,
    });
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES ($1,$2,$3,$4,$5,118,$6,$7,$8,$9::jsonb,$10,TRUE)`,
      [dep.deploymentId, dep.posts.address, bh(118), tx(txTag), logIdx, bh(117), 10 + logIdx, rawLog.topics[0]!, JSON.stringify(rawLog.topics), rawLog.data],
    );
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO posts (deployment_id, community_id, post_id, song_key, author_id, kind, chain_latest_rev, displayed_rev, recovery_state, first_block_number, first_tx_index, first_log_index, first_block_ts)
         VALUES ($1,$2,$3,$4,$5,$6,1,NULL,'pending',118,$7,$8,1766670118)`,
        [dep.deploymentId, COMMUNITY_A, postId, kind === "song" ? songKeyOf({ chainId: 6343, posts: dep.posts.address, communityId: COMMUNITY_A, postId }) : null, AUTHOR_A, kind, 10 + logIdx, logIdx],
      );
      await client.query(
        `INSERT INTO post_revisions (deployment_id, community_id, post_id, revision, config_revision, block_number, block_hash, tx_hash, tx_index, log_index, manifest_uri, manifest_sha256, hydration_state)
         VALUES ($1,$2,$3,1,1,118,$4,$5,$6,$7,$8,$9,'pending')`,
        [dep.deploymentId, COMMUNITY_A, postId, bh(118), tx(txTag), 10 + logIdx, logIdx, uri, sha],
      );
      await client.query(
        `INSERT INTO projection_applied_events (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version)
         VALUES ($1,$2,$3,$4,$5,118,$6,'post_revision_applied',$7,$8,'{"revision":"1"}'::jsonb,$9)`,
        [dep.deploymentId, dep.posts.address, bh(118), tx(txTag), logIdx, 10 + logIdx, COMMUNITY_A, postId, r3FenceVer.toString()],
      );
    });
    return sha;
  };
  const mkSongDoc = (postId: Hex, title: string) => ({
    schema: "pirate.community-post/3",
    chainId: 6343,
    postsContract: dep.posts.address,
    communityId: COMMUNITY_A,
    postId,
    authorId: AUTHOR_A,
    kind: "song",
    revision: 1,
    configurationRevision: 1,
    publishedAt: 1_766_670_118,
    title,
    language: "en",
    rating: "general",
    media: [{ role: "audio", uri: mp3R3Uri, sha256: mp3R3Sha, byteLength: mp3R3.byteLength, mediaType: "audio/mpeg" }],
    registration: { status: "absent", reason: "deferred_for_launch" },
    admission: { policyVersion: UNREGISTERED_OWNER_POLICY_VERSION, policySha256: UNREGISTERED_OWNER_POLICY_HASH, decision: "publish", rating: "general", coverDisplayed: false, evidenceSha256: `0x${"7".repeat(64)}`, automatedContent: "deferred", declarationSource: "operator_declared" },
  });
  const s1Sha = await seedR3Post(SONG_POST_A, "song", "3501", 1, mkSongDoc(SONG_POST_A, "R3 Song 1"));
  await seedR3Post(SONG_POST_B, "song", "3502", 2, mkSongDoc(SONG_POST_B, "R3 Song 2"));
  await seedR3Post(VIDEO_POST_1, "video", "3503", 3, {
    chainId: 6343, postsContract: dep.posts.address, communityId: COMMUNITY_A, postId: VIDEO_POST_1, authorId: AUTHOR_A,
    kind: 1, revision: 1, configurationRevision: 1, schema: "pirate.community-video/1", visibility: "public",
    video: { uri: mp4R3Uri, byteLength: mp4R3.byteLength, sha256: mp4R3Sha, mediaType: "video/mp4" },
    song: { postId: SONG_POST_A, manifestSha256: s1Sha, revision: 1, audioSha256: mp3R3Sha, startSample: 0, durationSamples: 288_000, sampleRate: 48_000 },
    clip: "song", referenceId: null,
  });
  await seedR3Post(VIDEO_POST_2, "video", "3504", 4, {
    chainId: 6343, postsContract: dep.posts.address, communityId: COMMUNITY_A, postId: VIDEO_POST_2, authorId: AUTHOR_A,
    kind: 1, revision: 1, configurationRevision: 1, schema: "pirate.community-video/1", visibility: "public",
    video: { uri: mp4R3Uri, byteLength: mp4R3.byteLength, sha256: mp4R3Sha, mediaType: "video/mp4" },
    song: { postId: SONG_POST_A, manifestSha256: s1Sha, revision: 1, audioSha256: mp3R3Sha, startSample: 0, durationSamples: 288_000, sampleRate: 48_000 },
    clip: "song", referenceId: null,
  });

  // Two limit=1 passes MUST hydrate 1 song AND 1 video (rotating single slot)!
  const l1a = await hydratePendingPostRevisions(pool, { deploymentId: dep.deploymentId, egress: r3IpfsEgress, blobStore: r3Store, gatewayOrigins: ["https://ipfs.filebase.io"], limit: 1, maxPerCommunity: 4, clock: () => fakeNowMs });
  const l1b = await hydratePendingPostRevisions(pool, { deploymentId: dep.deploymentId, egress: r3IpfsEgress, blobStore: r3Store, gatewayOrigins: ["https://ipfs.filebase.io"], limit: 1, maxPerCommunity: 4, clock: () => fakeNowMs });
  assert.equal(l1a.hydrated + l1b.hydrated, 2);
  const doneKindsAfterL1 = await pool.query<{ kind: string }>(`SELECT p.kind FROM posts p JOIN post_revisions pr ON pr.deployment_id = p.deployment_id AND pr.post_id = p.post_id WHERE p.deployment_id = $1 AND pr.hydration_state = 'ok'`, [dep.deploymentId]);
  assert.equal(new Set(doneKindsAfterL1.rows.map((r) => r.kind)).size, 2, "limit=1 rotation must advance BOTH song and video across two passes");

  // Combined maxPerCommunity=1 with limit=4 (1 song + 1 video still pending in COMMUNITY_A) MUST process at most 1 item!
  const combCap = await hydratePendingPostRevisions(pool, { deploymentId: dep.deploymentId, egress: r3IpfsEgress, blobStore: r3Store, gatewayOrigins: ["https://ipfs.filebase.io"], limit: 4, maxPerCommunity: 1, clock: () => fakeNowMs });
  assert.equal(combCap.hydrated, 1, "Combined maxPerCommunity=1 must cap songs+videos together at 1");

  // Drain the last ready row, then leave 16 unavailable videos due across
  // slow passes. Each new song must share the default combined cap of 16.
  const defaults = {
    deploymentId: dep.deploymentId, egress: r3IpfsEgress, blobStore: r3Store,
    gatewayOrigins: ["https://ipfs.filebase.io"], clock: () => fakeNowMs,
  };
  await hydratePendingPostRevisions(pool, defaults);
  for (let i = 0; i < 16; i++) {
    const postId = bh(6000 + i, "d");
    const manifest = { postId, revision: 1 };
    await seedR3Post(postId, "video", String(6000 + i), 20 + i, manifest);
    const uri = (await computeIpfsUnixfsUri(Buffer.from(canonicalJson(manifest)))).uri;
    r3BlobMap.delete(`/ipfs/${uri.slice(7)}`);
  }
  assert.equal((await hydratePendingPostRevisions(pool, defaults)).deferred, 16);
  for (let i = 0; i < 2; i++) {
    fakeNowMs += 16_000;
    const postId = bh(7000 + i, "d");
    await seedR3Post(postId, "song", String(7000 + i), 40 + i, mkSongDoc(postId, "Ready song"));
    const slowPass = await hydratePendingPostRevisions(pool, defaults);
    assert.equal(slowPass.hydrated, 1);
    assert.equal(slowPass.deferred, 15);
  }

  // PR2-R3 #13: Config manifest whose cumulative revocation references a never-authorized publisher
  // MUST increment invalid (NOT hydrated!) in hydratePendingConfigRevisions!
  const badRevocCfg = buildCanonicalConfigManifest({
    chainId: 6343,
    directory: dep.directory.address,
    postsContract: dep.posts.address,
    communityKey: COMMUNITY_KEY_A,
    communityId: COMMUNITY_A,
    installationId: INSTALL_A,
    configurationRevision: 2,
    controller: CONTROLLER_A,
    publisher: PUBLISHER_B,
    origin: ORIGIN_A,
    catalogPolicy: false,
    revocations: [{ postsContract: dep.posts.address, publisher: `0x${"4".repeat(40)}` as Address, fromBlock: "100" }],
  });
  const badRevocUri = (await computeIpfsUnixfsUri(badRevocCfg.bytes)).uri;
  r3BlobMap.set(`/ipfs/${badRevocUri.slice(7)}`, badRevocCfg.bytes);
  const badRevocLog = encodeDirLog(dep.directory.address, 118n, bh(118), tx("3509"), 30, 0, "ConfigurationPublished", { communityId: COMMUNITY_A }, [{ type: "uint64" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "string" }], [2n, CONTROLLER_A, PUBLISHER_B, ZERO_ADDRESS, ZERO_ADDRESS, badRevocCfg.sha256, badRevocUri]);
  await pool.query(
    `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
     VALUES ($1,$2,$3,$4,0,118,$5,30,$6,$7::jsonb,$8,TRUE)`,
    [dep.deploymentId, dep.directory.address, bh(118), tx("3509"), bh(117), badRevocLog.topics[0]!, JSON.stringify(badRevocLog.topics), badRevocLog.data],
  );
  await pool.query(`UPDATE communities SET config_revision = 2, config_sha256 = $3, config_uri = $4, publisher = $5, policy_state = 'pending' WHERE deployment_id = $1 AND community_id = $2`, [dep.deploymentId, COMMUNITY_A, badRevocCfg.sha256, badRevocUri, PUBLISHER_B]);
  await pool.query(
    `INSERT INTO config_revisions (deployment_id, community_id, config_revision, block_number, block_hash, tx_hash, tx_index, log_index, publisher, controller, origin_url, origin_sha256, origin_revision, controller_revision, manifest_uri, manifest_sha256, validation_state)
     VALUES ($1,$2,2,118,$3,$4,30,0,$5,$6,$7,$8,1,1,$9,$10,'missing')`,
    [dep.deploymentId, COMMUNITY_A, bh(118), tx("3509"), PUBLISHER_B, CONTROLLER_A, ORIGIN_A, sha256Hex(ORIGIN_A), badRevocUri, badRevocCfg.sha256],
  );
  const cfgHydrCnt = await hydratePendingConfigRevisions(pool, { deploymentId: dep.deploymentId, egress: r3IpfsEgress, blobStore: r3Store, gatewayOrigins: ["https://ipfs.filebase.io"], clock: () => fakeNowMs });
  assert.equal(cfgHydrCnt.hydrated, 0, "Invalid cumulative revocation must NOT count as hydrated");
  assert.equal(cfgHydrCnt.invalid, 1, "Invalid cumulative revocation MUST count as invalid");
});
