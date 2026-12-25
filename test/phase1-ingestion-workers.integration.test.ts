import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { encodeEventTopics, encodeAbiParameters, keccak256, type Address, type Hex } from "viem";
import {
  COMMUNITY_DIRECTORY_V3_ABI,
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
import {
  admitDeployment,
  type PgPool,
} from "../packages/db/store.ts";
import {
  assertIndependentSources,
  syncDeploymentCycle,
} from "../packages/ingestor/scanner.ts";
import {
  classifyRpcError,
  scanLogsAdaptive,
  type ChainSource,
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
} from "../packages/worker/discovery-poller.ts";
import {
  createMemoryBlobStorage,
  hydratePendingConfigRevisions,
  hydratePendingPostRevisions,
} from "../packages/worker/hydrator.ts";
import {
  buildSyntheticLowStartDeployment,
  openIsolatedTestDatabase,
} from "./fixtures/isolated-deployments.ts";

const COMMUNITY_KEY_A = `0x${"1".repeat(64)}` as Hex;
const COMMUNITY_KEY_B = `0x${"2".repeat(64)}` as Hex;
const COMMUNITY_A = communityIdFor(6343, COMMUNITY_KEY_A);
const COMMUNITY_B = communityIdFor(6343, COMMUNITY_KEY_B);
const INSTALL_A = `0x${"3".repeat(64)}` as Hex;
const INSTALL_B = `0x${"4".repeat(64)}` as Hex;
const CONTROLLER_A = `0x${"9".repeat(40)}` as Address;
const PUBLISHER_A = `0x${"8".repeat(40)}` as Address;
const PUBLISHER_B = `0x${"7".repeat(40)}` as Address;
const MOD_SIGNER = `0x${"6".repeat(40)}` as Address;
const REC_SIGNER = `0x${"5".repeat(40)}` as Address;
const VERIFIER_INIT = `0x${"a".repeat(40)}` as Address;
const VERIFIER_WEB2_NEW = `0x${"b".repeat(40)}` as Address;
const VERIFIER_HNS_NEW = `0x${"c".repeat(40)}` as Address;
const LISTING_AUTH = `0x${"d".repeat(40)}` as Address;
const HNS_REGISTRY = `0x${"e".repeat(40)}` as Address;
const ZERO_ADDRESS = `0x${"0".repeat(40)}` as Address;
const ZERO_BYTES32 = `0x${"0".repeat(64)}` as Hex;
const AUTHOR_A = `0x${"a".repeat(63)}1` as Hex;
const SONG_POST_A = `0x${"b".repeat(63)}1` as Hex;
const VIDEO_UUID_1 = "550e8400-e29b-41d4-a716-446655440000";
const VIDEO_POST_1 = videoPostIdOf(COMMUNITY_A, VIDEO_UUID_1);
const VIDEO_UUID_2 = "660e8400-e29b-41d4-a716-446655440001";
const VIDEO_POST_2 = videoPostIdOf(COMMUNITY_A, VIDEO_UUID_2);
const ORIGIN_A = "https://community-a.example.invalid";
const ORIGIN_B = "https://community-b.example.invalid";
const GEN_1 = "b9f44d0e-3f47-4a38-8d2e-9b4f1b0a1c7d";
const GEN_2 = "c8e55e1f-4a58-4b49-9e3f-0c5a2c1b2d8e";

/** Builds a valid synthetic MPEG-1 Layer III MP3 frame stream at 44.1 kHz or 48 kHz (128 kbps, stereo). */
function buildSyntheticMp3(sampleRateHz: 44_100 | 48_000, frameCount: number): Uint8Array {
  // MPEG-1 (11), Layer III (01), no CRC (1) => 0xFF 0xFB
  // 128 kbps => bitrate index 9 (0b1001)
  // sampleRateIndex: 44100 => 0 (0b00), 48000 => 1 (0b01), padding=0, private=0
  const b2 = (9 << 4) | ((sampleRateHz === 44_100 ? 0 : 1) << 2);
  const frameLen = Math.floor((144 * 128_000) / sampleRateHz);
  const out = new Uint8Array(frameLen * frameCount);
  for (let i = 0; i < frameCount; i++) {
    const off = i * frameLen;
    out[off] = 0xff;
    out[off + 1] = 0xfb;
    out[off + 2] = b2;
    out[off + 3] = 0x00; // stereo
  }
  return out;
}

function buildMinimalMp4(): Uint8Array {
  return Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x10]),
    Buffer.from("ftypisom", "latin1"),
    Buffer.from([0x00, 0x00, 0x00, 0x08]),
    Buffer.from("moov", "latin1"),
  ]);
}

function buildMinimalJpeg(): Uint8Array {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);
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

/** Deterministic in-memory chain source supporting adaptive span limits, 4444 pruning, and reorgs. */
class SyntheticChainSource implements ChainSource {
  readonly name: string;
  readonly providerGroup: string;
  readonly chainId: number;
  readonly blocks = new Map<bigint, SyntheticBlockSpec>();
  readonly defaultCodes = new Map<string, Hex>();
  readonly postsDirectoryAddr: Address;
  safeBlockNumber = 0n;
  latestBlockNumber = 0n;
  maxLogWindow: bigint | null = null;
  prunedBelowBlock: bigint | null = null;
  dropLogsAtBlock: bigint | null = null;

  constructor(input: {
    readonly name: string;
    readonly providerGroup: string;
    readonly chainId: number;
    readonly genesisHash: Hex;
    readonly directoryAddress: Address;
    readonly directoryCode: Hex;
    readonly postsAddress: Address;
    readonly postsCode: Hex;
  }) {
    this.name = input.name;
    this.providerGroup = input.providerGroup;
    this.chainId = input.chainId;
    this.postsDirectoryAddr = input.directoryAddress;
    this.defaultCodes.set(input.directoryAddress.toLowerCase(), input.directoryCode);
    this.defaultCodes.set(input.postsAddress.toLowerCase(), input.postsCode);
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
    if (this.prunedBelowBlock !== null && blockNumber < this.prunedBelowBlock) {
      throw Object.assign(new Error("4444 pruned historical state"), { code: 4444 });
    }
    if (blockNumber < 98n) return "0x";
    const b = this.blocks.get(blockNumber);
    const low = address.toLowerCase();
    if (b?.codeOverrides?.has(low)) {
      return b.codeOverrides.get(low)!;
    }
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
      const b = this.blocks.get(h);
      if (!b) continue;
      for (const receipt of b.receipts) {
        if (receipt.status !== "success") continue;
        for (const log of receipt.logs) {
          if (log.address.toLowerCase() === targetAddr) {
            out.push(log);
          }
        }
      }
    }
    return out;
  }

  async getTransactionReceipt(txHash: Hex): Promise<RpcTxReceipt | null> {
    for (const b of this.blocks.values()) {
      for (const r of b.receipts) {
        if (r.transactionHash === txHash) {
          if (this.prunedBelowBlock !== null && b.number < this.prunedBelowBlock) {
            throw Object.assign(new Error("4444 pruned"), { code: 4444 });
          }
          return r;
        }
      }
    }
    return null;
  }

  async getPostsDirectory(_postsAddress: Address, blockNumber: bigint): Promise<Address> {
    if (this.prunedBelowBlock !== null && blockNumber < this.prunedBelowBlock) {
      throw Object.assign(new Error("4444 pruned"), { code: 4444 });
    }
    return this.postsDirectoryAddr;
  }

  async getProofAuthority(
    _directoryAddress: Address,
    _proofType: "web2" | "hns",
    blockNumber: bigint,
  ) {
    if (this.prunedBelowBlock !== null && blockNumber < this.prunedBelowBlock) {
      throw Object.assign(new Error("4444 pruned"), { code: 4444 });
    }
    return { verifier: VERIFIER_INIT, generation: 1n, invalidatedAtSec: 0 };
  }
}

function encodeDirLog(
  address: Address,
  blockNumber: bigint,
  blockHash: Hex,
  txHash: Hex,
  txIndex: number,
  logIndex: number,
  eventName:
    | "CommunityRegistered"
    | "CommunityBound"
    | "OriginConfigured"
    | "ConfigurationPublished"
    | "ListingChanged"
    | "Web2Verified"
    | "Web2ProofGenerationAccepted"
    | "Web2Revoked"
    | "Web2ProofsInvalidated"
    | "HnsAttached"
    | "HnsProofGenerationAccepted"
    | "HnsRevoked"
    | "HnsProofsInvalidated"
    | "VerificationRolesChanged"
    | "RegistryAdmitted"
    | "ControllerTransferCleared",
  indexedArgs: Record<string, unknown>,
  dataTypes: readonly { readonly name?: string; readonly type: string; readonly components?: readonly { readonly name: string; readonly type: string }[] }[],
  dataValues: readonly unknown[],
): RpcRawLog {
  const topics = encodeEventTopics({
    abi: COMMUNITY_DIRECTORY_V3_ABI,
    eventName,
    args: indexedArgs as never,
  }) as Hex[];
  const data =
    dataTypes.length === 0
      ? ("0x" as Hex)
      : encodeAbiParameters(dataTypes as never, dataValues as never);
  return {
    address,
    blockNumber,
    blockHash,
    transactionHash: txHash,
    transactionIndex: txIndex,
    logIndex,
    topics: topics.map((t) => t.toLowerCase() as Hex),
    data: data.toLowerCase() as Hex,
  };
}

