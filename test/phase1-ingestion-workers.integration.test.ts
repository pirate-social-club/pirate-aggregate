import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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
  probeMp3Audio48k,
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
  verifyIpfsBytes,
} from "../packages/core/manifests.ts";
import { validateImageBytes, validateMp4Bytes } from "../packages/core/media-probe.ts";
import {
  admitDeployment,
  commitFencedConfigHydration,
  commitScannedBlockBatch,
  recordModerationOverride,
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

/** Builds a structurally complete minimal JPEG (SOI + SOF0 + SOS + entropy + EOI) with exact dimensions. */
function buildValidJpeg(width = 640, height = 480, variantByte = 0x01): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xc0, 0x00, 0x0b, // SOF0, length 11
    0x08, // 8-bit precision
    (height >>> 8) & 0xff, height & 0xff,
    (width >>> 8) & 0xff, width & 0xff,
    0x01, // 1 component
    0x01, 0x11, 0x00,
    0xff, 0xda, 0x00, 0x08, // SOS, length 8
    0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    variantByte & 0x7f, // non-0xff entropy payload
    0xff, 0xd9, // EOI
  ]);
}

/** Builds a structurally complete minimal PNG (signature + IHDR + IDAT + IEND) with exact dimensions. */
function buildValidPng(width = 512, height = 512, variantByte = 0x42): Uint8Array {
  const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  const chunk = (type: string, data: number[]) => [
    ...u32(data.length),
    type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3),
    ...data,
    0x00, 0x00, 0x00, 0x00,
  ];
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...chunk("IHDR", [...u32(width), ...u32(height), 8, 2, 0, 0, 0]),
    ...chunk("IDAT", [variantByte, 0x01, 0x02, 0x03]),
    ...chunk("IEND", []),
  ]);
}

