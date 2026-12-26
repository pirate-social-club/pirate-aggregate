// Community discovery poller + background author, song-artwork & community-image hydration:
// - Enforces single active poll per (deploymentId, communityId) both in-process and via shared DB lease;
// - Checks exact CommunityEligibilityInput with real proof-bound revisions & moderation_overrides;
// - Reauthorizes BEFORE every HTTP page AND resamples trusted clock AFTER acquiring DB locks;
// - Immediately invalidates active generation on HTTP 200 binding/generation mismatch OR malformation
//   (guarded by maxResponseVersion so older replies never revoke newer state);
// - Hydrates /api/public/authors matching pinned pirate-operators wire rules
//   (/api/public/authors/<id>/media/{avatar,cover}/<64-hex>.png, 80/2000 Unicode code points,
//   safe-integer revision, ordered omission tombstones via monotonic pollSeq);
// - Reauthorizes before EACH sequential community image fetch (avatar.jpg, cover.jpg);
// - Enforces the shared evaluatePostVisibility artwork predicate before fetch AND under lock.

import { randomUUID } from "node:crypto";
import type { Address, Hex } from "viem";
import {
  DiscoveryBindingError,
  SNAPSHOT_LIFETIME_MS,
  validateDiscoveryResponse,
  type ExpectedDiscoveryBinding,
} from "../core/discovery.ts";
import { evaluateCommunityEligibility } from "../core/eligibility.ts";
import {
  AggregateError,
  assertValidUnicodeNoNul,
  HEX_BYTES32_RE,
  insist,
  parseStrictJson,
  requireBytes32,
  requireExactKeys,
  requireFiniteInt,
  sha256Hex,
} from "../core/identity.ts";
import { validateImageBytes } from "../core/media-probe.ts";
import {
  allocateAuthorPollSeq,
  checkSongArtworkEligible,
  clearCommunityImageBlob,
  commitCommunityImageBlob,
  commitSongArtworkBlob,
  invalidateCommunityDiscovery,
  releaseWorkerLease,
  authorizeDiscoveryPage,
  stageDiscoveryDeltaPage,
  stageDiscoverySnapshotPage,
  tryAcquireWorkerLease,
  upsertCommunityAuthors,
  type PgPool,
} from "../db/store.ts";
import type { EgressClient } from "../net/egress.ts";
import type { BlobStorageAdapter } from "./hydrator.ts";

const MAX_DISCOVERY_RESPONSE_BYTES = 1024 * 1024;
const MAX_COMMUNITY_IMAGE_BYTES = 1024 * 1024;
const MAX_SONG_ARTWORK_BYTES = 2 * 1024 * 1024;
const MAX_AUTHORS_RESPONSE_BYTES = 256 * 1024;
const MAX_AUTHORS_PER_REQUEST = 32;
const MAX_EGRESS_URL_CHARS = 2048;
const PROFILE_CONTROL_CHAR_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/u;

export type CommunityPollOutcome =
  | { readonly status: "skipped_in_flight" }
  | { readonly status: "skipped_ineligible"; readonly reason: string }
  | { readonly status: "ok"; readonly mode: "snapshot" | "delta"; readonly generation: string; readonly seq: bigint }
  | { readonly status: "error"; readonly code: string; readonly message: string };

export interface CommunityDiscoveryPoller {
  pollCommunity(input: {
    readonly pool: PgPool;
    readonly deploymentId: string;
    readonly communityId: Hex;
    readonly clock?: () => number;
    readonly timeoutMs?: number;
    readonly maxSnapshotPages?: number;
    readonly maxDeltaPages?: number;
  }): Promise<CommunityPollOutcome>;
}

interface ActivePollContext {
  readonly checkedAtMs: number;
  readonly httpsDeadlineMs: number;
  readonly binding: ExpectedDiscoveryBinding;
  readonly existingState: {
    readonly verifiedOrigin: string;
    readonly boundConfigRev: bigint;
    readonly boundConfigSha256: Hex;
    readonly boundControllerRev: bigint;
    readonly boundOriginRev: bigint;
    readonly installationId: Hex;
    readonly generation: string;
    readonly activeSeq: bigint;
    readonly responseVersion: bigint;
    readonly grantExpiresAtMs: number;
    readonly resyncRequired: boolean;
    readonly pictureBinding: string | null;
    readonly displayJson: { avatarUrl?: string | null; coverUrl?: string | null };
  } | null;
}

