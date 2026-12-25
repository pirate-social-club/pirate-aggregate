// Community discovery poller + background author & JPEG hydration (SPEC.md Sections 2, 4, 6):
// - Enforces at most ONE in-flight poll per (deploymentId, communityId);
// - Polls ONLY communities with policy_state='ok' AND current verified Web2 HTTPS authority;
// - Runs full paginated snapshot + mandatory delta catch-up or steady delta;
// - Handles 409 discovery_resync_required cleanly without extending expired grants;
// - Fails closed per community on outage/malformed responses while healthy communities continue.

import type { Address, Hex } from "viem";
import {
  SNAPSHOT_LIFETIME_MS,
  validateDiscoveryResponse,
  type ExpectedDiscoveryBinding,
} from "../core/discovery.ts";
import { evaluateCommunityEligibility } from "../core/eligibility.ts";
import {
  AggregateError,
  HEX_BYTES32_RE,
  insist,
  isPlainObject,
  parseStrictJson,
  requireBytes32,
  sha256Hex,
} from "../core/identity.ts";
import {
  commitCommunityImageBlob,
  invalidateCommunityDiscovery,
  stageDiscoveryDeltaPage,
  stageDiscoverySnapshotPage,
  upsertCommunityAuthors,
  type PgPool,
} from "../db/store.ts";
import type { EgressClient } from "../net/egress.ts";
import type { BlobStorageAdapter } from "./hydrator.ts";

const MAX_DISCOVERY_RESPONSE_BYTES = 1024 * 1024;
const MAX_COMMUNITY_IMAGE_BYTES = 1024 * 1024;
const MAX_AUTHORS_RESPONSE_BYTES = 256 * 1024;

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
    readonly nowMs?: number;
    readonly timeoutMs?: number;
    readonly maxSnapshotPages?: number;
    readonly maxDeltaPages?: number;
  }): Promise<CommunityPollOutcome>;
}

interface ActivePollContext {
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
    readonly resyncRequired: boolean;
  } | null;
}

