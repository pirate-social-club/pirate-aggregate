// Fast adverse tip watcher (SPEC.md:806-811):
// Polls newer unconfirmed blocks every 10s, verifies contiguous parent-linked coverage
// from covered_from_block through observed_tip_block, records scoped holds in adverse_holds
// without mutating canonical history, and advances tip_watcher_state.last_ok_at ONLY after
// contiguous coverage and log scanning succeed.

import type { Hex } from "viem";
import { extractAdverseHoldFromTipLog } from "../core/chain-abi.ts";
import type { AdmittedDeploymentConfig } from "../core/deployments.ts";
import { insist } from "../core/identity.ts";
import {
  recordAdverseHold,
  updateTipWatcherState,
  type PgPool,
} from "../db/store.ts";
import { scanLogsAdaptive, type AdaptiveScanOptions, type ChainSource, type RpcBlockHeader } from "./rpc.ts";

export type TipWatcherPassOutcome =
  | { readonly status: "frozen" }
  | { readonly status: "before_start"; readonly tipBlock: bigint }
  | { readonly status: "parent_mismatch"; readonly reason: string }
  | {
      readonly status: "ok";
      readonly observedTipBlock: bigint;
      readonly observedTipHash: Hex;
      readonly coveredFromBlock: bigint;
      readonly recordedHolds: number;
    };

/**
 * Runs one fast tip-watcher pass for one deployment.
 * Never mutates block_headers, raw_logs, scan_ranges, communities, or posts.
 */
