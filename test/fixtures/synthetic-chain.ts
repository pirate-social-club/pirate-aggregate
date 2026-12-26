import assert from "node:assert/strict";
import { encodeAbiParameters, encodeEventTopics, type Address, type Hex } from "viem";
import {
  COMMUNITY_DIRECTORY_V3_ABI, COMMUNITY_POSTS_V1_ABI, decodeDirectoryRawLog, decodePostsRawLog,
} from "../../packages/core/chain-abi.ts";
import { canonicalJson, hashJson, sha256Hex } from "../../packages/core/identity.ts";
import {
  CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION,
  UNREGISTERED_OWNER_POLICY_HASH, UNREGISTERED_OWNER_POLICY_VERSION,
} from "../../packages/core/manifests.ts";
import type {
  ChainSource, DirectoryCommunityStateRead, PostsRevisionStateRead, ProofAuthorityRead,
  RpcBlockHeader, RpcRawLog, RpcTxReceipt,
} from "../../packages/ingestor/rpc.ts";

const MOD_SIGNER = `0x${"6".repeat(40)}` as Address;
const REC_SIGNER = `0x${"5".repeat(40)}` as Address;
const VERIFIER_INIT = `0x${"a".repeat(40)}` as Address;
const ZERO_ADDRESS = `0x${"0".repeat(40)}` as Address;
const ZERO_BYTES32 = `0x${"0".repeat(64)}` as Hex;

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

export {
  MOD_SIGNER, REC_SIGNER, VERIFIER_INIT, ZERO_ADDRESS, ZERO_BYTES32,
  buildRecognitionProfile, buildCanonicalConfigManifest, SyntheticChainSource,
  type SyntheticBlockSpec, encodeDirLog, encodePostsLog, bh, tx,
};