async function loadEligibleCommunityPollContext(
  pool: PgPool,
  deploymentId: string,
  communityId: Hex,
  clock: () => number,
): Promise<{ readonly ok: true; readonly ctx: ActivePollContext } | { readonly ok: false; readonly reason: string }> {
  const depRes = await pool.query<{
    chain_id: string;
    is_testnet: boolean;
    enabled: boolean;
    directory_address: Address;
    posts_address: Address;
    reconciliation_version: string;
    served_block_ts: string | null;
    freeze_reason: string | null;
    max_safe_age_seconds: number;
    max_watcher_stale_seconds: number;
    watcher_last_ok_ms: string | null;
  }>(
    `SELECT d.chain_id::text AS chain_id,
            d.is_testnet,
            d.enabled,
            d.directory_address,
            d.posts_address,
            d.reconciliation_version::text AS reconciliation_version,
            d.served_block_ts::text AS served_block_ts,
            d.freeze_reason,
            d.max_safe_age_seconds,
            d.max_watcher_stale_seconds,
            FLOOR(EXTRACT(EPOCH FROM tw.last_ok_at) * 1000)::bigint::text AS watcher_last_ok_ms
       FROM deployments d
       JOIN tip_watcher_state tw ON tw.deployment_id = d.deployment_id
      WHERE d.deployment_id = $1`,
    [deploymentId],
  );
  if (depRes.rowCount !== 1) return { ok: false, reason: "deployment_not_found" };
  const dep = depRes.rows[0]!;
  if (dep.served_block_ts === null || dep.watcher_last_ok_ms === null) {
    return { ok: false, reason: "deployment_not_ready" };
  }

  const commRes = await pool.query<{
    installation_id: Hex;
    origin_url: string | null;
    origin_revision: string;
    controller_revision: string;
    config_revision: string;
    config_sha256: Hex | null;
    listed_at_block: boolean;
    policy_state: "ok" | "pending" | "invalid";
    web2_verified_at_block: boolean;
    web2_accepted_gen: string;
    web2_observed_at: string | null;
    web2_valid_until: string | null;
    web2_bound_origin_rev: string;
    web2_bound_controller_rev: string;
    hns_verified_at_block: boolean;
    hns_accepted_gen: string;
    hns_observed_at: string | null;
    hns_valid_until: string | null;
    hns_bound_controller_rev: string;
    hns_registry_valid: boolean;
  }>(
    `SELECT installation_id, origin_url, origin_revision::text AS origin_revision,
            controller_revision::text AS controller_revision,
            config_revision::text AS config_revision, config_sha256,
            listed_at_block, policy_state,
            web2_verified_at_block, web2_accepted_gen::text AS web2_accepted_gen,
            web2_observed_at::text AS web2_observed_at, web2_valid_until::text AS web2_valid_until,
            web2_bound_origin_rev::text AS web2_bound_origin_rev,
            web2_bound_controller_rev::text AS web2_bound_controller_rev,
            hns_verified_at_block, hns_accepted_gen::text AS hns_accepted_gen,
            hns_observed_at::text AS hns_observed_at, hns_valid_until::text AS hns_valid_until,
            hns_bound_controller_rev::text AS hns_bound_controller_rev,
            hns_registry_valid
       FROM communities
      WHERE deployment_id = $1 AND community_id = $2`,
    [deploymentId, communityId],
  );
  if (commRes.rowCount !== 1) return { ok: false, reason: "community_not_found" };
  const comm = commRes.rows[0]!;
  if (comm.policy_state !== "ok" || comm.origin_url === null || comm.config_sha256 === null) {
    return { ok: false, reason: "policy_not_ready" };
  }

  const authRes = await pool.query<{
    proof_type: "web2" | "hns";
    generation: string;
    invalidated_at: string;
  }>(
    `SELECT proof_type, generation::text AS generation, invalidated_at::text AS invalidated_at
       FROM proof_authorities
      WHERE deployment_id = $1`,
    [deploymentId],
  );
  const authMap = new Map(authRes.rows.map((r) => [r.proof_type, r]));
  const web2Auth = authMap.get("web2");
  const hnsAuth = authMap.get("hns");
  if (!web2Auth) return { ok: false, reason: "web2_authority_missing" };

  const holdsRes = await pool.query<{
    scope_kind: string;
    community_id: string | null;
    proof_type: string | null;
  }>(
    `SELECT scope_kind, community_id, proof_type
       FROM adverse_holds
      WHERE deployment_id = $1
        AND cleared_at IS NULL
        AND (
          scope_kind = 'deployment'
          OR (scope_kind = 'community' AND community_id = $2)
          OR (scope_kind = 'proof_type' AND (community_id IS NULL OR community_id = $2))
        )`,
    [deploymentId, communityId],
  );
  const hasCommunityOrDeploymentHold = holdsRes.rows.some(
    (h) => h.scope_kind === "deployment" || h.scope_kind === "community",
  );
  const hasWeb2Hold = holdsRes.rows.some((h) => h.scope_kind === "proof_type" && h.proof_type === "web2");
  const hasHnsHold = holdsRes.rows.some((h) => h.scope_kind === "proof_type" && h.proof_type === "hns");

  const modRes = await pool.query(
    `SELECT 1 FROM moderation_overrides
      WHERE deployment_id = $1
        AND scope_kind = 'community'
        AND community_id = $2
        AND action = 'hide'
        AND cleared_at IS NULL
      LIMIT 1`,
    [deploymentId, communityId],
  );
  const hasCommunityHideOverride = (modRes.rowCount ?? 0) > 0;

  const originRev = BigInt(comm.origin_revision);
  const ctrlRev = BigInt(comm.controller_revision);
  const checkedAtMs = clock();
  const elig = evaluateCommunityEligibility({
    deployment: {
      enabled: dep.enabled,
      frozen: dep.freeze_reason !== null,
      servedBlockTsSec: Number(dep.served_block_ts),
      maxSafeAgeSeconds: dep.max_safe_age_seconds,
      tipWatcherLastOkAtMs: Number(dep.watcher_last_ok_ms),
      maxWatcherStaleSeconds: dep.max_watcher_stale_seconds,
    },
    listedAtBlock: comm.listed_at_block,
    policyState: comm.policy_state,
    currentOriginRevision: originRev,
    currentControllerRevision: ctrlRev,
    hasCommunityOrDeploymentHold,
    hasCommunityHideOverride,
    web2Authority: {
      generation: BigInt(web2Auth.generation),
      invalidatedAtSec: Number(web2Auth.invalidated_at),
    },
    web2Proof: {
      verifiedAtBlock: comm.web2_verified_at_block,
      acceptedGeneration: BigInt(comm.web2_accepted_gen),
      observedAtSec: comm.web2_observed_at !== null ? Number(comm.web2_observed_at) : null,
      validUntilSec: comm.web2_valid_until !== null ? Number(comm.web2_valid_until) : null,
      boundOriginRevision: BigInt(comm.web2_bound_origin_rev),
      boundControllerRevision: BigInt(comm.web2_bound_controller_rev),
      activeHold: hasWeb2Hold,
    },
    hnsAuthority: hnsAuth
      ? { generation: BigInt(hnsAuth.generation), invalidatedAtSec: Number(hnsAuth.invalidated_at) }
      : { generation: 1n, invalidatedAtSec: 0 },
    hnsProof: {
      verifiedAtBlock: comm.hns_verified_at_block,
      acceptedGeneration: BigInt(comm.hns_accepted_gen),
      observedAtSec: comm.hns_observed_at !== null ? Number(comm.hns_observed_at) : null,
      validUntilSec: comm.hns_valid_until !== null ? Number(comm.hns_valid_until) : null,
      boundControllerRevision: BigInt(comm.hns_bound_controller_rev),
      activeHold: hasHnsHold,
      registryValid: comm.hns_registry_valid,
    },
    nowMs: checkedAtMs,
  });

  if (elig.status !== "eligible_https" || elig.httpsDeadlineMs === null) {
    return { ok: false, reason: elig.status };
  }

  const stateRes = await pool.query<{
    verified_origin: string;
    bound_config_rev: string;
    bound_config_sha256: Hex;
    bound_controller_rev: string;
    bound_origin_rev: string;
    installation_id: Hex;
    generation: string;
    active_seq: string;
    response_version: string;
    grant_expires_at_ms: string;
    resync_required: boolean;
    picture_binding: string | null;
    display_json: { avatarUrl?: string | null; coverUrl?: string | null };
  }>(
    `SELECT verified_origin, bound_config_rev::text AS bound_config_rev, bound_config_sha256,
            bound_controller_rev::text AS bound_controller_rev, bound_origin_rev::text AS bound_origin_rev,
            installation_id, generation, active_seq::text AS active_seq,
            response_version::text AS response_version,
            grant_expires_at_ms::text AS grant_expires_at_ms,
            resync_required, display_json,
            to_jsonb(community_discovery_state)->>'picture_binding' AS picture_binding
       FROM community_discovery_state
      WHERE deployment_id = $1 AND community_id = $2`,
    [deploymentId, communityId],
  );

  const binding: ExpectedDiscoveryBinding = {
    deploymentId,
    reconciliationVersion: BigInt(dep.reconciliation_version),
    chainId: Number(dep.chain_id),
    isTestnet: dep.is_testnet,
    directoryAddress: dep.directory_address,
    postsAddress: dep.posts_address,
    communityId,
    installationId: comm.installation_id,
    configurationRevision: BigInt(comm.config_revision),
    configurationSha256: comm.config_sha256,
    controllerRevision: ctrlRev,
    originRevision: originRev,
    canonicalOrigin: comm.origin_url,
  };

  const existingRow = stateRes.rowCount === 1 ? stateRes.rows[0]! : null;
  return {
    ok: true,
    ctx: {
      checkedAtMs,
      httpsDeadlineMs: elig.httpsDeadlineMs,
      binding,
      existingState: existingRow
        ? {
            verifiedOrigin: existingRow.verified_origin,
            boundConfigRev: BigInt(existingRow.bound_config_rev),
            boundConfigSha256: existingRow.bound_config_sha256,
            boundControllerRev: BigInt(existingRow.bound_controller_rev),
            boundOriginRev: BigInt(existingRow.bound_origin_rev),
            installationId: existingRow.installation_id,
            generation: existingRow.generation,
            activeSeq: BigInt(existingRow.active_seq),
            responseVersion: BigInt(existingRow.response_version),
            grantExpiresAtMs: Number(existingRow.grant_expires_at_ms),
            resyncRequired: existingRow.resync_required,
            pictureBinding: existingRow.picture_binding,
            displayJson: existingRow.display_json,
          }
        : null,
    },
  };
}