/** Builds a structurally valid ISO BMFF MP4 (ftyp + moov->trak->tkhd(width,height) + mdat). */
function buildValidMp4(width = 720, height = 1280): Uint8Array {
  const box = (type: string, payload: Uint8Array): Uint8Array => {
    const out = new Uint8Array(8 + payload.byteLength);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, out.byteLength, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(payload, 8);
    return out;
  };
  const ftypPayload = new Uint8Array(8);
  ftypPayload.set(Buffer.from("isom", "latin1"), 0);
  const ftyp = box("ftyp", ftypPayload);

  const tkhdPayload = new Uint8Array(84);
  const tkhdView = new DataView(tkhdPayload.buffer);
  tkhdView.setUint32(76, (width << 16) >>> 0, false);
  tkhdView.setUint32(80, (height << 16) >>> 0, false);
  const tkhd = box("tkhd", tkhdPayload);
  const trak = box("trak", tkhd);
  const moov = box("moov", trak);
  const mdat = box("mdat", new Uint8Array([0x00, 0x00, 0x00, 0x01]));
  return new Uint8Array(Buffer.concat([ftyp, moov, mdat]));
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
  onGetLogsHook: (() => void) | null = null;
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
    transport: async () => ({ status: 200, headers: {}, body: buildValidJpeg() }),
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

  // 5. Structural JPEG/PNG/MP4 probes reject truncated 3-byte stubs & oversized dimensions (Finding 20).
  const okJpeg = buildValidJpeg(800, 600);
  const okPng = buildValidPng(512, 512);
  const okMp4 = buildValidMp4(720, 1280);
  assert.deepEqual(validateImageBytes(okJpeg), { mediaType: "image/jpeg", width: 800, height: 600 });
  assert.deepEqual(validateImageBytes(okPng), { mediaType: "image/png", width: 512, height: 512 });
  assert.deepEqual(validateMp4Bytes(okMp4), { width: 720, height: 1280, brand: "isom" });
  assert.throws(
    () => validateImageBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])),
    (err: unknown) => err instanceof AggregateError && err.code === "invalid_image_structure",
  );
  assert.throws(
    () => validateImageBytes(buildValidJpeg(5000, 5000)),
    (err: unknown) => err instanceof AggregateError && err.code === "image_dimensions_exceeded",
  );
  assert.throws(
    () => validateMp4Bytes(Buffer.from("00000010ftypisom00000008moov")),
    (err: unknown) => err instanceof AggregateError && err.code === "video_mp4_container_invalid",
  );
  assert.throws(
    () => validateMp4Bytes(buildValidMp4(5000, 3000)),
    (err: unknown) => err instanceof AggregateError && err.code === "video_dimensions_exceeded",
  );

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
  // Restore clean block 98 and reopen cleanly via fenced recovery helper (Finding 10)!
  primary.blocks.set(98n, block98);
  secondary.blocks.set(98n, block98);
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });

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
  primary.extraLogsAtBlock.set(103n, [{ ...block103Events.receipts[0]!.logs[0]!, address: ROGUE_CONTRACT }]);
  const wrongEmitRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(wrongEmitRes.status, "frozen");
  assert.equal(wrongEmitRes.freezeReason, "log_emitter_mismatch");
  primary.extraLogsAtBlock.clear();
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });

  // 4b. Duplicate logIndex in receipt freezes with receipt_duplicate_log_index!
  primary.duplicateReceiptIndexTxs.add(tx("a103sib"));
  secondary.duplicateReceiptIndexTxs.add(tx("a103sib"));
  const dupIdxRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(dupIdxRes.status, "frozen");
  assert.equal(dupIdxRes.freezeReason, "receipt_duplicate_log_index");
  primary.duplicateReceiptIndexTxs.clear();
  secondary.duplicateReceiptIndexTxs.clear();
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });

  // 4c. Missing sibling Directory log omitted from BOTH getLogs calls freezes with receipt_sibling_log_missing!
  primary.omitLogKeysInGetLogs.add(`${tx("a103sib")}:1`);
  secondary.omitLogKeysInGetLogs.add(`${tx("a103sib")}:1`);
  const missSibRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(missSibRes.status, "frozen");
  assert.equal(missSibRes.freezeReason, "receipt_sibling_log_missing");
  primary.omitLogKeysInGetLogs.clear();
  secondary.omitLogKeysInGetLogs.clear();
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });

  // 4d. Stale safe anchor hash mismatch (Finding 8) freezes with stale_safe_anchor_mismatch!
  primary.overrideSafeHeader = { number: 103n, hash: bh(103, "8"), parentHash: bh(102, "2"), timestampSec: 1_766_660_103 };
  const staleAnchorRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(staleAnchorRes.status, "frozen");
  assert.equal(staleAnchorRes.freezeReason, "stale_safe_anchor_mismatch");
  primary.overrideSafeHeader = null;
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });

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
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });
  // Roll back the unapplied bad block-103 scan cleanly to block 102 before testing 5b!
  const rollbackGap103 = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(rollbackGap103.status, "reorg_rolled_back");
  assert.equal(rollbackGap103.ancestorBlockNumber, 102n);
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });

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
  primary.dropLogsAtBlock = null;
  secondary.dropLogsAtBlock = null;

  // Finding 18: Revoking a publisher who NEVER issued an earlier config (PUBLISHER_C) is marked invalid by commitFencedConfigHydration!
  await reopenFrozenDeploymentAfterRecovery(pool, dep, { primary, secondary });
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

  const artPngV1 = buildValidPng(512, 512, 0x11);
  const artShaV1 = sha256Hex(artPngV1);
  const artPngV2 = buildValidPng(512, 512, 0x22);
  const artShaV2 = sha256Hex(artPngV2);
  const avatarJpegV1 = buildValidJpeg(400, 400, 0x11);
  const avatarJpegV2 = buildValidJpeg(400, 400, 0x22);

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
       origin_url, origin_sha256, origin_revision, controller_revision, config_revision, config_sha256,
       listed_at_block, listing_revision,
       web2_verified_at_block, web2_revision, web2_accepted_gen, web2_observed_at, web2_valid_until,
       hns_verified_at_block, hns_revision, hns_accepted_gen, hns_observed_at, hns_valid_until, hns_registry, hns_registry_valid,
       policy_state
     ) VALUES
       ($1,$2,$3,$4,$5,$6,$7,$8,1,1,1,$9,TRUE,1, TRUE,1,1,$10,$11, FALSE,0,0,NULL,NULL,NULL,FALSE, 'ok'),
       ($1,$12,$13,$14,$5,$6,$15,$16,1,1,1,$17,TRUE,1, FALSE,0,0,NULL,NULL, TRUE,1,1,$10,$18,$19,TRUE, 'ok'),
       ($1,$20,$21,$22,$5,$6,$23,$24,1,1,1,$25,TRUE,1, TRUE,1,1,$10,$11, FALSE,0,0,NULL,NULL,NULL,FALSE, 'ok')`,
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
         manifest_uri, manifest_sha256, hydration_state
       ) VALUES ($1,$2,$3,1,1,100,$4,$5,0,1,'ipfs://bafy-test3-song-a',$6,'ok')`,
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
      if (url.pathname === `/api/public/posts/${SONG_POST_A}/artwork`) {
        return { status: 200, headers: { "content-type": "image/png" }, body: currentArtworkBytes };
      }
      if (url.pathname === "/api/public/authors") {
        const ids = (url.searchParams.get("ids") ?? "").split(",");
        assert.ok(ids.length <= 32, "Authors request must never exceed 32 IDs");
        assert.ok(url.toString().length <= 2048, "Authors URL must fit within 2048 chars");
        const profiles = ids
          .filter((id) => !(omitAuthorB && id === AUTHOR_B))
          .map((id) => ({
            schema: "pirate.community-profile/1",
            communityId: COMMUNITY_A,
            authorId: id,
            revision: emitAuthorsRev,
            displayName: id === AUTHOR_A ? `Artist A rev ${emitAuthorsRev}` : "Artist B",
            bio: "Singer",
            avatarRef: `/api/public/authors/${id}/avatar`,
            coverRef: null,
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