export async function runTipWatcherPass(
  pool: PgPool,
  config: AdmittedDeploymentConfig,
  source: ChainSource,
  options?: {
    readonly nowMs?: number;
    readonly scanOptions?: AdaptiveScanOptions;
  },
): Promise<TipWatcherPassOutcome> {
  const stateRes = await pool.query<{
    reconciliation_version: string;
    freeze_reason: string | null;
    served_block: string | null;
    served_block_hash: Hex | null;
    observed_tip_block: string | null;
    observed_tip_hash: Hex | null;
  }>(
    `SELECT d.reconciliation_version::text AS reconciliation_version,
            d.freeze_reason,
            d.served_block::text AS served_block,
            d.served_block_hash,
            tw.observed_tip_block::text AS observed_tip_block,
            tw.observed_tip_hash
       FROM deployments d
       JOIN tip_watcher_state tw ON tw.deployment_id = d.deployment_id
      WHERE d.deployment_id = $1`,
    [config.deploymentId],
  );
  insist(stateRes.rowCount === 1, "deployment_not_found", `Unknown deployment ${config.deploymentId}`, 404);
  const st = stateRes.rows[0]!;
  if (st.freeze_reason !== null) {
    return { status: "frozen" };
  }
  const expectedVersion = BigInt(st.reconciliation_version);
  const dirStart = config.directory.deploymentBlock;
  const postsStart = config.posts.deploymentBlock;
  const admittedStart = dirStart < postsStart ? dirStart : postsStart;

  const latest = await source.getLatestBlock();
  const anchorBlock = st.served_block !== null ? BigInt(st.served_block) : admittedStart;
  if (latest.number < anchorBlock) {
    return { status: "before_start", tipBlock: latest.number };
  }

  // Determine contiguous walk start: resume from previous observed_tip_block ONLY if it still
  // matches the live chain; otherwise walk all the way from anchorBlock to guarantee contiguous coverage.
  let walkStart = anchorBlock;
  let expectedStartHash: Hex | null = st.served_block !== null ? st.served_block_hash : null;
  if (st.observed_tip_block !== null && st.observed_tip_hash !== null) {
    const prevTip = BigInt(st.observed_tip_block);
    if (prevTip >= anchorBlock && prevTip <= latest.number) {
      const livePrev = await source.getBlockByNumber(prevTip);
      if (livePrev !== null && livePrev.hash === st.observed_tip_hash) {
        walkStart = prevTip;
        expectedStartHash = st.observed_tip_hash;
      }
    }
  }

  // Walk headers [walkStart, latest.number] and verify exact parent-linked continuity.
  const walkedHeaders = new Map<string, RpcBlockHeader>();
  let prevHdr: RpcBlockHeader | null = null;
  for (let h = walkStart; h <= latest.number; h++) {
    const hdr = h === latest.number ? latest : await source.getBlockByNumber(h);
    if (hdr === null || hdr.number !== h) {
      await updateTipWatcherState(pool, {
        deploymentId: config.deploymentId,
        expectedReconciliationVersion: expectedVersion,
        observedTipBlock: null,
        observedTipHash: null,
        coveredFromBlock: null,
        ok: false,
        lastError: "tip_header_missing",
      });
      return { status: "parent_mismatch", reason: "tip_header_missing" };
    }
    if (h === walkStart && expectedStartHash !== null && hdr.hash !== expectedStartHash) {
      await updateTipWatcherState(pool, {
        deploymentId: config.deploymentId,
        expectedReconciliationVersion: expectedVersion,
        observedTipBlock: null,
        observedTipHash: null,
        coveredFromBlock: null,
        ok: false,
        lastError: "tip_anchor_hash_mismatch",
      });
      return { status: "parent_mismatch", reason: "tip_anchor_hash_mismatch" };
    }
    if (prevHdr !== null && hdr.parentHash !== prevHdr.hash) {
      await updateTipWatcherState(pool, {
        deploymentId: config.deploymentId,
        expectedReconciliationVersion: expectedVersion,
        observedTipBlock: null,
        observedTipHash: null,
        coveredFromBlock: null,
        ok: false,
        lastError: "tip_parent_hash_mismatch",
      });
      return { status: "parent_mismatch", reason: "tip_parent_hash_mismatch" };
    }
    walkedHeaders.set(h.toString(), hdr);
    prevHdr = hdr;
  }

  // Scan unconfirmed logs across (walkStart, latest.number] (or [walkStart, latest.number] when no served_block yet).
  const scanFrom = st.served_block !== null && walkStart < latest.number ? walkStart + 1n : walkStart;
  let recordedHolds = 0;

  if (scanFrom <= latest.number && (st.served_block === null || latest.number > BigInt(st.served_block))) {
    const targets: readonly { readonly kind: "directory" | "posts"; readonly address: `0x${string}`; readonly start: bigint }[] = [
      { kind: "directory", address: config.directory.address, start: dirStart },
      { kind: "posts", address: config.posts.address, start: postsStart },
    ];
    for (const target of targets) {
      if (latest.number < target.start) continue;
      const from = scanFrom > target.start ? scanFrom : target.start;
      const ranges = await scanLogsAdaptive(
        from,
        latest.number,
        (f, t) => source.getLogs({ address: target.address, fromBlock: f, toBlock: t }),
        options?.scanOptions,
      );
      for (const r of ranges) {
        for (const log of r.logs) {
          const hdr = walkedHeaders.get(log.blockNumber.toString());
          if (hdr === undefined || hdr.hash !== log.blockHash) {
            await updateTipWatcherState(pool, {
              deploymentId: config.deploymentId,
              expectedReconciliationVersion: expectedVersion,
              observedTipBlock: null,
              observedTipHash: null,
              coveredFromBlock: null,
              ok: false,
              lastError: "tip_log_header_mismatch",
            });
            return { status: "parent_mismatch", reason: "tip_log_header_mismatch" };
          }
          const extracted = extractAdverseHoldFromTipLog(target.kind, {
            topics: log.topics,
            data: log.data,
          });
          if (extracted === null) continue;
          const rec = await recordAdverseHold(pool, {
            deploymentId: config.deploymentId,
            scopeKind: extracted.scopeKind,
            communityId: extracted.communityId ?? null,
            targetId: extracted.targetId ?? null,
            proofType: extracted.proofType ?? null,
            reasonCode: extracted.reasonCode,
            observedBlockNumber: log.blockNumber,
            observedBlockHash: log.blockHash,
            logIdentity: `${log.transactionHash}:${log.logIndex}`,
          });
          if (rec.created) recordedHolds++;
        }
      }
    }
  }

  // Advance tip_watcher_state.last_ok_at ONLY after contiguous headers and log scanning succeeded.
  const upd = await updateTipWatcherState(pool, {
    deploymentId: config.deploymentId,
    expectedReconciliationVersion: expectedVersion,
    observedTipBlock: latest.number,
    observedTipHash: latest.hash,
    coveredFromBlock: anchorBlock,
    ok: true,
    lastError: null,
    ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });
  if (!upd.updated) {
    return { status: "frozen" };
  }

  return {
    status: "ok",
    observedTipBlock: latest.number,
    observedTipHash: latest.hash,
    coveredFromBlock: anchorBlock,
    recordedHolds,
  };
}