function stateBindingMatches(
  existing: NonNullable<ActivePollContext["existingState"]>,
  binding: ExpectedDiscoveryBinding,
): boolean {
  return (
    existing.verifiedOrigin === binding.canonicalOrigin &&
    existing.boundConfigRev === binding.configurationRevision &&
    existing.boundConfigSha256 === binding.configurationSha256 &&
    existing.boundControllerRev === binding.controllerRevision &&
    existing.boundOriginRev === binding.originRevision &&
    existing.installationId === binding.installationId
  );
}

function sameExpectedBinding(a: ExpectedDiscoveryBinding, b: ExpectedDiscoveryBinding): boolean {
  return (
    a.deploymentId === b.deploymentId &&
    a.reconciliationVersion === b.reconciliationVersion &&
    a.chainId === b.chainId &&
    a.isTestnet === b.isTestnet &&
    a.directoryAddress === b.directoryAddress &&
    a.postsAddress === b.postsAddress &&
    a.communityId === b.communityId &&
    a.installationId === b.installationId &&
    a.configurationRevision === b.configurationRevision &&
    a.configurationSha256 === b.configurationSha256 &&
    a.controllerRevision === b.controllerRevision &&
    a.originRevision === b.originRevision &&
    a.canonicalOrigin === b.canonicalOrigin
  );
}

const HTTP_200_INVALIDATION_CODES = new Set([
  "binding_chain_mismatch",
  "binding_directory_mismatch",
  "binding_posts_mismatch",
  "binding_community_mismatch",
  "binding_installation_mismatch",
  "binding_config_rev_mismatch",
  "binding_config_hash_mismatch",
  "binding_controller_rev_mismatch",
  "binding_origin_rev_mismatch",
  "binding_origin_mismatch",
  "binding_malformed",
  "generation_mismatch",
  "generation_malformed",
  "delta_since_mismatch",
  "delta_meta_mismatch",
  "delta_meta_missing",
  "stale_generation",
  "conflicting_delta_event",
  "discovery_resync_required",
]);

function shouldInvalidateOnHttp200Error(error: unknown): boolean {
  if (error instanceof DiscoveryBindingError) return true;
  return error instanceof AggregateError && HTTP_200_INVALIDATION_CODES.has(error.code);
}

/**
 * Creates a discovery poller enforcing at most one active poll per (deploymentId, communityId)
 * both in-process and across instances via worker_leases (SPEC.md:31,823; PR2-R2 #9).
 */
