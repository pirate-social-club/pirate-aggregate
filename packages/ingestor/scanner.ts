// Dual-source chain ingestor: common safe-head pinning strictly below both tips,
// full StartupPinProbe + ABI/bytecode checks, MegaETH 4444 archive failover,
// strict emitter + unique receipt + sibling-log verification, on-chain state reconciliation,
// pre-walk fenced reorg freeze + numeric paged ancestor search, atomic scan + pending-job
// commits, idle coverage checks, and fenced post-recovery unfreeze (SPEC.md Section 6).

import { randomUUID } from "node:crypto";
import { keccak256, type Address, type Hex } from "viem";
import {
  COMMUNITY_DIRECTORY_V3_COMPACT_ABI_JSON,
  decodeDirectoryRawLog,
  decodePostsRawLog,
  DIRECTORY_EVENT_TOPICS,
  POSTS_EVENT_TOPICS,
  type DecodedDirectoryEvent,
  type DecodedPostRevisionPublishedEvent,
} from "../core/chain-abi.ts";
import {
  verifyDeploymentPinsAtSafeBlock,
  type AdmittedDeploymentConfig,
  type StartupPinProbe,
} from "../core/deployments.ts";
import {
  AggregateError,
  hashJson,
  insist,
  sha256Hex,
} from "../core/identity.ts";
import {
  applyCommunityConfigAndRevocationsInTx,
  applyCommunityHnsAttachedInTx,
  applyCommunityHnsRevokedInTx,
  applyCommunityListingChangeInTx,
  applyCommunityRegistrationInTx,
  applyCommunityWeb2RevokedInTx,
  applyCommunityWeb2VerifiedInTx,
  applyProofAuthorityInvalidationInTx,
  applyRegistryAdmittedInTx,
  applyVerificationRolesChangedInTx,
  beginFencedReorgFreeze,
  commitScannedBlockBatch,
  freezeDeployment,
  initializeProofAuthorityBaseline,
  PublicationFrozenError,
  publishSafeStateAndResolveHolds,
  SCANNER_RESUME_PREFIX,
  refreshHnsRegistryValidityInTx,
  releaseWorkerLease,
  renewScannerLease,
  type ScannerLease,
  resetUnservedScannedSuffixFenced,
  rollbackDeploymentToAncestor,
  stageAndApplyPostRevisionInTx,
  tryAcquireWorkerLease,
  unfreezeDeploymentAfterRecovery,
  verifyPersistedCoverageIntegrity,
  type HoldResolutionInput,
  type PendingWorkerJobInput,
  type PgPool,
  type ScannedBlockHeaderInput,
  type ScannedRangeInput,
  type ScannedRawLogInput,
} from "../db/store.ts";
import {
  classifyRpcError,
  scanLogsAdaptive,
  type AdaptiveScanOptions,
  type ChainSource,
  type DirectoryCommunityStateRead,
  type PostsRevisionStateRead,
  type ProofAuthorityRead,
  type RpcBlockHeader,
  type RpcRawLog,
  type RpcTxReceipt,
} from "./rpc.ts";

export interface DualChainSources {
  readonly primary: ChainSource;
  readonly secondary: ChainSource;
}

export function assertIndependentSources(sources: DualChainSources): void {
  const p = sources.primary.providerGroup.trim().toLowerCase();
  const s = sources.secondary.providerGroup.trim().toLowerCase();
  insist(
    p.length > 0 && s.length > 0 && p !== s,
    "dual_source_same_provider_group",
    "Primary and secondary chain sources must not share the same provider frontend",
    503,
  );
}

function sameHeader(a: RpcBlockHeader, b: RpcBlockHeader): boolean {
  return (
    a.number === b.number &&
    a.hash === b.hash &&
    a.parentHash === b.parentHash &&
    a.timestampSec === b.timestampSec
  );
}

function logSortCmp(a: RpcRawLog, b: RpcRawLog): number {
  if (a.blockNumber !== b.blockNumber) return a.blockNumber < b.blockNumber ? -1 : 1;
  if (a.transactionIndex !== b.transactionIndex) return a.transactionIndex - b.transactionIndex;
  return a.logIndex - b.logIndex;
}

function canonicalLogsDigest(logs: readonly RpcRawLog[]): Hex {
  const sorted = [...logs].sort(logSortCmp);
  return hashJson(
    sorted.map((l) => ({
      address: l.address.toLowerCase(),
      blockNumber: l.blockNumber.toString(),
      blockHash: l.blockHash,
      txHash: l.transactionHash,
      txIndex: l.transactionIndex,
      logIndex: l.logIndex,
      topics: l.topics,
      data: l.data,
    })),
  );
}

function verifyLogInReceipt(
  log: RpcRawLog,
  receipt: RpcTxReceipt,
  header: RpcBlockHeader,
  expectedContract: Address,
): void {
  const expectedLower = expectedContract.toLowerCase();
  insist(
    log.address.toLowerCase() === expectedLower,
    "log_emitter_mismatch",
    `Log emitter ${log.address} disagrees with admitted contract ${expectedLower}`,
    409,
  );
  insist(receipt.status === "success", "reverted_tx_log_rejected", `Receipt ${log.transactionHash} reverted`, 409);
  insist(
    receipt.transactionHash === log.transactionHash &&
      receipt.blockNumber === log.blockNumber &&
      receipt.blockHash === log.blockHash &&
      receipt.blockHash === header.hash &&
      receipt.transactionIndex === log.transactionIndex,
    "receipt_log_mismatch",
    `Receipt provenance mismatch for ${log.transactionHash}:${log.logIndex}`,
    409,
  );
  const atIndex = receipt.logs.filter((rl) => rl.logIndex === log.logIndex);
  insist(
    atIndex.length === 1,
    atIndex.length === 0 ? "receipt_log_missing" : "receipt_duplicate_log_index",
    `Expected exactly one receipt entry at logIndex ${log.logIndex} in ${log.transactionHash}, found ${atIndex.length}`,
    409,
  );
  const src = atIndex[0]!;
  insist(
    src.removed !== true &&
      src.address.toLowerCase() === expectedLower &&
      src.address.toLowerCase() === log.address.toLowerCase() &&
      src.transactionHash === log.transactionHash &&
      src.blockNumber === log.blockNumber &&
      src.blockHash === log.blockHash &&
      src.transactionIndex === log.transactionIndex &&
      src.data === log.data &&
      src.topics.length === log.topics.length &&
      src.topics.every((t, i) => t === log.topics[i]),
    "receipt_log_mismatch",
    `Receipt entry at ${log.transactionHash}:${log.logIndex} disagrees with scanned log`,
    409,
  );
}

// A failed source read during reconciliation is different from a completed
// comparison that found invalid stored history.
class SourceReadError extends AggregateError {}

/**
 * Reads a value from BOTH primary and secondary sources, failing over cleanly to the
 * surviving source ONLY on genuine MegaETH 4444 pruned historical state (never on fatal
 * errors or source disagreement). Throws AggregateError with a coarse freeze code on
 * disagreement or exhaustion of both sources (Finding 9).
 */
async function readDualChecked<T>(
  sources: DualChainSources,
  read: (src: ChainSource) => Promise<T>,
  equals: (a: T, b: T) => boolean,
  mismatchCode: string,
  allowSingleSource4444Failover = true,
): Promise<{ readonly value: T; readonly usedFailover: boolean }> {
  let primaryVal: T | undefined;
  let primaryPruned = false;
  let primaryErr: unknown = null;
  try {
    primaryVal = await read(sources.primary);
  } catch (error) {
    if (allowSingleSource4444Failover && classifyRpcError(error) === "pruned_4444") {
      primaryPruned = true;
    } else {
      primaryErr = error;
    }
  }

  let secondaryVal: T | undefined;
  let secondaryPruned = false;
  let secondaryErr: unknown = null;
  try {
    secondaryVal = await read(sources.secondary);
  } catch (error) {
    if (allowSingleSource4444Failover && classifyRpcError(error) === "pruned_4444") {
      secondaryPruned = true;
    } else {
      secondaryErr = error;
    }
  }

  if (primaryPruned && !secondaryPruned && secondaryErr === null) {
    return { value: secondaryVal as T, usedFailover: true };
  }
  if (secondaryPruned && !primaryPruned && primaryErr === null) {
    return { value: primaryVal as T, usedFailover: true };
  }
  if (primaryErr !== null || secondaryErr !== null || (primaryPruned && secondaryPruned)) {
    throw new SourceReadError(
      "history_source_unavailable",
      `Both or non-pruned chain source failed (${mismatchCode})`,
      503,
    );
  }
  if (!equals(primaryVal as T, secondaryVal as T)) {
    throw new SourceReadError(mismatchCode, `Primary and secondary sources disagreed (${mismatchCode})`, 503);
  }
  return { value: primaryVal as T, usedFailover: false };
}

// A null response is unavailable history. Only an explicit pruning error
// permits archive failover, and two returned headers must still agree.
async function readAvailableHeader(source: ChainSource, height: bigint): Promise<RpcBlockHeader> {
  const header = await source.getBlockByNumber(height);
  insist(header !== null, "history_source_unavailable", "RPC returned no block header", 503);
  return header;
}

async function fetchHeaderChecked(
  sources: DualChainSources,
  blockNumber: bigint,
): Promise<{ readonly header: RpcBlockHeader; readonly usedFailover: boolean }> {
  const res = await readDualChecked(
    sources,
    (s) => readAvailableHeader(s, blockNumber),
    sameHeader,
    "dual_source_header_mismatch",
    true,
  );
  insist(
    res.value.number === blockNumber,
    "dual_source_block_missing",
    `Wrong height for block ${blockNumber}`,
    503,
  );
  return { header: res.value, usedFailover: res.usedFailover };
}

function sameAuthority(a: ProofAuthorityRead, b: ProofAuthorityRead): boolean {
  return (
    a.verifier.toLowerCase() === b.verifier.toLowerCase() &&
    a.generation === b.generation &&
    a.invalidatedAtSec === b.invalidatedAtSec
  );
}

function sameCommunityState(a: DirectoryCommunityStateRead | null, b: DirectoryCommunityStateRead | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.communityKey === b.communityKey &&
    a.installationId === b.installationId &&
    a.configurationRevision === b.configurationRevision &&
    a.controller === b.controller &&
    a.publisher === b.publisher &&
    a.configSha256 === b.configSha256 &&
    a.configUri === b.configUri &&
    a.listingRevision === b.listingRevision &&
    a.listed === b.listed &&
    a.originSha256 === b.originSha256 &&
    a.originRevision === b.originRevision &&
    a.controllerRevision === b.controllerRevision &&
    a.web2Revision === b.web2Revision &&
    a.web2OriginRevision === b.web2OriginRevision &&
    a.web2ControllerRevision === b.web2ControllerRevision &&
    a.web2ObservedAtSec === b.web2ObservedAtSec &&
    a.web2ValidUntilSec === b.web2ValidUntilSec &&
    a.web2AcceptedGen === b.web2AcceptedGen &&
    a.hnsRevision === b.hnsRevision &&
    a.hnsRegistry === b.hnsRegistry &&
    a.hnsControllerRevision === b.hnsControllerRevision &&
    a.hnsObservedAtSec === b.hnsObservedAtSec &&
    a.hnsValidUntilSec === b.hnsValidUntilSec &&
    a.hnsAcceptedGen === b.hnsAcceptedGen
  );
}

function samePostState(a: PostsRevisionStateRead | null, b: PostsRevisionStateRead | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.authorId === b.authorId &&
    a.kind === b.kind &&
    a.revision === b.revision &&
    a.configurationRevision === b.configurationRevision &&
    a.manifestSha256 === b.manifestSha256 &&
    a.manifestUri === b.manifestUri
  );
}

const DEFAULT_MAX_BLOCKS_PER_CYCLE = 256n;
const DEFAULT_MAX_ANCHOR_WALK_BLOCKS = 4096;
const DEFAULT_SCANNER_LEASE_TTL_MS = 120_000;
const RECONCILE_READ_CONCURRENCY = 8;

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const max = Math.max(1, Math.min(limit, items.length));
  let idx = 0;
  const runners = Array.from({ length: max }, async () => {
    while (idx < items.length) {
      const i = idx++;
      await worker(items[i]!);
    }
  });
  await Promise.all(runners);
}

interface SourceWalkResult {
  readonly completed: boolean;
  readonly pruned4444: boolean;
  readonly headersByHeight: ReadonlyMap<string, RpcBlockHeader>;
}

async function walkSingleSourceAnchorToPinned(
  source: ChainSource,
  anchor: RpcBlockHeader,
  pinnedSafe: RpcBlockHeader,
  maxWalk: number,
): Promise<SourceWalkResult> {
  // Always verify this source's own live safe anchor verbatim (never pruned);
  // classify transient RPC failures as history_source_unavailable (Neon-R3 #7).
  let liveAnchor: RpcBlockHeader;
  try {
    liveAnchor = await readAvailableHeader(source, anchor.number);
  } catch {
    throw new AggregateError("history_source_unavailable", `Failed fetching live safe anchor ${anchor.number}`, 503);
  }
  if (!sameHeader(liveAnchor, anchor)) {
    throw new AggregateError("stale_safe_anchor_mismatch", "Source live safe anchor changed or disagrees", 503);
  }
  const map = new Map<string, RpcBlockHeader>();
  map.set(anchor.number.toString(), anchor);
  if (pinnedSafe.number === anchor.number) {
    if (!sameHeader(pinnedSafe, anchor)) {
      throw new AggregateError("stale_safe_anchor_mismatch", "Pinned safe block disagrees with safe anchor", 503);
    }
    return { completed: true, pruned4444: false, headersByHeight: map };
  }
  if (pinnedSafe.number > anchor.number) {
    throw new AggregateError("stale_safe_anchor_mismatch", "Pinned safe block exceeds safe anchor", 503);
  }
  const gap = anchor.number - pinnedSafe.number;
  if (gap > BigInt(maxWalk)) {
    throw new AggregateError(
      "safe_anchor_walk_limit_exceeded",
      `Anchor-to-safe gap ${gap} exceeds verified linkage walk limit ${maxWalk}`,
      503,
    );
  }
  let cur = anchor;
  for (let h = anchor.number - 1n; h >= pinnedSafe.number; h--) {
    let prev: RpcBlockHeader;
    try {
      prev = await readAvailableHeader(source, h);
    } catch (error) {
      if (classifyRpcError(error) === "pruned_4444") {
        return { completed: false, pruned4444: true, headersByHeight: map };
      }
      throw new AggregateError("history_source_unavailable", `Failed fetching anchor walk block ${h}`, 503);
    }
    if (prev.number !== h || cur.parentHash !== prev.hash) {
      throw new AggregateError(
        "stale_safe_anchor_mismatch",
        `Broken parent linkage between block ${cur.number} and ${h}`,
        503,
      );
    }
    map.set(h.toString(), prev);
    cur = prev;
  }
  if (!sameHeader(cur, pinnedSafe)) {
    throw new AggregateError(
      "stale_safe_anchor_mismatch",
      `Walked chain at ${pinnedSafe.number} disagrees with pinned safe header`,
      503,
    );
  }
  return { completed: true, pruned4444: false, headersByHeight: map };
}