async function loadEligibleCommunityPollContext(
  pool: PgPool,
  deploymentId: string,
  communityId: Hex,
  nowMs: number,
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
    hns_verified_at_block: boolean;
    hns_accepted_gen: string;
    hns_observed_at: string | null;
    hns_valid_until: string | null;
    hns_registry_valid: boolean;
  }>(
    `SELECT installation_id, origin_url, origin_revision::text AS origin_revision,
            controller_revision::text AS controller_revision,
            config_revision::text AS config_revision, config_sha256,
            listed_at_block, policy_state,
            web2_verified_at_block, web2_accepted_gen::text AS web2_accepted_gen,
            web2_observed_at::text AS web2_observed_at, web2_valid_until::text AS web2_valid_until,
            hns_verified_at_block, hns_accepted_gen::text AS hns_accepted_gen,
            hns_observed_at::text AS hns_observed_at, hns_valid_until::text AS hns_valid_until,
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
  const hasDeploymentHold = holdsRes.rows.some((h) => h.scope_kind === "deployment");
  const hasCommunityHold = holdsRes.rows.some((h) => h.scope_kind === "community");
  const hasWeb2Hold = holdsRes.rows.some((h) => h.scope_kind === "proof_type" && h.proof_type === "web2");
  const hasHnsHold = holdsRes.rows.some((h) => h.scope_kind === "proof_type" && h.proof_type === "hns");

  const originRev = BigInt(comm.origin_revision);
  const ctrlRev = BigInt(comm.controller_revision);
  const elig = evaluateCommunityEligibility({
    deployment: {
      enabled: dep.enabled,
      freezeReason: dep.freeze_reason,
      servedBlockTsSec: dep.served_block_ts !== null ? Number(dep.served_block_ts) : null,
      maxSafeBlockAgeSeconds: dep.max_safe_age_seconds,
      watcherLastOkAtMs: dep.watcher_last_ok_ms !== null ? Number(dep.watcher_last_ok_ms) : null,
      maxWatcherStaleSeconds: dep.max_watcher_stale_seconds,
      hasDeploymentHold,
    },
    listedAtBlock: comm.listed_at_block,
    policyState: comm.policy_state,
    currentOriginRevision: originRev,
    currentControllerRevision: ctrlRev,
    hasCommunityHold,
    web2Authority: {
      generation: BigInt(web2Auth.generation),
      invalidatedAtSec: Number(web2Auth.invalidated_at),
    },
    web2Proof: {
      verifiedAtBlock: comm.web2_verified_at_block,
      acceptedGeneration: BigInt(comm.web2_accepted_gen),
      observedAtSec: comm.web2_observed_at !== null ? Number(comm.web2_observed_at) : null,
      validUntilSec: comm.web2_valid_until !== null ? Number(comm.web2_valid_until) : null,
      boundOriginRevision: originRev,
      boundControllerRevision: ctrlRev,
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
      boundControllerRevision: ctrlRev,
      activeHold: hasHnsHold,
      registryValid: comm.hns_registry_valid,
    },
    nowMs,
  });

  if (elig.status !== "eligible_https") {
    return { ok: false, reason: elig.reason ?? elig.status };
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
    resync_required: boolean;
  }>(
    `SELECT verified_origin, bound_config_rev::text AS bound_config_rev, bound_config_sha256,
            bound_controller_rev::text AS bound_controller_rev, bound_origin_rev::text AS bound_origin_rev,
            installation_id, generation, active_seq::text AS active_seq,
            response_version::text AS response_version, resync_required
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
            resyncRequired: existingRow.resync_required,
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

/**
 * Creates a discovery poller enforcing at most one in-flight poll per (deploymentId, communityId).
 */
export function createDiscoveryPoller(options: {
  readonly egress: EgressClient;
  readonly clock?: () => number;
}): CommunityDiscoveryPoller {
  const inFlight = new Set<string>();
  const clock = options.clock ?? (() => Date.now());

  async function recordPollFailure(
    pool: PgPool,
    deploymentId: string,
    communityId: Hex,
    errorCode: string,
  ): Promise<void> {
    await pool.query(
      `UPDATE community_discovery_state
          SET last_error = $3
        WHERE deployment_id = $1 AND community_id = $2`,
      [deploymentId, communityId, errorCode],
    );
  }

  async function runFullSnapshotAndCatchUp(
    pool: PgPool,
    binding: ExpectedDiscoveryBinding,
    nowFn: () => number,
    timeoutMs: number,
    maxSnapshotPages: number,
    maxDeltaPages: number,
  ): Promise<{ readonly generation: string; readonly seq: bigint }> {
    const startedAtMs = nowFn();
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
      const recvMs = nowFn();
      insist(recvMs - startedAtMs <= SNAPSHOT_LIFETIME_MS, "snapshot_window_expired", "Snapshot exceeded 60s window", 409);

      const url =
        cursor === null
          ? `${binding.canonicalOrigin}/api/public/discovery/v1?mode=snapshot&limit=100`
          : `${binding.canonicalOrigin}/api/public/discovery/v1?mode=snapshot&snapshotId=${encodeURIComponent(expectedSnapshotId!)}&cursor=${encodeURIComponent(cursor)}&limit=100`;

      const res = await options.egress.fetch({
        url,
        policy: { kind: "community", verifiedOrigin: binding.canonicalOrigin },
        maxBytes: MAX_DISCOVERY_RESPONSE_BYTES,
        timeoutMs,
      });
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

      const staged = await stageDiscoverySnapshotPage(pool, validated);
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
      const recvMs = nowFn();
      const url = `${binding.canonicalOrigin}/api/public/discovery/v1?mode=delta&generation=${encodeURIComponent(expectedGeneration!)}&since=${since.toString()}&limit=200`;
      const res = await options.egress.fetch({
        url,
        policy: { kind: "community", verifiedOrigin: binding.canonicalOrigin },
        maxBytes: MAX_DISCOVERY_RESPONSE_BYTES,
        timeoutMs,
      });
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

      const staged = await stageDiscoveryDeltaPage(pool, {
        page: validated,
        ...(chainId !== undefined ? { chainId } : {}),
        attemptId: attemptId!,
        nowMs: recvMs,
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
      const recvMs = nowFn();
      const url = `${binding.canonicalOrigin}/api/public/discovery/v1?mode=delta&generation=${encodeURIComponent(existing.generation)}&since=${since.toString()}&limit=200`;
      const res = await options.egress.fetch({
        url,
        policy: { kind: "community", verifiedOrigin: binding.canonicalOrigin },
        maxBytes: MAX_DISCOVERY_RESPONSE_BYTES,
        timeoutMs,
      });
      if (res.status === 409) {
        await invalidateCommunityDiscovery(pool, {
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

      const validated = validateDiscoveryResponse(res.body, {
        expectedBinding: binding,
        receivedAtMs: recvMs,
        expectedOffset: 0,
        expectedGeneration: existing.generation,
        expectedSince: since,
        previousResponseVersion: lastResponseVersion,
      });
      insist(validated.mode === "delta", "unexpected_discovery_mode", "Expected delta response", 400);

      const staged = await stageDiscoveryDeltaPage(pool, {
        page: validated,
        ...(chainId !== undefined ? { chainId } : {}),
        nowMs: recvMs,
      });
      chainId = staged.chainId;
      since = validated.seq;
      lastResponseVersion = validated.responseVersion;

      if (staged.committed) {
        return { resyncNeeded: false, generation: validated.generation, seq: validated.seq };
      }
    }
  }

  return {
    async pollCommunity(input) {
      const lockKey = `${input.deploymentId}:${input.communityId}`;
      if (inFlight.has(lockKey)) {
        return { status: "skipped_in_flight" };
      }
      inFlight.add(lockKey);
      try {
        const nowFn = input.nowMs !== undefined ? () => input.nowMs! : clock;
        const timeoutMs = input.timeoutMs ?? 8_000;
        const maxSnapshotPages = input.maxSnapshotPages ?? 100;
        const maxDeltaPages = input.maxDeltaPages ?? 50;

        const loaded = await loadEligibleCommunityPollContext(
          input.pool,
          input.deploymentId,
          input.communityId,
          nowFn(),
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
        );
        return { status: "ok", mode: "snapshot", generation: snapRes.generation, seq: snapRes.seq };
      } catch (error) {
        const code = error instanceof AggregateError ? error.code : "discovery_poll_failed";
        const message = error instanceof Error ? error.message : "Discovery poll failed";
        await recordPollFailure(input.pool, input.deploymentId, input.communityId, code).catch(() => {});
        return { status: "error", code, message };
      } finally {
        inFlight.delete(lockKey);
      }
    },
  };
}

/**
 * Fetches /api/public/authors?ids=... in bounded batches for an eligible Web2-verified
 * community and upserts authors fenced to the active discovery generation.
 */
export async function pollCommunityAuthors(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly communityId: Hex;
    readonly authorIds: readonly Hex[];
    readonly egress: EgressClient;
    readonly nowMs?: number;
    readonly timeoutMs?: number;
  },
): Promise<{ readonly updated: number; readonly skippedReason?: string }> {
  const uniqueIds = [...new Set(input.authorIds.map((id) => requireBytes32(id, "authorId")))];
  if (uniqueIds.length === 0) return { updated: 0 };
  const nowMs = input.nowMs ?? Date.now();
  const loaded = await loadEligibleCommunityPollContext(pool, input.deploymentId, input.communityId, nowMs);
  if (!loaded.ok) return { updated: 0, skippedReason: loaded.reason };
  const { binding, existingState } = loaded.ctx;
  if (existingState === null || existingState.resyncRequired || !stateBindingMatches(existingState, binding)) {
    return { updated: 0, skippedReason: "discovery_not_ready" };
  }

  const grantRes = await pool.query<{ grant_expires_at_ms: string }>(
    `SELECT grant_expires_at_ms::text AS grant_expires_at_ms
       FROM community_discovery_state
      WHERE deployment_id = $1 AND community_id = $2`,
    [input.deploymentId, input.communityId],
  );
  if (grantRes.rowCount !== 1) return { updated: 0, skippedReason: "discovery_not_ready" };
  const grantExpiresAtMs = Number(grantRes.rows[0]!.grant_expires_at_ms);
  if (grantExpiresAtMs <= nowMs) return { updated: 0, skippedReason: "discovery_expired" };

  let totalUpdated = 0;
  for (let offset = 0; offset < uniqueIds.length; offset += 50) {
    const batch = uniqueIds.slice(offset, offset + 50);
    const url = `${binding.canonicalOrigin}/api/public/authors?ids=${batch.join(",")}`;
    const res = await input.egress.fetch({
      url,
      policy: { kind: "community", verifiedOrigin: binding.canonicalOrigin },
      maxBytes: MAX_AUTHORS_RESPONSE_BYTES,
      timeoutMs: input.timeoutMs ?? 5_000,
    });
    insist(res.status === 200, "authors_http_error", `Authors endpoint returned HTTP ${res.status}`, 502);
    const parsed = parseStrictJson(res.body, MAX_AUTHORS_RESPONSE_BYTES);
    insist(isPlainObject(parsed) && Array.isArray(parsed.authors), "invalid_authors_payload");
    const batchSet = new Set<string>(batch);
    const rows: {
      readonly authorId: Hex;
      readonly displayName: string | null;
      readonly bio: string | null;
      readonly avatarSha256: Hex | null;
      readonly expiresAtMs: number;
    }[] = [];
    for (const rawAuthor of parsed.authors) {
      insist(isPlainObject(rawAuthor), "invalid_author_entry");
      const rawId = rawAuthor.authorId;
      insist(typeof rawId === "string" && HEX_BYTES32_RE.test(rawId) && batchSet.has(rawId), "unexpected_author_id");
      const displayName = rawAuthor.displayName === null || rawAuthor.displayName === undefined
        ? null
        : typeof rawAuthor.displayName === "string" && rawAuthor.displayName.length <= 120
          ? rawAuthor.displayName
          : null;
      const bio = rawAuthor.bio === null || rawAuthor.bio === undefined
        ? null
        : typeof rawAuthor.bio === "string" && rawAuthor.bio.length <= 500
          ? rawAuthor.bio
          : null;
      const avatarSha256 =
        typeof rawAuthor.avatarSha256 === "string" && HEX_BYTES32_RE.test(rawAuthor.avatarSha256)
          ? (rawAuthor.avatarSha256 as Hex)
          : null;
      rows.push({
        authorId: rawId as Hex,
        displayName,
        bio,
        avatarSha256,
        expiresAtMs: Math.min(grantExpiresAtMs, nowMs + 30_000),
      });
    }
    const up = await upsertCommunityAuthors(pool, {
      deploymentId: input.deploymentId,
      communityId: input.communityId,
      expectedReconciliationVersion: binding.reconciliationVersion,
      expectedGeneration: existingState.generation,
      authors: rows,
    });
    if (up.applied) totalUpdated += up.count;
  }
  return { updated: totalUpdated };
}

/**
 * Fetches optional canonical community avatar.jpg / cover.jpg JPEGs through the SSRF-guarded
 * egress client (never fetching arbitrary display URLs) and stores verified bytes fenced by
 * reconciliation_version.
 */
export async function pollCommunityImages(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly communityId: Hex;
    readonly egress: EgressClient;
    readonly blobStore: BlobStorageAdapter;
    readonly nowMs?: number;
    readonly timeoutMs?: number;
  },
): Promise<{ readonly avatarUpdated: boolean; readonly coverUpdated: boolean }> {
  const nowMs = input.nowMs ?? Date.now();
  const loaded = await loadEligibleCommunityPollContext(pool, input.deploymentId, input.communityId, nowMs);
  if (!loaded.ok) return { avatarUpdated: false, coverUpdated: false };
  const { binding } = loaded.ctx;

  const dispRes = await pool.query<{ display_json: { avatarUrl?: string | null; coverUrl?: string | null } }>(
    `SELECT display_json FROM community_discovery_state WHERE deployment_id = $1 AND community_id = $2`,
    [input.deploymentId, input.communityId],
  );
  if (dispRes.rowCount !== 1) return { avatarUpdated: false, coverUpdated: false };
  const disp = dispRes.rows[0]!.display_json;

  const fetchOne = async (
    expectedPath: "/api/public/community/avatar.jpg" | "/api/public/community/cover.jpg",
    ownerKind: "community_avatar" | "community_cover",
  ): Promise<boolean> => {
    const res = await input.egress.fetch({
      url: `${binding.canonicalOrigin}${expectedPath}`,
      policy: { kind: "community", verifiedOrigin: binding.canonicalOrigin },
      maxBytes: MAX_COMMUNITY_IMAGE_BYTES,
      timeoutMs: input.timeoutMs ?? 5_000,
    });
    if (res.status !== 200) return false;
    const ct = res.headers["content-type"] ?? "";
    if (!ct.toLowerCase().startsWith("image/jpeg")) return false;
    if (res.body.byteLength < 4 || res.body[0] !== 0xff || res.body[1] !== 0xd8 || res.body[2] !== 0xff) {
      return false;
    }
    const digest = sha256Hex(res.body);
    const storagePath = await input.blobStore.put(digest, res.body);
    const committed = await commitCommunityImageBlob(pool, {
      deploymentId: input.deploymentId,
      communityId: input.communityId,
      expectedReconciliationVersion: binding.reconciliationVersion,
      ownerKind,
      configRevision: binding.configurationRevision,
      storageKey: digest,
      sha256: digest,
      byteLength: res.body.byteLength,
      storagePath,
    });
    return committed.applied;
  };

  let avatarUpdated = false;
  let coverUpdated = false;
  if (disp.avatarUrl === "/api/public/community/avatar.jpg") {
    avatarUpdated = await fetchOne("/api/public/community/avatar.jpg", "community_avatar").catch(() => false);
  }
  if (disp.coverUrl === "/api/public/community/cover.jpg") {
    coverUpdated = await fetchOne("/api/public/community/cover.jpg", "community_cover").catch(() => false);
  }
  return { avatarUpdated, coverUpdated };
}