export function createDiscoveryPoller(options: {
  readonly egress: EgressClient;
  readonly clock?: () => number;
  readonly workerOwnerId?: string;
}): CommunityDiscoveryPoller {
  const inFlight = new Set<string>();
  const defaultClock = options.clock ?? (() => Date.now());
  const ownerId = options.workerOwnerId ?? `poller-${randomUUID()}`;

  async function fetchPage(
    pool: PgPool,
    binding: ExpectedDiscoveryBinding,
    clock: () => number,
    lease: { readonly leaseKey: string; readonly ownerId: string; readonly ttlMs: number },
    url: string,
    timeoutMs: number,
  ) {
    const { checkedAt, httpsDeadlineMs, expiresAt } = await authorizeDiscoveryPage(pool, binding, lease, clock);
    const now = clock();
    insist(now >= checkedAt, "discovery_clock_regressed", "Clock regressed before dispatch", 409);
    insist(now < httpsDeadlineMs, "community_not_eligible_for_discovery", "HTTPS permission expired before dispatch", 409);
    insist(now + timeoutMs < expiresAt, "worker_lease_lost", "Insufficient lease time for discovery request", 409);
    return options.egress.fetch({
      url,
      policy: { kind: "community", verifiedOrigin: binding.canonicalOrigin },
      maxBytes: MAX_DISCOVERY_RESPONSE_BYTES,
      timeoutMs,
    });
  }

  async function runFullSnapshotAndCatchUp(
    pool: PgPool,
    binding: ExpectedDiscoveryBinding,
    nowFn: () => number,
    timeoutMs: number,
    maxSnapshotPages: number,
    maxDeltaPages: number,
    lease: { readonly leaseKey: string; readonly ownerId: string; readonly ttlMs: number },
  ): Promise<{ readonly generation: string; readonly seq: bigint }> {
    let startedAtMs: number | null = null;
    let attemptId: string | undefined;
    let expectedOffset = 0;
    let expectedGeneration: string | undefined;
    let expectedSnapshotId: string | undefined;
    let expectedBaseSeq: bigint | undefined;
    let lastResponseVersion: bigint | undefined;
    let cursor: string | null = null;
    let pages = 0;

    while (true) {
      pages++;
      insist(pages <= maxSnapshotPages, "snapshot_page_limit_exceeded", "Snapshot exceeded max page cap", 502);

      const url =
        cursor === null
          ? `${binding.canonicalOrigin}/api/public/discovery/v1?mode=snapshot&limit=100`
          : `${binding.canonicalOrigin}/api/public/discovery/v1?mode=snapshot&snapshotId=${encodeURIComponent(expectedSnapshotId!)}&cursor=${encodeURIComponent(cursor)}&limit=100`;

      const res = await fetchPage(pool, binding, nowFn, lease, url, timeoutMs);
      // Sample receipt timestamp AFTER HTTP response completes (Finding 12).
      const recvMs = nowFn();
      if (startedAtMs === null) startedAtMs = recvMs;
      insist(recvMs >= startedAtMs, "discovery_clock_regressed", "Clock regressed during snapshot", 409);
      insist(recvMs - startedAtMs <= SNAPSHOT_LIFETIME_MS, "snapshot_window_expired", "Snapshot exceeded 60s window", 409);

      if (res.status === 409) {
        throw new AggregateError("discovery_resync_required", "Snapshot invalidated by producer (409)", 409);
      }
      insist(res.status === 200, "discovery_http_error", `Snapshot returned HTTP ${res.status}`, 502);

      const validated = validateDiscoveryResponse(res.body, {
        expectedBinding: binding,
        receivedAtMs: recvMs,
        expectedOffset,
        ...(expectedGeneration !== undefined ? { expectedGeneration } : {}),
        ...(expectedSnapshotId !== undefined ? { expectedSnapshotId } : {}),
        ...(lastResponseVersion !== undefined ? { previousResponseVersion: lastResponseVersion } : {}),
      });
      insist(validated.mode === "snapshot", "unexpected_discovery_mode", "Expected snapshot response", 400);
      if (expectedBaseSeq !== undefined) {
        insist(validated.baseSeq === expectedBaseSeq, "snapshot_base_seq_changed", "Snapshot baseSeq changed across pages", 409);
      }

      const stageNowMs = nowFn();
      insist(stageNowMs >= recvMs, "discovery_clock_regressed", "Clock regressed before staging snapshot page", 409);
      const staged = await stageDiscoverySnapshotPage(pool, validated, {
        enforceEligibilityAtMs: stageNowMs,
        clock: nowFn,
        expectedLease: { leaseKey: lease.leaseKey, ownerId: lease.ownerId },
      });
      attemptId = staged.attemptId;
      expectedGeneration = validated.generation;
      expectedSnapshotId = validated.snapshotId;
      expectedBaseSeq = validated.baseSeq;
      lastResponseVersion = validated.responseVersion;
      expectedOffset += validated.posts.length;

      if (validated.complete) {
        break;
      }
      insist(validated.nextCursor !== null, "snapshot_missing_cursor", "Incomplete snapshot missing nextCursor", 400);
      cursor = validated.nextCursor;
    }

    // Mandatory delta catch-up starting at since = baseSeq before committing snapshot atomically.
    let since = expectedBaseSeq!;
    let chainId: string | undefined;
    let deltaPages = 0;

    while (true) {
      deltaPages++;
      insist(deltaPages <= maxDeltaPages, "delta_page_limit_exceeded", "Catch-up delta exceeded max page cap", 502);

      const url = `${binding.canonicalOrigin}/api/public/discovery/v1?mode=delta&generation=${encodeURIComponent(expectedGeneration!)}&since=${since.toString()}&limit=200`;
      const res = await fetchPage(pool, binding, nowFn, lease, url, timeoutMs);
      const recvMs = nowFn();
      insist(
        startedAtMs !== null && recvMs >= startedAtMs && recvMs - startedAtMs <= SNAPSHOT_LIFETIME_MS,
        "snapshot_window_expired",
        "Snapshot catch-up exceeded 60s window",
        409,
      );

      if (res.status === 409) {
        throw new AggregateError("discovery_resync_required", "Catch-up delta returned 409", 409);
      }
      insist(res.status === 200, "discovery_http_error", `Catch-up delta returned HTTP ${res.status}`, 502);

      const validated = validateDiscoveryResponse(res.body, {
        expectedBinding: binding,
        receivedAtMs: recvMs,
        expectedOffset: 0,
        expectedGeneration: expectedGeneration!,
        expectedSince: since,
        previousResponseVersion: lastResponseVersion!,
      });
      insist(validated.mode === "delta", "unexpected_discovery_mode", "Expected delta response", 400);

      const promoteNowMs = nowFn();
      insist(promoteNowMs >= recvMs, "discovery_clock_regressed", "Clock regressed before snapshot promotion", 409);
      insist(
        promoteNowMs - startedAtMs <= SNAPSHOT_LIFETIME_MS,
        "snapshot_window_expired",
        "Snapshot expired before promotion",
        409,
      );
      const staged = await stageDiscoveryDeltaPage(pool, {
        page: validated,
        ...(chainId !== undefined ? { chainId } : {}),
        attemptId: attemptId!,
        nowMs: promoteNowMs,
        receivedAtMs: recvMs,
        clock: nowFn,
        enforceEligibility: true,
        expectedLease: { leaseKey: lease.leaseKey, ownerId: lease.ownerId },
      });
      chainId = staged.chainId;
      since = validated.seq;
      lastResponseVersion = validated.responseVersion;

      if (staged.committed) {
        return { generation: validated.generation, seq: validated.seq };
      }
    }
  }

  async function runSteadyDelta(
    pool: PgPool,
    binding: ExpectedDiscoveryBinding,
    existing: NonNullable<ActivePollContext["existingState"]>,
    nowFn: () => number,
    timeoutMs: number,
    maxDeltaPages: number,
    lease: { readonly leaseKey: string; readonly ownerId: string; readonly ttlMs: number },
  ): Promise<
    | { readonly resyncNeeded: true }
    | { readonly resyncNeeded: false; readonly generation: string; readonly seq: bigint }
  > {
    let since = existing.activeSeq;
    let lastResponseVersion = existing.responseVersion;
    let chainId: string | undefined;
    let deltaPages = 0;

    while (true) {
      deltaPages++;
      insist(deltaPages <= maxDeltaPages, "delta_page_limit_exceeded", "Steady delta exceeded max page cap", 502);

      const url = `${binding.canonicalOrigin}/api/public/discovery/v1?mode=delta&generation=${encodeURIComponent(existing.generation)}&since=${since.toString()}&limit=200`;
      const res = await fetchPage(pool, binding, nowFn, lease, url, timeoutMs);
      const recvMs = nowFn();

      if (res.status === 409) {
        await invalidateCommunityDiscovery(pool, {
          expectedLease: { ...lease, clock: nowFn },
          deploymentId: binding.deploymentId,
          communityId: binding.communityId,
          expectedGeneration: existing.generation,
          minReconciliationVersion: binding.reconciliationVersion,
          maxResponseVersion: lastResponseVersion,
          reason: "discovery_resync_required",
        });
        return { resyncNeeded: true };
      }
      insist(res.status === 200, "discovery_http_error", `Delta returned HTTP ${res.status}`, 502);

      let validated;
      try {
        validated = validateDiscoveryResponse(res.body, {
          expectedBinding: binding,
          receivedAtMs: recvMs,
          expectedOffset: 0,
          expectedGeneration: existing.generation,
          expectedSince: since,
          previousResponseVersion: lastResponseVersion,
        });
        insist(validated.mode === "delta", "unexpected_discovery_mode", "Expected delta response", 400);
      } catch (error) {
        if (shouldInvalidateOnHttp200Error(error)) {
          const reason = error instanceof AggregateError ? error.code : "binding_malformed";
          await invalidateCommunityDiscovery(pool, {
            expectedLease: { ...lease, clock: nowFn },
            deploymentId: binding.deploymentId,
            communityId: binding.communityId,
            expectedGeneration: existing.generation,
            minReconciliationVersion: binding.reconciliationVersion,
            maxResponseVersion: lastResponseVersion,
            reason,
          });
          return { resyncNeeded: true };
        }
        throw error;
      }

      try {
        const commitNowMs = nowFn();
        insist(commitNowMs >= recvMs, "discovery_clock_regressed", "Clock regressed before steady delta commit", 409);
        const staged = await stageDiscoveryDeltaPage(pool, {
          page: validated,
          ...(chainId !== undefined ? { chainId } : {}),
          nowMs: commitNowMs,
          receivedAtMs: recvMs,
          clock: nowFn,
          enforceEligibility: true,
          expectedLease: { leaseKey: lease.leaseKey, ownerId: lease.ownerId },
        });
        chainId = staged.chainId;
        since = validated.seq;
        lastResponseVersion = validated.responseVersion;

        if (staged.committed) {
          return { resyncNeeded: false, generation: validated.generation, seq: validated.seq };
        }
      } catch (error) {
        if (shouldInvalidateOnHttp200Error(error)) {
          const reason = error instanceof AggregateError ? error.code : "binding_malformed";
          await invalidateCommunityDiscovery(pool, {
            expectedLease: { ...lease, clock: nowFn },
            deploymentId: binding.deploymentId,
            communityId: binding.communityId,
            expectedGeneration: existing.generation,
            minReconciliationVersion: binding.reconciliationVersion,
            maxResponseVersion: lastResponseVersion,
            reason,
          });
          return { resyncNeeded: true };
        }
        throw error;
      }
    }
  }

  return {
    async pollCommunity(input) {
      const lockKey = `${input.deploymentId}:${input.communityId}`;
      // Reserve the local in-flight key SYNCHRONOUSLY before ANY await so two simultaneous
      // calls on the same poller instance can never both enter (PR2-R3 #7).
      if (inFlight.has(lockKey)) {
        return { status: "skipped_in_flight" };
      }
      inFlight.add(lockKey);
      const nowFn = input.clock ?? defaultClock;
      const timeoutMs = input.timeoutMs ?? 8_000;
      const leaseKey = `discovery_poll:${lockKey}`;
      // Unique token per attempt + TTL covering the full 60s snapshot window + renewal per page (PR2-R3 #7, Neon-R3 #5).
      const attemptOwner = `${ownerId}:${randomUUID()}`;
      const leaseTtlMs = Math.max(timeoutMs * 2, SNAPSHOT_LIFETIME_MS + timeoutMs);
      let acquiredLease = false;
      try {
        acquiredLease = await tryAcquireWorkerLease(input.pool, {
          leaseKey,
          ownerId: attemptOwner,
          nowMs: nowFn(),
          ttlMs: leaseTtlMs,
        });
        if (!acquiredLease) {
          return { status: "skipped_in_flight" };
        }
        const lease = { leaseKey, ownerId: attemptOwner, ttlMs: leaseTtlMs };
        const maxSnapshotPages = input.maxSnapshotPages ?? 100;
        const maxDeltaPages = input.maxDeltaPages ?? 50;

        const loaded = await loadEligibleCommunityPollContext(
          input.pool,
          input.deploymentId,
          input.communityId,
          nowFn,
        );
        if (!loaded.ok) {
          return { status: "skipped_ineligible", reason: loaded.reason };
        }
        const { binding, existingState } = loaded.ctx;

        const needsSnapshot =
          existingState === null ||
          existingState.resyncRequired ||
          !stateBindingMatches(existingState, binding);

        if (!needsSnapshot) {
          const deltaRes = await runSteadyDelta(
            input.pool,
            binding,
            existingState,
            nowFn,
            timeoutMs,
            maxDeltaPages,
            lease,
          );
          if (!deltaRes.resyncNeeded) {
            return { status: "ok", mode: "delta", generation: deltaRes.generation, seq: deltaRes.seq };
          }
        }

        const snapRes = await runFullSnapshotAndCatchUp(
          input.pool,
          binding,
          nowFn,
          timeoutMs,
          maxSnapshotPages,
          maxDeltaPages,
          lease,
        );
        return { status: "ok", mode: "snapshot", generation: snapRes.generation, seq: snapRes.seq };
      } catch (error) {
        const code = error instanceof AggregateError ? error.code : "discovery_poll_failed";
        const message = error instanceof Error ? error.message : "Discovery poll failed";
        if (acquiredLease && code !== "worker_lease_lost") {
          await input.pool.query(
            `UPDATE community_discovery_state SET last_error = $3
              WHERE deployment_id = $1 AND community_id = $2
                AND EXISTS (SELECT 1 FROM worker_leases WHERE lease_key = $4 AND owner_id = $5
                            AND expires_at_ms > $6 FOR SHARE)`,
            [input.deploymentId, input.communityId, code, leaseKey, attemptOwner, nowFn()],
          ).catch(() => {});
        }
        return { status: "error", code, message };
      } finally {
        inFlight.delete(lockKey);
        if (acquiredLease) {
          await releaseWorkerLease(input.pool, leaseKey, attemptOwner).catch(() => {});
        }
      }
    },
  };
}

