// Fast adverse tip watcher (SPEC.md:806-811,823,937):
// Captures pre-walk observation time BEFORE reading the tip, enforces strict emitter
// attribution, verifies contiguous parent-linked coverage from anchor through observed tip,
// checks time budget during the walk, withholds renewal on lagging height regression,
// fences every adverse hold against deployment version and served anchor, revalidates
// anchor and tip hashes AFTER log scanning, and stamps tip_watcher_state.last_ok_at
// strictly fenced against concurrent/newer passes.

import type { Address, Hex } from "viem";
import { extractAdverseHoldFromTipLog } from "../core/chain-abi.ts";
import type { AdmittedDeploymentConfig } from "../core/deployments.ts";
import { AggregateError, insist } from "../core/identity.ts";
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
  | { readonly status: "stale_pass"; readonly reason: string }
  | {
      readonly status: "ok";
      readonly observedTipBlock: bigint;
      readonly observedTipHash: Hex;
      readonly coveredFromBlock: bigint;
      readonly observedAtMs: number;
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
    readonly clock?: () => number;
    readonly nowMs?: number;
    readonly maxPassDurationMs?: number;
    readonly scanOptions?: AdaptiveScanOptions;
  },
): Promise<TipWatcherPassOutcome> {
  const clock = options?.clock ?? (options?.nowMs !== undefined ? () => options.nowMs! : () => Date.now());
  const maxPassDurationMs =
    options?.maxPassDurationMs ?? Math.min(config.maxWatcherStaleSeconds * 1000, 10_000);

  const stateRes = await pool.query<{
    reconciliation_version: string;
    freeze_reason: string | null;
    served_block: string | null;
    served_block_hash: Hex | null;
    observed_tip_block: string | null;
    observed_tip_hash: Hex | null;
    covered_from_block: string | null;
    last_ok_ms: string | null;
  }>(
    `SELECT d.reconciliation_version::text AS reconciliation_version,
            d.freeze_reason,
            d.served_block::text AS served_block,
            d.served_block_hash,
            tw.observed_tip_block::text AS observed_tip_block,
            tw.observed_tip_hash,
            tw.covered_from_block::text AS covered_from_block,
            FLOOR(EXTRACT(EPOCH FROM tw.last_ok_at) * 1000)::bigint::text AS last_ok_ms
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
  const expectedServedBlock = st.served_block !== null ? BigInt(st.served_block) : null;
  const expectedServedBlockHash = st.served_block_hash;
  const expectedPriorLastOkMs = st.last_ok_ms !== null ? Number(st.last_ok_ms) : null;
  const prevObservedTip = st.observed_tip_block !== null ? BigInt(st.observed_tip_block) : null;

  const dirStart = config.directory.deploymentBlock;
  const postsStart = config.posts.deploymentBlock;
  const admittedStart = dirStart < postsStart ? dirStart : postsStart;

  // Capture observation timestamp BEFORE sampling the tip (Finding 11).
  const observedAtMs = clock();

  const checkBudget = (): boolean => {
    const now = clock();
    return now >= observedAtMs && now - observedAtMs <= maxPassDurationMs;
  };

  const recordError = async (reason: string): Promise<void> => {
    await updateTipWatcherState(pool, {
      deploymentId: config.deploymentId,
      expectedReconciliationVersion: expectedVersion,
      expectedServedBlock,
      expectedServedBlockHash,
      observedTipBlock: null,
      observedTipHash: null,
      coveredFromBlock: null,
      ok: false,
      lastError: reason,
    });
  };

  let latest: RpcBlockHeader;
  try {
    latest = await source.getLatestBlock();
  } catch {
    await recordError("tip_latest_fetch_failed");
    return { status: "parent_mismatch", reason: "tip_latest_fetch_failed" };
  }

  const anchorBlock = expectedServedBlock ?? admittedStart;
  if (latest.number < anchorBlock) {
    return { status: "before_start", tipBlock: latest.number };
  }

  // Refuse to regress observed tip coverage or renew freshness from a lagging provider (PR2-R2 #8).
  if (prevObservedTip !== null && latest.number < prevObservedTip) {
    await recordError("tip_height_regressed");
    return { status: "stale_pass", reason: "tip_height_regressed" };
  }

  // Resume from previous observed_tip_block ONLY if prior covered_from_block <= anchorBlock,
  // prevTip is within [anchorBlock, latest.number], AND prevTip hash still matches the live chain.
  let walkStart = anchorBlock;
  let expectedStartHash: Hex | null = expectedServedBlock !== null ? expectedServedBlockHash : null;
  if (
    prevObservedTip !== null &&
    st.observed_tip_hash !== null &&
    st.covered_from_block !== null &&
    BigInt(st.covered_from_block) <= anchorBlock &&
    prevObservedTip >= anchorBlock &&
    prevObservedTip <= latest.number
  ) {
    let livePrev: RpcBlockHeader | null;
    try {
      livePrev = await source.getBlockByNumber(prevObservedTip);
    } catch {
      await recordError("tip_prev_fetch_failed");
      return { status: "parent_mismatch", reason: "tip_prev_fetch_failed" };
    }
    if (livePrev !== null && livePrev.hash === st.observed_tip_hash) {
      walkStart = prevObservedTip;
      expectedStartHash = st.observed_tip_hash;
    }
  }

  // Walk headers [walkStart, latest.number] and verify exact parent-linked continuity,
  // checking the pass time budget inside the loop to avoid unbounded serial hangs.
  const walkedHeaders = new Map<string, RpcBlockHeader>();
  let prevHdr: RpcBlockHeader | null = null;
  for (let h = walkStart; h <= latest.number; h++) {
    if (!checkBudget()) {
      await recordError("tip_pass_duration_exceeded");
      return { status: "stale_pass", reason: "tip_pass_duration_exceeded" };
    }
    let hdr: RpcBlockHeader | null;
    try {
      hdr = h === latest.number ? latest : await source.getBlockByNumber(h);
    } catch {
      await recordError("tip_header_fetch_failed");
      return { status: "parent_mismatch", reason: "tip_header_fetch_failed" };
    }
    if (hdr === null || hdr.number !== h) {
      await recordError("tip_header_missing");
      return { status: "parent_mismatch", reason: "tip_header_missing" };
    }
    if (h === walkStart && expectedStartHash !== null && hdr.hash !== expectedStartHash) {
      await recordError("tip_anchor_hash_mismatch");
      return { status: "parent_mismatch", reason: "tip_anchor_hash_mismatch" };
    }
    if (prevHdr !== null && hdr.parentHash !== prevHdr.hash) {
      await recordError("tip_parent_hash_mismatch");
      return { status: "parent_mismatch", reason: "tip_parent_hash_mismatch" };
    }
    walkedHeaders.set(h.toString(), hdr);
    prevHdr = hdr;
  }

  // Scan unconfirmed logs across (walkStart, latest.number] (or [walkStart, latest.number] when no served_block yet).
  const scanFrom = expectedServedBlock !== null && walkStart < latest.number ? walkStart + 1n : walkStart;
  let recordedHolds = 0;

  if (scanFrom <= latest.number && (expectedServedBlock === null || latest.number > expectedServedBlock)) {
    const targets: readonly { readonly kind: "directory" | "posts"; readonly address: Address; readonly start: bigint }[] = [
      { kind: "directory", address: config.directory.address, start: dirStart },
      { kind: "posts", address: config.posts.address, start: postsStart },
    ];
    for (const target of targets) {
      if (latest.number < target.start) continue;
      if (!checkBudget()) {
        await recordError("tip_pass_duration_exceeded");
        return { status: "stale_pass", reason: "tip_pass_duration_exceeded" };
      }
      const from = scanFrom > target.start ? scanFrom : target.start;
      let ranges;
      try {
        ranges = await scanLogsAdaptive(
          from,
          latest.number,
          (f, t) => source.getLogs({ address: target.address, fromBlock: f, toBlock: t }),
          { ...options?.scanOptions, expectedAddress: target.address },
        );
      } catch (error) {
        const code = error instanceof AggregateError ? error.code : "tip_logs_fetch_failed";
        await recordError(code);
        return { status: "parent_mismatch", reason: code };
      }
      for (const r of ranges) {
        for (const log of r.logs) {
          if (log.address.toLowerCase() !== target.address.toLowerCase()) {
            await recordError("tip_log_emitter_mismatch");
            return { status: "parent_mismatch", reason: "tip_log_emitter_mismatch" };
          }
          const hdr = walkedHeaders.get(log.blockNumber.toString());
          if (hdr === undefined || hdr.hash !== log.blockHash) {
            await recordError("tip_log_header_mismatch");
            return { status: "parent_mismatch", reason: "tip_log_header_mismatch" };
          }
          let extracted;
          try {
            extracted = extractAdverseHoldFromTipLog(target.kind, {
              topics: log.topics,
              data: log.data,
            });
          } catch (error) {
            const code = error instanceof AggregateError ? error.code : "tip_log_decode_failed";
            await recordError(code);
            return { status: "parent_mismatch", reason: code };
          }
          if (extracted === null) continue;
          // Fence each immediate adverse hold against current reconciliation_version and served anchor
          // so a pass suspended across rollback/recovery can never reinstate an orphan hold (PR2-R2 #8).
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
            expectedReconciliationVersion: expectedVersion,
            expectedServedBlock,
            expectedServedBlockHash,
          });
          if (rec.fenced === true) {
            return { status: "stale_pass", reason: "deployment_fenced_or_frozen" };
          }
          if (rec.created) recordedHolds++;
        }
      }
    }
  }

  // Revalidate BOTH observed tip AND served anchor AFTER scanning logs to catch empty-log
  // same-height branch replacements (Finding 11).
  let liveTipAfter: RpcBlockHeader | null;
  let liveAnchorAfter: RpcBlockHeader | null;
  try {
    [liveTipAfter, liveAnchorAfter] = await Promise.all([
      source.getBlockByNumber(latest.number),
      expectedServedBlock !== null ? source.getBlockByNumber(expectedServedBlock) : Promise.resolve(null),
    ]);
  } catch {
    await recordError("tip_revalidation_fetch_failed");
    return { status: "parent_mismatch", reason: "tip_revalidation_fetch_failed" };
  }
  if (liveTipAfter === null || liveTipAfter.hash !== latest.hash || liveTipAfter.parentHash !== latest.parentHash) {
    await recordError("tip_replaced_during_scan");
    return { status: "parent_mismatch", reason: "tip_replaced_during_scan" };
  }
  if (
    expectedServedBlock !== null &&
    expectedServedBlockHash !== null &&
    (liveAnchorAfter === null || liveAnchorAfter.hash !== expectedServedBlockHash)
  ) {
    await recordError("tip_anchor_replaced_during_scan");
    return { status: "parent_mismatch", reason: "tip_anchor_replaced_during_scan" };
  }

  // Bound total pass duration so a slow pass cannot renew freshness from a stale observation (Finding 11).
  if (!checkBudget()) {
    await recordError("tip_pass_duration_exceeded");
    return { status: "stale_pass", reason: "tip_pass_duration_exceeded" };
  }

  // Advance tip_watcher_state.last_ok_at stamped to pre-walk observedAtMs strictly fenced against
  // concurrent/newer passes, served anchor drift, height regression, and freeze/reconciliation_version.
  const upd = await updateTipWatcherState(pool, {
    deploymentId: config.deploymentId,
    expectedReconciliationVersion: expectedVersion,
    expectedServedBlock,
    expectedServedBlockHash,
    expectedPriorLastOkMs,
    observedTipBlock: latest.number,
    observedTipHash: latest.hash,
    coveredFromBlock: anchorBlock,
    ok: true,
    lastError: null,
    observedAtMs,
  });
  if (!upd.updated) {
    if (upd.reason === "deployment_fenced_or_frozen") {
      return { status: "frozen" };
    }
    return { status: "stale_pass", reason: upd.reason ?? "stale_watcher_pass" };
  }

  return {
    status: "ok",
    observedTipBlock: latest.number,
    observedTipHash: latest.hash,
    coveredFromBlock: anchorBlock,
    observedAtMs,
    recordedHolds,
  };
}