/**
 * Verifies unbroken parent-by-parent linkage from BOTH sources' safe anchors down to pinnedSafe
 * (never skipping intermediate gaps) while supporting genuine MegaETH 4444 archive failover
 * when exactly one source has pruned historical blocks below its live safe anchor (PR2-R2 #7, Neon #4).
 */
async function verifySafeAnchorLinkageDual(
  sources: DualChainSources,
  pSafe: RpcBlockHeader,
  sSafe: RpcBlockHeader,
  pinnedSafe: RpcBlockHeader,
  maxWalk = DEFAULT_MAX_ANCHOR_WALK_BLOCKS,
): Promise<{ readonly usedFailover: boolean }> {
  const [pWalk, sWalk] = await Promise.all([
    walkSingleSourceAnchorToPinned(sources.primary, pSafe, pinnedSafe, maxWalk),
    walkSingleSourceAnchorToPinned(sources.secondary, sSafe, pinnedSafe, maxWalk),
  ]);

  if (!pWalk.completed && !sWalk.completed) {
    throw new AggregateError(
      "history_source_unavailable",
      "Neither chain source could prove unbroken safe-anchor linkage to pinned safe head",
      503,
    );
  }

  // Every height observed on BOTH sources MUST agree verbatim.
  for (const [heightKey, pHdr] of pWalk.headersByHeight.entries()) {
    const sHdr = sWalk.headersByHeight.get(heightKey);
    if (sHdr !== undefined && !sameHeader(pHdr, sHdr)) {
      throw new AggregateError(
        "dual_source_header_mismatch",
        `Primary and secondary disagreed at anchor-walk block ${heightKey}`,
        503,
      );
    }
  }
  // Ensure the two sources actually share at least one verified common height when one is pruned.
  const minAnchor = pSafe.number < sSafe.number ? pSafe.number : sSafe.number;
  const pAtMin = pWalk.headersByHeight.get(minAnchor.toString());
  const sAtMin = sWalk.headersByHeight.get(minAnchor.toString());
  if (pAtMin === undefined || sAtMin === undefined || !sameHeader(pAtMin, sAtMin)) {
    throw new AggregateError(
      "stale_safe_anchor_mismatch",
      `Primary and secondary safe anchors do not share a verified common block at ${minAnchor}`,
      503,
    );
  }

  return { usedFailover: pWalk.pruned4444 || sWalk.pruned4444 };
}

async function verifyDeploymentPinsWithDualSources(
  config: AdmittedDeploymentConfig,
  sources: DualChainSources,
  pinnedSafe: RpcBlockHeader,
  pChainId: number,
  genesisHash: Hex,
  directoryCompactAbiJson: string,
  liveAnchorBlockNumber?: bigint,
): Promise<{ readonly usedFailover: boolean }> {
  let usedFailover = false;
  const dirStart = config.directory.deploymentBlock;
  const postsStart = config.posts.deploymentBlock;

  const readCodeChecked = async (address: Address, blockNumber: bigint): Promise<Hex> => {
    // Allow single-source MegaETH 4444 archive failover at capped historical pinnedSafe too (PR2-R2 #7, Neon #4).
    const res = await readDualChecked(
      sources,
      (s) => s.getCode(address, blockNumber),
      (a, b) => a === b,
      "dual_source_code_mismatch",
      true,
    );
    if (res.usedFailover) usedFailover = true;
    return res.value;
  };

  const readPostsDirectoryChecked = async (postsAddress: Address, blockNumber: bigint): Promise<Address> => {
    const res = await readDualChecked(
      sources,
      (s) => s.getPostsDirectory(postsAddress, blockNumber),
      (a, b) => a.toLowerCase() === b.toLowerCase(),
      "dual_source_code_mismatch",
      true,
    );
    if (res.usedFailover) usedFailover = true;
    return res.value;
  };

  if (pinnedSafe.number >= dirStart && pinnedSafe.number >= postsStart) {
    const probe: StartupPinProbe = {
      async getChainId() {
        return pChainId;
      },
      async getBlockHash(blockNumber) {
        if (blockNumber === 0n) return genesisHash;
        const h = await fetchHeaderChecked(sources, blockNumber);
        if (h.usedFailover) usedFailover = true;
        return h.header.hash;
      },
      async getCodeAt(address, blockNumber) {
        return readCodeChecked(address, blockNumber);
      },
      async getPostsDirectoryAt(postsAddress, blockNumber) {
        return readPostsDirectoryChecked(postsAddress, blockNumber);
      },
      getDirectoryCompactAbiJson() {
        return directoryCompactAbiJson;
      },
    };
    await verifyDeploymentPinsAtSafeBlock(config, pinnedSafe.number, probe);
  } else {
    // Symmetric partial start window (supports BOTH Directory-first and Posts-first deployments):
    // enforce ABI digest, chainId, genesis, and pre-start / start / safe bytecode + Posts.directory()
    // for every contract whose deploymentBlock <= pinnedSafe.number (PR2-R3).
    insist(pChainId === config.chainId, "chain_id_mismatch", "Chain ID mismatch", 503);
    insist(genesisHash === config.genesisHash, "genesis_hash_mismatch", "Genesis hash mismatch", 503);
    insist(
      sha256Hex(directoryCompactAbiJson) === config.directory.abiSha256,
      "directory_abi_mismatch",
      "Directory ABI SHA-256 mismatch",
      503,
    );
    if (pinnedSafe.number >= dirStart) {
      if (dirStart > 0n) {
        const dirBefore = await readCodeChecked(config.directory.address, dirStart - 1n);
        insist(dirBefore === "0x", "directory_code_before_start", "Directory bytecode exists before deploymentBlock", 503);
      }
      const dirAtStart = await readCodeChecked(config.directory.address, dirStart);
      insist(
        dirAtStart !== "0x" && keccak256(dirAtStart) === config.directory.runtimeHash,
        "directory_runtime_mismatch",
        "Directory runtime Keccak mismatch at start",
        503,
      );
      const dirAtSafe = await readCodeChecked(config.directory.address, pinnedSafe.number);
      insist(
        dirAtSafe !== "0x" && keccak256(dirAtSafe) === config.directory.runtimeHash,
        "directory_runtime_mismatch",
        "Directory runtime Keccak mismatch at safe block",
        503,
      );
    }
    if (pinnedSafe.number >= postsStart) {
      if (postsStart > 0n) {
        const postsBefore = await readCodeChecked(config.posts.address, postsStart - 1n);
        insist(postsBefore === "0x", "posts_code_before_start", "Posts bytecode exists before deploymentBlock", 503);
      }
      const postsAtStart = await readCodeChecked(config.posts.address, postsStart);
      insist(
        postsAtStart !== "0x" && keccak256(postsAtStart) === config.posts.runtimeHash,
        "posts_runtime_mismatch",
        "Posts runtime Keccak mismatch at start",
        503,
      );
      const postsAtSafe = await readCodeChecked(config.posts.address, pinnedSafe.number);
      insist(
        postsAtSafe !== "0x" && keccak256(postsAtSafe) === config.posts.runtimeHash,
        "posts_runtime_mismatch",
        "Posts runtime Keccak mismatch at safe block",
        503,
      );
      const boundDirAtStart = await readPostsDirectoryChecked(config.posts.address, postsStart);
      insist(
        boundDirAtStart.toLowerCase() === config.directory.address.toLowerCase(),
        "posts_directory_mismatch",
        "Posts.directory() disagrees with admitted Directory at postsStart",
        503,
      );
      const boundDirAtSafe = await readPostsDirectoryChecked(config.posts.address, pinnedSafe.number);
      insist(
        boundDirAtSafe.toLowerCase() === config.directory.address.toLowerCase(),
        "posts_directory_mismatch",
        "Posts.directory() disagrees with admitted Directory at safe block",
        503,
      );
    }
  }

  // During deep backfill (pinnedSafe < liveAnchorBlockNumber), also verify the live safe anchor
  // carries the exact pinned runtime hashes and Posts.directory() binding (PR2-R3 #1).
  if (liveAnchorBlockNumber !== undefined && liveAnchorBlockNumber > pinnedSafe.number) {
    if (liveAnchorBlockNumber >= dirStart) {
      const dirLive = await readCodeChecked(config.directory.address, liveAnchorBlockNumber);
      insist(
        dirLive !== "0x" && keccak256(dirLive) === config.directory.runtimeHash,
        "directory_runtime_mismatch",
        "Directory runtime Keccak mismatch at live safe anchor",
        503,
      );
    }
    if (liveAnchorBlockNumber >= postsStart) {
      const postsLive = await readCodeChecked(config.posts.address, liveAnchorBlockNumber);
      insist(
        postsLive !== "0x" && keccak256(postsLive) === config.posts.runtimeHash,
        "posts_runtime_mismatch",
        "Posts runtime Keccak mismatch at live safe anchor",
        503,
      );
      const dirLive = await readPostsDirectoryChecked(config.posts.address, liveAnchorBlockNumber);
      insist(
        dirLive.toLowerCase() === config.directory.address.toLowerCase(),
        "posts_directory_mismatch",
        "Posts.directory() disagrees with admitted Directory at live safe anchor",
        503,
      );
    }
  }

  return { usedFailover };
}

interface DecodedRow {
  readonly contractAddress: Address;
  readonly blockHash: Hex;
  readonly blockNumber: bigint;
  readonly blockTimestampSec: number;
  readonly txHash: Hex;
  readonly txIndex: number;
  readonly logIndex: number;
  readonly dirEvent: DecodedDirectoryEvent | null;
  readonly postEvent: DecodedPostRevisionPublishedEvent | null;
}

/**
 * Reconciles projected DB state (after applying decodedRows) against pinned on-chain
 * contract state at pinnedSafe.number across BOTH sources for proof authorities, ALL
 * persisted/touched communities, and ALL persisted/touched posts (Finding 5).
 * Throws AggregateError('onchain_state_reconciliation_mismatch') on any discrepancy.
 */