function buildAuthorBatches(canonicalOrigin: string, uniqueIds: readonly Hex[]): Hex[][] {
  const prefixLen = `${canonicalOrigin}/api/public/authors?ids=`.length;
  // Each bytes32 ID is 66 chars + 1 comma (except the first).
  const maxByUrl = Math.floor((MAX_EGRESS_URL_CHARS - prefixLen + 1) / 67);
  const batchSize = Math.max(1, Math.min(MAX_AUTHORS_PER_REQUEST, maxByUrl));
  const batches: Hex[][] = [];
  for (let offset = 0; offset < uniqueIds.length; offset += batchSize) {
    batches.push(uniqueIds.slice(offset, offset + batchSize));
  }
  return batches;
}

function validateProfileTextField(value: unknown, maxCodePoints: number, code: string): string | null {
  if (value === null) return null;
  insist(typeof value === "string", code);
  insist(value.length > 0 && value.length <= maxCodePoints * 2 && value.trim() === value, code);
  assertValidUnicodeNoNul(value, code);
  insist(!PROFILE_CONTROL_CHAR_RE.test(value), code);
  insist([...value].length <= maxCodePoints, code);
  return value;
}

/**
 * Fetches /api/public/authors?ids=... in batches respecting BOTH the 32-ID endpoint cap
 * and the 2048-char URL cap, validating the exact pinned pirate-operators
 * pirate.community-profile-list/1 + pirate.community-profile/1 wire schema
 * (/api/public/authors/<id>/media/{avatar,cover}/<64-hex>.png, 80/2000 Unicode code points,
 * safe-integer revision), allocating a monotonic per-community pollSeq before each fetch so
 * out-of-order completions can neither delete newer profiles nor resurrect deleted ones
 * (Neon #1, PR2-R2 #11).
 */
