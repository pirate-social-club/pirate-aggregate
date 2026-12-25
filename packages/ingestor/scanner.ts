// Dual-source chain ingestor: common safe-head pinning, MegaETH 4444 failover,
// receipt verification, atomic scan commits, reorg recovery, strict event reduction,
// and automatic hold resolution (SPEC.md Section 6).

import { keccak256, type Address, type Hex } from "viem";
import {
  decodeDirectoryRawLog,
  decodePostsRawLog,
  type DecodedDirectoryEvent,
  type DecodedPostRevisionPublishedEvent,
} from "../core/chain-abi.ts";
import {
  verifyDeploymentPinsAtSafeBlock,
  type AdmittedDeploymentConfig,
} from "../core/deployments.ts";
import { AggregateError, hashJson, insist, requireBytes32, requireHexAddress } from "../core/identity.ts";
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
  commitScannedBlockBatch,
  freezeDeployment,
  initializeProofAuthorityBaseline,
  publishSafeStateAndResolveHolds,
  refreshHnsRegistryValidityInTx,
  rollbackDeploymentToAncestor,
  stageAndApplyPostRevisionInTx,
  type HoldResolutionInput,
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
      address: l.address,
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

function verifyLogInReceipt(log: RpcRawLog, receipt: RpcTxReceipt, header: RpcBlockHeader): void {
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
  const matched = receipt.logs.find(
    (rl) =>
      rl.removed !== true &&
      rl.address === log.address &&
      rl.logIndex === log.logIndex &&
      rl.data === log.data &&
      rl.topics.length === log.topics.length &&
      rl.topics.every((t, i) => t === log.topics[i]),
  );
  insist(
    matched !== undefined,
    "receipt_log_missing",
    `Log ${log.transactionHash}:${log.logIndex} absent from verified transaction receipt`,
    409,
  );
}

async function fetchHeaderFromPrimaryOrSecondary(
  sources: DualChainSources,
  blockNumber: bigint,
): Promise<{ readonly header: RpcBlockHeader; readonly usedFailover: boolean }> {
  let primaryHdr: RpcBlockHeader | null = null;
  let primaryPruned = false;
  try {
    primaryHdr = await sources.primary.getBlockByNumber(blockNumber);
  } catch (error) {
    if (classifyRpcError(error) === "pruned_4444") {
      primaryPruned = true;
    } else {
      throw error;
    }
  }
  const secondaryHdr = await sources.secondary.getBlockByNumber(blockNumber);
  if (primaryPruned) {
    insist(secondaryHdr !== null, "history_source_unavailable", `Secondary archive missing block ${blockNumber}`, 503);
    return { header: secondaryHdr, usedFailover: true };
  }
  insist(
    primaryHdr !== null && secondaryHdr !== null,
    "dual_source_block_missing",
    `Block ${blockNumber} missing from primary or secondary source`,
    503,
  );
  insist(
    sameHeader(primaryHdr, secondaryHdr),
    "dual_source_header_mismatch",
    `Primary and secondary disagree on canonical block header at ${blockNumber}`,
    503,
  );
  return { header: primaryHdr, usedFailover: false };
}

async function readCodeWithFailover(
  sources: DualChainSources,
  address: Address,
  blockNumber: bigint,
): Promise<Hex> {
  try {
    return await sources.primary.getCode(address, blockNumber);
  } catch (error) {
    if (classifyRpcError(error) === "pruned_4444") {
      return await sources.secondary.getCode(address, blockNumber);
    }
    throw error;
  }
}

async function readAuthorityWithFailover(
  sources: DualChainSources,
  directoryAddress: Address,
  proofType: "web2" | "hns",
  blockNumber: bigint,
) {
  try {
    return await sources.primary.getProofAuthority(directoryAddress, proofType, blockNumber);
  } catch (error) {
    if (classifyRpcError(error) === "pruned_4444") {
      return await sources.secondary.getProofAuthority(directoryAddress, proofType, blockNumber);
    }
    throw error;
  }
}

export type SyncDeploymentOutcome =
  | { readonly status: "frozen"; readonly freezeReason: string }
  | { readonly status: "before_start"; readonly safeBlock: bigint }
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