async function reconcileProjectedStateAgainstOnChain(
  pool: PgPool,
  config: AdmittedDeploymentConfig,
  sources: DualChainSources,
  pinnedSafeNumber: bigint,
  decodedRows: readonly DecodedRow[],
): Promise<{ readonly usedFailover: boolean }> {
  let usedFailover = false;

  // 1. Project proof_authorities from DB + decodedRows.
  const dbAuthRes = await pool.query<{
    proof_type: "web2" | "hns";
    verifier: Address;
    generation: string;
    invalidated_at: string;
  }>(
    `SELECT proof_type, verifier, generation::text AS generation, invalidated_at::text AS invalidated_at
       FROM proof_authorities
      WHERE deployment_id = $1`,
    [config.deploymentId],
  );
  const projAuth = new Map<"web2" | "hns", { verifier: string; generation: bigint; invalidatedAtSec: number }>();
  for (const r of dbAuthRes.rows) {
    projAuth.set(r.proof_type, {
      verifier: r.verifier.toLowerCase(),
      generation: BigInt(r.generation),
      invalidatedAtSec: Number(r.invalidated_at),
    });
  }

  // 2. Project communities from DB + decodedRows including configUri, proof observation/expiry times,
  //    proof-bound origin/controller revisions, and effective verification flags (PR2-R2 #2).
  interface ProjectedComm {
    communityKey: Hex;
    installationId: Hex;
    configRevision: bigint;
    controller: string;
    publisher: string;
    configSha256: string | null;
    configUri: string;
    listingRevision: bigint;
    listed: boolean;
    originSha256: string | null;
    originRevision: bigint;
    controllerRevision: bigint;
    web2Verified: boolean;
    web2Revision: bigint;
    web2AcceptedGen: bigint;
    web2ObservedAtSec: number;
    web2ValidUntilSec: number;
    web2OriginRevision: bigint;
    web2ControllerRevision: bigint;
    hnsVerified: boolean;
    hnsRevision: bigint;
    hnsAcceptedGen: bigint;
    hnsObservedAtSec: number;
    hnsValidUntilSec: number;
    hnsControllerRevision: bigint;
    hnsRegistry: string | null;
  }
  const dbCommRes = await pool.query<{
    community_id: Hex;
    community_key: Hex;
    installation_id: Hex;
    config_revision: string;
    controller: string;
    publisher: string;
    config_sha256: string | null;
    config_uri: string | null;
    listing_revision: string;
    listed_at_block: boolean;
    origin_sha256: string | null;
    origin_revision: string;
    controller_revision: string;
    web2_verified_at_block: boolean;
    web2_revision: string;
    web2_accepted_gen: string;
    web2_observed_at: string | null;
    web2_valid_until: string | null;
    web2_bound_origin_rev: string;
    web2_bound_controller_rev: string;
    hns_verified_at_block: boolean;
    hns_revision: string;
    hns_accepted_gen: string;
    hns_observed_at: string | null;
    hns_valid_until: string | null;
    hns_bound_controller_rev: string;
    hns_registry: string | null;
  }>(
    `SELECT community_id, community_key, installation_id,
            config_revision::text AS config_revision, controller, publisher, config_sha256, config_uri,
            listing_revision::text AS listing_revision, listed_at_block,
            origin_sha256, origin_revision::text AS origin_revision,
            controller_revision::text AS controller_revision,
            web2_verified_at_block, web2_revision::text AS web2_revision,
            web2_accepted_gen::text AS web2_accepted_gen,
            web2_observed_at::text AS web2_observed_at, web2_valid_until::text AS web2_valid_until,
            web2_bound_origin_rev::text AS web2_bound_origin_rev,
            web2_bound_controller_rev::text AS web2_bound_controller_rev,
            hns_verified_at_block, hns_revision::text AS hns_revision,
            hns_accepted_gen::text AS hns_accepted_gen,
            hns_observed_at::text AS hns_observed_at, hns_valid_until::text AS hns_valid_until,
            hns_bound_controller_rev::text AS hns_bound_controller_rev,
            hns_registry
       FROM communities
      WHERE deployment_id = $1`,
    [config.deploymentId],
  );
  const projComms = new Map<Hex, ProjectedComm>();
  for (const c of dbCommRes.rows) {
    projComms.set(c.community_id, {
      communityKey: c.community_key,
      installationId: c.installation_id,
      configRevision: BigInt(c.config_revision),
      controller: c.controller.toLowerCase(),
      publisher: c.publisher.toLowerCase(),
      configSha256: c.config_sha256?.toLowerCase() ?? null,
      configUri: c.config_uri ?? "",
      listingRevision: BigInt(c.listing_revision),
      listed: c.listed_at_block,
      originSha256: c.origin_sha256?.toLowerCase() ?? null,
      originRevision: BigInt(c.origin_revision),
      controllerRevision: BigInt(c.controller_revision),
      web2Verified: c.web2_verified_at_block,
      web2Revision: BigInt(c.web2_revision),
      web2AcceptedGen: BigInt(c.web2_accepted_gen),
      web2ObservedAtSec: c.web2_observed_at !== null ? Number(c.web2_observed_at) : 0,
      web2ValidUntilSec: c.web2_valid_until !== null ? Number(c.web2_valid_until) : 0,
      web2OriginRevision: BigInt(c.web2_bound_origin_rev),
      web2ControllerRevision: BigInt(c.web2_bound_controller_rev),
      hnsVerified: c.hns_verified_at_block,
      hnsRevision: BigInt(c.hns_revision),
      hnsAcceptedGen: BigInt(c.hns_accepted_gen),
      hnsObservedAtSec: c.hns_observed_at !== null ? Number(c.hns_observed_at) : 0,
      hnsValidUntilSec: c.hns_valid_until !== null ? Number(c.hns_valid_until) : 0,
      hnsControllerRevision: BigInt(c.hns_bound_controller_rev),
      hnsRegistry: c.hns_registry?.toLowerCase() ?? null,
    });
  }

  // 3. Project posts from DB + decodedRows.
  interface ProjectedPost {
    communityId: Hex;
    postId: Hex;
    authorId: Hex;
    kind: "song" | "video";
    revision: bigint;
    configurationRevision: bigint;
    manifestSha256: Hex;
    manifestUri: string;
  }
  const dbPostRes = await pool.query<{
    community_id: Hex;
    post_id: Hex;
    author_id: Hex;
    kind: "song" | "video";
    chain_latest_rev: string;
    config_revision: string;
    manifest_sha256: Hex;
    manifest_uri: string;
  }>(
    `SELECT p.community_id, p.post_id, p.author_id, p.kind,
            p.chain_latest_rev::text AS chain_latest_rev,
            pr.config_revision::text AS config_revision,
            pr.manifest_sha256,
            pr.manifest_uri
       FROM posts p
       JOIN post_revisions pr
         ON pr.deployment_id = p.deployment_id
        AND pr.community_id = p.community_id
        AND pr.post_id = p.post_id
        AND pr.revision = p.chain_latest_rev
      WHERE p.deployment_id = $1`,
    [config.deploymentId],
  );
  const projPosts = new Map<string, ProjectedPost>();
  for (const p of dbPostRes.rows) {
    projPosts.set(`${p.community_id}:${p.post_id}`, {
      communityId: p.community_id,
      postId: p.post_id,
      authorId: p.author_id,
      kind: p.kind,
      revision: BigInt(p.chain_latest_rev),
      configurationRevision: BigInt(p.config_revision),
      manifestSha256: p.manifest_sha256,
      manifestUri: p.manifest_uri,
    });
  }

  // Apply decodedRows in memory in strict canonical order to compute expected post-reduction state.
  for (const row of decodedRows) {
    if (row.postEvent !== null) {
      const pe = row.postEvent;
      const key = `${pe.communityId}:${pe.postId}`;
      const existing = projPosts.get(key);
      if (existing === undefined) {
        insist(pe.revision === 1n, "post_revision_gap", `First post revision must be 1, got ${pe.revision}`, 409);
      } else {
        insist(
          pe.revision === existing.revision + 1n,
          "post_revision_gap",
          `Skipped post revision: expected ${existing.revision + 1n}, got ${pe.revision}`,
          409,
        );
      }
      projPosts.set(key, {
        communityId: pe.communityId,
        postId: pe.postId,
        authorId: pe.authorId,
        kind: pe.kind,
        revision: pe.revision,
        configurationRevision: pe.configurationRevision,
        manifestSha256: pe.manifestSha256,
        manifestUri: pe.manifestUri,
      });
      continue;
    }
    const ev = row.dirEvent;
    if (ev === null) continue;
    if (ev.eventName === "Web2ProofsInvalidated") {
      projAuth.set("web2", {
        verifier: ev.newVerifier.toLowerCase(),
        generation: ev.generation,
        invalidatedAtSec: ev.invalidatedAtSec,
      });
    } else if (ev.eventName === "HnsProofsInvalidated") {
      projAuth.set("hns", {
        verifier: ev.newVerifier.toLowerCase(),
        generation: ev.generation,
        invalidatedAtSec: ev.invalidatedAtSec,
      });
    } else if (ev.eventName === "VerificationRolesChanged") {
      const w = projAuth.get("web2");
      if (w) w.verifier = ev.web2Verifier.toLowerCase();
      const h = projAuth.get("hns");
      if (h) h.verifier = ev.namespaceVerifier.toLowerCase();
    } else if (ev.eventName === "CommunityBound") {
      projComms.set(ev.communityId, {
        communityKey: ev.communityKey,
        installationId: ev.installationId,
        configRevision: 0n,
        controller: "0x0000000000000000000000000000000000000000",
        publisher: "0x0000000000000000000000000000000000000000",
        configSha256: null,
        configUri: "",
        listingRevision: 0n,
        listed: false,
        originSha256: null,
        originRevision: 0n,
        controllerRevision: 0n,
        web2Verified: false,
        web2Revision: 0n,
        web2AcceptedGen: 0n,
        web2ObservedAtSec: 0,
        web2ValidUntilSec: 0,
        web2OriginRevision: 0n,
        web2ControllerRevision: 0n,
        hnsVerified: false,
        hnsRevision: 0n,
        hnsAcceptedGen: 0n,
        hnsObservedAtSec: 0,
        hnsValidUntilSec: 0,
        hnsControllerRevision: 0n,
        hnsRegistry: null,
      });
    } else if (ev.eventName === "OriginConfigured") {
      const c = projComms.get(ev.communityId);
      if (c) {
        if (ev.originRevision > c.originRevision || ev.controllerRevision > c.controllerRevision) {
          c.web2Verified = false;
        }
        if (ev.controllerRevision > c.controllerRevision) {
          c.hnsVerified = false;
          c.listed = false;
        }
        c.originSha256 = ev.originSha256;
        c.originRevision = ev.originRevision;
        c.controllerRevision = ev.controllerRevision;
      }
    } else if (ev.eventName === "ConfigurationPublished") {
      const c = projComms.get(ev.communityId);
      if (c) {
        c.configRevision = ev.revision;
        c.controller = ev.controller.toLowerCase();
        c.publisher = ev.publisher.toLowerCase();
        c.configSha256 = ev.sha256Digest.toLowerCase();
        c.configUri = ev.uri;
      }
    } else if (ev.eventName === "ListingChanged") {
      const c = projComms.get(ev.communityId);
      if (c) {
        c.listed = ev.listed;
        c.listingRevision = ev.revision;
      }
    } else if (ev.eventName === "Web2Verified") {
      const c = projComms.get(ev.communityId);
      if (c) {
        c.web2Revision = ev.verificationRevision;
        c.web2ObservedAtSec = ev.observedAtSec;
        c.web2ValidUntilSec = ev.validUntilSec;
        c.web2OriginRevision = ev.originRevision;
        c.web2ControllerRevision = ev.controllerRevision;
        c.web2Verified =
          ev.originRevision === c.originRevision && ev.controllerRevision === c.controllerRevision;
      }
    } else if (ev.eventName === "Web2ProofGenerationAccepted") {
      const c = projComms.get(ev.communityId);
      if (c) c.web2AcceptedGen = ev.generation;
    } else if (ev.eventName === "Web2Revoked") {
      const c = projComms.get(ev.communityId);
      if (c) {
        c.web2Revision = ev.verificationRevision;
        c.web2ValidUntilSec = 0;
        c.web2Verified = false;
      }
    } else if (ev.eventName === "HnsAttached") {
      const c = projComms.get(ev.communityId);
      if (c) {
        c.hnsRevision = ev.attachmentRevision;
        c.hnsObservedAtSec = ev.observedAtSec;
        c.hnsValidUntilSec = ev.validUntilSec;
        c.hnsControllerRevision = ev.controllerRevision;
        c.hnsRegistry = ev.registry.toLowerCase();
        c.hnsVerified = ev.controllerRevision === c.controllerRevision;
      }
    } else if (ev.eventName === "HnsProofGenerationAccepted") {
      const c = projComms.get(ev.communityId);
      if (c) c.hnsAcceptedGen = ev.generation;
    } else if (ev.eventName === "HnsRevoked") {
      const c = projComms.get(ev.communityId);
      if (c) {
        c.hnsRevision = ev.attachmentRevision;
        c.hnsValidUntilSec = 0;
        c.hnsVerified = false;
      }
    }
  }

  // 4. Cross-check live proof authorities at pinnedSafeNumber (BOTH authorities mandatory once deployed — PR2-R2 #2).
  if (pinnedSafeNumber >= config.directory.deploymentBlock) {
    for (const pt of ["web2", "hns"] as const) {
      const expected = projAuth.get(pt);
      insist(
        expected !== undefined,
        "onchain_state_reconciliation_mismatch",
        `Projected ${pt} proof authority missing after directory start block`,
        503,
      );
      const liveAuthRes = await readDualChecked(
        sources,
        (s) => s.getProofAuthority(config.directory.address, pt, pinnedSafeNumber),
        sameAuthority,
        "dual_source_authority_mismatch",
        true,
      );
      if (liveAuthRes.usedFailover) usedFailover = true;
      const live = liveAuthRes.value;
      insist(
        live.verifier.toLowerCase() === expected.verifier &&
          live.generation === expected.generation &&
          live.invalidatedAtSec === expected.invalidatedAtSec,
        "onchain_state_reconciliation_mismatch",
        `Projected ${pt} proof authority disagrees with on-chain state at block ${pinnedSafeNumber}`,
        503,
      );
    }

    // 5. Cross-check EVERY persisted/touched community at pinnedSafeNumber with bounded concurrency.
    const commEntries = [...projComms.entries()];
    await runWithConcurrency(commEntries, RECONCILE_READ_CONCURRENCY, async ([commId, expected]) => {
      const liveRes = await readDualChecked(
        sources,
        (s) => s.getDirectoryCommunityState(config.directory.address, commId, pinnedSafeNumber),
        sameCommunityState,
        "dual_source_state_mismatch",
        true,
      );
      if (liveRes.usedFailover) usedFailover = true;
      const live = liveRes.value;
      const liveWeb2BoundValid =
        live !== null &&
        live.web2Revision > 0n &&
        live.web2ValidUntilSec > 0 &&
        live.web2OriginRevision === live.originRevision &&
        live.web2ControllerRevision === live.controllerRevision;
      const liveHnsBoundValid =
        live !== null &&
        live.hnsRevision > 0n &&
        live.hnsValidUntilSec > 0 &&
        live.hnsControllerRevision === live.controllerRevision;
      insist(
        live !== null &&
          live.communityKey === expected.communityKey &&
          live.installationId === expected.installationId &&
          live.configurationRevision === expected.configRevision &&
          live.controller === expected.controller &&
          live.publisher === expected.publisher &&
          live.configSha256 === expected.configSha256 &&
          live.configUri === expected.configUri &&
          live.listingRevision === expected.listingRevision &&
          live.listed === expected.listed &&
          live.originSha256 === expected.originSha256 &&
          live.originRevision === expected.originRevision &&
          live.controllerRevision === expected.controllerRevision &&
          live.web2Revision === expected.web2Revision &&
          live.web2AcceptedGen === expected.web2AcceptedGen &&
          live.web2ObservedAtSec === expected.web2ObservedAtSec &&
          live.web2ValidUntilSec === expected.web2ValidUntilSec &&
          live.web2OriginRevision === expected.web2OriginRevision &&
          live.web2ControllerRevision === expected.web2ControllerRevision &&
          expected.web2Verified === liveWeb2BoundValid &&
          live.hnsRevision === expected.hnsRevision &&
          live.hnsAcceptedGen === expected.hnsAcceptedGen &&
          live.hnsObservedAtSec === expected.hnsObservedAtSec &&
          live.hnsValidUntilSec === expected.hnsValidUntilSec &&
          live.hnsControllerRevision === expected.hnsControllerRevision &&
          live.hnsRegistry === expected.hnsRegistry &&
          expected.hnsVerified === liveHnsBoundValid,
        "onchain_state_reconciliation_mismatch",
        `Projected Directory state for community ${commId} disagrees with on-chain state at block ${pinnedSafeNumber}`,
        503,
      );
    });
  }

  // 6. Cross-check EVERY persisted/touched post at pinnedSafeNumber with bounded concurrency.
  if (pinnedSafeNumber >= config.posts.deploymentBlock) {
    const postEntries = [...projPosts.values()];
    await runWithConcurrency(postEntries, RECONCILE_READ_CONCURRENCY, async (expected) => {
      const liveRes = await readDualChecked(
        sources,
        (s) => s.getPostsRevisionState(config.posts.address, expected.communityId, expected.postId, pinnedSafeNumber),
        samePostState,
        "dual_source_state_mismatch",
        true,
      );
      if (liveRes.usedFailover) usedFailover = true;
      const live = liveRes.value;
      insist(
        live !== null &&
          live.authorId === expected.authorId &&
          live.kind === expected.kind &&
          live.revision === expected.revision &&
          live.configurationRevision === expected.configurationRevision &&
          live.manifestSha256 === expected.manifestSha256 &&
          live.manifestUri === expected.manifestUri,
        "onchain_state_reconciliation_mismatch",
        `Projected Posts state for (${expected.communityId}, ${expected.postId}) disagrees with on-chain state at block ${pinnedSafeNumber}`,
        503,
      );
    });
  }

  return { usedFailover };
}

export type SyncDeploymentOutcome =
  | { readonly status: "frozen"; readonly freezeReason: string }
  | { readonly status: "stale_worker" }
  | { readonly status: "before_start"; readonly safeBlock: bigint }
  | { readonly status: "waiting_for_confirmations"; readonly safeBlock: bigint; readonly latestBlock: bigint }
  | { readonly status: "stale_safe_head"; readonly safeBlock: bigint; readonly scannedBlock: bigint }
  | {
      readonly status: "backfilling";
      readonly scannedBlock: bigint;
      readonly scannedBlockHash: Hex;
      readonly safeAnchorBlock: bigint;
      readonly remainingBlocks: bigint;
      readonly usedArchiveFailover: boolean;
    }
  | {
      readonly status: "reorg_rolled_back";
      readonly ancestorBlockNumber: bigint;
      readonly ancestorBlockHash: Hex;
      readonly reconciliationVersion: bigint;
    }
  | {
      readonly status: "synced";
      readonly scannedBlock: bigint;
      readonly servedBlock: bigint;
      readonly servedBlockHash: Hex;
      readonly resolvedHolds: number;
      readonly usedArchiveFailover: boolean;
    };