export async function pollCommunityAuthors(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly communityId: Hex;
    readonly authorIds: readonly Hex[];
    readonly egress: EgressClient;
    readonly clock?: () => number;
    readonly timeoutMs?: number;
  },
): Promise<{ readonly updated: number; readonly deleted: number; readonly skippedReason?: string }> {
  const uniqueIds = [...new Set(input.authorIds.map((id) => requireBytes32(id, "authorId")))];
  if (uniqueIds.length === 0) return { updated: 0, deleted: 0 };
  const nowFn = input.clock ?? Date.now;

  const initial = await loadEligibleCommunityPollContext(pool, input.deploymentId, input.communityId, nowFn);
  if (!initial.ok) return { updated: 0, deleted: 0, skippedReason: initial.reason };
  const { binding, existingState } = initial.ctx;
  if (existingState === null || existingState.resyncRequired || !stateBindingMatches(existingState, binding)) {
    return { updated: 0, deleted: 0, skippedReason: "discovery_not_ready" };
  }
  if (Math.min(initial.ctx.httpsDeadlineMs, existingState.grantExpiresAtMs) <= nowFn()) {
    return { updated: 0, deleted: 0, skippedReason: "discovery_expired" };
  }

  const batches = buildAuthorBatches(binding.canonicalOrigin, uniqueIds);
  let totalUpdated = 0;
  let totalDeleted = 0;

  for (const batch of batches) {
    const preCheck = await loadEligibleCommunityPollContext(pool, input.deploymentId, input.communityId, nowFn);
    if (
      !preCheck.ok ||
      !sameExpectedBinding(preCheck.ctx.binding, binding) ||
      preCheck.ctx.existingState === null ||
      preCheck.ctx.existingState.resyncRequired ||
      preCheck.ctx.existingState.generation !== existingState.generation ||
      Math.min(preCheck.ctx.httpsDeadlineMs, preCheck.ctx.existingState.grantExpiresAtMs) <= nowFn()
    ) {
      return { updated: totalUpdated, deleted: totalDeleted, skippedReason: "eligibility_lost" };
    }

    // Allocate monotonic pollSeq BEFORE the HTTP fetch (checking live eligibility under lock),
    // then reauthorize with fresh time and exact same binding AFTER allocation before issuing HTTP (PR2-R3 #9).
    const pollSeq = await allocateAuthorPollSeq(pool, {
      deploymentId: input.deploymentId,
      communityId: input.communityId,
      expectedReconciliationVersion: binding.reconciliationVersion,
      expectedGeneration: existingState.generation,
      clock: nowFn,
    });
    if (pollSeq === null) {
      return { updated: totalUpdated, deleted: totalDeleted, skippedReason: "discovery_not_ready" };
    }
    const postAllocCheck = await loadEligibleCommunityPollContext(
      pool,
      input.deploymentId,
      input.communityId,
      nowFn,
    );
    if (
      !postAllocCheck.ok ||
      !sameExpectedBinding(postAllocCheck.ctx.binding, binding) ||
      postAllocCheck.ctx.existingState === null ||
      postAllocCheck.ctx.existingState.resyncRequired ||
      postAllocCheck.ctx.existingState.generation !== existingState.generation ||
      Math.min(postAllocCheck.ctx.httpsDeadlineMs, postAllocCheck.ctx.existingState.grantExpiresAtMs) <= nowFn()
    ) {
      return { updated: totalUpdated, deleted: totalDeleted, skippedReason: "eligibility_lost" };
    }

    const url = `${binding.canonicalOrigin}/api/public/authors?ids=${batch.join(",")}`;
    const res = await input.egress.fetch({
      url,
      policy: { kind: "community", verifiedOrigin: binding.canonicalOrigin },
      maxBytes: MAX_AUTHORS_RESPONSE_BYTES,
      timeoutMs: input.timeoutMs ?? 5_000,
    });
    const recvMs = nowFn();
    insist(res.status === 200, "authors_http_error", `Authors endpoint returned HTTP ${res.status}`, 502);

    const parsed = parseStrictJson(res.body, MAX_AUTHORS_RESPONSE_BYTES);
    const root = requireExactKeys(parsed, ["schema", "communityId", "profiles"], "authorProfileList");
    insist(root.schema === "pirate.community-profile-list/1", "invalid_authors_payload");
    insist(root.communityId === binding.communityId, "authors_community_mismatch");
    insist(Array.isArray(root.profiles) && root.profiles.length <= batch.length, "invalid_authors_payload");

    const batchSet = new Set<string>(batch);
    const seenIds = new Set<string>();
    const rows: {
      readonly authorId: Hex;
      readonly profileRevision: number;
      readonly displayName: string | null;
      readonly bio: string | null;
      readonly avatarRef: string | null;
      readonly coverRef: string | null;
      readonly expiresAtMs: number;
    }[] = [];

    for (const rawProfile of root.profiles) {
      const prof = requireExactKeys(
        rawProfile,
        ["schema", "communityId", "authorId", "revision", "displayName", "bio", "avatarRef", "coverRef"],
        "publicProfile",
      );
      insist(prof.schema === "pirate.community-profile/1", "invalid_author_entry");
      insist(prof.communityId === binding.communityId, "author_community_mismatch");
      insist(
        typeof prof.authorId === "string" &&
          HEX_BYTES32_RE.test(prof.authorId) &&
          batchSet.has(prof.authorId) &&
          !seenIds.has(prof.authorId),
        "unexpected_author_id",
      );
      const authorId = prof.authorId as Hex;
      seenIds.add(authorId);
      const profileRevision = requireFiniteInt(prof.revision, 0, Number.MAX_SAFE_INTEGER, "profile.revision");

      const displayName = validateProfileTextField(prof.displayName, 80, "invalid_author_display_name");
      const bio = validateProfileTextField(prof.bio, 2000, "invalid_author_bio");

      const avatarRe = new RegExp(`^/api/public/authors/${authorId}/media/avatar/[0-9a-f]{64}\\.png$`);
      const coverRe = new RegExp(`^/api/public/authors/${authorId}/media/cover/[0-9a-f]{64}\\.png$`);
      let avatarRef: string | null = null;
      if (prof.avatarRef !== null) {
        insist(typeof prof.avatarRef === "string" && avatarRe.test(prof.avatarRef), "invalid_author_avatar_ref");
        avatarRef = prof.avatarRef;
      }
      let coverRef: string | null = null;
      if (prof.coverRef !== null) {
        insist(typeof prof.coverRef === "string" && coverRe.test(prof.coverRef), "invalid_author_cover_ref");
        coverRef = prof.coverRef;
      }

      rows.push({
        authorId,
        profileRevision,
        displayName,
        bio,
        avatarRef,
        coverRef,
        expiresAtMs: Math.min(postAllocCheck.ctx.existingState.grantExpiresAtMs, recvMs + 30_000),
      });
    }

    const up = await upsertCommunityAuthors(pool, {
      deploymentId: input.deploymentId,
      communityId: input.communityId,
      expectedReconciliationVersion: binding.reconciliationVersion,
      expectedGeneration: existingState.generation,
      expectedResponseVersion: preCheck.ctx.existingState.responseVersion,
      pollSeq,
      nowMs: recvMs,
      clock: nowFn,
      requestedAuthorIds: batch,
      authors: rows,
    });
    if (up.applied) {
      totalUpdated += up.count;
      totalDeleted += up.deleted;
    }
  }
  return { updated: totalUpdated, deleted: totalDeleted };
}