/**
 * Runs one complete dual-source ingestion + reduction cycle for one admitted deployment:
 * 1. Enforces distinct provider groups and pins one common numbered safe block across both sources.
 * 2. Re-verifies immutable deployment pins at the pinned safe block (freezing on drift).
 * 3. Detects canonical reorgs against persisted headers, locates the common ancestor, and invokes
 *    atomic rollbackDeploymentToAncestor.
 * 4. Scans contiguous headers and adaptive log windows for Directory and Posts with 4444 archive
 *    failover, dual-source range-count and digest cross-checks, and successful receipt proofs.
 * 5. Reduces all unreduced canonical logs in strict (block_number, tx_index, log_index) order
 *    inside publishSafeStateAndResolveHolds, refreshes HNS registry validity, and clears eligible holds.
 */
export async function syncDeploymentCycle(
  pool: PgPool,
  config: AdmittedDeploymentConfig,
  sources: DualChainSources,
  options?: {
    readonly scanOptions?: AdaptiveScanOptions;
    readonly maxBlocksPerCycle?: bigint;
    readonly verifyPreDeploymentEmptyCode?: boolean;
  },
): Promise<SyncDeploymentOutcome> {
  assertIndependentSources(sources);

  const depRes = await pool.query<{
    reconciliation_version: string;
    scanned_block: string | null;
    scanned_block_hash: string | null;
    served_block: string | null;
    served_block_hash: string | null;
    freeze_reason: string | null;
  }>(
    `SELECT reconciliation_version, scanned_block, scanned_block_hash,
            served_block, served_block_hash, freeze_reason
       FROM deployments
      WHERE deployment_id = $1`,
    [config.deploymentId],
  );
  insist(depRes.rowCount === 1, "deployment_not_found", `Unknown deployment ${config.deploymentId}`, 404);
  const dep = depRes.rows[0]!;
  if (dep.freeze_reason !== null) {
    return { status: "frozen", freezeReason: dep.freeze_reason };
  }
  const expectedVersion = BigInt(dep.reconciliation_version);
  const dirStart = config.directory.deploymentBlock;
  const postsStart = config.posts.deploymentBlock;
  const admittedStart = dirStart < postsStart ? dirStart : postsStart;

  // 1. Pin common safe head and check chainId + genesis across BOTH sources.
  const [pChainId, sChainId, pGenesis, sGenesis, pSafe, sSafe] = await Promise.all([
    sources.primary.getChainId(),
    sources.secondary.getChainId(),
    sources.primary.getBlockByNumber(0n),
    sources.secondary.getBlockByNumber(0n),
    sources.primary.getSafeBlock(),
    sources.secondary.getSafeBlock(),
  ]);
  if (
    pChainId !== config.chainId ||
    sChainId !== config.chainId ||
    pGenesis === null ||
    sGenesis === null ||
    pGenesis.hash !== config.genesisHash ||
    sGenesis.hash !== config.genesisHash
  ) {
    await freezeDeployment(pool, config.deploymentId, "deployment_pin_mismatch");
    return { status: "frozen", freezeReason: "deployment_pin_mismatch" };
  }

  let pinnedSafeNum = pSafe.number < sSafe.number ? pSafe.number : sSafe.number;
  if (pinnedSafeNum < admittedStart) {
    return { status: "before_start", safeBlock: pinnedSafeNum };
  }
  if (options?.maxBlocksPerCycle !== undefined && options.maxBlocksPerCycle >= 1n) {
    const startCursor = dep.scanned_block !== null ? BigInt(dep.scanned_block) + 1n : admittedStart;
    const capped = startCursor + options.maxBlocksPerCycle - 1n;
    if (capped < pinnedSafeNum && (dep.scanned_block === null || capped >= BigInt(dep.scanned_block))) {
      pinnedSafeNum = capped;
    }
  }

  const [pPinnedHdr, sPinnedHdr] = await Promise.all([
    sources.primary.getBlockByNumber(pinnedSafeNum),
    sources.secondary.getBlockByNumber(pinnedSafeNum),
  ]);
  if (pPinnedHdr === null || sPinnedHdr === null || !sameHeader(pPinnedHdr, sPinnedHdr)) {
    await freezeDeployment(pool, config.deploymentId, "dual_source_header_mismatch");
    return { status: "frozen", freezeReason: "dual_source_header_mismatch" };
  }
  const pinnedSafe = pPinnedHdr;

  // 2. Verify immutable deployment bytecode pins at the pinned safe block (and pre-start empty code on initial bootstrap).
  try {
    const checkPreDeploy = options?.verifyPreDeploymentEmptyCode ?? dep.scanned_block === null;
    const dirCodeAtSafe = await sources.primary.getCode(config.directory.address, pinnedSafe.number);
    const dirCodeSecondary = await sources.secondary.getCode(config.directory.address, pinnedSafe.number);
    insist(dirCodeAtSafe === dirCodeSecondary, "dual_source_code_mismatch", "Directory code differs across sources", 503);
    const dirCodeAtStart =
      pinnedSafe.number >= dirStart
        ? await readCodeWithFailover(sources, config.directory.address, dirStart)
        : dirCodeAtSafe;
    const dirCodeBeforeStart =
      checkPreDeploy && dirStart > 0n
        ? await readCodeWithFailover(sources, config.directory.address, dirStart - 1n)
        : ("0x" as Hex);

    let postsCodeAtSafe: Hex;
    let postsCodeAtStart: Hex;
    let postsCodeBeforeStart: Hex = "0x";
    let postsDirectoryPtr: Address;
    if (pinnedSafe.number >= postsStart) {
      postsCodeAtSafe = await sources.primary.getCode(config.posts.address, pinnedSafe.number);
      const postsCodeSec = await sources.secondary.getCode(config.posts.address, pinnedSafe.number);
      insist(postsCodeAtSafe === postsCodeSec, "dual_source_code_mismatch", "Posts code differs across sources", 503);
      postsCodeAtStart = await readCodeWithFailover(sources, config.posts.address, postsStart);
      if (checkPreDeploy && postsStart > 0n) {
        postsCodeBeforeStart = await readCodeWithFailover(sources, config.posts.address, postsStart - 1n);
      }
      postsDirectoryPtr = await sources.primary.getPostsDirectory(config.posts.address, pinnedSafe.number);
      const postsDirSec = await sources.secondary.getPostsDirectory(config.posts.address, pinnedSafe.number);
      insist(postsDirectoryPtr === postsDirSec, "dual_source_code_mismatch", "Posts.directory() differs across sources", 503);

      verifyDeploymentPinsAtSafeBlock(config, {
        chainId: pChainId,
        genesisHash: pGenesis.hash,
        safeBlockNumber: pinnedSafe.number,
        directoryCodeAtStart: dirCodeAtStart,
        directoryCodeBeforeStart: dirCodeBeforeStart,
        directoryCodeAtSafe: dirCodeAtSafe,
        postsCodeAtStart,
        postsCodeBeforeStart,
        postsCodeAtSafe,
        postsDirectoryAddress: postsDirectoryPtr,
      });
    } else {
      // Directory started before Posts: verify Directory pins strictly now.
      insist(
        dirCodeAtSafe !== "0x" &&
          keccak256(dirCodeAtSafe) === config.directory.runtimeHash &&
          keccak256(dirCodeAtStart) === config.directory.runtimeHash &&
          dirCodeBeforeStart === "0x",
        "directory_runtime_hash_mismatch",
        "Directory bytecode pin mismatch",
        503,
      );
    }
  } catch (error) {
    const reason = error instanceof AggregateError ? error.code : "deployment_pin_mismatch";
    await freezeDeployment(pool, config.deploymentId, reason);
    return { status: "frozen", freezeReason: reason };
  }

  // Ensure initial proof_authority_baselines exist (recorded once at dirStart).
  const existingBaselines = await pool.query<{ proof_type: "web2" | "hns" }>(
    `SELECT proof_type FROM proof_authority_baselines WHERE deployment_id = $1`,
    [config.deploymentId],
  );
  const existingBaselineTypes = new Set(existingBaselines.rows.map((r) => r.proof_type));
  for (const pt of ["web2", "hns"] as const) {
    if (!existingBaselineTypes.has(pt)) {
      const auth = await readAuthorityWithFailover(sources, config.directory.address, pt, dirStart);
      await initializeProofAuthorityBaseline(pool, {
        deploymentId: config.deploymentId,
        proofType: pt,
        verifier: auth.verifier,
        generation: auth.generation,
        invalidatedAtSec: auth.invalidatedAtSec,
        blockNumber: dirStart,
      });
    }
  }

  // 3. Reorg check against persisted canonical block_headers.
  if (dep.scanned_block !== null) {
    const persistedScanned = BigInt(dep.scanned_block);
    const checkHeight = persistedScanned <= pinnedSafe.number ? persistedScanned : pinnedSafe.number;
    const persistedAtCheck = await pool.query<{ block_hash: string }>(
      `SELECT block_hash FROM block_headers
        WHERE deployment_id = $1 AND block_number = $2 AND canonical = TRUE`,
      [config.deploymentId, checkHeight.toString()],
    );
    let liveAtCheck: RpcBlockHeader;
    try {
      liveAtCheck = (await fetchHeaderFromPrimaryOrSecondary(sources, checkHeight)).header;
    } catch (error) {
      const reason = error instanceof AggregateError ? error.code : "dual_source_header_mismatch";
      await freezeDeployment(pool, config.deploymentId, reason);
      return { status: "frozen", freezeReason: reason };
    }
    const reorgDetected =
      persistedAtCheck.rowCount !== 1 ||
      persistedAtCheck.rows[0]!.block_hash !== liveAtCheck.hash ||
      persistedScanned > pinnedSafe.number;

    if (reorgDetected) {
      // Walk backward through persisted canonical headers to find the highest verified common ancestor.
      const persistedHeaders = await pool.query<{ block_number: string; block_hash: string }>(
        `SELECT block_number::text AS block_number, block_hash
           FROM block_headers
          WHERE deployment_id = $1 AND canonical = TRUE AND block_number <= $2
          ORDER BY block_number DESC`,
        [config.deploymentId, checkHeight.toString()],
      );
      let ancestor: { readonly number: bigint; readonly hash: Hex } | null = null;
      for (const row of persistedHeaders.rows) {
        const hNum = BigInt(row.block_number);
        try {
          const live = (await fetchHeaderFromPrimaryOrSecondary(sources, hNum)).header;
          if (live.hash === row.block_hash) {
            ancestor = { number: hNum, hash: live.hash };
            break;
          }
        } catch {
          await freezeDeployment(pool, config.deploymentId, "dual_source_header_mismatch");
          return { status: "frozen", freezeReason: "dual_source_header_mismatch" };
        }
      }
      if (ancestor === null) {
        // Common ancestor precedes all stored headers: look up admittedStart - 1 if > 0 and record it as pre-start anchor.
        const preStartNum = admittedStart > 0n ? admittedStart - 1n : 0n;
        try {
          const preHdr = (await fetchHeaderFromPrimaryOrSecondary(sources, preStartNum)).header;
          await pool.query(
            `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
             VALUES ($1,$2,$3,$4,$5,TRUE)
             ON CONFLICT (deployment_id, block_hash) DO UPDATE SET canonical = TRUE`,
            [config.deploymentId, preHdr.number.toString(), preHdr.hash, preHdr.parentHash, preHdr.timestampSec],
          );
          ancestor = { number: preHdr.number, hash: preHdr.hash };
        } catch {
          await freezeDeployment(pool, config.deploymentId, "reorg_common_ancestor_missing");
          return { status: "frozen", freezeReason: "reorg_common_ancestor_missing" };
        }
      }

      const rolled = await rollbackDeploymentToAncestor(pool, {
        deploymentId: config.deploymentId,
        ancestorBlockNumber: ancestor.number,
        ancestorBlockHash: ancestor.hash,
        freezeReason: "chain_reorg_detected",
      });
      return {
        status: "reorg_rolled_back",
        ancestorBlockNumber: ancestor.number,
        ancestorBlockHash: ancestor.hash,
        reconciliationVersion: rolled.reconciliationVersion,
      };
    }
  }

  // 4. Dual-source scan from nextScanStart through pinnedSafe.number.
  const nextScanStart = dep.scanned_block !== null ? BigInt(dep.scanned_block) + 1n : admittedStart;
  let usedArchiveFailover = false;

  if (nextScanStart <= pinnedSafe.number) {
    const headers: ScannedBlockHeaderInput[] = [];
    const headerByHeight = new Map<string, RpcBlockHeader>();
    for (let h = nextScanStart; h <= pinnedSafe.number; h++) {
      let fetched: { readonly header: RpcBlockHeader; readonly usedFailover: boolean };
      try {
        fetched = await fetchHeaderFromPrimaryOrSecondary(sources, h);
      } catch (error) {
        const reason = error instanceof AggregateError ? error.code : "history_source_unavailable";
        await freezeDeployment(pool, config.deploymentId, reason);
        return { status: "frozen", freezeReason: reason };
      }
      if (fetched.usedFailover) usedArchiveFailover = true;
      const hdr = fetched.header;
      if (h === nextScanStart && dep.scanned_block_hash !== null) {
        if (hdr.parentHash !== dep.scanned_block_hash) {
          await freezeDeployment(pool, config.deploymentId, "scan_parent_mismatch");
          return { status: "frozen", freezeReason: "scan_parent_mismatch" };
        }
      } else if (headers.length > 0) {
        const prev = headers[headers.length - 1]!;
        if (hdr.parentHash !== prev.blockHash) {
          await freezeDeployment(pool, config.deploymentId, "scan_parent_mismatch");
          return { status: "frozen", freezeReason: "scan_parent_mismatch" };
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
    const receiptCache = new Map<string, RpcTxReceipt>();

    const contractsToScan: { readonly address: Address; readonly from: bigint }[] = [];
    if (pinnedSafe.number >= dirStart) {
      contractsToScan.push({
        address: config.directory.address,
        from: nextScanStart > dirStart ? nextScanStart : dirStart,
      });
    }
    if (pinnedSafe.number >= postsStart) {
      contractsToScan.push({
        address: config.posts.address,
        from: nextScanStart > postsStart ? nextScanStart : postsStart,
      });
    }

    for (const target of contractsToScan) {
      if (target.from > pinnedSafe.number) continue;

      let primaryRanges: readonly { readonly fromBlock: bigint; readonly toBlock: bigint; readonly logs: readonly RpcRawLog[] }[] | null = null;
      let primaryPruned = false;
      try {
        primaryRanges = await scanLogsAdaptive(
          target.from,
          pinnedSafe.number,
          (from, to) => sources.primary.getLogs({ address: target.address, fromBlock: from, toBlock: to }),
          options?.scanOptions,
        );
      } catch (error) {
        if (classifyRpcError(error) === "pruned_4444") {
          primaryPruned = true;
          usedArchiveFailover = true;
        } else {
          await freezeDeployment(pool, config.deploymentId, "history_source_unavailable");
          return { status: "frozen", freezeReason: "history_source_unavailable" };
        }
      }

      let secondaryRanges: readonly { readonly fromBlock: bigint; readonly toBlock: bigint; readonly logs: readonly RpcRawLog[] }[];
      try {
        secondaryRanges = await scanLogsAdaptive(
          target.from,
          pinnedSafe.number,
          (from, to) => sources.secondary.getLogs({ address: target.address, fromBlock: from, toBlock: to }),
          options?.scanOptions,
        );
      } catch {
        await freezeDeployment(pool, config.deploymentId, "history_source_unavailable");
        return { status: "frozen", freezeReason: "history_source_unavailable" };
      }

      const authoritativeRanges = primaryPruned ? secondaryRanges : primaryRanges!;
      if (!primaryPruned) {
        const primaryLogs = primaryRanges!.flatMap((r) => r.logs);
        const secondaryLogs = secondaryRanges.flatMap((r) => r.logs);
        if (
          primaryLogs.length !== secondaryLogs.length ||
          canonicalLogsDigest(primaryLogs) !== canonicalLogsDigest(secondaryLogs)
        ) {
          await freezeDeployment(pool, config.deploymentId, "dual_source_log_mismatch");
          return { status: "frozen", freezeReason: "dual_source_log_mismatch" };
        }
      }

      for (const r of authoritativeRanges) {
        const fromHdr = headerByHeight.get(r.fromBlock.toString());
        const toHdr = headerByHeight.get(r.toBlock.toString());
        insist(fromHdr !== undefined && toHdr !== undefined, "scan_range_header_missing", "Missing header for scanned range", 503);

        const sortedRangeLogs = [...r.logs].sort(logSortCmp);
        for (const log of sortedRangeLogs) {
          const logHdr = headerByHeight.get(log.blockNumber.toString());
          if (logHdr === undefined || log.blockHash !== logHdr.hash) {
            await freezeDeployment(pool, config.deploymentId, "scan_log_header_mismatch");
            return { status: "frozen", freezeReason: "scan_log_header_mismatch" };
          }
          let receipt = receiptCache.get(log.transactionHash);
          if (receipt === undefined) {
            const receiptSource = primaryPruned ? sources.secondary : sources.primary;
            let fetchedReceipt: RpcTxReceipt | null = null;
            try {
              fetchedReceipt = await receiptSource.getTransactionReceipt(log.transactionHash);
            } catch (error) {
              if (!primaryPruned && classifyRpcError(error) === "pruned_4444") {
                usedArchiveFailover = true;
                fetchedReceipt = await sources.secondary.getTransactionReceipt(log.transactionHash);
              } else {
                throw error;
              }
            }
            if (fetchedReceipt === null) {
              await freezeDeployment(pool, config.deploymentId, "receipt_missing");
              return { status: "frozen", freezeReason: "receipt_missing" };
            }
            receipt = fetchedReceipt;
            receiptCache.set(log.transactionHash, receipt);
          }
          try {
            verifyLogInReceipt(log, receipt, logHdr);
          } catch (error) {
            const reason = error instanceof AggregateError ? error.code : "receipt_log_mismatch";
            await freezeDeployment(pool, config.deploymentId, reason);
            return { status: "frozen", freezeReason: reason };
          }
          insist(log.topics.length >= 1, "invalid_log_topics", "Log requires topic0", 409);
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

    // Recheck pinned safe head on BOTH sources right before committing scan batch.
    const [pRecheck, sRecheck] = await Promise.all([
      sources.primary.getBlockByNumber(pinnedSafe.number),
      sources.secondary.getBlockByNumber(pinnedSafe.number),
    ]);
    if (pRecheck === null || sRecheck === null || !sameHeader(pRecheck, pinnedSafe) || !sameHeader(sRecheck, pinnedSafe)) {
      await freezeDeployment(pool, config.deploymentId, "safe_head_changed_during_scan");
      return { status: "frozen", freezeReason: "safe_head_changed_during_scan" };
    }

    await commitScannedBlockBatch(pool, {
      deploymentId: config.deploymentId,
      expectedReconciliationVersion: expectedVersion,
      headers,
      rawLogs: allVerifiedLogs,
      scanRanges,
    });
  }

  // 5. Load all unreduced canonical logs <= pinnedSafe.number in strict canonical order,
  //    check HNS registry validity at pinnedSafe, and publish atomically with hold resolutions.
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

  // Decode all unreduced logs up front and determine any HNS registries needing runtime code checks at pinnedSafe.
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

  const decodedRows: DecodedRow[] = [];
  const admittedRegistriesMap = new Map<string, Hex>();
  const existingRegistries = await pool.query<{ registry_address: string; runtime_code_hash: Hex }>(
    `SELECT registry_address, runtime_code_hash FROM admitted_hns_registries WHERE deployment_id = $1`,
    [config.deploymentId],
  );
  for (const row of existingRegistries.rows) {
    admittedRegistriesMap.set(row.registry_address.toLowerCase(), row.runtime_code_hash.toLowerCase() as Hex);
  }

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

  // Verify HNS registry code hashes at pinnedSafe across primary & secondary (SPEC.md:817).
  const registryValidity = new Map<string, boolean>();
  for (const [registryAddr, expectedCodeHash] of admittedRegistriesMap.entries()) {
    const [pCode, sCode] = await Promise.all([
      sources.primary.getCode(registryAddr as Address, pinnedSafe.number),
      sources.secondary.getCode(registryAddr as Address, pinnedSafe.number),
    ]);
    if (pCode !== sCode) {
      await freezeDeployment(pool, config.deploymentId, "dual_source_code_mismatch");
      return { status: "frozen", freezeReason: "dual_source_code_mismatch" };
    }
    registryValidity.set(
      registryAddr,
      pCode !== "0x" && keccak256(pCode).toLowerCase() === expectedCodeHash.toLowerCase(),
    );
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

  // Avoid idle projection_version churn when already caught up with zero unreduced logs,
  // zero hold resolutions, and unchanged HNS registry code validity.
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
    return {
      status: "synced",
      scannedBlock: pinnedSafe.number,
      servedBlock: pinnedSafe.number,
      servedBlockHash: pinnedSafe.hash,
      resolvedHolds: 0,
      usedArchiveFailover,
    };
  }

  // Final pinned safe-head recheck across BOTH sources before publishing.
  const [pFinal, sFinal] = await Promise.all([
    sources.primary.getBlockByNumber(pinnedSafe.number),
    sources.secondary.getBlockByNumber(pinnedSafe.number),
  ]);
  if (pFinal === null || sFinal === null || !sameHeader(pFinal, pinnedSafe) || !sameHeader(sFinal, pinnedSafe)) {
    await freezeDeployment(pool, config.deploymentId, "safe_head_changed_during_publish");
    return { status: "frozen", freezeReason: "safe_head_changed_during_publish" };
  }

  const pubResult = await publishSafeStateAndResolveHolds(pool, {
    deploymentId: config.deploymentId,
    expectedReconciliationVersion: expectedVersion,
    safeBlockNumber: pinnedSafe.number,
    safeBlockHash: pinnedSafe.hash,
    applyReduction: async (ctx) => {
      // Group rows by transaction (blockHash:txHash) while preserving strict canonical order across txs.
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
          }
        }
      }

      // Refresh live HNS registry code validity across all HNS communities at pinnedSafe (SPEC.md:817).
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
}