// Keep the lease alive during long RPC walks. A missed heartbeat cannot
// authorize a write. Each transaction checks the locked lease independently.
function startScannerHeartbeat(pool: PgPool, deploymentId: string, lease: ScannerLease): () => void {
  let pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (pending) return;
    pending = renewScannerLease(pool, deploymentId, lease)
      .catch((error: unknown) => {
        if (error instanceof AggregateError && error.code === "reconciliation_version_mismatch") clearInterval(timer);
      })
      .finally(() => { pending = undefined; });
  }, Math.max(1, Math.floor(lease.ttlMs / 3)));
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Runs one complete dual-source ingestion + reduction cycle for one admitted deployment.
 * Serialized per deployment via a unique-owner worker_leases entry, AND every DB mutation
 * (including error freezes) is conditioned on reconciliation_version, projection_version,
 * scanned_block, and served_block so concurrent or paused cycles return stale_worker cleanly
 * without freezing or clobbering a winning cycle or newer recovery (PR2-R2 #6, PR2-R3 #4, Neon-R3 #2).
 */
export async function syncDeploymentCycle(
  pool: PgPool,
  config: AdmittedDeploymentConfig,
  sources: DualChainSources,
  options?: {
    readonly scanOptions?: AdaptiveScanOptions;
    readonly maxBlocksPerCycle?: bigint;
    readonly maxAnchorWalkBlocks?: number;
    readonly directoryCompactAbiJson?: string;
    readonly ancestorWalkPageSize?: number;
    readonly clock?: () => number;
    readonly leaseTtlMs?: number;
    readonly onAfterScanCommit?: () => void | Promise<void>;
  },
): Promise<SyncDeploymentOutcome> {
  const clock = options?.clock ?? (() => Date.now());
  const leaseKey = `scanner:${config.deploymentId}`;
  const ownerId = `scanner:${randomUUID()}`;
  const leaseTtlMs = options?.leaseTtlMs ?? DEFAULT_SCANNER_LEASE_TTL_MS;
  const acquired = await tryAcquireWorkerLease(pool, {
    leaseKey,
    ownerId,
    nowMs: clock(),
    ttlMs: leaseTtlMs,
  });
  if (!acquired) {
    return { status: "stale_worker" };
  }
  const scannerLease = { ownerId, ttlMs: leaseTtlMs, clock };
  const stopHeartbeat = startScannerHeartbeat(pool, config.deploymentId, scannerLease);
  try {
    return await runDeploymentCycleInternal(
      pool,
      config,
      sources,
      { ...options, scannerLease },
      false,
    );
  } catch (error) {
    if (error instanceof AggregateError && error.code === "reconciliation_version_mismatch") {
      return { status: "stale_worker" };
    }
    throw error;
  } finally {
    stopHeartbeat();
    await releaseWorkerLease(pool, leaseKey, ownerId).catch(() => {});
  }
}

async function runDeploymentCycleInternal(
  pool: PgPool,
  config: AdmittedDeploymentConfig,
  sources: DualChainSources,
  options: {
    readonly scanOptions?: AdaptiveScanOptions;
    readonly maxBlocksPerCycle?: bigint;
    readonly maxAnchorWalkBlocks?: number;
    readonly directoryCompactAbiJson?: string;
    readonly ancestorWalkPageSize?: number;
    readonly expectedReconciliationVersion?: bigint;
    readonly onAfterScanCommit?: () => void | Promise<void>;
    readonly scannerLease: ScannerLease;
  },
  recoveryMode: boolean,
): Promise<SyncDeploymentOutcome> {
  const { scannerLease } = options;
  assertIndependentSources(sources);
  const directoryCompactAbiJson = options?.directoryCompactAbiJson ?? COMMUNITY_DIRECTORY_V3_COMPACT_ABI_JSON;
  const ancestorPageSize = options?.ancestorWalkPageSize ?? 128;
  const maxBlocksPerCycle = options?.maxBlocksPerCycle ?? DEFAULT_MAX_BLOCKS_PER_CYCLE;
  const maxAnchorWalk = options?.maxAnchorWalkBlocks ?? DEFAULT_MAX_ANCHOR_WALK_BLOCKS;

  const depRes = await pool.query<{
    reconciliation_version: string;
    projection_version: string;
    scanned_block: string | null;
    scanned_block_hash: string | null;
    served_block: string | null;
    served_block_hash: string | null;
    freeze_reason: string | null;
  }>(
    `SELECT reconciliation_version, projection_version, scanned_block, scanned_block_hash,
            served_block, served_block_hash, freeze_reason
       FROM deployments
      WHERE deployment_id = $1`,
    [config.deploymentId],
  );
  insist(depRes.rowCount === 1, "deployment_not_found", `Unknown deployment ${config.deploymentId}`, 404);
  const dep = depRes.rows[0]!;
  if (!recoveryMode && dep.freeze_reason !== null) {
    const reason = dep.freeze_reason;
    return {
      status: "frozen",
      freezeReason: reason.startsWith(SCANNER_RESUME_PREFIX) ? reason.slice(SCANNER_RESUME_PREFIX.length) : reason,
    };
  }
  if (recoveryMode && dep.freeze_reason === null) {
    return { status: "stale_worker" };
  }
  const expectedVersion = BigInt(dep.reconciliation_version);
  const initialProjectionVersion = BigInt(dep.projection_version);
  if (
    options?.expectedReconciliationVersion !== undefined &&
    options.expectedReconciliationVersion !== expectedVersion
  ) {
    return { status: "stale_worker" };
  }
  let currentScannedBlock = dep.scanned_block !== null ? BigInt(dep.scanned_block) : null;
  const initialServedBlock = dep.served_block !== null ? BigInt(dep.served_block) : null;
  const dirStart = config.directory.deploymentBlock;
  const postsStart = config.posts.deploymentBlock;
  const admittedStart = dirStart < postsStart ? dirStart : postsStart;

  // Fence EVERY freeze on reconciliation_version, projection_version, current scanned_block,
  // and served_block so a concurrent or paused cycle can NEVER freeze a winning cycle that
  // already committed or published ahead of it (PR2-R2 #6, PR2-R3 #4, Neon-R3 #2).
  const freezeAndReturn = async (
    reason: string,
    history: "resume" | "refetch" = "resume",
  ): Promise<SyncDeploymentOutcome> => {
    // Rejected incoming data says nothing about the previously committed
    // prefix. Only failed checks of stored rows require a same-hash refetch.
    if (recoveryMode && currentScannedBlock === initialServedBlock) {
      return { status: "frozen", freezeReason: reason };
    }
    const res = await freezeDeployment(pool, config.deploymentId, reason, {
      scannerLease,
      resumeScannedSuffix: history === "resume" && currentScannedBlock !== null && currentScannedBlock !== initialServedBlock,
      expectedReconciliationVersion: expectedVersion,
      expectedProjectionVersion: initialProjectionVersion,
      expectedScannedBlock: currentScannedBlock,
      expectedServedBlock: initialServedBlock,
    });
    if (!res.frozen) {
      return { status: "stale_worker" };
    }
    return { status: "frozen", freezeReason: reason };
  };

  const validationFailure = (error: unknown, fallback: string) => {
    const reason = error instanceof AggregateError ? error.code : fallback;
    const invalid = error instanceof AggregateError && !(error instanceof SourceReadError);
    return freezeAndReturn(reason, invalid ? "refetch" : "resume");
  };

  let usedArchiveFailover = false;

  // 1. Pin common safe head strictly below BOTH observed tips, checking chainId, genesis,
  //    and unbroken canonical linkage to each source's safe anchor (Findings 8 & 9, PR2-R2 #7).
  let pChainId: number;
  let genesisHash: Hex;
  let pSafe: RpcBlockHeader;
  let sSafe: RpcBlockHeader;
  let pLatest: RpcBlockHeader;
  let sLatest: RpcBlockHeader;
  try {
    const [pc, sc, pg, sg, ps, ss, pl, sl] = await Promise.all([
      sources.primary.getChainId(),
      sources.secondary.getChainId(),
      sources.primary.getBlockByNumber(0n),
      sources.secondary.getBlockByNumber(0n),
      sources.primary.getSafeBlock(),
      sources.secondary.getSafeBlock(),
      sources.primary.getLatestBlock(),
      sources.secondary.getLatestBlock(),
    ]);
    if (
      pc !== config.chainId ||
      sc !== config.chainId ||
      (pg !== null && pg.hash !== config.genesisHash) ||
      (sg !== null && sg.hash !== config.genesisHash)
    ) {
      return await freezeAndReturn("deployment_pin_mismatch");
    }
    if (pg === null || sg === null) return await freezeAndReturn("history_source_unavailable");
    pChainId = pc;
    genesisHash = pg.hash;
    pSafe = ps;
    sSafe = ss;
    pLatest = pl;
    sLatest = sl;
  } catch (error) {
    const reason = error instanceof AggregateError ? error.code : "history_source_unavailable";
    return await freezeAndReturn(reason);
  }

  const minLatest = pLatest.number < sLatest.number ? pLatest.number : sLatest.number;
  const minSafe = pSafe.number < sSafe.number ? pSafe.number : sSafe.number;
  if (minSafe < admittedStart) {
    return { status: "before_start", safeBlock: minSafe };
  }
  // SPEC.md:799 — safe block MUST be strictly below BOTH observed tips.
  if (minSafe >= minLatest || pSafe.number >= pLatest.number || sSafe.number >= sLatest.number) {
    return { status: "waiting_for_confirmations", safeBlock: minSafe, latestBlock: minLatest };
  }

  let pinnedSafeNum = minSafe;
  if (maxBlocksPerCycle >= 1n) {
    const startCursor = dep.scanned_block !== null ? BigInt(dep.scanned_block) + 1n : admittedStart;
    const capped = startCursor + maxBlocksPerCycle - 1n;
    if (capped < pinnedSafeNum && (dep.scanned_block === null || capped >= BigInt(dep.scanned_block))) {
      pinnedSafeNum = capped;
    }
  }

  // Distinguish deep historical backfill (more than maxAnchorWalk blocks behind live safe head,
  // e.g. cold-start of megaeth-6343-v1 millions of blocks behind safe head) from near-head
  // publication: deep backfill verifies dual-source linkage between pSafe/sSafe at minSafe and
  // commits strictly parent-linked batches into scanned_block WITHOUT advancing served_block
  // until the contiguous scanned chain reaches within maxAnchorWalk of both anchors.
  const maxSafe = pSafe.number > sSafe.number ? pSafe.number : sSafe.number;
  const isDeepBackfill = maxSafe - pinnedSafeNum > BigInt(maxAnchorWalk);

  let pinnedSafe: RpcBlockHeader;
  try {
    if (isDeepBackfill) {
      const minSafeHdrRes = await fetchHeaderChecked(sources, minSafe);
      if (minSafeHdrRes.usedFailover) usedArchiveFailover = true;
      const anchorLinkRes = await verifySafeAnchorLinkageDual(
        sources,
        pSafe,
        sSafe,
        minSafeHdrRes.header,
        maxAnchorWalk,
      );
      if (anchorLinkRes.usedFailover) usedArchiveFailover = true;
      const hdrRes = await fetchHeaderChecked(sources, pinnedSafeNum);
      if (hdrRes.usedFailover) usedArchiveFailover = true;
      pinnedSafe = hdrRes.header;
    } else {
      const hdrRes = await fetchHeaderChecked(sources, pinnedSafeNum);
      if (hdrRes.usedFailover) usedArchiveFailover = true;
      pinnedSafe = hdrRes.header;
      const linkRes = await verifySafeAnchorLinkageDual(sources, pSafe, sSafe, pinnedSafe, maxAnchorWalk);
      if (linkRes.usedFailover) usedArchiveFailover = true;
    }
  } catch (error) {
    const reason = error instanceof AggregateError ? error.code : "dual_source_header_mismatch";
    return await freezeAndReturn(reason);
  }

  // 2. Await full immutable deployment pin verification (ABI SHA-256, chainId, genesis,
  //    pre-start empty code, start code, safe code, Posts.directory(), and live minSafe code
  //    during deep backfill) BEFORE any writes (Finding 1, PR2-R3 #1).
  try {
    const pinRes = await verifyDeploymentPinsWithDualSources(
      config,
      sources,
      pinnedSafe,
      pChainId,
      genesisHash,
      directoryCompactAbiJson,
      isDeepBackfill ? minSafe : undefined,
    );
    if (pinRes.usedFailover) usedArchiveFailover = true;
  } catch (error) {
    const reason = error instanceof AggregateError ? error.code : "deployment_pin_mismatch";
    return await freezeAndReturn(reason);
  }

  // 3. Reorg check against persisted canonical block_headers BEFORE baseline/scan writes (Finding 6).
  if (dep.scanned_block !== null && dep.scanned_block_hash !== null) {
    const persistedScanned = BigInt(dep.scanned_block);
    const checkHeight = persistedScanned <= pinnedSafe.number ? persistedScanned : pinnedSafe.number;
    const persistedAtCheck = await pool.query<{ block_hash: string }>(
      `SELECT block_hash FROM block_headers
        WHERE deployment_id = $1 AND block_number = $2 AND canonical = TRUE`,
      [config.deploymentId, checkHeight.toString()],
    );
    let liveAtCheck: RpcBlockHeader;
    try {
      const checkRes = await fetchHeaderChecked(sources, checkHeight);
      if (checkRes.usedFailover) usedArchiveFailover = true;
      liveAtCheck = checkRes.header;
    } catch (error) {
      const reason = error instanceof AggregateError ? error.code : "dual_source_header_mismatch";
      return await freezeAndReturn(reason);
    }

    let conflict = liveAtCheck;
    let forkConfirmed =
      persistedAtCheck.rowCount !== 1 || persistedAtCheck.rows[0]!.block_hash !== liveAtCheck.hash;

    if (!forkConfirmed && persistedScanned > pinnedSafe.number) {
      // Safe tag is lower than our persisted scanned height, but hashes matched at pinnedSafe.number.
      // Only confirm a fork on a VERIFIED conflicting hash at persistedScanned; keep transient RPC
      // errors or source disagreement frozen with evidence intact (PR2-R2 #5, Neon #5).
      if (persistedScanned <= minLatest) {
        let liveScanned: RpcBlockHeader;
        try {
          const liveScanRes = await fetchHeaderChecked(sources, persistedScanned);
          if (liveScanRes.usedFailover) usedArchiveFailover = true;
          liveScanned = liveScanRes.header;
        } catch (error) {
          const reason = error instanceof AggregateError ? error.code : "history_source_unavailable";
          return await freezeAndReturn(reason);
        }
        if (liveScanned.hash !== dep.scanned_block_hash) {
          conflict = liveScanned;
          forkConfirmed = true;
        }
      }
      if (!forkConfirmed) {
        return { status: "stale_safe_head", safeBlock: pinnedSafe.number, scannedBlock: persistedScanned };
      }
    }

    if (forkConfirmed) {
      // Freeze and fence BEFORE doing any ancestor RPC walk (Finding 6).
      let fencedVersion: bigint;
      try {
        fencedVersion = (
          await beginFencedReorgFreeze(pool, {
            scannerLease,
            deploymentId: config.deploymentId,
            expectedReconciliationVersion: expectedVersion,
            expectedHeads: dep,
            freezeReason: "chain_reorg_pending",
          })
        ).fencedVersion;
      } catch (error) {
        if (error instanceof AggregateError && error.code === "reconciliation_version_mismatch") {
          return { status: "stale_worker" };
        }
        throw error;
      }

      // Walk persisted canonical block_headers in bounded descending NUMERIC pages (ORDER BY bh.block_number DESC).
      let ancestor: { readonly number: bigint; readonly hash: Hex } | null = null;
      let preStartAncestorHeader: ScannedBlockHeaderInput | undefined;
      let pageCursor = checkHeight + 1n;
      for (;;) {
        const persistedPage = await pool.query<{ block_number: string; block_hash: string }>(
          `SELECT bh.block_number::text AS block_number, bh.block_hash
             FROM block_headers bh
            WHERE bh.deployment_id = $1
              AND bh.canonical = TRUE
              AND bh.block_number < $2
            ORDER BY bh.block_number DESC
            LIMIT $3`,
          [config.deploymentId, pageCursor.toString(), ancestorPageSize],
        );
        if (persistedPage.rowCount === 0) break;
        for (const row of persistedPage.rows) {
          const hNum = BigInt(row.block_number);
          pageCursor = hNum;
          try {
            const live = (await fetchHeaderChecked(sources, hNum)).header;
            if (live.hash === row.block_hash) {
              ancestor = { number: hNum, hash: live.hash };
              break;
            }
          } catch (error) {
            return { status: "frozen", freezeReason: error instanceof AggregateError ? error.code : "history_source_unavailable" };
          }
        }
        if (ancestor !== null) break;
      }

      if (ancestor === null) {
        // Common ancestor precedes all stored canonical headers: fetch admittedStart - 1 and stage
        // it atomically inside rollbackDeploymentToAncestor Phase 2 under deployments FOR UPDATE (PR2-R2 #6, Neon #6).
        const preStartNum = admittedStart > 0n ? admittedStart - 1n : 0n;
        try {
          const preHdr = (await fetchHeaderChecked(sources, preStartNum)).header;
          preStartAncestorHeader = {
            blockNumber: preHdr.number,
            blockHash: preHdr.hash,
            parentHash: preHdr.parentHash,
            blockTimestampSec: preHdr.timestampSec,
          };
          ancestor = { number: preHdr.number, hash: preHdr.hash };
        } catch (error) {
          return { status: "frozen", freezeReason: error instanceof AggregateError ? error.code : "reorg_common_ancestor_missing" };
        }
      }

      try {
        const liveConflict = (await fetchHeaderChecked(sources, conflict.number)).header;
        const liveAncestor = (await fetchHeaderChecked(sources, ancestor.number)).header;
        insist(
          sameHeader(liveConflict, conflict) && liveAncestor.hash === ancestor.hash,
          "reorg_changed_during_walk",
          "Conflict or common ancestor changed during the reorg walk",
          409,
        );
        const rolled = await rollbackDeploymentToAncestor(pool, {
          scannerLease,
          deploymentId: config.deploymentId,
          ancestorBlockNumber: ancestor.number,
          ancestorBlockHash: ancestor.hash,
          freezeReason: "chain_reorg_detected",
          expectedFencedVersion: fencedVersion,
          ...(preStartAncestorHeader !== undefined ? { preStartAncestorHeader } : {}),
        });
        return {
          status: "reorg_rolled_back",
          ancestorBlockNumber: ancestor.number,
          ancestorBlockHash: ancestor.hash,
          reconciliationVersion: rolled.reconciliationVersion,
        };
      } catch (error) {
        if (error instanceof AggregateError && error.code === "reconciliation_version_mismatch") {
          return { status: "stale_worker" };
        }
        const reason = error instanceof AggregateError ? error.code : "rollback_failed";
        return { status: "frozen", freezeReason: reason };
      }
    }
  }

  // 4a. Verify existing proof_authority_baselines provenance BEFORE scanning so a replaced
  //     dirStart after a crash between baseline init and first scan is caught immediately (PR2-R2 #6).
  let cachedDirStartHash: Hex | null = null;
  if (pinnedSafe.number >= dirStart) {
    try {
      const existingBaseRes = await pool.query<{ proof_type: "web2" | "hns"; block_hash: string | null }>(
        `SELECT proof_type, block_hash FROM proof_authority_baselines WHERE deployment_id = $1`,
        [config.deploymentId],
      );
      const dirStartHdrRes = await fetchHeaderChecked(sources, dirStart);
      if (dirStartHdrRes.usedFailover) usedArchiveFailover = true;
      cachedDirStartHash = dirStartHdrRes.header.hash;

      for (const row of existingBaseRes.rows) {
        if (row.block_hash !== null && row.block_hash !== cachedDirStartHash) {
          return await freezeAndReturn("conflicting_proof_baseline", "refetch");
        }
      }
    } catch (error) {
      const reason = error instanceof AggregateError ? error.code : "history_source_unavailable";
      return await freezeAndReturn(reason);
    }
  }

  // 5. Dual-source scan from nextScanStart through pinnedSafe.number.
  const nextScanStart = dep.scanned_block !== null ? BigInt(dep.scanned_block) + 1n : admittedStart;

  if (nextScanStart <= pinnedSafe.number) {
    const headers: ScannedBlockHeaderInput[] = [];
    const headerByHeight = new Map<string, RpcBlockHeader>();
    for (let h = nextScanStart; h <= pinnedSafe.number; h++) {
      let fetched: { readonly header: RpcBlockHeader; readonly usedFailover: boolean };
      try {
        fetched = await fetchHeaderChecked(sources, h);
      } catch (error) {
        const reason = error instanceof AggregateError ? error.code : "history_source_unavailable";
        return await freezeAndReturn(reason);
      }
      if (fetched.usedFailover) usedArchiveFailover = true;
      const hdr = fetched.header;
      if (h === nextScanStart && dep.scanned_block_hash !== null) {
        if (hdr.parentHash !== dep.scanned_block_hash) {
          return await freezeAndReturn("scan_parent_mismatch");
        }
      } else if (headers.length > 0) {
        const prev = headers[headers.length - 1]!;
        if (hdr.parentHash !== prev.blockHash) {
          return await freezeAndReturn("scan_parent_mismatch");
        }
      }
      headers.push({
        blockNumber: hdr.number,
        blockHash: hdr.hash,
        parentHash: hdr.parentHash,
        blockTimestampSec: hdr.timestampSec,
      });
      headerByHeight.set(hdr.number.toString(), hdr);
    }

    const scanRanges: ScannedRangeInput[] = [];
    const allVerifiedLogs: ScannedRawLogInput[] = [];
    const verifiedLogKeySet = new Set<string>();
    const receiptCache = new Map<string, RpcTxReceipt>();
    const scannedWindowByContract = new Map<string, { readonly from: bigint; readonly to: bigint }>();

    const contractsToScan: { readonly address: Address; readonly from: bigint }[] = [];
    if (pinnedSafe.number >= dirStart) {
      const from = nextScanStart > dirStart ? nextScanStart : dirStart;
      if (from <= pinnedSafe.number) {
        contractsToScan.push({ address: config.directory.address, from });
        scannedWindowByContract.set(config.directory.address.toLowerCase(), { from, to: pinnedSafe.number });
      }
    }
    if (pinnedSafe.number >= postsStart) {
      const from = nextScanStart > postsStart ? nextScanStart : postsStart;
      if (from <= pinnedSafe.number) {
        contractsToScan.push({ address: config.posts.address, from });
        scannedWindowByContract.set(config.posts.address.toLowerCase(), { from, to: pinnedSafe.number });
      }
    }

    for (const target of contractsToScan) {
      let primaryRanges: readonly { readonly fromBlock: bigint; readonly toBlock: bigint; readonly logs: readonly RpcRawLog[] }[] | null = null;
      let primaryPruned = false;
      try {
        primaryRanges = await scanLogsAdaptive(
          target.from,
          pinnedSafe.number,
          (from, to) => sources.primary.getLogs({ address: target.address, fromBlock: from, toBlock: to }),
          { ...options?.scanOptions, expectedAddress: target.address },
        );
      } catch (error) {
        if (error instanceof AggregateError && error.code === "log_emitter_mismatch") {
          return await freezeAndReturn("log_emitter_mismatch");
        }
        if (classifyRpcError(error) === "pruned_4444") {
          primaryPruned = true;
          usedArchiveFailover = true;
        } else {
          return await freezeAndReturn("history_source_unavailable");
        }
      }

      let secondaryRanges: readonly { readonly fromBlock: bigint; readonly toBlock: bigint; readonly logs: readonly RpcRawLog[] }[] | null = null;
      let secondaryPruned = false;
      try {
        secondaryRanges = await scanLogsAdaptive(
          target.from,
          pinnedSafe.number,
          (from, to) => sources.secondary.getLogs({ address: target.address, fromBlock: from, toBlock: to }),
          { ...options?.scanOptions, expectedAddress: target.address },
        );
      } catch (error) {
        if (error instanceof AggregateError && error.code === "log_emitter_mismatch") {
          return await freezeAndReturn("log_emitter_mismatch");
        }
        if (classifyRpcError(error) === "pruned_4444" && !primaryPruned) {
          secondaryPruned = true;
          usedArchiveFailover = true;
        } else {
          return await freezeAndReturn("history_source_unavailable");
        }
      }

      const authoritativeRanges = primaryPruned ? secondaryRanges! : primaryRanges!;
      if (!primaryPruned && !secondaryPruned) {
        const primaryLogs = primaryRanges!.flatMap((r) => r.logs);
        const secondaryLogs = secondaryRanges!.flatMap((r) => r.logs);
        if (
          primaryLogs.length !== secondaryLogs.length ||
          canonicalLogsDigest(primaryLogs) !== canonicalLogsDigest(secondaryLogs)
        ) {
          return await freezeAndReturn("dual_source_log_mismatch");
        }
      }

      for (const r of authoritativeRanges) {
        const fromHdr = headerByHeight.get(r.fromBlock.toString());
        const toHdr = headerByHeight.get(r.toBlock.toString());
        if (fromHdr === undefined || toHdr === undefined) {
          return await freezeAndReturn("scan_range_header_missing");
        }

        const sortedRangeLogs = [...r.logs].sort(logSortCmp);
        for (const log of sortedRangeLogs) {
          const logHdr = headerByHeight.get(log.blockNumber.toString());
          if (logHdr === undefined || log.blockHash !== logHdr.hash) {
            return await freezeAndReturn("scan_log_header_mismatch");
          }
          let receipt = receiptCache.get(log.transactionHash);
          if (receipt === undefined) {
            try {
              const recRes = await readDualChecked(
                sources,
                (s) => s.getTransactionReceipt(log.transactionHash),
                (a, b) =>
                  a !== null &&
                  b !== null &&
                  a.transactionHash === b.transactionHash &&
                  a.blockHash === b.blockHash &&
                  a.blockNumber === b.blockNumber &&
                  a.status === b.status &&
                  a.logs.length === b.logs.length &&
                  canonicalLogsDigest(a.logs) === canonicalLogsDigest(b.logs),
                "dual_source_receipt_mismatch",
                true,
              );
              if (recRes.usedFailover) usedArchiveFailover = true;
              if (recRes.value === null) {
                return await freezeAndReturn("receipt_missing");
              }
              receipt = recRes.value;
              receiptCache.set(log.transactionHash, receipt);
            } catch (error) {
              const reason = error instanceof AggregateError ? error.code : "receipt_missing";
              return await freezeAndReturn(reason);
            }
          }
          try {
            verifyLogInReceipt(log, receipt, logHdr, target.address);
          } catch (error) {
            const reason = error instanceof AggregateError ? error.code : "receipt_log_mismatch";
            return await freezeAndReturn(reason);
          }
          if (log.topics.length < 1) {
            return await freezeAndReturn("invalid_log_topics");
          }
          const logKey = `${target.address.toLowerCase()}:${log.blockHash}:${log.transactionHash}:${log.logIndex}`;
          if (verifiedLogKeySet.has(logKey)) {
            return await freezeAndReturn("duplicate_scanned_log");
          }
          verifiedLogKeySet.add(logKey);
          allVerifiedLogs.push({
            contractAddress: target.address,
            blockNumber: log.blockNumber,
            blockHash: log.blockHash,
            parentHash: logHdr.parentHash,
            txHash: log.transactionHash,
            txIndex: log.transactionIndex,
            logIndex: log.logIndex,
            topic0: log.topics[0]!,
            topics: log.topics,
            dataHex: log.data,
          });
        }

        scanRanges.push({
          contractAddress: target.address,
          fromBlock: r.fromBlock,
          toBlock: r.toBlock,
          fromBlockHash: fromHdr.hash,
          toBlockHash: toHdr.hash,
          logCount: sortedRangeLogs.length,
        });
      }
    }

    // Sibling-log completeness check (Finding 4): EVERY non-removed log emitted by any
    // in-scope tracked contract in ANY fetched receipt MUST be present in allVerifiedLogs!
    for (const receipt of receiptCache.values()) {
      for (const rl of receipt.logs) {
        if (rl.removed === true) continue;
        const addrLow = rl.address.toLowerCase();
        const win = scannedWindowByContract.get(addrLow);
        if (win === undefined) continue;
        if (rl.blockNumber < win.from || rl.blockNumber > win.to) continue;
        const key = `${addrLow}:${rl.blockHash}:${rl.transactionHash}:${rl.logIndex}`;
        if (!verifiedLogKeySet.has(key)) {
          return await freezeAndReturn("receipt_sibling_log_missing");
        }
      }
    }

    // Decode EVERY tracked Directory and Posts log BEFORE committing the scan batch so a malformed
    // known event (such as ListingChanged) freezes cleanly BEFORE advancing scanned_block (PR2-R3 #4),
    // while building atomic pending worker jobs staged alongside block_headers, raw_logs, scan_ranges.
    const zeroBytes32 = "0x0000000000000000000000000000000000000000000000000000000000000000" as Hex;
    const pendingJobs: PendingWorkerJobInput[] = [
      {
        jobKind: "reconcile_block",
        communityId: zeroBytes32,
        targetId: pinnedSafe.number.toString(),
        targetRev: 0n,
        blockNumber: pinnedSafe.number,
        blockHash: pinnedSafe.hash,
        txHash: zeroBytes32,
        logIndex: 0,
      },
    ];
    try {
      for (const log of allVerifiedLogs) {
        if (log.contractAddress === config.directory.address) {
          const decoded = decodeDirectoryRawLog({ topics: log.topics, data: log.dataHex });
          if (
            log.topic0 === DIRECTORY_EVENT_TOPICS.ConfigurationPublished &&
            decoded?.eventName === "ConfigurationPublished"
          ) {
            pendingJobs.push({
              jobKind: "config_hydrate",
              communityId: decoded.communityId,
              targetId: decoded.communityId,
              targetRev: decoded.revision,
              blockNumber: log.blockNumber,
              blockHash: log.blockHash,
              txHash: log.txHash,
              logIndex: log.logIndex,
            });
          }
        } else if (log.contractAddress === config.posts.address) {
          const decoded = decodePostsRawLog({ topics: log.topics, data: log.dataHex });
          if (log.topic0 === POSTS_EVENT_TOPICS.PostRevisionPublished && decoded !== null) {
            pendingJobs.push({
              jobKind: "post_hydrate",
              communityId: decoded.communityId,
              targetId: decoded.postId,
              targetRev: decoded.revision,
              blockNumber: log.blockNumber,
              blockHash: log.blockHash,
              txHash: log.txHash,
              logIndex: log.logIndex,
            });
          }
        }
      }
    } catch (error) {
      const reason = error instanceof AggregateError ? error.code : "invalid_log_encoding";
      return await freezeAndReturn(reason);
    }

    // Recheck pinned safe head on BOTH sources right before committing scan batch.
    try {
      const recheck = await fetchHeaderChecked(sources, pinnedSafe.number);
      if (!sameHeader(recheck.header, pinnedSafe)) {
        return await freezeAndReturn("safe_head_changed_during_scan");
      }
    } catch (error) {
      return await freezeAndReturn(error instanceof AggregateError && error.code === "history_source_unavailable"
        ? error.code : "safe_head_changed_during_scan");
    }

    try {
      await commitScannedBlockBatch(pool, {
        scannerLease,
        deploymentId: config.deploymentId,
        expectedReconciliationVersion: expectedVersion,
        recoveryPhase: isDeepBackfill ? "recovery_backfilling" : "recovery_validating",
        headers,
        rawLogs: allVerifiedLogs,
        scanRanges,
        pendingJobs,
        allowWhileFrozen: recoveryMode,
      });
    } catch (error) {
      if (error instanceof AggregateError && error.code === "reconciliation_version_mismatch") {
        return { status: "stale_worker" };
      }
      // The transaction rolled back. A failed range check may concern the
      // incoming batch or an older range. Check the old prefix separately.
      if (error instanceof AggregateError && currentScannedBlock !== null && dep.scanned_block_hash !== null) {
        const coverage = await verifyPersistedCoverageIntegrity(pool, {
          deploymentId: config.deploymentId,
          targetBlockNumber: currentScannedBlock,
          targetBlockHash: dep.scanned_block_hash as Hex,
        });
        if (!coverage.ok) return await freezeAndReturn(coverage.code, "refetch");
      }
      return await freezeAndReturn(error instanceof AggregateError ? error.code : "scan_batch_commit_failed");
    }
    // Advance tracked scanned_block immediately after Step 5 commits so any subsequent freeze
    // checks the post-scan cursor AND initial projection_version/served_block (PR2-R3 #4, Neon-R3 #2).
    currentScannedBlock = pinnedSafe.number;
    if (options?.onAfterScanCommit) {
      await options.onAfterScanCommit();
    }
  }

  // 4b. Initialize missing proof_authority_baselines + live proof_authorities at dirStart AFTER
  //     dirStart raw_logs are durably committed, deriving exact pre-event constructor state when
  //     same-block Web2ProofsInvalidated/HnsProofsInvalidated occur in dirStart (PR2-R3 #6, #14).
  if (pinnedSafe.number >= dirStart) {
    try {
      const existingBaseRes = await pool.query<{ proof_type: "web2" | "hns"; block_hash: string | null }>(
        `SELECT proof_type, block_hash FROM proof_authority_baselines WHERE deployment_id = $1`,
        [config.deploymentId],
      );
      const existingLiveRes = await pool.query<{ proof_type: "web2" | "hns" }>(
        `SELECT proof_type FROM proof_authorities WHERE deployment_id = $1`,
        [config.deploymentId],
      );
      const baseMap = new Map(existingBaseRes.rows.map((r) => [r.proof_type, r.block_hash]));
      const liveSet = new Set(existingLiveRes.rows.map((r) => r.proof_type));
      const needsAnyBaseline =
        !baseMap.has("web2") || !baseMap.has("hns") || !liveSet.has("web2") || !liveSet.has("hns");

      if (needsAnyBaseline) {
        const dirStartHash = cachedDirStartHash ?? (await fetchHeaderChecked(sources, dirStart)).header.hash;
        const startLogsRes = await pool.query<{ topics_json: Hex[]; data_hex: Hex }>(
          `SELECT topics_json, data_hex FROM raw_logs
            WHERE deployment_id = $1
              AND contract_address = $2
              AND block_number = $3
              AND canonical = TRUE
            ORDER BY tx_index ASC, log_index ASC`,
          [config.deploymentId, config.directory.address, dirStart.toString()],
        );
        const startEvents: DecodedDirectoryEvent[] = [];
        for (const r of startLogsRes.rows) {
          const decoded = decodeDirectoryRawLog({ topics: r.topics_json, data: r.data_hex });
          if (decoded !== null) startEvents.push(decoded);
        }

        for (const pt of ["web2", "hns"] as const) {
          if (!baseMap.has(pt) || !liveSet.has(pt)) {
            const authRes = await readDualChecked(
              sources,
              (s) => s.getProofAuthority(config.directory.address, pt, dirStart),
              sameAuthority,
              "dual_source_authority_mismatch",
              true,
            );
            if (authRes.usedFailover) usedArchiveFailover = true;
            const endState = authRes.value;

            const invEventName = pt === "web2" ? "Web2ProofsInvalidated" : "HnsProofsInvalidated";
            const startInvs = startEvents.filter(
              (ev): ev is Extract<DecodedDirectoryEvent, { readonly eventName: "Web2ProofsInvalidated" | "HnsProofsInvalidated" }> =>
                ev.eventName === invEventName,
            );

            let initVerifier: Address;
            let initGeneration: bigint;
            let initInvalidatedAtSec: number;
            if (startInvs.length === 0) {
              insist(
                endState.generation === 1n && endState.invalidatedAtSec === 0,
                "conflicting_proof_baseline",
                `End-of-start-block ${pt} authority has generation=${endState.generation} without same-block invalidation logs`,
                409,
              );
              initVerifier = endState.verifier;
              initGeneration = 1n;
              initInvalidatedAtSec = 0;
            } else {
              // CommunityDirectoryV3.sol constructor always initializes generation = 1, invalidatedAt = 0;
              // first invalidation carries the exact pre-invalidation verifier. Verify simulated replay
              // across dirStart reproduces the live end-of-dirStart on-chain authority verbatim!
              initVerifier = startInvs[0]!.previousVerifier;
              initGeneration = 1n;
              initInvalidatedAtSec = 0;
              let simVerifier = initVerifier.toLowerCase();
              let simGen = initGeneration;
              let simInvAt = initInvalidatedAtSec;
              for (const ev of startEvents) {
                if (ev.eventName === invEventName) {
                  insist(ev.generation === simGen + 1n, "conflicting_proof_baseline", `Non-contiguous same-block ${pt} generation`, 409);
                  simVerifier = ev.newVerifier.toLowerCase();
                  simGen = ev.generation;
                  simInvAt = ev.invalidatedAtSec;
                } else if (ev.eventName === "VerificationRolesChanged") {
                  simVerifier = (pt === "web2" ? ev.web2Verifier : ev.namespaceVerifier).toLowerCase();
                }
              }
              insist(
                simVerifier === endState.verifier.toLowerCase() &&
                  simGen === endState.generation &&
                  simInvAt === endState.invalidatedAtSec,
                "conflicting_proof_baseline",
                `Simulated ${pt} replay at dirStart disagrees with on-chain authority state`,
                409,
              );
            }

            await initializeProofAuthorityBaseline(pool, {
              scannerLease,
              deploymentId: config.deploymentId,
              proofType: pt,
              verifier: initVerifier,
              generation: initGeneration,
              invalidatedAtSec: initInvalidatedAtSec,
              blockNumber: dirStart,
              blockHash: dirStartHash,
              expectedReconciliationVersion: expectedVersion,
              allowWhileFrozen: recoveryMode,
            });
          }
        }
      }
    } catch (error) {
      if (error instanceof AggregateError && error.code === "reconciliation_version_mismatch") {
        return { status: "stale_worker" };
      }
      return await validationFailure(error, "proof_baseline_initialization_failed");
    }
  }

  await renewScannerLease(pool, config.deploymentId, scannerLease);

  // Deep backfill stops cleanly after committing verified parent-linked history into scanned_block,
  // keeping unproved history out of served_block until the chain connects within maxAnchorWalk of
  // BOTH live safe anchors (PR2-R3 #1, Neon-R3 #1).
  if (isDeepBackfill) {
    return {
      status: "backfilling",
      scannedBlock: pinnedSafe.number,
      scannedBlockHash: pinnedSafe.hash,
      safeAnchorBlock: minSafe,
      remainingBlocks: minSafe - pinnedSafe.number,
      usedArchiveFailover,
    };
  }

  // 6. Load all unreduced canonical logs <= pinnedSafe.number in strict canonical order,
  //    verify persisted coverage, reconcile against live on-chain contract state, check HNS
  //    registry validity, and publish atomically with hold resolutions.
  const unreducedLogsRes = await pool.query<{
    contract_address: Address;
    block_hash: Hex;
    block_number: string;
    block_timestamp: string;
    tx_hash: Hex;
    tx_index: number;
    log_index: number;
    topic0: Hex;
    topics_json: Hex[];
    data_hex: Hex;
  }>(
    `SELECT rl.contract_address,
            rl.block_hash,
            rl.block_number::text AS block_number,
            bh.block_timestamp::text AS block_timestamp,
            rl.tx_hash,
            rl.tx_index,
            rl.log_index,
            rl.topic0,
            rl.topics_json,
            rl.data_hex
       FROM raw_logs rl
       JOIN block_headers bh
         ON bh.deployment_id = rl.deployment_id
        AND bh.block_hash = rl.block_hash
        AND bh.block_number = rl.block_number
        AND bh.canonical = TRUE
      WHERE rl.deployment_id = $1
        AND rl.canonical = TRUE
        AND rl.block_number <= $2
        AND ($3::numeric IS NULL OR rl.block_number > $3::numeric)
        AND NOT EXISTS (
          SELECT 1 FROM projection_applied_events pae
           WHERE pae.deployment_id = rl.deployment_id
             AND pae.contract_address = rl.contract_address
             AND pae.block_hash = rl.block_hash
             AND pae.tx_hash = rl.tx_hash
             AND pae.log_index = rl.log_index
        )
      ORDER BY rl.block_number ASC, rl.tx_index ASC, rl.log_index ASC`,
    [config.deploymentId, pinnedSafe.number.toString(), dep.served_block],
  );

  const decodedRows: DecodedRow[] = [];
  const admittedRegistriesMap = new Map<string, Hex>();
  const existingRegistries = await pool.query<{ registry_address: string; runtime_code_hash: Hex }>(
    `SELECT registry_address, runtime_code_hash FROM admitted_hns_registries WHERE deployment_id = $1`,
    [config.deploymentId],
  );
  for (const row of existingRegistries.rows) {
    admittedRegistriesMap.set(row.registry_address.toLowerCase(), row.runtime_code_hash.toLowerCase() as Hex);
  }

  try {
    for (const row of unreducedLogsRes.rows) {
      const rawInput = { topics: row.topics_json, data: row.data_hex };
      let dirEvent: DecodedDirectoryEvent | null = null;
      let postEvent: DecodedPostRevisionPublishedEvent | null = null;
      if (row.contract_address === config.directory.address) {
        dirEvent = decodeDirectoryRawLog(rawInput);
        if (dirEvent?.eventName === "RegistryAdmitted") {
          admittedRegistriesMap.set(dirEvent.registry.toLowerCase(), dirEvent.runtimeCodeHash);
        }
      } else if (row.contract_address === config.posts.address) {
        postEvent = decodePostsRawLog(rawInput);
      }
      decodedRows.push({
        contractAddress: row.contract_address,
        blockHash: row.block_hash,
        blockNumber: BigInt(row.block_number),
        blockTimestampSec: Number(row.block_timestamp),
        txHash: row.tx_hash,
        txIndex: row.tx_index,
        logIndex: row.log_index,
        dirEvent,
        postEvent,
      });
    }
  } catch (error) {
    const reason = error instanceof AggregateError ? error.code : "invalid_log_encoding";
    return await freezeAndReturn(reason, "refetch");
  }

  // Verify HNS registry code hashes at pinnedSafe across primary & secondary (SPEC.md:817, Finding 9).
  const registryValidity = new Map<string, boolean>();
  try {
    for (const [registryAddr, expectedCodeHash] of admittedRegistriesMap.entries()) {
      const codeRes = await readDualChecked(
        sources,
        (s) => s.getCode(registryAddr as Address, pinnedSafe.number),
        (a, b) => a === b,
        "dual_source_code_mismatch",
        true,
      );
      if (codeRes.usedFailover) usedArchiveFailover = true;
      registryValidity.set(
        registryAddr,
        codeRes.value !== "0x" && keccak256(codeRes.value).toLowerCase() === expectedCodeHash.toLowerCase(),
      );
    }
  } catch (error) {
    const reason = error instanceof AggregateError ? error.code : "dual_source_code_mismatch";
    return await freezeAndReturn(reason);
  }

  // Reconcile projected state against live pinned on-chain contract state (Finding 5, PR2-R2 #2).
  try {
    const recState = await reconcileProjectedStateAgainstOnChain(
      pool,
      config,
      sources,
      pinnedSafe.number,
      decodedRows,
    );
    if (recState.usedFailover) usedArchiveFailover = true;
  } catch (error) {
    return await validationFailure(error, "onchain_state_reconciliation_failed");
  }

  // Compute eligible hold resolutions for active holds at <= pinnedSafe.number.
  const activeHoldsRes = await pool.query<{
    hold_id: string;
    scope_kind: "deployment" | "proof_type" | "community" | "post";
    reason_code: string;
    observed_block_number: string;
    observed_block_hash: Hex;
    log_identity: string;
  }>(
    `SELECT hold_id, scope_kind, reason_code, observed_block_number::text AS observed_block_number,
            observed_block_hash, log_identity
       FROM adverse_holds
      WHERE deployment_id = $1 AND cleared_at IS NULL AND observed_block_number <= $2
      ORDER BY observed_block_number ASC, hold_id ASC`,
    [config.deploymentId, pinnedSafe.number.toString()],
  );
  const resolutions: HoldResolutionInput[] = [];
  for (const hold of activeHoldsRes.rows) {
    const canonHdr = await pool.query<{ block_hash: string }>(
      `SELECT block_hash FROM block_headers
        WHERE deployment_id = $1 AND block_number = $2 AND canonical = TRUE`,
      [config.deploymentId, hold.observed_block_number],
    );
    if (canonHdr.rowCount === 1 && canonHdr.rows[0]!.block_hash !== hold.observed_block_hash) {
      resolutions.push({ holdId: hold.hold_id, outcome: "orphaned" });
      continue;
    }
    const colonIdx = hold.log_identity.lastIndexOf(":");
    if (colonIdx <= 0) continue;
    const txHash = hold.log_identity.slice(0, colonIdx);
    const logIdxStr = hold.log_identity.slice(colonIdx + 1);
    if (!/^0x[0-9a-f]{64}$/.test(txHash) || !/^\d+$/.test(logIdxStr)) continue;
    const logIndex = Number(logIdxStr);
    const expectedContract =
      hold.scope_kind === "post" ? config.posts.address : config.directory.address;
    const canonLog = await pool.query(
      `SELECT 1 FROM raw_logs
        WHERE deployment_id = $1 AND contract_address = $2 AND block_hash = $3
          AND block_number = $4 AND tx_hash = $5 AND log_index = $6 AND canonical = TRUE`,
      [config.deploymentId, expectedContract, hold.observed_block_hash, hold.observed_block_number, txHash, logIndex],
    );
    if (canonLog.rowCount === 1) {
      resolutions.push({
        holdId: hold.hold_id,
        outcome: "applied",
        contractAddress: expectedContract,
        txHash: txHash as Hex,
        logIndex,
      });
    }
  }

  // Final pinned safe-head recheck across BOTH sources BEFORE BOTH idle unfreeze/return AND
  // non-idle publication so a same-height replacement during registry or state reads can never
  // reopen or return synced on a replaced hash (PR2-R3 #5).
  try {
    const finalRecheck = await fetchHeaderChecked(sources, pinnedSafe.number);
    if (!sameHeader(finalRecheck.header, pinnedSafe)) {
      return await freezeAndReturn("safe_head_changed_during_publish");
    }
  } catch (error) {
    return await freezeAndReturn(error instanceof AggregateError && error.code === "history_source_unavailable"
      ? error.code : "safe_head_changed_during_publish");
  }

  // Idle check: ALWAYS verify persisted coverage integrity even when already at pinnedSafe (Finding 9).
  let registryValidityChanged = false;
  if (registryValidity.size > 0) {
    const hnsComms = await pool.query<{ hns_registry: string; hns_registry_valid: boolean }>(
      `SELECT hns_registry, hns_registry_valid FROM communities
        WHERE deployment_id = $1 AND hns_registry IS NOT NULL`,
      [config.deploymentId],
    );
    for (const row of hnsComms.rows) {
      const liveValid = registryValidity.get(row.hns_registry.toLowerCase()) === true;
      if (liveValid !== row.hns_registry_valid) {
        registryValidityChanged = true;
        break;
      }
    }
  }
  if (
    dep.served_block !== null &&
    BigInt(dep.served_block) === pinnedSafe.number &&
    dep.served_block_hash === pinnedSafe.hash &&
    decodedRows.length === 0 &&
    resolutions.length === 0 &&
    !registryValidityChanged
  ) {
    const covCheck = await verifyPersistedCoverageIntegrity(pool, {
      deploymentId: config.deploymentId,
      targetBlockNumber: pinnedSafe.number,
      targetBlockHash: pinnedSafe.hash,
    });
    if (!covCheck.ok) {
      return await freezeAndReturn(covCheck.code, "refetch");
    }
    if (recoveryMode) {
      await unfreezeDeploymentAfterRecovery(pool, {
        scannerLease,
        deploymentId: config.deploymentId,
        expectedReconciliationVersion: expectedVersion,
        expectedServedBlock: pinnedSafe.number,
        expectedServedBlockHash: pinnedSafe.hash,
        registryValidity,
      });
    } else {
      await renewScannerLease(pool, config.deploymentId, scannerLease);
    }
    return {
      status: "synced",
      scannedBlock: pinnedSafe.number,
      servedBlock: pinnedSafe.number,
      servedBlockHash: pinnedSafe.hash,
      resolvedHolds: 0,
      usedArchiveFailover,
    };
  }

  try {
    const pubResult = await publishSafeStateAndResolveHolds(pool, {
      scannerLease,
      deploymentId: config.deploymentId,
      expectedReconciliationVersion: expectedVersion,
      safeBlockNumber: pinnedSafe.number,
      safeBlockHash: pinnedSafe.hash,
      allowWhileFrozen: recoveryMode,
      clearFreezeOnPublish: recoveryMode,
      applyReduction: async (ctx) => {
        const txGroups: DecodedRow[][] = [];
        for (const row of decodedRows) {
          const lastGroup = txGroups[txGroups.length - 1];
          if (
            lastGroup !== undefined &&
            lastGroup[0]!.blockHash === row.blockHash &&
            lastGroup[0]!.txHash === row.txHash
          ) {
            lastGroup.push(row);
          } else {
            txGroups.push([row]);
          }
        }

        for (const group of txGroups) {
          const consumed = new Set<number>();
          for (let i = 0; i < group.length; i++) {
            if (consumed.has(i)) continue;
            const row = group[i]!;

            if (row.postEvent !== null) {
              await stageAndApplyPostRevisionInTx(ctx, {
                blockHash: row.blockHash,
                blockNumber: row.blockNumber,
                blockTimestampSec: row.blockTimestampSec,
                txHash: row.txHash,
                txIndex: row.txIndex,
                logIndex: row.logIndex,
                communityId: row.postEvent.communityId,
                postId: row.postEvent.postId,
                authorId: row.postEvent.authorId,
                kind: row.postEvent.kind,
                revision: row.postEvent.revision,
                configurationRevision: row.postEvent.configurationRevision,
                manifestUri: row.postEvent.manifestUri,
                manifestSha256: row.postEvent.manifestSha256,
              });
              consumed.add(i);
              continue;
            }

            const ev = row.dirEvent;
            if (ev === null) continue;

            if (ev.eventName === "CommunityRegistered") {
              const boundIdx = group.findIndex(
                (other, idx) =>
                  idx > i &&
                  !consumed.has(idx) &&
                  other.dirEvent?.eventName === "CommunityBound" &&
                  other.dirEvent.communityId === ev.communityId,
              );
              insist(boundIdx !== -1, "community_bound_log_missing", "CommunityRegistered lacks paired CommunityBound in same tx", 409);
              const boundRow = group[boundIdx]!;
              const boundEv = boundRow.dirEvent as Extract<DecodedDirectoryEvent, { readonly eventName: "CommunityBound" }>;
              await applyCommunityRegistrationInTx(ctx, {
                blockHash: row.blockHash,
                txHash: row.txHash,
                registeredLogIndex: row.logIndex,
                boundLogIndex: boundRow.logIndex,
                blockNumber: row.blockNumber,
                communityId: ev.communityId,
                communityKey: boundEv.communityKey,
                installationId: boundEv.installationId,
              });
              consumed.add(i);
              consumed.add(boundIdx);
            } else if (ev.eventName === "OriginConfigured") {
              const cfgIdx = group.findIndex(
                (other, idx) =>
                  idx > i &&
                  !consumed.has(idx) &&
                  other.dirEvent?.eventName === "ConfigurationPublished" &&
                  other.dirEvent.communityId === ev.communityId &&
                  other.dirEvent.revision === ev.configurationRevision,
              );
              insist(
                cfgIdx !== -1,
                "configuration_published_log_missing",
                "OriginConfigured lacks paired ConfigurationPublished in same tx",
                409,
              );
              const cfgRow = group[cfgIdx]!;
              const cfgEv = cfgRow.dirEvent as Extract<
                DecodedDirectoryEvent,
                { readonly eventName: "ConfigurationPublished" }
              >;
              await applyCommunityConfigAndRevocationsInTx(ctx, {
                blockHash: cfgRow.blockHash,
                txHash: cfgRow.txHash,
                logIndex: cfgRow.logIndex,
                originLogIndex: row.logIndex,
                blockNumber: cfgRow.blockNumber,
                communityId: cfgEv.communityId,
                configRevision: cfgEv.revision,
                publisher: cfgEv.publisher,
                controller: cfgEv.controller,
                originUrl: null,
                originSha256: ev.originSha256,
                originRevision: ev.originRevision,
                controllerRevision: ev.controllerRevision,
                manifestUri: cfgEv.uri,
                manifestSha256: cfgEv.sha256Digest,
                rawManifestBytes: null,
                validationState: "missing",
                revocations: [],
              });
              consumed.add(i);
              consumed.add(cfgIdx);
            } else if (ev.eventName === "ListingChanged") {
              await applyCommunityListingChangeInTx(ctx, {
                blockHash: row.blockHash,
                txHash: row.txHash,
                logIndex: row.logIndex,
                blockNumber: row.blockNumber,
                communityId: ev.communityId,
                listed: ev.listed,
                listingRevision: ev.revision,
              });
              consumed.add(i);
            } else if (ev.eventName === "Web2ProofsInvalidated") {
              await applyProofAuthorityInvalidationInTx(ctx, {
                blockHash: row.blockHash,
                txHash: row.txHash,
                logIndex: row.logIndex,
                blockNumber: row.blockNumber,
                proofType: "web2",
                verifier: ev.newVerifier,
                newGeneration: ev.generation,
                invalidatedAtSec: ev.invalidatedAtSec,
              });
              consumed.add(i);
            } else if (ev.eventName === "HnsProofsInvalidated") {
              await applyProofAuthorityInvalidationInTx(ctx, {
                blockHash: row.blockHash,
                txHash: row.txHash,
                logIndex: row.logIndex,
                blockNumber: row.blockNumber,
                proofType: "hns",
                verifier: ev.newVerifier,
                newGeneration: ev.generation,
                invalidatedAtSec: ev.invalidatedAtSec,
              });
              consumed.add(i);
            } else if (ev.eventName === "VerificationRolesChanged") {
              await applyVerificationRolesChangedInTx(ctx, {
                blockHash: row.blockHash,
                txHash: row.txHash,
                logIndex: row.logIndex,
                blockNumber: row.blockNumber,
                web2Verifier: ev.web2Verifier,
                namespaceVerifier: ev.namespaceVerifier,
              });
              consumed.add(i);
            } else if (ev.eventName === "RegistryAdmitted") {
              await applyRegistryAdmittedInTx(ctx, {
                blockHash: row.blockHash,
                txHash: row.txHash,
                logIndex: row.logIndex,
                blockNumber: row.blockNumber,
                registry: ev.registry,
                runtimeCodeHash: ev.runtimeCodeHash,
                sourceCommit: ev.sourceCommit,
                abiSha256: ev.abiSha256,
              });
              consumed.add(i);
            } else if (ev.eventName === "Web2Verified") {
              const genIdx = group.findIndex(
                (other, idx) =>
                  idx > i &&
                  !consumed.has(idx) &&
                  other.dirEvent?.eventName === "Web2ProofGenerationAccepted" &&
                  other.dirEvent.communityId === ev.communityId &&
                  other.dirEvent.verificationRevision === ev.verificationRevision,
              );
              insist(genIdx !== -1, "web2_generation_log_missing", "Web2Verified lacks paired Web2ProofGenerationAccepted", 409);
              const genRow = group[genIdx]!;
              const genEv = genRow.dirEvent as Extract<
                DecodedDirectoryEvent,
                { readonly eventName: "Web2ProofGenerationAccepted" }
              >;
              await applyCommunityWeb2VerifiedInTx(ctx, {
                blockHash: row.blockHash,
                txHash: row.txHash,
                logIndex: row.logIndex,
                generationLogIndex: genRow.logIndex,
                blockNumber: row.blockNumber,
                communityId: ev.communityId,
                verificationRevision: ev.verificationRevision,
                originRevision: ev.originRevision,
                controllerRevision: ev.controllerRevision,
                generation: genEv.generation,
                observedAtSec: ev.observedAtSec,
                validUntilSec: ev.validUntilSec,
              });
              consumed.add(i);
              consumed.add(genIdx);
            } else if (ev.eventName === "Web2Revoked") {
              await applyCommunityWeb2RevokedInTx(ctx, {
                blockHash: row.blockHash,
                txHash: row.txHash,
                logIndex: row.logIndex,
                blockNumber: row.blockNumber,
                communityId: ev.communityId,
                verificationRevision: ev.verificationRevision,
              });
              consumed.add(i);
            } else if (ev.eventName === "HnsAttached") {
              const genIdx = group.findIndex(
                (other, idx) =>
                  idx > i &&
                  !consumed.has(idx) &&
                  other.dirEvent?.eventName === "HnsProofGenerationAccepted" &&
                  other.dirEvent.communityId === ev.communityId &&
                  other.dirEvent.attachmentRevision === ev.attachmentRevision,
              );
              insist(genIdx !== -1, "hns_generation_log_missing", "HnsAttached lacks paired HnsProofGenerationAccepted", 409);
              const genRow = group[genIdx]!;
              const genEv = genRow.dirEvent as Extract<
                DecodedDirectoryEvent,
                { readonly eventName: "HnsProofGenerationAccepted" }
              >;
              await applyCommunityHnsAttachedInTx(ctx, {
                blockHash: row.blockHash,
                txHash: row.txHash,
                logIndex: row.logIndex,
                generationLogIndex: genRow.logIndex,
                blockNumber: row.blockNumber,
                communityId: ev.communityId,
                attachmentRevision: ev.attachmentRevision,
                controllerRevision: ev.controllerRevision,
                generation: genEv.generation,
                registry: ev.registry,
                registryValid: registryValidity.get(ev.registry.toLowerCase()) === true,
                observedAtSec: ev.observedAtSec,
                validUntilSec: ev.validUntilSec,
              });
              consumed.add(i);
              consumed.add(genIdx);
            } else if (ev.eventName === "HnsRevoked") {
              await applyCommunityHnsRevokedInTx(ctx, {
                blockHash: row.blockHash,
                txHash: row.txHash,
                logIndex: row.logIndex,
                blockNumber: row.blockNumber,
                communityId: ev.communityId,
                attachmentRevision: ev.attachmentRevision,
              });
              consumed.add(i);
            } else if (
              ev.eventName === "CommunityBound" ||
              ev.eventName === "ConfigurationPublished" ||
              ev.eventName === "Web2ProofGenerationAccepted" ||
              ev.eventName === "HnsProofGenerationAccepted"
            ) {
              throw new AggregateError(
                "orphan_paired_directory_event",
                `Unpaired Directory event ${ev.eventName} at ${row.txHash}:${row.logIndex}`,
                409,
              );
            }
          }
        }

        await refreshHnsRegistryValidityInTx(ctx, registryValidity);
      },
      resolutions,
    });

    return {
      status: "synced",
      scannedBlock: pinnedSafe.number,
      servedBlock: pinnedSafe.number,
      servedBlockHash: pinnedSafe.hash,
      resolvedHolds: pubResult.resolvedCount,
      usedArchiveFailover,
    };
  } catch (error) {
    if (error instanceof AggregateError && error.code === "reconciliation_version_mismatch") {
      return { status: "stale_worker" };
    }
    if (error instanceof PublicationFrozenError) return { status: "frozen", freezeReason: error.code };
    return await validationFailure(error, "publish_safe_state_failed");
  }
}

/**
 * Fenced post-freeze recovery step (PR2-R2 #1, PR2-R3 #1/#3/#5/#6, Finding 10):
 * Requires a FROZEN deployment, acquires the per-deployment scanner lease, and keeps
 * the deployment FROZEN while:
 * 0) Qualifying BOTH sources against this exact deployment (chainId, genesis, safe anchors,
 *    ABI/runtime/Posts.directory pins) BEFORE any rollback or suffix reset;
 * 1) Verifying live anchors at served_block (revalidating ancestor & heads before rolling back
 *    if served_block itself was orphaned);
 * 2) Discarding any suspect unserved scanned suffix (served_block, scanned_block] OR orphaned
 *    pre-first-scan baselines (when served_block IS NULL), reusing verified batches across bounded
 *    restarts after checking the stored cursor against live history;
 * 3) Running a complete recovery scan/backfill + pin check + HNS registry check + full on-chain
 *    state reconciliation through one qualified live safe head;
 * 4) Atomically publishing and clearing freeze_reason = NULL ONLY once fully connected & reconciled.
 */
export async function reopenFrozenDeploymentAfterRecovery(
  pool: PgPool,
  config: AdmittedDeploymentConfig,
  sources: DualChainSources,
  options?: {
    readonly expectedReconciliationVersion?: bigint;
    readonly directoryCompactAbiJson?: string;
    readonly maxBlocksPerCycle?: bigint;
    readonly maxAnchorWalkBlocks?: number;
    readonly scanOptions?: AdaptiveScanOptions;
    readonly ancestorWalkPageSize?: number;
    readonly maxBackfillCycles?: number;
    readonly clock?: () => number;
    readonly leaseTtlMs?: number;
  },
): Promise<{
  readonly unfrozen: boolean;
  readonly backfilling?: boolean;
  readonly scannedBlock?: bigint;
  readonly remainingBlocks?: bigint;
  readonly reconciliationVersion: bigint;
}> {
  assertIndependentSources(sources);
  const directoryCompactAbiJson = options?.directoryCompactAbiJson ?? COMMUNITY_DIRECTORY_V3_COMPACT_ABI_JSON;
  const ancestorPageSize = options?.ancestorWalkPageSize ?? 128;
  const maxAnchorWalk = options?.maxAnchorWalkBlocks ?? DEFAULT_MAX_ANCHOR_WALK_BLOCKS;
  const maxBackfillCycles = Math.max(1, options?.maxBackfillCycles ?? 1);
  const clock = options?.clock ?? (() => Date.now());
  const leaseKey = `scanner:${config.deploymentId}`;
  const ownerId = `recovery:${randomUUID()}`;
  const leaseTtlMs = options?.leaseTtlMs ?? DEFAULT_SCANNER_LEASE_TTL_MS;
  const dirStart = config.directory.deploymentBlock;
  const postsStart = config.posts.deploymentBlock;
  const admittedStart = dirStart < postsStart ? dirStart : postsStart;

  const acquired = await tryAcquireWorkerLease(pool, {
    leaseKey,
    ownerId,
    nowMs: clock(),
    ttlMs: leaseTtlMs,
  });
  if (!acquired) {
    throw new AggregateError("reconciliation_version_mismatch", "Scanner lease is held by another worker", 409);
  }

  const scannerLease = { ownerId, ttlMs: leaseTtlMs, clock };
  const stopHeartbeat = startScannerHeartbeat(pool, config.deploymentId, scannerLease);
  try {
    const depRes = await pool.query<{
      reconciliation_version: string;
      projection_version: string;
      scanned_block: string | null;
      scanned_block_hash: Hex | null;
      served_block: string | null;
      served_block_hash: Hex | null;
      freeze_reason: string | null;
    }>(
      `SELECT reconciliation_version, projection_version, scanned_block, scanned_block_hash,
              served_block, served_block_hash, freeze_reason
         FROM deployments
        WHERE deployment_id = $1`,
      [config.deploymentId],
    );
    insist(depRes.rowCount === 1, "deployment_not_found", `Unknown deployment ${config.deploymentId}`, 404);
    let dep = depRes.rows[0]!;
    insist(dep.freeze_reason !== null, "deployment_not_frozen", "Recovery requires a frozen deployment", 409);
    let currentVersion = BigInt(dep.reconciliation_version);
    if (
      options?.expectedReconciliationVersion !== undefined &&
      options.expectedReconciliationVersion !== currentVersion
    ) {
      throw new AggregateError("reconciliation_version_mismatch", "Expected reconciliation_version changed before recovery", 409);
    }

    // Step 0: Qualify BOTH sources against this admitted deployment BEFORE any rollback or suffix
    // reset so agreeing wrong-network sources can NEVER rewind history or clear projections (PR2-R3 #3).
    let pc: number;
    let sc: number;
    let pg: RpcBlockHeader | null;
    let sg: RpcBlockHeader | null;
    let pSafe: RpcBlockHeader;
    let sSafe: RpcBlockHeader;
    let pLatest: RpcBlockHeader;
    let sLatest: RpcBlockHeader;
    try {
      [pc, sc, pg, sg, pSafe, sSafe, pLatest, sLatest] = await Promise.all([
        sources.primary.getChainId(),
        sources.secondary.getChainId(),
        sources.primary.getBlockByNumber(0n),
        sources.secondary.getBlockByNumber(0n),
        sources.primary.getSafeBlock(),
        sources.secondary.getSafeBlock(),
        sources.primary.getLatestBlock(),
        sources.secondary.getLatestBlock(),
      ]);
    } catch (error) {
      const reason = error instanceof AggregateError ? error.code : "history_source_unavailable";
      throw new AggregateError(reason, `Recovery source qualification failed (${reason})`, 503);
    }
    insist(
      pc === config.chainId &&
        sc === config.chainId &&
        (pg === null || pg.hash === config.genesisHash) &&
        (sg === null || sg.hash === config.genesisHash),
      "deployment_pin_mismatch",
      "Recovery sources do not match admitted chainId and genesisHash",
      503,
    );
    insist(pg !== null && sg !== null, "history_source_unavailable", "Missing recovery genesis header", 503);

    const minLatest = pLatest.number < sLatest.number ? pLatest.number : sLatest.number;
    const minSafe = pSafe.number < sSafe.number ? pSafe.number : sSafe.number;
    if (minSafe < admittedStart) {
      if (dep.served_block === null && dep.scanned_block === null) {
        const baseExists = await pool.query(
          `SELECT 1 FROM proof_authority_baselines WHERE deployment_id = $1 LIMIT 1`,
          [config.deploymentId],
        );
        if ((baseExists.rowCount ?? 0) > 0) {
          const resetRes = await resetUnservedScannedSuffixFenced(pool, {
            scannerLease,
            deploymentId: config.deploymentId,
            expectedReconciliationVersion: currentVersion,
          });
          currentVersion = resetRes.reconciliationVersion;
        }
        return await unfreezeDeploymentAfterRecovery(pool, {
          scannerLease,
          deploymentId: config.deploymentId,
          expectedReconciliationVersion: currentVersion,
          expectedServedBlock: null,
          expectedServedBlockHash: null,
        });
      }
      throw new AggregateError(
        "recovery_incomplete_before_start",
        "Recovery sources report safe head below deployment start while state already exists",
        409,
      );
    }
    insist(
      minSafe < minLatest && pSafe.number < pLatest.number && sSafe.number < sLatest.number,
      "recovery_incomplete_waiting_for_confirmations",
      "Recovery requires safe head strictly below both observed tips",
      409,
    );

    const minSafeHdr = (await fetchHeaderChecked(sources, minSafe)).header;
    await verifySafeAnchorLinkageDual(sources, pSafe, sSafe, minSafeHdr, maxAnchorWalk);
    await verifyDeploymentPinsWithDualSources(
      config,
      sources,
      minSafeHdr,
      pc,
      pg.hash,
      directoryCompactAbiJson,
    );

    // Step 1: Verify retained served_block against qualified live chain (if set). If served_block
    // itself was replaced on live chain, find common ancestor, revalidate heads & ancestor, and
    // roll back cleanly while remaining frozen.
    if (dep.served_block !== null && dep.served_block_hash !== null) {
      const servedNum = BigInt(dep.served_block);
      const liveServed = (await fetchHeaderChecked(sources, servedNum)).header;
      if (liveServed.hash !== dep.served_block_hash) {
        let ancestor: { readonly number: bigint; readonly hash: Hex } | null = null;
        let preStartAncestorHeader: ScannedBlockHeaderInput | undefined;
        let pageCursor = servedNum;
        for (;;) {
          const persistedPage = await pool.query<{ block_number: string; block_hash: string }>(
            `SELECT bh.block_number::text AS block_number, bh.block_hash
               FROM block_headers bh
              WHERE bh.deployment_id = $1 AND bh.canonical = TRUE AND bh.block_number < $2
              ORDER BY bh.block_number DESC
              LIMIT $3`,
            [config.deploymentId, pageCursor.toString(), ancestorPageSize],
          );
          if (persistedPage.rowCount === 0) break;
          for (const row of persistedPage.rows) {
            const hNum = BigInt(row.block_number);
            pageCursor = hNum;
            const live = (await fetchHeaderChecked(sources, hNum)).header;
            if (live.hash === row.block_hash) {
              ancestor = { number: hNum, hash: live.hash };
              break;
            }
          }
          if (ancestor !== null) break;
        }
        if (ancestor === null) {
          const preStartNum = admittedStart > 0n ? admittedStart - 1n : 0n;
          const preHdr = (await fetchHeaderChecked(sources, preStartNum)).header;
          preStartAncestorHeader = {
            blockNumber: preHdr.number,
            blockHash: preHdr.hash,
            parentHash: preHdr.parentHash,
            blockTimestampSec: preHdr.timestampSec,
          };
          ancestor = { number: preHdr.number, hash: preHdr.hash };
        }
        // Revalidate live served head, ancestor, and safe anchor immediately before committing rollback (PR2-R3 #3).
        const recheckServed = (await fetchHeaderChecked(sources, servedNum)).header;
        insist(recheckServed.hash === liveServed.hash, "safe_head_changed_during_recovery", "Served-height live hash changed during ancestor walk", 409);
        const recheckAnc = (await fetchHeaderChecked(sources, ancestor.number)).header;
        insist(recheckAnc.hash === ancestor.hash, "safe_head_changed_during_recovery", "Ancestor hash changed before rollback commit", 409);
        const recheckMinSafe = (await fetchHeaderChecked(sources, minSafe)).header;
        insist(sameHeader(recheckMinSafe, minSafeHdr), "safe_head_changed_during_recovery", "Safe anchor changed before rollback commit", 409);

        const fenced = await beginFencedReorgFreeze(pool, {
          scannerLease,
          deploymentId: config.deploymentId,
          expectedReconciliationVersion: currentVersion,
          expectedHeads: dep,
          freezeReason: "recovery_rollback_pending",
        });
        const rolled = await rollbackDeploymentToAncestor(pool, {
          scannerLease,
          deploymentId: config.deploymentId,
          ancestorBlockNumber: ancestor.number,
          ancestorBlockHash: ancestor.hash,
          freezeReason: "recovery_served_head_rollback",
          expectedFencedVersion: fenced.fencedVersion,
          ...(preStartAncestorHeader !== undefined ? { preStartAncestorHeader } : {}),
        });
        currentVersion = rolled.reconciliationVersion;
        const refreshed = await pool.query<typeof dep>(
          `SELECT reconciliation_version, projection_version, scanned_block, scanned_block_hash,
                  served_block, served_block_hash, freeze_reason
             FROM deployments WHERE deployment_id = $1`,
          [config.deploymentId],
        );
        dep = refreshed.rows[0]!;
      }
    }

    // Step 2: While still frozen (and not already resuming clean recovery backfill), discard any
    // suspect unserved scanned/reconciled suffix OR pre-first-scan orphaned baselines so missing
    // same-hash logs and replaced dirStart baselines are rebuilt cleanly without manual SQL
    // (PR2-R2 #1, PR2-R3 #6/#11, Neon-R3 #3).
    const hasUnservedSuffix =
      dep.scanned_block !== null &&
      (dep.served_block === null || BigInt(dep.scanned_block) > BigInt(dep.served_block));
    // A completed rollback or an interrupted recovery batch is also a
    // candidate for reuse. Always verify the cursor and rerun validation.
    const phase = dep.freeze_reason;
    const canResume = phase?.startsWith(SCANNER_RESUME_PREFIX) ||
      phase === "recovery_backfilling" || phase === "recovery_validating" ||
      phase === "chain_reorg_detected" || phase === "recovery_served_head_rollback";
    let resume = false;
    if (canResume && hasUnservedSuffix && dep.scanned_block !== null && dep.scanned_block_hash !== null) {
      const height = BigInt(dep.scanned_block);
      const live = (await fetchHeaderChecked(sources, height)).header;
      resume = live.hash === dep.scanned_block_hash;
    }
    if (!resume && (hasUnservedSuffix || dep.served_block === null)) {
      const resetRes = await resetUnservedScannedSuffixFenced(pool, {
        scannerLease,
        deploymentId: config.deploymentId,
        expectedReconciliationVersion: currentVersion,
        nextFreezeReason: "recovery_refetch",
      });
      currentVersion = resetRes.reconciliationVersion;
    }

    // Step 3: Run bounded recovery scan/backfill + pin verification + HNS registry check + full
    // on-chain state reconciliation through one qualified live safe head, clearing freeze_reason
    // atomically ONLY once connected and reconciled!
    for (let cycle = 0; cycle < maxBackfillCycles; cycle++) {
      await renewScannerLease(pool, config.deploymentId, scannerLease);
      const outcome = await runDeploymentCycleInternal(
        pool,
        config,
        sources,
        {
          ...options,
          directoryCompactAbiJson,
          expectedReconciliationVersion: currentVersion,
          scannerLease,
        },
        true,
      );
      if (outcome.status === "synced") {
        return { unfrozen: true, reconciliationVersion: currentVersion };
      }
      if (outcome.status === "backfilling") {
        if (cycle + 1 >= maxBackfillCycles) {
          return {
            unfrozen: false,
            backfilling: true,
            scannedBlock: outcome.scannedBlock,
            remainingBlocks: outcome.remainingBlocks,
            reconciliationVersion: currentVersion,
          };
        }
        continue;
      }
      if (outcome.status === "stale_worker") {
        throw new AggregateError("reconciliation_version_mismatch", "Deployment fence changed during recovery", 409);
      }
      const failCode =
        outcome.status === "frozen"
          ? outcome.freezeReason
          : `recovery_incomplete_${outcome.status}`;
      throw new AggregateError(failCode, `Recovery could not authorize a qualified safe head (${failCode})`, 409);
    }

    throw new AggregateError("recovery_incomplete_backfill", "Recovery backfill did not complete", 409);
  } finally {
    stopHeartbeat();
    await releaseWorkerLease(pool, leaseKey, ownerId).catch(() => {});
  }
}