/**
 * Fetches optional canonical community avatar.jpg / cover.jpg JPEGs through the SSRF-guarded
 * egress client, reauthorizing BEFORE EACH sequential request (avatar and cover), enforces
 * structural JPEG validation & dimension caps, fences writes on active grant/generation/
 * response_version/display_json with post-lock clock resampling, and clears refs when removed
 * (PR2-R2 #16, Findings 19 & 20).
 */
export async function pollCommunityImages(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly communityId: Hex;
    readonly egress: EgressClient;
    readonly blobStore: BlobStorageAdapter;
    readonly clock?: () => number;
    readonly timeoutMs?: number;
  },
): Promise<{ readonly avatarUpdated: boolean; readonly coverUpdated: boolean }> {
  const nowFn = input.clock ?? Date.now;

  const processOneSlot = async (
    slot: "avatar" | "cover",
    expectedPath: "/api/public/community/avatar.jpg" | "/api/public/community/cover.jpg",
    ownerKind: "community_avatar" | "community_cover",
  ): Promise<boolean> => {
    // Reauthorize independently before EACH request so authority loss during avatar fetch
    // immediately prevents fetching cover.jpg from the old origin (PR2-R2 #16).
    const loaded = await loadEligibleCommunityPollContext(pool, input.deploymentId, input.communityId, nowFn);
    if (!loaded.ok) return false;
    const { binding, existingState } = loaded.ctx;
    if (
      existingState === null ||
      existingState.resyncRequired ||
      !stateBindingMatches(existingState, binding) ||
      Math.min(loaded.ctx.httpsDeadlineMs, existingState.grantExpiresAtMs) <= nowFn()
    ) {
      return false;
    }
    const dispUrl = slot === "avatar" ? existingState.displayJson.avatarUrl : existingState.displayJson.coverUrl;
    if (dispUrl === null) {
      await clearCommunityImageBlob(pool, {
        deploymentId: input.deploymentId,
        communityId: input.communityId,
        expectedReconciliationVersion: binding.reconciliationVersion,
        expectedGeneration: existingState.generation,
        expectedResponseVersion: existingState.responseVersion,
        ownerKind,
      }).catch(() => {});
      return false;
    }
    if (dispUrl !== expectedPath) return false;

    // A failed refresh cannot leave mutable bytes advertised indefinitely.
    const clear = async () => {
      await clearCommunityImageBlob(pool, {
        deploymentId: input.deploymentId, communityId: input.communityId, ownerKind,
        expectedReconciliationVersion: binding.reconciliationVersion,
        expectedGeneration: existingState.generation, expectedResponseVersion: existingState.responseVersion,
        failedBinding: existingState.pictureBinding,
      });
      return false;
    };
    const res = await input.egress.fetch({
      url: `${binding.canonicalOrigin}${expectedPath}`,
      policy: { kind: "community", verifiedOrigin: binding.canonicalOrigin },
      maxBytes: MAX_COMMUNITY_IMAGE_BYTES,
      timeoutMs: input.timeoutMs ?? 5_000,
    }).catch(() => null);
    const recvMs = nowFn();
    if (!res || res.status !== 200 || res.body.length > MAX_COMMUNITY_IMAGE_BYTES ||
        recvMs < loaded.ctx.checkedAtMs || recvMs >= Math.min(loaded.ctx.httpsDeadlineMs, existingState.grantExpiresAtMs))
      return clear();
    const ct = (res.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (ct !== "image/jpeg") return clear();
    try {
      validateImageBytes(res.body, { allowedTypes: ["image/jpeg"] });
    } catch {
      return clear();
    }
    const digest = sha256Hex(res.body);
    const storagePath = await input.blobStore.put(digest, res.body);
    const committed = await commitCommunityImageBlob(pool, {
      deploymentId: input.deploymentId,
      communityId: input.communityId,
      expectedReconciliationVersion: binding.reconciliationVersion,
      expectedGeneration: existingState.generation,
      expectedResponseVersion: existingState.responseVersion,
      pictureBinding: existingState.pictureBinding,
      originalDeadlineMs: Math.min(loaded.ctx.httpsDeadlineMs, existingState.grantExpiresAtMs),
      expectedDisplayUrl: expectedPath,
      nowMs: recvMs,
      clock: nowFn,
      ownerKind,
      configRevision: binding.configurationRevision,
      storageKey: digest,
      sha256: digest,
      byteLength: res.body.byteLength,
      storagePath,
    });
    return committed.applied;
  };

  const avatarUpdated = await processOneSlot(
    "avatar",
    "/api/public/community/avatar.jpg",
    "community_avatar",
  ).catch(() => false);
  const coverUpdated = await processOneSlot(
    "cover",
    "/api/public/community/cover.jpg",
    "community_cover",
  ).catch(() => false);
  return { avatarUpdated, coverUpdated };
}

/**
 * Fetches optional local song cover artwork from /api/public/posts/<postId>/artwork
 * through the SSRF-guarded egress client, enforcing the shared evaluatePostVisibility
 * artwork decision BEFORE fetch AND under the DB commit lock, requiring an exact non-empty
 * matching Content-Type header, structural image + dimension validation, and exact digest
 * match (PR2-R2 #16, Neon #11, Findings 19 & 20).
 */
export async function pollSongArtwork(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly communityId: Hex;
    readonly postId: Hex;
    readonly egress: EgressClient;
    readonly blobStore: BlobStorageAdapter;
    readonly clock?: () => number;
    readonly timeoutMs?: number;
  },
): Promise<{ readonly updated: boolean; readonly reason?: string }> {
  const postId = requireBytes32(input.postId, "postId");
  const nowFn = input.clock ?? Date.now;

  const checkedAtMs = nowFn();
  const pre = await checkSongArtworkEligible(pool, {
    deploymentId: input.deploymentId,
    communityId: input.communityId,
    postId,
    nowMs: checkedAtMs,
  });
  if (
    !pre.eligible ||
    pre.displayedRev === undefined ||
    pre.expectedArtworkSha256 === undefined ||
    pre.pictureManifest === undefined ||
    pre.expectedGeneration === undefined ||
    pre.expectedResponseVersion === undefined ||
    pre.expectedReconciliationVersion === undefined ||
    pre.canonicalOrigin === undefined
  ) {
    return { updated: false, reason: pre.reason };
  }

  // Keep the original item deadline even if the live HTTPS or discovery
  // grant was extended while the artwork check waited on the database.
  const live = await loadEligibleCommunityPollContext(pool, input.deploymentId, input.communityId, nowFn);
  if (!live.ok) return { updated: false, reason: live.reason };
  const { binding, existingState } = live.ctx;
  const dispatchAtMs = nowFn();
  if (!(checkedAtMs <= live.ctx.checkedAtMs && live.ctx.checkedAtMs <= dispatchAtMs)) {
    return { updated: false, reason: "discovery_clock_regressed" };
  }
  if (
    existingState === null || existingState.resyncRequired || !stateBindingMatches(existingState, binding) ||
    binding.reconciliationVersion !== pre.expectedReconciliationVersion || binding.canonicalOrigin !== pre.canonicalOrigin ||
    existingState.generation !== pre.expectedGeneration || existingState.responseVersion !== pre.expectedResponseVersion ||
    existingState.pictureBinding !== pre.pictureBinding ||
    pre.deadlineMs === undefined || !Number.isFinite(pre.deadlineMs) ||
    !(dispatchAtMs < Math.min(pre.deadlineMs, live.ctx.httpsDeadlineMs, existingState.grantExpiresAtMs))
  ) {
    return { updated: false, reason: "eligibility_lost" };
  }

  const res = await input.egress.fetch({
    url: `${pre.canonicalOrigin}/api/public/posts/${postId}/artwork`,
    policy: { kind: "community", verifiedOrigin: pre.canonicalOrigin },
    maxBytes: MAX_SONG_ARTWORK_BYTES,
    timeoutMs: input.timeoutMs ?? 5_000,
  });
  const recvMs = nowFn();
  const originalDeadlineMs = Math.min(pre.deadlineMs, live.ctx.httpsDeadlineMs, existingState.grantExpiresAtMs);
  if (!(dispatchAtMs <= recvMs && recvMs < originalDeadlineMs)) return { updated: false, reason: "eligibility_lost" };
  if (res.status !== 200 || res.body.length > MAX_SONG_ARTWORK_BYTES)
    return { updated: false, reason: "artwork_http_error" };

  let imgInfo;
  try {
    imgInfo = validateImageBytes(res.body, {
      allowedTypes: ["image/jpeg", "image/png", "image/webp"],
    });
  } catch (err) {
    return {
      updated: false,
      reason: err instanceof AggregateError ? err.code : "invalid_image_structure",
    };
  }
  const ct = (res.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  if (ct !== imgInfo.mediaType) {
    return { updated: false, reason: "artwork_content_type_mismatch" };
  }
  const digest = sha256Hex(res.body);
  if (digest !== pre.expectedArtworkSha256) {
    return { updated: false, reason: "artwork_sha256_mismatch" };
  }

  const storagePath = await input.blobStore.put(digest, res.body);
  const committed = await commitSongArtworkBlob(pool, {
    deploymentId: input.deploymentId,
    communityId: input.communityId,
    postId,
    pictureBinding: existingState.pictureBinding,
    pictureManifest: pre.pictureManifest,
    originalDeadlineMs,
    displayedRev: pre.displayedRev,
    expectedReconciliationVersion: pre.expectedReconciliationVersion,
    expectedGeneration: pre.expectedGeneration,
    expectedResponseVersion: pre.expectedResponseVersion,
    nowMs: recvMs,
    clock: nowFn,
    storageKey: digest,
    sha256: digest,
    mediaType: imgInfo.mediaType,
    byteLength: res.body.byteLength,
    storagePath,
  });
  return committed.applied ? { updated: true } : { updated: false, reason: "artwork_commit_fenced" };
}