function encodePostLog(
  postsAddress: Address,
  blockNumber: bigint,
  blockHash: Hex,
  txHash: Hex,
  txIndex: number,
  logIndex: number,
  input: {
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
      communityId: input.communityId,
      postId: input.postId,
      authorId: input.authorId,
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
    [
      input.kindCode,
      input.revision,
      input.configurationRevision,
      input.manifestSha256,
      input.manifestUri,
    ],
  );
  return {
    address: postsAddress,
    blockNumber,
    blockHash,
    transactionHash: txHash,
    transactionIndex: txIndex,
    logIndex,
    topics: topics.map((t) => t.toLowerCase() as Hex),
    data: data.toLowerCase() as Hex,
  };
}

test("Phase 1 PR #2: ABI decoders, UnixFS CIDv1, manifests, 48 kHz MP3 probe, and SSRF egress guard", async () => {
  // 1. UnixFS CIDv1 single-block (raw) AND multi-block (>256 KiB dag-pb) parity + verification
  const smallBytes = Buffer.from("hello-pirate-aggregate", "utf8");
  const smallPin = await computeIpfsUnixfsUri(smallBytes);
  const smallChecked = await verifyIpfsBytes({
    uri: smallPin.uri,
    expectedSha256: smallPin.sha256,
    bytes: smallBytes,
    maxBytes: 1024,
    expectedByteLength: smallBytes.byteLength,
  });
  assert.equal(smallChecked.cid, smallPin.cid);

  const multiBlockBytes = new Uint8Array(300_000);
  for (let i = 0; i < multiBlockBytes.length; i++) multiBlockBytes[i] = i & 0xff;
  const multiPin = await computeIpfsUnixfsUri(multiBlockBytes);
  const multiChecked = await verifyIpfsBytes({
    uri: multiPin.uri,
    expectedSha256: multiPin.sha256,
    bytes: multiBlockBytes,
    maxBytes: 512 * 1024,
    expectedByteLength: multiBlockBytes.byteLength,
  });
  assert.equal(multiChecked.sha256, multiPin.sha256);

  await assert.rejects(
    () =>
      verifyIpfsBytes({
        uri: smallPin.uri,
        expectedSha256: multiPin.sha256,
        bytes: smallBytes,
        maxBytes: 1024,
      }),
    (err: unknown) => err instanceof AggregateError && err.code === "ipfs_digest_mismatch",
  );

  // 2. Pure-TS 48 kHz MP3 prober on 44.1 kHz (non-48 kHz normalized!) and 48 kHz MP3s
  const mp3441 = buildSyntheticMp3(44_100, 400); // 400 * 1152 = 460800 @ 44.1kHz => ~10.448s => 501551 @ 48kHz
  const probe441 = probeMp3Audio48k(mp3441);
  assert.equal(probe441.sourceSampleRateHz, 44_100);
  assert.equal(probe441.sampleRate, 48_000);
  assert.equal(probe441.samples48k, Number((400n * 1152n * 48_000n) / 44_100n));

  const mp348 = buildSyntheticMp3(48_000, 500); // 500 * 1152 = 576000 samples (12.0s exact)
  const probe48 = probeMp3Audio48k(mp348);
  assert.equal(probe48.sourceSampleRateHz, 48_000);
  assert.equal(probe48.samples48k, 576_000);

  assert.throws(
    () => probeMp3Audio48k(Buffer.from("not-an-mp3", "utf8")),
    (err: unknown) => err instanceof AggregateError && err.code === "dance_song_audio_unsupported",
  );

  // 3. RPC error classifier (4444 pruned vs span vs results vs transient)
  assert.equal(classifyRpcError({ code: 4444, message: "pruned" }), "pruned_4444");
  assert.equal(classifyRpcError(new Error("block range is too wide")), "span");
  assert.equal(classifyRpcError(new Error("too many logs returned")), "results");
  assert.equal(classifyRpcError({ status: 429, message: "rate limit" }), "rate_limit");
  assert.equal(classifyRpcError({ status: 403, message: "forbidden" }), "fatal");

  // 4. SSRF IP classification: IPv4, IPv6, IPv4-mapped IPv6
  for (const badIp of [
    "127.0.0.1",
    "10.0.0.5",
    "100.64.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.168.1.1",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:7f00:1",
    "fe80::1",
    "fc00::1",
    "fd12::1",
    "ff02::1",
    "64:ff9b::1.2.3.4",
    "2001:db8::1",
  ]) {
    assert.equal(isForbiddenIpAddress(badIp), true, `Expected ${badIp} to be forbidden`);
  }
  assert.equal(isForbiddenIpAddress("93.184.216.34"), false);
  assert.equal(isForbiddenIpAddress("2606:2800:220:1:248:1893:25c8:1946"), false);

  // 5. Egress URL allowlister & DNS rebind / redirect / size-cap / concurrency tests
  const commPolicy = { kind: "community" as const, verifiedOrigin: ORIGIN_A };
  assert.ok(assertAllowedEgressUrl(`${ORIGIN_A}/api/public/discovery/v1?mode=snapshot&limit=50`, commPolicy));
  assert.ok(assertAllowedEgressUrl(`${ORIGIN_A}/.well-known/pirate-client.json`, commPolicy));
  assert.ok(assertAllowedEgressUrl(`${ORIGIN_A}/api/public/community/avatar.jpg`, commPolicy));
  assert.ok(assertAllowedEgressUrl(`${ORIGIN_A}/api/public/posts/${SONG_POST_A}/artwork`, commPolicy));
  assert.ok(assertAllowedEgressUrl(`${ORIGIN_A}/api/public/authors?ids=${AUTHOR_A}`, commPolicy));

  // Arbitrary reportUrl or private path must be refused!
  assert.throws(
    () => assertAllowedEgressUrl(`${ORIGIN_A}/report`, commPolicy),
    (err: unknown) => err instanceof AggregateError && err.code === "egress_path_not_allowed",
  );
  assert.throws(
    () => assertAllowedEgressUrl(`${ORIGIN_A}/api/rewards/offers`, commPolicy),
    (err: unknown) => err instanceof AggregateError && err.code === "egress_path_not_allowed",
  );
  assert.throws(
    () => assertAllowedEgressUrl(`${ORIGIN_B}/api/public/discovery/v1`, commPolicy),
    (err: unknown) => err instanceof AggregateError && err.code === "egress_origin_not_allowed",
  );
  assert.throws(
    () =>
      assertAllowedEgressUrl(`https://evil.example.invalid/ipfs/${smallPin.cid}`, {
        kind: "ipfs_gateway",
        allowedGatewayOrigins: ["https://ipfs.filebase.io"],
      }),
    (err: unknown) => err instanceof AggregateError && err.code === "egress_origin_not_allowed",
  );

  // Mixed DNS response (1 public + 1 private IP) MUST be rejected completely (never cherry-picked)!
  const mixedDnsClient = createEgressClient({
    lookupAll: async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "::ffff:127.0.0.1", family: 6 },
    ],
    transport: async () => ({ status: 200, headers: {}, body: new Uint8Array() }),
  });
  await assert.rejects(
    () =>
      mixedDnsClient.fetch({
        url: `${ORIGIN_A}/api/public/discovery/v1?mode=snapshot`,
        policy: commPolicy,
        maxBytes: 1024,
        timeoutMs: 1000,
      }),
    (err: unknown) => err instanceof AggregateError && err.code === "egress_ip_forbidden",
  );

  // Redirect refusal + size cap refusal + per-origin concurrency cap!
  const redirectClient = createEgressClient({
    lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async () => ({ status: 302, headers: { location: "https://internal.local/" }, body: new Uint8Array() }),
  });
  await assert.rejects(
    () =>
      redirectClient.fetch({
        url: `${ORIGIN_A}/api/public/discovery/v1?mode=snapshot`,
        policy: commPolicy,
        maxBytes: 1024,
        timeoutMs: 1000,
      }),
    (err: unknown) => err instanceof AggregateError && err.code === "egress_redirect_forbidden",
  );

  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((r) => {
    releaseSlow = r;
  });
  const concClient = createEgressClient({
    maxConcurrentPerOrigin: 1,
    lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async ({ pinnedAddress }) => {
      assert.equal(pinnedAddress, "93.184.216.34");
      await slowGate;
      return { status: 200, headers: {}, body: Buffer.from("{}") };
    },
  });
  const firstReq = concClient.fetch({
    url: `${ORIGIN_A}/api/public/discovery/v1?mode=snapshot`,
    policy: commPolicy,
    maxBytes: 1024,
    timeoutMs: 1000,
  });
  await new Promise((r) => setTimeout(r, 10));
  await assert.rejects(
    () =>
      concClient.fetch({
        url: `${ORIGIN_A}/api/public/discovery/v1?mode=snapshot`,
        policy: commPolicy,
        maxBytes: 1024,
        timeoutMs: 1000,
      }),
    (err: unknown) => err instanceof AggregateError && err.code === "egress_origin_concurrency_exceeded",
  );
  releaseSlow();
  await firstReq;

  // 6. Tip adverse-hold classifier: ControllerTransferCleared creates NO hold!
  const clearedLog = encodeDirLog(
    `0x${"1".repeat(40)}` as Address,
    100n,
    `0x${"a".repeat(64)}` as Hex,
    `0x${"b".repeat(64)}` as Hex,
    0,
    0,
    "ControllerTransferCleared",
    { communityId: COMMUNITY_A },
    [{ type: "uint64" }],
    [1n],
  );
  assert.equal(decodeDirectoryRawLog({ topics: clearedLog.topics, data: clearedLog.data })?.eventName, "ControllerTransferCleared");
  assert.equal(extractAdverseHoldFromTipLog("directory", { topics: clearedLog.topics, data: clearedLog.data }), null);

  // 7. PR #1 Neon Review Note #2: outbound link builders reject malformed non-bytes32 IDs at runtime!
  const linkCtx = {
    deploymentId: "megaeth-6343-v1",
    canonicalOrigin: ORIGIN_A,
    httpsVerified: true,
    chainId: 6343,
    postsAddress: `0x${"4".repeat(40)}` as Address,
    communityId: COMMUNITY_A,
    features: { study: true, karaoke: true, dance: true, rewards: true, live: true, videos: true },
  };
  assert.throws(
    () =>
      buildSongUrl(
        linkCtx,
        "0xbad" as Hex,
        {
          deploymentId: "megaeth-6343-v1",
          communityId: COMMUNITY_A,
          postId: SONG_POST_A,
          kind: "song",
          visible: true,
          displayedRev: 1n,
          manifestSha256: ZERO_BYTES32,
          deadlineMs: 2_000_000_000_000,
        },
        1_000_000_000_000,
      ),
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
        songDecision: {
          deploymentId: "megaeth-6343-v1",
          communityId: COMMUNITY_A,
          postId: SONG_POST_A,
          kind: "song",
          visible: true,
          displayedRev: 1n,
          manifestSha256: ZERO_BYTES32,
          deadlineMs: 2_000_000_000_000,
        },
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

test("Phase 1 PR #2: Dual-source chain ingestion, 4444 archive failover, tip watcher, IPFS hydration, backing-song suppression, and reorg rollback", async (t) => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    t.skip("DATABASE_URL not set");
    return;
  }
  const iso = await openIsolatedTestDatabase(dbUrl);
  const pool: PgPool = iso.pool;
  t.after(async () => {
    await iso.cleanup();
  });

  const rawRegistry = await readFile(new URL("../config/deployments.v1.json", import.meta.url), "utf8");
  const registry = parseDeploymentRegistry(rawRegistry);
  const prod6343 = registry.deployments.find((d): d is AdmittedDeploymentConfig => d.enabled);
  assert.ok(prod6343);

  const dirCode = "0x6001600055" as Hex;
  const postsCode = "0x6002600055" as Hex;
  const hnsRegCode = "0x6003600055" as Hex;
  const baseLow = buildSyntheticLowStartDeployment(prod6343, 98n);
  const dep: AdmittedDeploymentConfig = {
    ...baseLow,
    directory: { ...baseLow.directory, runtimeHash: keccak256(dirCode) },
    posts: { ...baseLow.posts, runtimeHash: keccak256(postsCode) },
  };
  await admitDeployment(pool, dep);

  const primary = new SyntheticChainSource({
    name: "primary-rpc",
    providerGroup: "megaeth-primary",
    chainId: dep.chainId,
    genesisHash: dep.genesisHash,
    directoryAddress: dep.directory.address,
    directoryCode: dirCode,
    postsAddress: dep.posts.address,
    postsCode,
  });
  const secondary = new SyntheticChainSource({
    name: "secondary-archive",
    providerGroup: "independent-archive",
    chainId: dep.chainId,
    genesisHash: dep.genesisHash,
    directoryAddress: dep.directory.address,
    directoryCode: dirCode,
    postsAddress: dep.posts.address,
    postsCode,
  });
  primary.defaultCodes.set(HNS_REGISTRY.toLowerCase(), hnsRegCode);
  secondary.defaultCodes.set(HNS_REGISTRY.toLowerCase(), hnsRegCode);

  // Enforce independent provider groups!
  assert.throws(
    () =>
      assertIndependentSources({
        primary,
        secondary: new SyntheticChainSource({
          name: "clone",
          providerGroup: "megaeth-primary",
          chainId: dep.chainId,
          genesisHash: dep.genesisHash,
          directoryAddress: dep.directory.address,
          directoryCode: dirCode,
          postsAddress: dep.posts.address,
          postsCode,
        }),
      }),
    (err: unknown) => err instanceof AggregateError && err.code === "dual_source_same_provider_group",
  );

  // Prepare verified IPFS fixtures (config rev 1, config rev 2 revoking PUBLISHER_A, song rev 1 + MP3 + lyrics + artwork, videos V1/V2 + MP4 + V1 hide rev 2).
  const ipfsGatewayFiles = new Map<string, Uint8Array>();
  const registerIpfs = async (bytes: Uint8Array) => {
    const pin = await computeIpfsUnixfsUri(bytes);
    ipfsGatewayFiles.set(pin.cid, bytes);
    return pin;
  };

  const cfg1 = buildCanonicalConfigManifest({
    chainId: dep.chainId,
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
  const cfg1Pin = await registerIpfs(cfg1.bytes);

  const mp3Bytes = buildSyntheticMp3(44_100, 400); // ~501551 @ 48 kHz (> 10s)
  const mp3Pin = await registerIpfs(mp3Bytes);
  const lyricsBytes = Buffer.from(canonicalJson({ lines: [{ tMs: 0, text: "Ahoy" }] }), "utf8");
  const lyricsPin = await registerIpfs(lyricsBytes);
  const artBytes = buildMinimalJpeg();
  const artPin = await registerIpfs(artBytes);

  const song1Obj = {
    schema: "pirate.community-post/4" as const,
    chainId: dep.chainId,
    postsContract: dep.posts.address,
    communityId: COMMUNITY_A,
    postId: SONG_POST_A,
    authorId: AUTHOR_A,
    kind: "song" as const,
    revision: 1,
    configurationRevision: 1,
    publishedAt: 1_766_660_099,
    title: "Sea Shanty",
    language: "en",
    rating: "general" as const,
    media: [
      { role: "audio" as const, uri: mp3Pin.uri, sha256: mp3Pin.sha256, byteLength: mp3Bytes.byteLength, mediaType: "audio/mpeg" as const },
      { role: "lyrics" as const, uri: lyricsPin.uri, sha256: lyricsPin.sha256, byteLength: lyricsBytes.byteLength, mediaType: "application/json" as const },
      { role: "artwork" as const, uri: artPin.uri, sha256: artPin.sha256, byteLength: artBytes.byteLength, mediaType: "image/jpeg" as const },
    ],
    admission: {
      policyVersion: CATALOG_OWNER_POLICY_VERSION,
      policySha256: CATALOG_OWNER_POLICY_HASH,
      decision: "publish" as const,
      rating: "general" as const,
      coverDisplayed: true,
      evidenceSha256: `0x${"5".repeat(64)}` as Hex,
      automatedContent: "deferred" as const,
      declarationSource: "operator_declared" as const,
    },
    registration: { status: "absent" as const, reason: "deferred_for_launch" as const },
    terms: { revision: 1, allowsDerivatives: true },
    recognition: {
      namespace: cfg1.recognition!.namespace,
      profileSha256: cfg1.recognition!.sha256,
      intentSha256: `0x${"5".repeat(63)}a` as Hex,
      reservationId: `0x${"5".repeat(63)}b` as Hex,
      recordingId: `0x${"5".repeat(63)}c` as Hex,
    },
  };
  const song1Bytes = Buffer.from(canonicalJson(song1Obj), "utf8");
  const song1Pin = await registerIpfs(song1Bytes);

  const mp4Bytes = buildMinimalMp4();
  const mp4Pin = await registerIpfs(mp4Bytes);

  const buildPublicVideo = async (videoPostId: Hex) => {
    const obj = {
      schema: "pirate.community-video/1" as const,
      chainId: dep.chainId,
      postsContract: dep.posts.address,
      communityId: COMMUNITY_A,
      postId: videoPostId,
      authorId: AUTHOR_A,
      configurationRevision: 1,
      kind: 1,
      revision: 1,
      visibility: "public" as const,
      video: { uri: mp4Pin.uri, byteLength: mp4Bytes.byteLength, sha256: mp4Pin.sha256, mediaType: "video/mp4" as const },
      song: {
        postId: SONG_POST_A,
        manifestSha256: song1Pin.sha256,
        revision: 1,
        audioSha256: mp3Pin.sha256,
        startSample: 0,
        durationSamples: 288_000, // 6.0s at 48 kHz
        sampleRate: 48_000,
      },
      clip: "song" as const,
      referenceId: null,
    };
    const bytes = Buffer.from(canonicalJson(obj), "utf8");
    const pin = await registerIpfs(bytes);
    return { bytes, pin };
  };
  const vid1 = await buildPublicVideo(VIDEO_POST_1);
  const vid2 = await buildPublicVideo(VIDEO_POST_2);
  const vid1HideBytes = Buffer.from(
    canonicalJson({
      schema: "pirate.community-video/1",
      chainId: dep.chainId,
      postsContract: dep.posts.address,
      communityId: COMMUNITY_A,
      postId: VIDEO_POST_1,
      authorId: AUTHOR_A,
      configurationRevision: 1,
      kind: 1,
      revision: 2,
      visibility: "hidden",
    }),
    "utf8",
  );
  const vid1HidePin = await registerIpfs(vid1HideBytes);

  const cfg2Revoke = buildCanonicalConfigManifest({
    chainId: dep.chainId,
    directory: dep.directory.address,
    postsContract: dep.posts.address,
    communityKey: COMMUNITY_KEY_A,
    communityId: COMMUNITY_A,
    installationId: INSTALL_A,
    configurationRevision: 2,
    controller: CONTROLLER_A,
    publisher: PUBLISHER_B,
    origin: ORIGIN_A,
    revocations: [{ postsContract: dep.posts.address, publisher: PUBLISHER_A, fromBlock: "98" }],
  });
  const cfg2Pin = await registerIpfs(cfg2Revoke.bytes);

  // Populate blocks 98..100 identically on primary and secondary.
  const bh = (n: number, salt = "1") => `0x${salt.repeat(62)}${n.toString(16).padStart(2, "0")}` as Hex;
  const tx = (tag: string) => `0x${tag.padEnd(64, "0")}` as Hex;
  const originShaA = sha256Hex(ORIGIN_A);

  const block98: SyntheticBlockSpec = {
    number: 98n,
    hash: bh(98),
    parentHash: bh(97),
    timestampSec: 1_766_660_098,
    receipts: [
      {
        transactionHash: tx("a09801"),
        blockNumber: 98n,
        blockHash: bh(98),
        transactionIndex: 0,
        status: "success",
        logs: [
          encodeDirLog(
            dep.directory.address, 98n, bh(98), tx("a09801"), 0, 0,
            "RegistryAdmitted",
            { registry: HNS_REGISTRY },
            [{ type: "tuple", components: [{ name: "runtimeCodeHash", type: "bytes32" }, { name: "sourceCommit", type: "bytes20" }, { name: "abiSha256", type: "bytes32" }] }],
            [{ runtimeCodeHash: keccak256(hnsRegCode), sourceCommit: `0x${"3".repeat(40)}`, abiSha256: `0x${"4".repeat(64)}` }],
          ),
        ],
      },
      {
        transactionHash: tx("a09802"),
        blockNumber: 98n,
        blockHash: bh(98),
        transactionIndex: 1,
        status: "success",
        logs: [
          encodeDirLog(
            dep.directory.address, 98n, bh(98), tx("a09802"), 1, 0,
            "CommunityRegistered",
            { communityId: COMMUNITY_A, registry: ZERO_ADDRESS },
            [{ type: "bytes32" }],
            [ZERO_BYTES32],
          ),
          encodeDirLog(
            dep.directory.address, 98n, bh(98), tx("a09802"), 1, 1,
            "CommunityBound",
            { communityId: COMMUNITY_A },
            [{ type: "tuple", components: [{ name: "communityKey", type: "bytes32" }, { name: "installationId", type: "bytes32" }] }],
            [{ communityKey: COMMUNITY_KEY_A, installationId: INSTALL_A }],
          ),
          encodeDirLog(
            dep.directory.address, 98n, bh(98), tx("a09802"), 1, 2,
            "OriginConfigured",
            { communityId: COMMUNITY_A },
            [{ type: "uint64" }, { type: "tuple", components: [{ name: "sha256Digest", type: "bytes32" }, { name: "revision", type: "uint64" }, { name: "controllerRevision", type: "uint64" }] }],
            [1n, { sha256Digest: originShaA, revision: 1n, controllerRevision: 1n }],
          ),
          encodeDirLog(
            dep.directory.address, 98n, bh(98), tx("a09802"), 1, 3,
            "ConfigurationPublished",
            { communityId: COMMUNITY_A },
            [{ type: "uint64" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "string" }],
            [1n, CONTROLLER_A, PUBLISHER_A, ZERO_ADDRESS, ZERO_ADDRESS, cfg1Pin.sha256, cfg1Pin.uri],
          ),
        ],
      },
      {
        transactionHash: tx("a09803"),
        blockNumber: 98n,
        blockHash: bh(98),
        transactionIndex: 2,
        status: "success",
        logs: [
          encodeDirLog(
            dep.directory.address, 98n, bh(98), tx("a09803"), 2, 0,
            "ListingChanged",
            { communityId: COMMUNITY_A },
            [{ type: "uint64" }, { type: "bool" }, { type: "bytes32" }],
            [1n, true, ZERO_BYTES32],
          ),
          encodeDirLog(
            dep.directory.address, 98n, bh(98), tx("a09803"), 2, 1,
            "Web2Verified",
            { communityId: COMMUNITY_A },
            [{ type: "uint64" }, { type: "tuple", components: [{ name: "originRevision", type: "uint64" }, { name: "controllerRevision", type: "uint64" }, { name: "observedAt", type: "uint64" }, { name: "validUntil", type: "uint64" }, { name: "evidenceSha256", type: "bytes32" }] }],
            [1n, { originRevision: 1n, controllerRevision: 1n, observedAt: 1_766_660_098n, validUntil: 1_766_660_098n + 86_400n, evidenceSha256: `0x${"7".repeat(64)}` }],
          ),
          encodeDirLog(
            dep.directory.address, 98n, bh(98), tx("a09803"), 2, 2,
            "Web2ProofGenerationAccepted",
            { communityId: COMMUNITY_A },
            [{ type: "uint64" }, { type: "uint64" }],
            [1n, 1n],
          ),
          encodeDirLog(
            dep.directory.address, 98n, bh(98), tx("a09803"), 2, 3,
            "HnsAttached",
            { communityId: COMMUNITY_A },
            [{ type: "uint64" }, { type: "tuple", components: [{ name: "registry", type: "address" }, { name: "namespaceId", type: "bytes32" }, { name: "namespaceAuthorizationHash", type: "bytes32" }, { name: "namespaceAuthorizationRevision", type: "uint64" }, { name: "controllerRevision", type: "uint64" }, { name: "hnsHeight", type: "uint64" }, { name: "hnsBlockHash", type: "bytes32" }, { name: "observedAt", type: "uint64" }, { name: "validUntil", type: "uint64" }, { name: "evidenceSha256", type: "bytes32" }] }],
            [1n, { registry: HNS_REGISTRY, namespaceId: `0x${"8".repeat(64)}`, namespaceAuthorizationHash: `0x${"9".repeat(64)}`, namespaceAuthorizationRevision: 1n, controllerRevision: 1n, hnsHeight: 100n, hnsBlockHash: `0x${"a".repeat(64)}`, observedAt: 1_766_660_098n, validUntil: 1_766_660_098n + 43_200n, evidenceSha256: `0x${"b".repeat(64)}` }],
          ),
          encodeDirLog(
            dep.directory.address, 98n, bh(98), tx("a09803"), 2, 4,
            "HnsProofGenerationAccepted",
            { communityId: COMMUNITY_A },
            [{ type: "uint64" }, { type: "uint64" }],
            [1n, 1n],
          ),
        ],
      },
    ],
  };
  const block99: SyntheticBlockSpec = {
    number: 99n,
    hash: bh(99),
    parentHash: bh(98),
    timestampSec: 1_766_660_099,
    receipts: [
      {
        transactionHash: tx("a09901"),
        blockNumber: 99n,
        blockHash: bh(99),
        transactionIndex: 0,
        status: "success",
        logs: [
          encodePostLog(dep.posts.address, 99n, bh(99), tx("a09901"), 0, 0, {
            communityId: COMMUNITY_A,
            postId: SONG_POST_A,
            authorId: AUTHOR_A,
            kindCode: 0,
            revision: 1n,
            configurationRevision: 1n,
            manifestSha256: song1Pin.sha256,
            manifestUri: song1Pin.uri,
          }),
        ],
      },
    ],
  };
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
          encodePostLog(dep.posts.address, 100n, bh(100), tx("a10001"), 0, 0, {
            communityId: COMMUNITY_A,
            postId: VIDEO_POST_1,
            authorId: AUTHOR_A,
            kindCode: 1,
            revision: 1n,
            configurationRevision: 1n,
            manifestSha256: vid1.pin.sha256,
            manifestUri: vid1.pin.uri,
          }),
          encodePostLog(dep.posts.address, 100n, bh(100), tx("a10001"), 0, 1, {
            communityId: COMMUNITY_A,
            postId: VIDEO_POST_2,
            authorId: AUTHOR_A,
            kindCode: 1,
            revision: 1n,
            configurationRevision: 1n,
            manifestSha256: vid2.pin.sha256,
            manifestUri: vid2.pin.uri,
          }),
        ],
      },
    ],
  };

  for (const src of [primary, secondary]) {
    src.addBlock(block98);
    src.addBlock(block99);
    src.addBlock(block100);
  }
  // Test adaptive splitting on secondary (max 2 blocks per getLogs) + MegaETH 4444 failover on primary!
  secondary.maxLogWindow = 2n;
  primary.prunedBelowBlock = 100n;

  const sync1 = await syncDeploymentCycle(pool, dep, { primary, secondary }, { scanOptions: { initialWindowBlocks: 10n } });
  assert.equal(sync1.status, "synced");
  assert.equal(sync1.servedBlock, 100n);
  assert.equal(sync1.usedArchiveFailover, true, "Primary 4444 must fail over cleanly to independent secondary archive");

  // Restore primary history so subsequent cycles compare both sources.
  primary.prunedBelowBlock = null;
  secondary.maxLogWindow = null;

  // Idle re-run at unchanged safe head must succeed cleanly without bumping projection_version!
  const projVerBeforeIdle = (await pool.query<{ projection_version: string }>(`SELECT projection_version FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]!.projection_version;
  const syncIdle = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(syncIdle.status, "synced");
  const projVerAfterIdle = (await pool.query<{ projection_version: string }>(`SELECT projection_version FROM deployments WHERE deployment_id = $1`, [dep.deploymentId])).rows[0]!.projection_version;
  assert.equal(projVerAfterIdle, projVerBeforeIdle, "Idle cycle must preserve projection_version");

  // Hydrate config rev 1 with a CORRUPT cache entry first -> must reject cache, fetch from gateway, backup off-host, and set policy_state='ok'!
  const blobStore = createMemoryBlobStorage();
  await blobStore.put(cfg1Pin.sha256, Buffer.from("corrupt-cached-bytes", "utf8"));
  const backedUpConfigs: { readonly rev: bigint; readonly sha: Hex }[] = [];

  const ipfsEgress = createEgressClient({
    lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async ({ url }): Promise<EgressResponse> => {
      const cid = url.pathname.slice("/ipfs/".length);
      const data = ipfsGatewayFiles.get(cid);
      if (!data) return { status: 404, headers: {}, body: new Uint8Array() };
      return { status: 200, headers: {}, body: data };
    },
  });

  const cfgHyd1 = await hydratePendingConfigRevisions(pool, {
    deploymentId: dep.deploymentId,
    egress: ipfsEgress,
    blobStore,
    backupConfigManifest: async (entry) => {
      backedUpConfigs.push({ rev: entry.configRevision, sha: entry.manifestSha256 });
    },
  });
  assert.equal(cfgHyd1.hydrated, 1);
  assert.equal(backedUpConfigs.length, 1);
  assert.equal(backedUpConfigs[0]!.sha, cfg1Pin.sha256);

  const commAfterCfg1 = (
    await pool.query<{ policy_state: string; origin_url: string | null; web2_verified_at_block: boolean; hns_verified_at_block: boolean; hns_registry_valid: boolean }>(
      `SELECT policy_state, origin_url, web2_verified_at_block, hns_verified_at_block, hns_registry_valid
         FROM communities WHERE deployment_id = $1 AND community_id = $2`,
      [dep.deploymentId, COMMUNITY_A],
    )
  ).rows[0]!;
  assert.equal(commAfterCfg1.policy_state, "ok");
  assert.equal(commAfterCfg1.origin_url, ORIGIN_A);
  assert.equal(commAfterCfg1.web2_verified_at_block, true);
  assert.equal(commAfterCfg1.hns_verified_at_block, true);
  assert.equal(commAfterCfg1.hns_registry_valid, true);

  // Hydrate Song A + Videos V1 and V2!
  const postHyd1 = await hydratePendingPostRevisions(pool, {
    deploymentId: dep.deploymentId,
    egress: ipfsEgress,
    blobStore,
  });
  assert.equal(postHyd1.hydrated, 3, "Song A + Video V1 + Video V2 must hydrate cleanly");
  const postsAfterHyd1 = (
    await pool.query<{ post_id: Hex; displayed_rev: string | null; recovery_state: string }>(
      `SELECT post_id, displayed_rev::text AS displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 ORDER BY post_id ASC`,
      [dep.deploymentId],
    )
  ).rows;
  for (const p of postsAfterHyd1) {
    assert.equal(p.displayed_rev, "1");
    assert.equal(p.recovery_state, "ok");
  }

  // Fast Tip Watcher at unconfirmed block 101: delist + Video V1 rev 2 hide + ControllerTransferCleared (no hold)!
  const block101: SyntheticBlockSpec = {
    number: 101n,
    hash: bh(101),
    parentHash: bh(100),
    timestampSec: 1_766_660_101,
    receipts: [
      {
        transactionHash: tx("a10101"),
        blockNumber: 101n,
        blockHash: bh(101),
        transactionIndex: 0,
        status: "success",
        logs: [
          encodeDirLog(
            dep.directory.address, 101n, bh(101), tx("a10101"), 0, 0,
            "ListingChanged",
            { communityId: COMMUNITY_A },
            [{ type: "uint64" }, { type: "bool" }, { type: "bytes32" }],
            [2n, false, ZERO_BYTES32],
          ),
          encodeDirLog(
            dep.directory.address, 101n, bh(101), tx("a10101"), 0, 1,
            "ControllerTransferCleared",
            { communityId: COMMUNITY_A },
            [{ type: "uint64" }],
            [1n],
          ),
        ],
      },
      {
        transactionHash: tx("a10102"),
        blockNumber: 101n,
        blockHash: bh(101),
        transactionIndex: 1,
        status: "success",
        logs: [
          encodePostLog(dep.posts.address, 101n, bh(101), tx("a10102"), 1, 0, {
            communityId: COMMUNITY_A,
            postId: VIDEO_POST_1,
            authorId: AUTHOR_A,
            kindCode: 1,
            revision: 2n,
            configurationRevision: 1n,
            manifestSha256: vid1HidePin.sha256,
            manifestUri: vid1HidePin.uri,
          }),
        ],
      },
    ],
  };
  primary.addBlock(block101, false); // unconfirmed tip!
  secondary.addBlock(block101, false);

  const tipRes = await runTipWatcherPass(pool, dep, primary, { nowMs: 1_766_660_105_000 });
  assert.equal(tipRes.status, "ok");
  assert.equal(tipRes.observedTipBlock, 101n);
  assert.equal(tipRes.recordedHolds, 2, "Only delist_tip and post_update_tip must create holds (ControllerTransferCleared must not)");

  // Promote block 101 to safe -> BOTH holds clear automatically and Video V1 hydrates to confirmed hidden!
  primary.safeBlockNumber = 101n;
  secondary.safeBlockNumber = 101n;
  const sync101 = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(sync101.status, "synced");
  assert.equal(sync101.resolvedHolds, 2);

  const postHyd101 = await hydratePendingPostRevisions(pool, {
    deploymentId: dep.deploymentId,
    egress: ipfsEgress,
    blobStore,
  });
  assert.equal(postHyd101.hidden, 1);
  const vid1Row = (
    await pool.query<{ displayed_rev: string | null; recovery_state: string }>(
      `SELECT displayed_rev::text AS displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`,
      [dep.deploymentId, VIDEO_POST_1],
    )
  ).rows[0]!;
  assert.equal(vid1Row.displayed_rev, null);
  assert.equal(vid1Row.recovery_state, "hidden");

  // Block 102 (branch A): dual-verifier rotation + Web2Revoked + config rev 2 revoking PUBLISHER_A -> quarantines Song A AND dependent Video V2!
  const block102A: SyntheticBlockSpec = {
    number: 102n,
    hash: bh(102, "1"),
    parentHash: bh(101),
    timestampSec: 1_766_660_102,
    receipts: [
      {
        transactionHash: tx("a10201"),
        blockNumber: 102n,
        blockHash: bh(102, "1"),
        transactionIndex: 0,
        status: "success",
        logs: [
          encodeDirLog(
            dep.directory.address, 102n, bh(102, "1"), tx("a10201"), 0, 0,
            "VerificationRolesChanged",
            {},
            [{ type: "address" }, { type: "address" }, { type: "address" }],
            [VERIFIER_WEB2_NEW, VERIFIER_HNS_NEW, LISTING_AUTH],
          ),
          encodeDirLog(
            dep.directory.address, 102n, bh(102, "1"), tx("a10201"), 0, 1,
            "Web2Revoked",
            { communityId: COMMUNITY_A },
            [{ type: "uint64" }, { type: "bytes32" }],
            [2n, ZERO_BYTES32],
          ),
          encodeDirLog(
            dep.directory.address, 102n, bh(102, "1"), tx("a10201"), 0, 2,
            "OriginConfigured",
            { communityId: COMMUNITY_A },
            [{ type: "uint64" }, { type: "tuple", components: [{ name: "sha256Digest", type: "bytes32" }, { name: "revision", type: "uint64" }, { name: "controllerRevision", type: "uint64" }] }],
            [2n, { sha256Digest: originShaA, revision: 1n, controllerRevision: 1n }],
          ),
          encodeDirLog(
            dep.directory.address, 102n, bh(102, "1"), tx("a10201"), 0, 3,
            "ConfigurationPublished",
            { communityId: COMMUNITY_A },
            [{ type: "uint64" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "string" }],
            [2n, CONTROLLER_A, PUBLISHER_B, ZERO_ADDRESS, ZERO_ADDRESS, cfg2Pin.sha256, cfg2Pin.uri],
          ),
        ],
      },
    ],
  };
  primary.addBlock(block102A);
  secondary.addBlock(block102A);

  const sync102 = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(sync102.status, "synced");
  const cfgHyd2 = await hydratePendingConfigRevisions(pool, {
    deploymentId: dep.deploymentId,
    egress: ipfsEgress,
    blobStore,
  });
  assert.equal(cfgHyd2.hydrated, 1);

  // Song A quarantined by rev 2 publisher revocation -> dependent Video V2 MUST ALSO be quarantined immediately!
  const songAfterRev = (
    await pool.query<{ displayed_rev: string | null; recovery_state: string }>(
      `SELECT displayed_rev::text AS displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`,
      [dep.deploymentId, SONG_POST_A],
    )
  ).rows[0]!;
  assert.equal(songAfterRev.displayed_rev, null);
  assert.equal(songAfterRev.recovery_state, "quarantined");
  const vid2AfterRev = (
    await pool.query<{ displayed_rev: string | null; recovery_state: string }>(
      `SELECT displayed_rev::text AS displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`,
      [dep.deploymentId, VIDEO_POST_2],
    )
  ).rows[0]!;
  assert.equal(vid2AfterRev.displayed_rev, null, "Dependent video must suppress when backing song is revoked");
  assert.equal(vid2AfterRev.recovery_state, "quarantined");

  // Reorg block 102 on BOTH sources (branch B without the revocation/rotation) -> automatic rollback restores EVERYTHING!
  const block102B: SyntheticBlockSpec = {
    number: 102n,
    hash: bh(102, "2"),
    parentHash: bh(101),
    timestampSec: 1_766_660_102,
    receipts: [],
    codeOverrides: new Map([[HNS_REGISTRY.toLowerCase(), "0x6099" as Hex]]), // HNS registry bytecode drifted!
  };
  primary.addBlock(block102B);
  secondary.addBlock(block102B);

  const reorgRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(reorgRes.status, "reorg_rolled_back");
  assert.equal(reorgRes.ancestorBlockNumber, 101n);
  assert.equal(reorgRes.ancestorBlockHash, bh(101));

  // Verify rollback restored BOTH rotated verifiers, Web2 verified state, Song A, and dependent Video V2!
  const authsAfterReorg = (
    await pool.query<{ proof_type: string; verifier: string }>(
      `SELECT proof_type, verifier FROM proof_authorities WHERE deployment_id = $1 ORDER BY proof_type ASC`,
      [dep.deploymentId],
    )
  ).rows;
  assert.deepEqual(authsAfterReorg, [
    { proof_type: "hns", verifier: VERIFIER_INIT },
    { proof_type: "web2", verifier: VERIFIER_INIT },
  ]);
  const commAfterReorg = (
    await pool.query<{ web2_verified_at_block: boolean; config_revision: string; policy_state: string }>(
      `SELECT web2_verified_at_block, config_revision::text AS config_revision, policy_state
         FROM communities WHERE deployment_id = $1 AND community_id = $2`,
      [dep.deploymentId, COMMUNITY_A],
    )
  ).rows[0]!;
  assert.equal(commAfterReorg.web2_verified_at_block, true, "Surviving Web2 proof must restore on rollback");
  assert.equal(commAfterReorg.config_revision, "1");
  assert.equal(commAfterReorg.policy_state, "ok");

  const restoredSongAndV2 = (
    await pool.query<{ post_id: Hex; displayed_rev: string | null; recovery_state: string }>(
      `SELECT post_id, displayed_rev::text AS displayed_rev, recovery_state FROM posts
        WHERE deployment_id = $1 AND post_id IN ($2, $3) ORDER BY post_id ASC`,
      [dep.deploymentId, SONG_POST_A, VIDEO_POST_2],
    )
  ).rows;
  for (const r of restoredSongAndV2) {
    assert.equal(r.displayed_rev, "1", `Expected ${r.post_id} to restore displayed_rev=1 after revoking block reorg`);
    assert.equal(r.recovery_state, "ok");
  }

  // Unfreeze and advance onto branch B -> proves HNS registry code drift flips hns_registry_valid=FALSE with ZERO Directory events!
  await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [dep.deploymentId]);
  const sync102B = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(sync102B.status, "synced");
  assert.equal(sync102B.servedBlock, 102n);
  const hnsValidAfterDrift = (
    await pool.query<{ hns_registry_valid: boolean }>(
      `SELECT hns_registry_valid FROM communities WHERE deployment_id = $1 AND community_id = $2`,
      [dep.deploymentId, COMMUNITY_A],
    )
  ).rows[0]!.hns_registry_valid;
  assert.equal(hnsValidAfterDrift, false, "HNS registry bytecode drift must flip hns_registry_valid=FALSE without Directory events");

  // Dual-source log disagreement freeze!
  const block103: SyntheticBlockSpec = {
    number: 103n,
    hash: bh(103, "2"),
    parentHash: bh(102, "2"),
    timestampSec: 1_766_660_103,
    receipts: [
      {
        transactionHash: tx("a10301"),
        blockNumber: 103n,
        blockHash: bh(103, "2"),
        transactionIndex: 0,
        status: "success",
        logs: [
          encodeDirLog(
            dep.directory.address, 103n, bh(103, "2"), tx("a10301"), 0, 0,
            "ListingChanged",
            { communityId: COMMUNITY_A },
            [{ type: "uint64" }, { type: "bool" }, { type: "bytes32" }],
            [3n, true, ZERO_BYTES32],
          ),
        ],
      },
    ],
  };
  primary.addBlock(block103);
  secondary.addBlock(block103);
  secondary.dropLogsAtBlock = 103n; // Secondary disagrees on block 103 logs!
  const disagreeRes = await syncDeploymentCycle(pool, dep, { primary, secondary });
  assert.equal(disagreeRes.status, "frozen");
  assert.equal(disagreeRes.freezeReason, "dual_source_log_mismatch");
});

test("Phase 1 PR #2: Community discovery poller (snapshot+catch-up, steady delta, 409 resync, mutex, isolation, authors & JPEGs)", async (t) => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    t.skip("DATABASE_URL not set");
    return;
  }
  const iso = await openIsolatedTestDatabase(dbUrl);
  const pool: PgPool = iso.pool;
  t.after(async () => {
    await iso.cleanup();
  });

  const rawRegistry = await readFile(new URL("../config/deployments.v1.json", import.meta.url), "utf8");
  const registry = parseDeploymentRegistry(rawRegistry);
  const prod6343 = registry.deployments.find((d): d is AdmittedDeploymentConfig => d.enabled);
  assert.ok(prod6343);
  const dep = buildSyntheticLowStartDeployment(prod6343, 98n);
  await admitDeployment(pool, dep);

  const NOW_MS = 1_766_660_400_000;
  const NOW_SEC = Math.floor(NOW_MS / 1000);
  const cfgShaA = `0x${"3".repeat(64)}` as Hex;
  const cfgShaB = `0x${"4".repeat(64)}` as Hex;
  const manifestShaSong = `0x${"c".repeat(64)}` as Hex;
  const manifestShaVid = `0x${"f".repeat(64)}` as Hex;
  const songKeyA = songKeyOf({ chainId: 6343, posts: dep.posts.address, communityId: COMMUNITY_A, postId: SONG_POST_A });

  // Seed fresh deployment state + Community A (Web2 verified, listed, policy ok) + Community B (HNS-only initially).
  await pool.query(
    `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
     VALUES ($1, 100, $2, $3, $4, TRUE)`,
    [dep.deploymentId, `0x${"1".repeat(64)}`, ZERO_BYTES32, NOW_SEC - 10],
  );
  await pool.query(
    `UPDATE deployments
        SET scanned_block = 100, scanned_block_hash = $2,
            reconciled_block = 100, reconciled_block_hash = $2, reconciled_block_ts = $3,
            served_block = 100, served_block_hash = $2, served_block_ts = $3
      WHERE deployment_id = $1`,
    [dep.deploymentId, `0x${"1".repeat(64)}`, NOW_SEC - 10],
  );
  await pool.query(
    `UPDATE tip_watcher_state
        SET observed_tip_block = 100, observed_tip_hash = $2, covered_from_block = 98,
            last_ok_at = to_timestamp($3::double precision), last_error = NULL
      WHERE deployment_id = $1`,
    [dep.deploymentId, `0x${"1".repeat(64)}`, (NOW_MS - 5_000) / 1000],
  );
  await pool.query(
    `INSERT INTO proof_authorities (deployment_id, proof_type, verifier, generation, invalidated_at, block_number)
     VALUES ($1,'web2',$2,1,0,98), ($1,'hns',$2,1,0,98)`,
    [dep.deploymentId, VERIFIER_INIT],
  );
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
       ($1,$12,$13,$14,$5,$6,$15,$16,1,1,1,$17,TRUE,1, FALSE,0,0,NULL,NULL, TRUE,1,1,$10,$18,$19,TRUE, 'ok')`,
    [
      dep.deploymentId,
      COMMUNITY_A, COMMUNITY_KEY_A, INSTALL_A, CONTROLLER_A, PUBLISHER_A,
      ORIGIN_A, sha256Hex(ORIGIN_A), cfgShaA, NOW_SEC - 100, NOW_SEC + 86_400,
      COMMUNITY_B, COMMUNITY_KEY_B, INSTALL_B, ORIGIN_B, sha256Hex(ORIGIN_B), cfgShaB,
      NOW_SEC + 3_600, HNS_REGISTRY,
    ],
  );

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
  const displayA = {
    name: "Community A",
    description: "Public songs.",
    lang: "en",
    dir: "ltr",
    avatarUrl: "/api/public/community/avatar.jpg",
    coverUrl: null,
    reportUrl: `${ORIGIN_A}/report`,
  };

  let httpHits = 0;
  let forceResync409 = false;
  let forceOutage503 = false;
  let sendBadMetaDelta = false;
  let slowHold: Promise<void> | null = null;
  let activeGen = GEN_1;
  let respVer = 1n;

  const mockEgress = createEgressClient({
    lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async ({ url }): Promise<EgressResponse> => {
      httpHits++;
      if (slowHold) await slowHold;
      if (url.origin === ORIGIN_A && forceOutage503) {
        return { status: 503, headers: {}, body: Buffer.from('{"error":"down"}') };
      }
      if (url.pathname === "/api/public/community/avatar.jpg") {
        return { status: 200, headers: { "content-type": "image/jpeg" }, body: buildMinimalJpeg() };
      }
      if (url.pathname === "/api/public/authors") {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ authors: [{ authorId: AUTHOR_A, displayName: "Artist One", bio: "Singer", avatarSha256: null }] })),
        };
      }
      const mode = url.searchParams.get("mode");
      const commId = url.origin === ORIGIN_A ? COMMUNITY_A : COMMUNITY_B;
      const installId = url.origin === ORIGIN_A ? INSTALL_A : INSTALL_B;
      const cfgSha = url.origin === ORIGIN_A ? cfgShaA : cfgShaB;

      if (mode === "snapshot") {
        const cursor = url.searchParams.get("cursor");
        if (commId === COMMUNITY_B) {
          respVer++;
          return {
            status: 200,
            headers: {},
            body: Buffer.from(JSON.stringify({
              schema: "pirate.community-discovery/1",
              mode: "snapshot",
              binding: bindingObj(commId, installId, cfgSha, url.origin),
              generation: GEN_2,
              snapshotId: "snap-b-1",
              baseSeq: "1",
              headSeq: "1",
              compactionFloorSeq: "0",
              responseVersion: respVer.toString(),
              offset: 0,
              totalCount: 0,
              issuedAtMs: NOW_MS,
              expiresAtMs: NOW_MS + 30_000,
              complete: true,
              nextCursor: null,
              features: featuresA,
              communityDisplay: { ...displayA, name: "Community B", reportUrl: `${ORIGIN_B}/report` },
              posts: [],
              livePostsComplete: true,
              livePosts: [],
              openDrawsComplete: true,
              openDraws: [],
            })),
          };
        }
        if (cursor === null) {
          respVer++;
          return {
            status: 200,
            headers: {},
            body: Buffer.from(JSON.stringify({
              schema: "pirate.community-discovery/1",
              mode: "snapshot",
              binding: bindingObj(COMMUNITY_A, INSTALL_A, cfgShaA, ORIGIN_A),
              generation: activeGen,
              snapshotId: `snap-${activeGen.slice(0, 4)}`,
              baseSeq: "10",
              headSeq: "10",
              compactionFloorSeq: "0",
              responseVersion: respVer.toString(),
              offset: 0,
              totalCount: 2,
              issuedAtMs: NOW_MS,
              expiresAtMs: NOW_MS + 30_000,
              complete: false,
              nextCursor: "page-2",
              features: null,
              communityDisplay: null,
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
                  hasArtwork: false,
                  artworkSha256: null,
                  approvedForDisplay: true,
                  activities: { study: true, karaoke: true, dance: false },
                  expiresAtMs: null,
                },
              ],
              livePostsComplete: false,
              livePosts: [],
              openDrawsComplete: false,
              openDraws: [],
            })),
          };
        }
        respVer++;
        return {
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify({
            schema: "pirate.community-discovery/1",
            mode: "snapshot",
            binding: bindingObj(COMMUNITY_A, INSTALL_A, cfgShaA, ORIGIN_A),
            generation: activeGen,
            snapshotId: `snap-${activeGen.slice(0, 4)}`,
            baseSeq: "10",
            headSeq: "10",
            compactionFloorSeq: "0",
            responseVersion: respVer.toString(),
            offset: 1,
            totalCount: 2,
            issuedAtMs: NOW_MS,
            expiresAtMs: NOW_MS + 30_000,
            complete: true,
            nextCursor: null,
            features: featuresA,
            communityDisplay: displayA,
            posts: [
              {
                postId: VIDEO_POST_1,
                kind: "video",
                chainRevision: "1",
                manifestSha256: manifestShaVid,
                visible: true,
                withdrawn: false,
                lostFiles: false,
                approvedForDisplay: true,
                videoUuid: VIDEO_UUID_1,
                expiresAtMs: null,
              },
            ],
            livePostsComplete: true,
            livePosts: [],
            openDrawsComplete: true,
            openDraws: [
              {
                postId: SONG_POST_A,
                songKey: songKeyA,
                activity: "karaoke",
                mode: "quicknet-6343",
                practiceOnly: true,
                opensAtMs: NOW_MS - 1_000,
                cutoffAtMs: NOW_MS + 60_000,
              },
            ],
          })),
        };
      }

      // Delta mode
      if (forceResync409 && commId === COMMUNITY_A) {
        forceResync409 = false;
        activeGen = GEN_2;
        return { status: 409, headers: {}, body: Buffer.from('{"error":"discovery_resync_required"}') };
      }
      const since = BigInt(url.searchParams.get("since") ?? "0");
      respVer++;
      if (sendBadMetaDelta) {
        sendBadMetaDelta = false;
        return {
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify({
            schema: "pirate.community-discovery/1",
            mode: "delta",
            binding: bindingObj(COMMUNITY_A, INSTALL_A, cfgShaA, ORIGIN_A),
            generation: activeGen,
            since: since.toString(),
            seq: (since + 1n).toString(),
            headSeq: (since + 1n).toString(),
            compactionFloorSeq: "0",
            responseVersion: respVer.toString(),
            hasMore: false,
            issuedAtMs: NOW_MS,
            expiresAtMs: NOW_MS + 30_000,
            features: featuresA,
            communityDisplay: displayA,
            events: [
              {
                seq: (since + 1n).toString(),
                type: "meta_replaced",
                features: { ...featuresA, karaoke: false }, // contradicts top-level featuresA!
                communityDisplay: displayA,
              },
            ],
            livePostsComplete: true,
            livePosts: [],
            openDrawsComplete: true,
            openDraws: [],
          })),
        };
      }

      return {
        status: 200,
        headers: {},
        body: Buffer.from(JSON.stringify({
          schema: "pirate.community-discovery/1",
          mode: "delta",
          binding: bindingObj(commId, installId, cfgSha, url.origin),
          generation: commId === COMMUNITY_B ? GEN_2 : activeGen,
          since: since.toString(),
          seq: since.toString(),
          headSeq: since.toString(),
          compactionFloorSeq: "0",
          responseVersion: respVer.toString(),
          hasMore: false,
          issuedAtMs: NOW_MS,
          expiresAtMs: NOW_MS + 30_000,
          features: featuresA,
          communityDisplay: commId === COMMUNITY_B ? { ...displayA, name: "Community B", reportUrl: `${ORIGIN_B}/report` } : displayA,
          events: [],
          livePostsComplete: true,
          livePosts: [],
          openDrawsComplete: true,
          openDraws:
            commId === COMMUNITY_A
              ? [
                  {
                    postId: SONG_POST_A,
                    songKey: songKeyA,
                    activity: "karaoke",
                    mode: "quicknet-6343",
                    practiceOnly: true,
                    opensAtMs: NOW_MS - 1_000,
                    cutoffAtMs: NOW_MS + 60_000,
                  },
                ]
              : [],
        })),
      };
    },
  });

  const poller = createDiscoveryPoller({ egress: mockEgress, clock: () => NOW_MS });

  // 1. HNS-only Community B MUST NOT be polled (zero HTTP requests)!
  const hnsOnlyRes = await poller.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_B, nowMs: NOW_MS });
  assert.equal(hnsOnlyRes.status, "skipped_ineligible");
  assert.equal(httpHits, 0, "Poller must never send HTTPS requests to HNS-only community");

  // 2. Multi-page snapshot + mandatory catch-up delta on Community A!
  const snapRes = await poller.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_A, nowMs: NOW_MS });
  assert.equal(snapRes.status, "ok");
  assert.equal(snapRes.mode, "snapshot");
  assert.equal(snapRes.generation, GEN_1);
  assert.equal(snapRes.seq, 10n);
  assert.equal(
    (await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND community_id = $2`, [dep.deploymentId, COMMUNITY_A])).rowCount,
    2,
  );
  assert.equal(
    (await pool.query(`SELECT 1 FROM community_open_draws WHERE deployment_id = $1 AND community_id = $2`, [dep.deploymentId, COMMUNITY_A])).rowCount,
    1,
  );

  // 3. Per-community in-flight mutex!
  let releaseHold!: () => void;
  slowHold = new Promise<void>((r) => {
    releaseHold = r;
  });
  const firstPoll = poller.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_A, nowMs: NOW_MS });
  await new Promise((r) => setTimeout(r, 10));
  const secondPoll = await poller.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_A, nowMs: NOW_MS });
  assert.equal(secondPoll.status, "skipped_in_flight");
  releaseHold();
  slowHold = null;
  const firstPollDone = await firstPoll;
  assert.equal(firstPollDone.status, "ok");
  assert.equal(firstPollDone.mode, "delta");

  // 4. PR #1 Neon Review Note #1: mismatched meta_replaced vs top-level features in caught-up delta rejects!
  sendBadMetaDelta = true;
  const badMetaRes = await poller.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_A, nowMs: NOW_MS });
  assert.equal(badMetaRes.status, "error");
  assert.equal(badMetaRes.code, "delta_meta_mismatch");

  // 5. HTTP 409 discovery_resync_required -> triggers fresh snapshot + catch-up on GEN_2!
  forceResync409 = true;
  const resyncRes = await poller.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_A, nowMs: NOW_MS });
  assert.equal(resyncRes.status, "ok");
  assert.equal(resyncRes.mode, "snapshot");
  assert.equal(resyncRes.generation, GEN_2);

  // 6. Community A outage fails closed without extending grant while healthy Web2-enabled Community B polls cleanly!
  const grantBeforeOutage = (
    await pool.query<{ grant_expires_at_ms: string }>(`SELECT grant_expires_at_ms::text AS grant_expires_at_ms FROM community_discovery_state WHERE deployment_id = $1 AND community_id = $2`, [dep.deploymentId, COMMUNITY_A])
  ).rows[0]!.grant_expires_at_ms;
  forceOutage503 = true;
  const outRes = await poller.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_A, nowMs: NOW_MS + 5_000 });
  assert.equal(outRes.status, "error");
  const grantAfterOutage = (
    await pool.query<{ grant_expires_at_ms: string; last_error: string | null }>(`SELECT grant_expires_at_ms::text AS grant_expires_at_ms, last_error FROM community_discovery_state WHERE deployment_id = $1 AND community_id = $2`, [dep.deploymentId, COMMUNITY_A])
  ).rows[0]!;
  assert.equal(grantAfterOutage.grant_expires_at_ms, grantBeforeOutage, "Outage must never extend existing grant");
  assert.equal(grantAfterOutage.last_error, "discovery_http_error");

  // Grant Community B Web2 verification and prove it polls cleanly while Community A is down!
  await pool.query(
    `UPDATE communities
        SET web2_verified_at_block = TRUE, web2_revision = 1, web2_accepted_gen = 1,
            web2_observed_at = $3, web2_valid_until = $4
      WHERE deployment_id = $1 AND community_id = $2`,
    [dep.deploymentId, COMMUNITY_B, NOW_SEC - 100, NOW_SEC + 86_400],
  );
  const commBRes = await poller.pollCommunity({ pool, deploymentId: dep.deploymentId, communityId: COMMUNITY_B, nowMs: NOW_MS });
  assert.equal(commBRes.status, "ok");
  assert.equal(commBRes.mode, "snapshot");

  // 7. Background author + JPEG avatar hydration on recovered Community A!
  forceOutage503 = false;
  const authRes = await pollCommunityAuthors(pool, {
    deploymentId: dep.deploymentId,
    communityId: COMMUNITY_A,
    authorIds: [AUTHOR_A],
    egress: mockEgress,
    nowMs: NOW_MS,
  });
  assert.equal(authRes.updated, 1);
  const authorRow = (
    await pool.query<{ bound_generation: string; display_name: string | null }>(
      `SELECT bound_generation, display_name FROM community_authors WHERE deployment_id = $1 AND community_id = $2 AND author_id = $3`,
      [dep.deploymentId, COMMUNITY_A, AUTHOR_A],
    )
  ).rows[0]!;
  assert.equal(authorRow.bound_generation, GEN_2);
  assert.equal(authorRow.display_name, "Artist One");

  const imgStore = createMemoryBlobStorage();
  const imgRes = await pollCommunityImages(pool, {
    deploymentId: dep.deploymentId,
    communityId: COMMUNITY_A,
    egress: mockEgress,
    blobStore: imgStore,
    nowMs: NOW_MS,
  });
  assert.equal(imgRes.avatarUpdated, true);
  assert.equal(imgRes.coverUpdated, false);
  assert.equal(
    (await pool.query(`SELECT 1 FROM blob_refs WHERE deployment_id = $1 AND community_id = $2 AND owner_kind = 'community_avatar'`, [dep.deploymentId, COMMUNITY_A])).rowCount,
    1,
  );
});
