import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { Address, Hex } from "viem";
import {
  communityIdFor,
  DIRECTORY_EVENT_TOPICS,
  POSTS_EVENT_TOPICS,
} from "../core/chain-abi.ts";
import {
  decodeDirectoryConfigurationPublishedLog,
  decodeDirectoryOriginConfiguredLog,
  DIRECTORY_TOPIC_CONFIGURATION_PUBLISHED,
  DIRECTORY_TOPIC_ORIGIN_CONFIGURED,
  MAX_PRODUCTION_LOCAL_GRANT_SECONDS,
  MAX_PRODUCTION_SAFE_AGE_SECONDS,
  MAX_PRODUCTION_WATCHER_STALE_SECONDS,
  type AdmittedDeploymentConfig,
} from "../core/deployments.ts";
import {
  evaluateCommunityEligibility,
  evaluatePostVisibility,
  MAX_HNS_PROOF_AGE_SEC,
  MAX_WEB2_PROOF_AGE_SEC,
  type CommunityEligibilityResult,
} from "../core/eligibility.ts";
import type {
  DiscoveryCommunityDisplay,
  DiscoveryDeltaEvent,
  DiscoveryFeatures,
  DiscoveryLivePost,
  DiscoveryOpenDraw,
  DiscoveryPostRecord,
  ExpectedDiscoveryBinding,
  ValidatedDeltaResponse,
  ValidatedSnapshotResponse,
} from "../core/discovery.ts";
import { SNAPSHOT_LIFETIME_MS } from "../core/discovery.ts";
import {
  AggregateError,
  canonicalJson,
  HEX_ADDRESS_RE,
  LOWER_UUID_V4_RE,
  hashJson,
  insist,
  requireBytes32,
  requireHexAddress,
  sha256Hex,
  songKeyOf,
} from "../core/identity.ts";

export type PgPool = pg.Pool;
export type PgClient = pg.PoolClient;

export function createPool(connectionString: string, schemaName?: string): PgPool {
  if (schemaName) {
    insist(/^[a-z_][a-z0-9_]{1,62}$/.test(schemaName), "invalid_schema_name", "Unsafe PostgreSQL schema identifier");
    return new pg.Pool({
      connectionString,
      options: `-c search_path=${schemaName}`,
    });
  }
  return new pg.Pool({ connectionString });
}

export async function withTransaction<T>(
  pool: PgPool,
  fn: (client: PgClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Persist the disposition with the cause in the same fenced update. Unknown
// or unmarked freezes remain conservative and require suffix cleanup.
export const SCANNER_RESUME_PREFIX = "recovery_resume:";

// Publication already committed this freeze under the deployment lock.
export class PublicationFrozenError extends AggregateError {}

export interface ScannerLease {
  readonly ownerId: string;
  readonly clock: () => number;
  readonly ttlMs: number;
}

// Read the clock only after acquiring the row lock. A queued renewal must never
// revive an expired lease, even if no successor has acquired it yet.
async function renewOwnedLeaseInTx(
  client: PgClient,
  key: string,
  lease: { readonly ownerId: string; readonly clock: () => number; readonly ttlMs: number },
  errorCode: string,
): Promise<number> {
  const row = await client.query<{ expires_at_ms: string }>(
    `SELECT expires_at_ms FROM worker_leases WHERE lease_key = $1 AND owner_id = $2 FOR UPDATE`,
    [key, lease.ownerId],
  );
  const now = lease.clock();
  insist(
    row.rowCount === 1 && Number(row.rows[0]!.expires_at_ms) > now,
    errorCode,
    "Worker lease expired or was superseded",
    409,
  );
  const expires = Math.floor(now + lease.ttlMs);
  await client.query(`UPDATE worker_leases SET expires_at_ms = $2 WHERE lease_key = $1`, [key, expires]);
  return expires;
}

export async function renewScannerLease(pool: PgPool, deploymentId: string, lease: ScannerLease): Promise<void> {
  await withTransaction(pool, (client) => renewOwnedLeaseInTx(client, `scanner:${deploymentId}`, lease, "reconciliation_version_mismatch"));
}

// Serialize with deployment changes before checking ownership. Keep both locks
// through commit and roll back the entire write if the lease runs out mid-write.
function withScannerWrite<T>(
  pool: PgPool,
  deploymentId: string,
  lease: ScannerLease | undefined,
  write: (client: PgClient) => Promise<T>,
): Promise<T> {
  if (!lease) return withTransaction(pool, write);
  return withTransaction(pool, async (client) => {
    await client.query(`SELECT 1 FROM deployments WHERE deployment_id = $1 FOR UPDATE`, [deploymentId]);
    const expires = await renewOwnedLeaseInTx(client, `scanner:${deploymentId}`, lease, "reconciliation_version_mismatch");
    const result = await write(client);
    insist(lease.clock() < expires, "reconciliation_version_mismatch", "Scanner lease expired before commit", 409);
    return result;
  });
}

export async function applyInitialSchema(pool: PgPool): Promise<void> {
  const migrationFiles = [
    new URL("../../sql/0001_initial_schema.sql", import.meta.url),
    new URL("../../sql/0002_ingestor_worker.sql", import.meta.url),
  ];
  const ddls = await Promise.all(migrationFiles.map((u) => readFile(u, "utf8")));
  await withTransaction(pool, async (client) => {
    for (const ddl of ddls) {
      await client.query(ddl);
    }
  });
}

/**
 * Admits an enabled deployment or verifies exact immutable pins if already admitted.
 * Freezes the deployment and throws deployment_pin_mismatch on any immutable pin drift.
 */
export async function admitDeployment(
  pool: PgPool,
  config: AdmittedDeploymentConfig,
): Promise<void> {
  insist(
    config.maxSafeBlockAgeSeconds >= 1 && config.maxSafeBlockAgeSeconds <= MAX_PRODUCTION_SAFE_AGE_SECONDS,
    "invalid_freshness_ceiling",
    "maxSafeBlockAgeSeconds exceeds production ceiling",
  );
  insist(
    config.maxWatcherStaleSeconds >= 1 && config.maxWatcherStaleSeconds <= MAX_PRODUCTION_WATCHER_STALE_SECONDS,
    "invalid_freshness_ceiling",
    "maxWatcherStaleSeconds exceeds production ceiling",
  );
  insist(
    config.maxLocalGrantAgeSeconds >= 1 && config.maxLocalGrantAgeSeconds <= MAX_PRODUCTION_LOCAL_GRANT_SECONDS,
    "invalid_freshness_ceiling",
    "maxLocalGrantAgeSeconds exceeds production ceiling",
  );

  const driftDetected = await withTransaction(pool, async (client): Promise<boolean> => {
    const existing = await client.query<{
      chain_id: string;
      genesis_hash: string;
      directory_address: string;
      posts_address: string;
      directory_start_block: string;
      posts_start_block: string;
      directory_runtime_hash: string;
      directory_abi_sha256: string;
      posts_runtime_hash: string;
      is_testnet: boolean;
    }>(
      `SELECT chain_id, genesis_hash, directory_address, posts_address,
              directory_start_block, posts_start_block, directory_runtime_hash,
              directory_abi_sha256, posts_runtime_hash, is_testnet
         FROM deployments
        WHERE deployment_id = $1
        FOR UPDATE`,
      [config.deploymentId],
    );

    if (existing.rowCount === 1) {
      const row = existing.rows[0]!;
      const matches =
        Number(row.chain_id) === config.chainId &&
        row.genesis_hash === config.genesisHash &&
        row.directory_address === config.directory.address &&
        row.posts_address === config.posts.address &&
        BigInt(row.directory_start_block) === config.directory.deploymentBlock &&
        BigInt(row.posts_start_block) === config.posts.deploymentBlock &&
        row.directory_runtime_hash === config.directory.runtimeHash &&
        row.directory_abi_sha256 === config.directory.abiSha256 &&
        row.posts_runtime_hash === config.posts.runtimeHash &&
        row.is_testnet === config.isTestnet;

      if (!matches) {
        await client.query(
          `UPDATE deployments SET freeze_reason = 'deployment_pin_mismatch' WHERE deployment_id = $1`,
          [config.deploymentId],
        );
        return true;
      }

      await client.query(
        `UPDATE deployments
            SET max_safe_age_seconds = $2,
                max_watcher_stale_seconds = $3,
                max_local_grant_seconds = $4
          WHERE deployment_id = $1`,
        [
          config.deploymentId,
          config.maxSafeBlockAgeSeconds,
          config.maxWatcherStaleSeconds,
          config.maxLocalGrantAgeSeconds,
        ],
      );
      return false;
    }

    await client.query(
      `INSERT INTO deployments (
         deployment_id, chain_id, genesis_hash, directory_address, posts_address,
         directory_start_block, posts_start_block, directory_runtime_hash,
         directory_abi_sha256, posts_runtime_hash, enabled, is_testnet,
         max_safe_age_seconds, max_watcher_stale_seconds, max_local_grant_seconds
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        config.deploymentId,
        config.chainId,
        config.genesisHash,
        config.directory.address,
        config.posts.address,
        config.directory.deploymentBlock.toString(),
        config.posts.deploymentBlock.toString(),
        config.directory.runtimeHash,
        config.directory.abiSha256,
        config.posts.runtimeHash,
        config.enabled,
        config.isTestnet,
        config.maxSafeBlockAgeSeconds,
        config.maxWatcherStaleSeconds,
        config.maxLocalGrantAgeSeconds,
      ],
    );
    await client.query(
      `INSERT INTO tip_watcher_state (deployment_id) VALUES ($1) ON CONFLICT DO NOTHING`,
      [config.deploymentId],
    );
    return false;
  });

  if (driftDetected) {
    throw new AggregateError(
      "deployment_pin_mismatch",
      `Immutable pins drifted for deployment ${config.deploymentId}; deployment frozen`,
      503,
    );
  }
}

interface LiveCommunityBindingRow {
  readonly deployment_id: string;
  readonly chain_id: string;
  readonly directory_address: string;
  readonly posts_address: string;
  readonly is_testnet: boolean;
  readonly reconciliation_version: string;
  readonly installation_id: string;
  readonly origin_url: string | null;
  readonly origin_revision: string;
  readonly controller_revision: string;
  readonly config_revision: string;
  readonly config_sha256: string | null;
}

interface ActiveDiscoveryRow {
  readonly verified_origin: string;
  readonly bound_config_rev: string;
  readonly bound_config_sha256: string;
  readonly bound_controller_rev: string;
  readonly bound_origin_rev: string;
  readonly installation_id: string;
  readonly bound_reconciliation_version: string;
  readonly generation: string;
  readonly active_seq: string;
  readonly highest_head_seq: string;
  readonly compaction_floor_seq: string;
  readonly response_version: string;
  readonly issued_at_ms: string;
  readonly resync_required: boolean;
  readonly resync_epoch: string;
  readonly pending_generation: string | null;
  readonly features_json: DiscoveryFeatures;
  readonly display_json: DiscoveryCommunityDisplay;
}

interface GenerationWatermarkRow {
  readonly max_response_version: string;
  readonly max_issued_at_ms: string;
  readonly max_head_seq: string;
  readonly max_compaction_floor_seq: string;
  readonly retired: boolean;
}

async function lockAndCheckLiveBinding(
  client: PgClient,
  binding: ExpectedDiscoveryBinding,
): Promise<{ readonly matches: boolean; readonly live: LiveCommunityBindingRow }> {
  const depRes = await client.query<{
    deployment_id: string;
    chain_id: string;
    directory_address: string;
    posts_address: string;
    is_testnet: boolean;
    reconciliation_version: string;
  }>(
    `SELECT deployment_id, chain_id, directory_address, posts_address, is_testnet, reconciliation_version
       FROM deployments
      WHERE deployment_id = $1
      FOR SHARE`,
    [binding.deploymentId],
  );
  insist(depRes.rowCount === 1, "deployment_not_found", "Unknown deployment", 404);
  const dep = depRes.rows[0]!;

  const commRes = await client.query<{
    installation_id: string;
    origin_url: string | null;
    origin_revision: string;
    controller_revision: string;
    config_revision: string;
    config_sha256: string | null;
  }>(
    `SELECT installation_id, origin_url, origin_revision, controller_revision, config_revision, config_sha256
       FROM communities
      WHERE deployment_id = $1 AND community_id = $2
      FOR UPDATE`,
    [binding.deploymentId, binding.communityId],
  );
  insist(commRes.rowCount === 1, "community_not_found", "Unknown community", 404);
  const comm = commRes.rows[0]!;

  const live: LiveCommunityBindingRow = { ...dep, ...comm };
  const matches =
    Number(live.chain_id) === binding.chainId &&
    live.is_testnet === binding.isTestnet &&
    live.directory_address === binding.directoryAddress &&
    live.posts_address === binding.postsAddress &&
    BigInt(live.reconciliation_version) === binding.reconciliationVersion &&
    live.installation_id === binding.installationId &&
    live.origin_url === binding.canonicalOrigin &&
    BigInt(live.origin_revision) === binding.originRevision &&
    BigInt(live.controller_revision) === binding.controllerRevision &&
    BigInt(live.config_revision) === binding.configurationRevision &&
    live.config_sha256 === binding.configurationSha256;

  return { matches, live };
}

async function fetchActiveDiscovery(
  client: PgClient,
  deploymentId: string,
  communityId: Hex,
): Promise<ActiveDiscoveryRow | null> {
  const res = await client.query<ActiveDiscoveryRow>(
    `SELECT verified_origin, bound_config_rev, bound_config_sha256, bound_controller_rev,
            bound_origin_rev, installation_id, bound_reconciliation_version, generation,
            active_seq, highest_head_seq, compaction_floor_seq, response_version,
            issued_at_ms, resync_required, resync_epoch, pending_generation,
            features_json, display_json
       FROM community_discovery_state
      WHERE deployment_id = $1 AND community_id = $2`,
    [deploymentId, communityId],
  );
  return res.rowCount === 1 ? res.rows[0]! : null;
}

/**
 * Verifies live HTTPS community eligibility inside an active DB transaction under lock
 * (deployment enabled/unfrozen/fresh, tip watcher fresh, listed, policy ok, valid Web2 proof,
 * no active deployment/community/web2 adverse holds, and no active community hide override).
 */
async function assertCommunityEligibleForHttpsInTx(
  client: PgClient,
  deploymentId: string,
  communityId: Hex,
  nowMs: number,
  lockAuthority = false,
): Promise<CommunityEligibilityResult & { web2Generation: bigint }> {
  const depRes = await client.query<{
    enabled: boolean;
    freeze_reason: string | null;
    served_block_ts: string | null;
    max_safe_age_seconds: number;
    max_watcher_stale_seconds: number;
    watcher_last_ok_ms: string | null;
  }>(
    `SELECT d.enabled,
            d.freeze_reason,
            d.served_block_ts::text AS served_block_ts,
            d.max_safe_age_seconds,
            d.max_watcher_stale_seconds,
            FLOOR(EXTRACT(EPOCH FROM tw.last_ok_at) * 1000)::bigint::text AS watcher_last_ok_ms
       FROM deployments d
       JOIN tip_watcher_state tw ON tw.deployment_id = d.deployment_id
      WHERE d.deployment_id = $1`,
    [deploymentId],
  );
  insist(depRes.rowCount === 1, "deployment_not_found", "Unknown deployment", 404);
  const dep = depRes.rows[0]!;
  insist(
    dep.served_block_ts !== null && dep.watcher_last_ok_ms !== null,
    "community_not_eligible_for_discovery",
    "Deployment safe head or tip watcher freshness unavailable",
    409,
  );

  const commRes = await client.query<{
    listed_at_block: boolean;
    policy_state: "ok" | "pending" | "invalid";
    origin_revision: string;
    controller_revision: string;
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
    `SELECT listed_at_block, policy_state,
            origin_revision::text AS origin_revision,
            controller_revision::text AS controller_revision,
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
  insist(commRes.rowCount === 1, "community_not_found", "Unknown community", 404);
  const comm = commRes.rows[0]!;

  const authRes = await client.query<{
    proof_type: "web2" | "hns";
    generation: string;
    invalidated_at: string;
  }>(
    `SELECT proof_type, generation::text AS generation, invalidated_at::text AS invalidated_at
       FROM proof_authorities
      WHERE deployment_id = $1
      ${lockAuthority ? "FOR SHARE" : ""}`,
    [deploymentId],
  );
  const authMap = new Map(authRes.rows.map((r) => [r.proof_type, r]));
  const web2Auth = authMap.get("web2");
  insist(web2Auth !== undefined, "community_not_eligible_for_discovery", "Web2 proof authority missing", 409);
  const hnsAuth = authMap.get("hns");

  const holdsRes = await client.query<{ scope_kind: string; proof_type: string | null }>(
    `SELECT scope_kind, proof_type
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

  const modRes = await client.query(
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
  const elig = evaluateCommunityEligibility({
    deployment: {
      enabled: dep.enabled,
      frozen: dep.freeze_reason !== null,
      servedBlockTsSec: Number(dep.served_block_ts),
      maxSafeAgeSeconds: dep.max_safe_age_seconds,
      tipWatcherLastOkAtMs: Number(dep.watcher_last_ok_ms),
      maxWatcherStaleSeconds: dep.max_watcher_stale_seconds,
    },
    policyState: comm.policy_state,
    listedAtBlock: comm.listed_at_block,
    currentControllerRevision: ctrlRev,
    currentOriginRevision: originRev,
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
    nowMs,
  });

  insist(
    elig.status === "eligible_https",
    "community_not_eligible_for_discovery",
    `Community is not eligible for HTTPS discovery (${elig.status})`,
    409,
  );
  return { ...elig, web2Generation: BigInt(web2Auth.generation) };
}

// Finish all blocking context reads before renewing the attempt. Dispatch
// checks both absolute deadlines once more after the transaction commits.
export async function authorizeDiscoveryPage(
  pool: PgPool,
  binding: ExpectedDiscoveryBinding,
  lease: { readonly leaseKey: string; readonly ownerId: string; readonly ttlMs: number },
  clock: () => number,
) {
  return withTransaction(pool, async (client) => {
    const { matches } = await lockAndCheckLiveBinding(client, binding);
    insist(matches, "binding_changed", "Community binding changed mid-poll", 409);
    const checkedAt = clock();
    const { httpsDeadlineMs } = await assertCommunityEligibleForHttpsInTx(
      client, binding.deploymentId, binding.communityId, checkedAt,
    );
    insist(httpsDeadlineMs !== null, "community_not_eligible_for_discovery", "Missing HTTPS deadline", 409);
    const expiresAt = await renewOwnedLeaseInTx(client, lease.leaseKey, { ...lease, clock }, "worker_lease_lost");
    return { checkedAt, httpsDeadlineMs, expiresAt };
  });
}

function activeMatchesLive(active: ActiveDiscoveryRow, live: LiveCommunityBindingRow): boolean {
  return (
    active.verified_origin === live.origin_url &&
    active.bound_config_rev === live.config_revision &&
    active.bound_config_sha256 === live.config_sha256 &&
    active.bound_controller_rev === live.controller_revision &&
    active.bound_origin_rev === live.origin_revision &&
    active.installation_id === live.installation_id &&
    active.bound_reconciliation_version === live.reconciliation_version
  );
}

async function fetchGenerationWatermark(
  client: PgClient,
  deploymentId: string,
  communityId: Hex,
  generation: string,
): Promise<GenerationWatermarkRow | null> {
  const res = await client.query<GenerationWatermarkRow>(
    `SELECT max_response_version, max_issued_at_ms, max_head_seq, max_compaction_floor_seq, retired
       FROM community_generation_watermarks
      WHERE deployment_id = $1 AND community_id = $2 AND generation = $3`,
    [deploymentId, communityId, generation],
  );
  return res.rowCount === 1 ? res.rows[0]! : null;
}

function assertWatermarkMonotonic(
  wm: GenerationWatermarkRow | null,
  active: ActiveDiscoveryRow | null,
  page: ValidatedSnapshotResponse | ValidatedDeltaResponse,
): void {
  const headCode = page.mode === "snapshot" ? "snapshot_head_regressed" : "delta_head_regressed";
  if (wm !== null) {
    insist(!wm.retired, "stale_generation", "Generation was retired by a confirmed transition", 409);
    insist(page.responseVersion > BigInt(wm.max_response_version), "stale_response_version", "Response version does not advance past highest observed version", 409);
    insist(page.issuedAtMs >= Number(wm.max_issued_at_ms), "discovery_clock_regressed", "Response issuedAtMs regressed below highest observed clock", 409);
    insist(page.headSeq >= BigInt(wm.max_head_seq), headCode, "Response headSeq regressed below highest observed head", 409);
    insist(page.compactionFloorSeq >= BigInt(wm.max_compaction_floor_seq), "compaction_floor_regressed", "Response compactionFloorSeq regressed below highest observed floor", 409);
  }
  if (active !== null) {
    if (active.generation === page.generation) {
      insist(page.responseVersion > BigInt(active.response_version), "stale_response_version", "Response version does not advance past active version", 409);
      insist(page.issuedAtMs >= Number(active.issued_at_ms), "discovery_clock_regressed", "Response issuedAtMs regressed below active clock", 409);
      insist(page.headSeq >= BigInt(active.highest_head_seq), headCode, "Response headSeq regressed below active head", 409);
      insist(page.compactionFloorSeq >= BigInt(active.compaction_floor_seq), "compaction_floor_regressed", "Response compactionFloorSeq regressed below active floor", 409);
    } else {
      insist(page.issuedAtMs >= Number(active.issued_at_ms), "discovery_clock_regressed", "Cross-generation issuedAtMs cannot regress below active clock", 409);
    }
  }
}

async function recordGenerationWatermark(
  client: PgClient,
  deploymentId: string,
  communityId: Hex,
  page: ValidatedSnapshotResponse | ValidatedDeltaResponse,
): Promise<void> {
  await client.query(
    `INSERT INTO community_generation_watermarks (
       deployment_id, community_id, generation, max_response_version,
       max_issued_at_ms, max_head_seq, max_compaction_floor_seq, retired
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,FALSE)
     ON CONFLICT (deployment_id, community_id, generation) DO UPDATE SET
       max_response_version = GREATEST(community_generation_watermarks.max_response_version, EXCLUDED.max_response_version),
       max_issued_at_ms = GREATEST(community_generation_watermarks.max_issued_at_ms, EXCLUDED.max_issued_at_ms),
       max_head_seq = GREATEST(community_generation_watermarks.max_head_seq, EXCLUDED.max_head_seq),
       max_compaction_floor_seq = GREATEST(community_generation_watermarks.max_compaction_floor_seq, EXCLUDED.max_compaction_floor_seq)`,
    [
      deploymentId,
      communityId,
      page.generation,
      page.responseVersion.toString(),
      page.issuedAtMs,
      page.headSeq.toString(),
      page.compactionFloorSeq.toString(),
    ],
  );
}

/**
 * Revokes active discovery positives and optionally marks resync_required = TRUE,
 * bumping resync_epoch and retiring all pre-invalidation attempts and chains for
 * this (deployment_id, community_id).
 */
async function revokeCommunityDiscoveryUnderLock(
  client: PgClient,
  deploymentId: string,
  communityId: Hex,
  reason: string,
  bumpResync = true,
): Promise<void> {
  await client.query(
    `DELETE FROM community_open_draws WHERE deployment_id = $1 AND community_id = $2`,
    [deploymentId, communityId],
  );
  await client.query(
    `DELETE FROM community_live_cards WHERE deployment_id = $1 AND community_id = $2`,
    [deploymentId, communityId],
  );
  await client.query(
    `DELETE FROM community_post_overlays WHERE deployment_id = $1 AND community_id = $2`,
    [deploymentId, communityId],
  );
  await client.query(
    `DELETE FROM community_authors WHERE deployment_id = $1 AND community_id = $2`,
    [deploymentId, communityId],
  );
  await client.query(
    `DELETE FROM community_author_tombstones WHERE deployment_id = $1 AND community_id = $2`,
    [deploymentId, communityId],
  );
  if (bumpResync) {
    await client.query(
      `UPDATE community_discovery_state
          SET grant_expires_at_ms = 0,
              resync_required = TRUE,
              resync_epoch = resync_epoch + 1,
              pending_generation = NULL,
              last_error = $3
        WHERE deployment_id = $1 AND community_id = $2`,
      [deploymentId, communityId, reason],
    );
    await client.query(
      `DELETE FROM staged_delta_events
        WHERE chain_id IN (
          SELECT chain_id FROM discovery_delta_chains
           WHERE deployment_id = $1 AND community_id = $2
        )`,
      [deploymentId, communityId],
    );
    await client.query(
      `UPDATE discovery_delta_chains
          SET retired = TRUE
        WHERE deployment_id = $1 AND community_id = $2 AND retired = FALSE`,
      [deploymentId, communityId],
    );
    await client.query(
      `DELETE FROM staged_local_overlays
        WHERE deployment_id = $1 AND community_id = $2`,
      [deploymentId, communityId],
    );
    await client.query(
      `UPDATE discovery_snapshot_attempts
          SET retired = TRUE
        WHERE deployment_id = $1 AND community_id = $2 AND retired = FALSE`,
      [deploymentId, communityId],
    );
  } else {
    await client.query(
      `UPDATE community_discovery_state
          SET grant_expires_at_ms = 0,
              resync_required = TRUE,
              last_error = $3
        WHERE deployment_id = $1 AND community_id = $2`,
      [deploymentId, communityId, reason],
    );
  }
}

/**
 * Explicitly invalidates a community's active discovery state (e.g., on 409 resync
 * or confirmed binding drift), setting resync_required = TRUE and fencing all
 * pre-invalidation snapshot attempts and delta chains while protecting newer state
 * from late errors.
 */
export async function invalidateCommunityDiscovery(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly communityId: Hex;
    readonly expectedGeneration?: string;
    readonly minReconciliationVersion?: bigint;
    readonly maxResponseVersion?: bigint;
    readonly expectedLease?: { readonly leaseKey: string; readonly ownerId: string; readonly clock: () => number };
    readonly reason: string;
  },
): Promise<{ readonly invalidated: boolean }> {
  return withTransaction(pool, async (client) => {
    const depRes = await client.query<{ reconciliation_version: string }>(
      `SELECT reconciliation_version FROM deployments WHERE deployment_id = $1 FOR SHARE`,
      [input.deploymentId],
    );
    if (depRes.rowCount !== 1) return { invalidated: false };
    if (
      input.minReconciliationVersion !== undefined &&
      BigInt(depRes.rows[0]!.reconciliation_version) > input.minReconciliationVersion
    ) {
      return { invalidated: false };
    }

    const commLock = await client.query(
      `SELECT 1 FROM communities WHERE deployment_id = $1 AND community_id = $2 FOR UPDATE`,
      [input.deploymentId, input.communityId],
    );
    if (commLock.rowCount !== 1) return { invalidated: false };

    const active = await fetchActiveDiscovery(client, input.deploymentId, input.communityId);
    if (active !== null) {
      if (input.expectedGeneration !== undefined && active.generation !== input.expectedGeneration) {
        return { invalidated: false };
      }
      if (
        input.maxResponseVersion !== undefined &&
        BigInt(active.response_version) > input.maxResponseVersion
      ) {
        return { invalidated: false };
      }
    }

    if (input.expectedLease) {
      const { leaseKey, ownerId, clock } = input.expectedLease;
      await assertWorkerLeaseOwnedInTx(client, leaseKey, ownerId, clock);
    }
    await revokeCommunityDiscoveryUnderLock(client, input.deploymentId, input.communityId, input.reason, true);
    return { invalidated: true };
  });
}

interface StagedPostPayload {
  readonly kind: "song" | "video";
  readonly postId: Hex;
  readonly songKey?: Hex;
  readonly chainRevision: string;
  readonly manifestSha256: Hex;
  readonly visible: boolean;
  readonly withdrawn: boolean;
  readonly lostFiles: boolean;
  readonly catalogState: "waiting" | "published" | "unavailable" | null;
  readonly titleOverride: string | null;
  readonly artistOverride: string | null;
  readonly hasArtwork: boolean;
  readonly artworkSha256: Hex | null;
  readonly approvedForDisplay: boolean;
  readonly activities: { readonly study: boolean; readonly karaoke: boolean; readonly dance: boolean } | null;
  readonly videoUuid: string | null;
  readonly expiresAtMs: number | null;
}

type StagedDeltaEventPayload =
  | { readonly seq: string; readonly type: "post_upsert"; readonly post: StagedPostPayload }
  | {
      readonly seq: string;
      readonly type: "post_removed";
      readonly kind: "song" | "video";
      readonly postId: Hex;
      readonly reasonCode: "withdrawn" | "lost_files" | "expired" | "unavailable";
    }
  | {
      readonly seq: string;
      readonly type: "meta_replaced";
      readonly features: DiscoveryFeatures;
      readonly communityDisplay: DiscoveryCommunityDisplay;
    };

function serializePostForStage(post: DiscoveryPostRecord): StagedPostPayload {
  if (post.kind === "song") {
    return {
      kind: "song",
      postId: post.postId,
      songKey: post.songKey,
      chainRevision: post.chainRevision.toString(),
      manifestSha256: post.manifestSha256,
      visible: post.visible,
      withdrawn: post.withdrawn,
      lostFiles: post.lostFiles,
      catalogState: post.catalogState,
      titleOverride: post.titleOverride,
      artistOverride: post.artistOverride,
      hasArtwork: post.hasArtwork,
      artworkSha256: post.artworkSha256,
      approvedForDisplay: post.approvedForDisplay,
      activities: post.activities,
      videoUuid: null,
      expiresAtMs: post.expiresAtMs,
    };
  }
  return {
    kind: "video",
    postId: post.postId,
    chainRevision: post.chainRevision.toString(),
    manifestSha256: post.manifestSha256,
    visible: post.visible,
    withdrawn: post.withdrawn,
    lostFiles: post.lostFiles,
    catalogState: null,
    titleOverride: null,
    artistOverride: null,
    hasArtwork: false,
    artworkSha256: null,
    approvedForDisplay: post.approvedForDisplay,
    activities: null,
    videoUuid: post.videoUuid,
    expiresAtMs: post.expiresAtMs,
  };
}

function serializeDeltaEventForStage(evt: DiscoveryDeltaEvent): StagedDeltaEventPayload {
  if (evt.type === "post_removed") {
    return {
      seq: evt.seq.toString(),
      type: "post_removed",
      kind: evt.kind,
      postId: evt.postId,
      reasonCode: evt.reasonCode,
    };
  }
  if (evt.type === "meta_replaced") {
    return {
      seq: evt.seq.toString(),
      type: "meta_replaced",
      features: evt.features,
      communityDisplay: evt.communityDisplay,
    };
  }
  return {
    seq: evt.seq.toString(),
    type: "post_upsert",
    post: serializePostForStage(evt),
  };
}

function isNegativePost(post: StagedPostPayload): boolean {
  return (
    !post.visible ||
    post.withdrawn ||
    post.lostFiles ||
    !post.approvedForDisplay ||
    (post.kind === "song" && post.catalogState === "unavailable")
  );
}

interface OverlayEdition {
  readonly chain_revision: string;
  readonly manifest_sha256: Hex;
}

async function clearStagedArtwork(client: PgClient, deploymentId: string, communityId: Hex,
  postId: Hex, edition: OverlayEdition) {
  // Worker-only schemas predate picture_manifest. Never remove another edition.
  await client.query(
    `DELETE FROM blob_refs b WHERE deployment_id=$1 AND community_id=$2
       AND owner_kind='artwork' AND owner_id=$3 AND owner_rev=$4
       AND COALESCE(to_jsonb(b)->>'picture_manifest', $5::text)=$5`,
    [deploymentId, communityId, postId, edition.chain_revision, edition.manifest_sha256],
  );
}

async function applyImmediateNegativePostSuppression(
  client: PgClient,
  deploymentId: string,
  communityId: Hex,
  generation: string,
  post: StagedPostPayload,
): Promise<void> {
  const scope = [deploymentId, communityId, post.postId, generation];
  const { rows: [current] } = await client.query<OverlayEdition & {
    kind: StagedPostPayload["kind"];
    video_uuid: string | null;
    catalog_state: StagedPostPayload["catalogState"];
    activities_json: StagedPostPayload["activities"];
    has_artwork: boolean;
    artwork_sha256: Hex | null;
    item_expires_at_ms: string | null;
  }>(
    `SELECT kind, video_uuid, chain_revision, manifest_sha256, catalog_state, activities_json,
            has_artwork, artwork_sha256, item_expires_at_ms
       FROM community_post_overlays WHERE deployment_id=$1 AND community_id=$2
        AND post_id=$3 AND bound_generation=$4 FOR UPDATE`,
    scope,
  );
  if (!current) return;

  // Only promotion can install a replacement edition or extend a deadline.
  const sameEdition = current.kind === post.kind && current.chain_revision === post.chainRevision &&
    current.manifest_sha256 === post.manifestSha256 &&
    (post.kind !== "video" || (post.videoUuid !== null && current.video_uuid === post.videoUuid));
  const hide = !sameEdition || isNegativePost(post);
  const shorten = sameEdition && post.expiresAtMs !== null &&
    (current.item_expires_at_ms === null || post.expiresAtMs < Number(current.item_expires_at_ms));
  if (current.kind === "song" || shorten) {
    const clear = current.kind === "song" && (hide || (current.has_artwork &&
      (!post.hasArtwork || current.artwork_sha256 !== post.artworkSha256)));
    // A later partial page cannot restore publication or a disabled activity.
    const waiting = sameEdition && current.catalog_state === "published" && post.catalogState === "waiting";
    const active = current.activities_json;
    const allowed = sameEdition && active && post.activities ? {
      study: active.study && post.activities.study,
      karaoke: active.karaoke && post.activities.karaoke,
      dance: active.dance && post.activities.dance,
    } : null;
    const restrict = active && allowed && (active.study !== allowed.study ||
      active.karaoke !== allowed.karaoke || active.dance !== allowed.dance);
    if (clear || shorten || waiting || restrict) {
      await client.query(
        `UPDATE community_post_overlays
            SET has_artwork = has_artwork AND NOT $5,
                artwork_sha256 = CASE WHEN $5 THEN NULL ELSE artwork_sha256 END,
                item_expires_at_ms = LEAST(item_expires_at_ms, $6::bigint),
                catalog_state = CASE WHEN $7 THEN 'waiting' ELSE catalog_state END,
                activities_json = COALESCE($8::jsonb, activities_json),
                updated_at = now()
          WHERE deployment_id=$1 AND community_id=$2 AND post_id=$3 AND bound_generation=$4`,
        [...scope, clear, shorten ? post.expiresAtMs : null, waiting, restrict ? allowed : null],
      );
      if (clear) await clearStagedArtwork(client, deploymentId, communityId, post.postId, current);
    }
  }
  if (hide) {
    await client.query(
      `UPDATE community_post_overlays
          SET visible = FALSE,
              withdrawn = withdrawn OR $5,
              lost_files = lost_files OR $6,
              approved_for_display = FALSE,
              catalog_state = CASE WHEN $7::text = 'unavailable' THEN $7 ELSE catalog_state END,
              updated_at = now()
        WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND bound_generation = $4`,
      [...scope, post.withdrawn, post.lostFiles, post.catalogState],
    );
  }
  if (hide || (post.kind === "song" && (post.catalogState !== "published" || !post.activities?.karaoke))) {
    await client.query(
      `DELETE FROM community_open_draws
        WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND bound_generation = $4`,
      scope,
    );
  }
}

// Promotion keeps only the last state of each post. Before collapsing the
// events, revoke artwork that lost approval anywhere along the way. An
// omitted snapshot song starts with no approval, even if the tail adds it.
async function applyArtworkRemovals(
  client: PgClient,
  binding: ExpectedDiscoveryBinding,
  generation: string,
  events: readonly StagedDeltaEventPayload[],
  snapshot?: ReadonlyMap<Hex, StagedPostPayload>,
) {
  const seen = new Map<Hex, StagedPostPayload>();
  const revoked = new Set<Hex>();
  for (const event of events) {
    // A removal withdraws the post ID just as it does during partial staging.
    if (event.type === "post_removed") revoked.add(event.postId);
    if (event.type !== "post_upsert" || event.post.kind !== "song") continue;
    const post = event.post;
    const previous = seen.get(post.postId) ?? (snapshot ? snapshot.get(post.postId) : post);
    if (!previous || previous.kind !== "song" || isNegativePost(previous) || !previous.hasArtwork ||
        isNegativePost(post) || !post.hasArtwork || previous.artworkSha256 !== post.artworkSha256 ||
        previous.chainRevision !== post.chainRevision || previous.manifestSha256 !== post.manifestSha256) {
      revoked.add(post.postId);
    }
    seen.set(post.postId, post);
  }
  if (!snapshot && !seen.size && !revoked.size) return;

  // A retained reference must also match the previously active edition.
  // The final upsert checks the new edition. Neither check needs migration 0004.
  await client.query(
    `DELETE FROM blob_refs b
      WHERE b.deployment_id=$1 AND b.community_id=$2 AND b.owner_kind='artwork'
        AND (b.owner_id=ANY($5::text[]) OR (
          ($4::text[] IS NULL OR b.owner_id=ANY($4)) AND NOT EXISTS (
          SELECT 1 FROM community_post_overlays o
           WHERE o.deployment_id=b.deployment_id AND o.community_id=b.community_id
             AND o.post_id=b.owner_id AND o.kind='song' AND o.bound_generation=$3
             AND o.visible AND NOT o.withdrawn AND NOT o.lost_files AND o.approved_for_display
             AND o.catalog_state IN ('published','waiting') AND o.has_artwork AND o.artwork_sha256=b.sha256
             AND o.chain_revision=b.owner_rev
             AND o.manifest_sha256=COALESCE(to_jsonb(b)->>'picture_manifest', o.manifest_sha256)
        )))`,
    [binding.deploymentId, binding.communityId, generation, snapshot ? null : [...seen.keys()], [...revoked]],
  );
}

// A canonical path can disappear and return before the next display is
// published. Apply the negative evidence first so the binding trigger also
// invalidates any outstanding poll, even when the final path is identical.
async function applyPictureRemovals(
  client: PgClient,
  binding: ExpectedDiscoveryBinding,
  events: readonly StagedDeltaEventPayload[],
  display: DiscoveryCommunityDisplay | null,
  snapshot: DiscoveryCommunityDisplay | null = null,
) {
  const removed: Record<string, null> = {};
  const kinds: string[] = [];
  for (const slot of ["avatar", "cover"] as const) {
    const key = slot === "avatar" ? "avatarUrl" : "coverUrl";
    if (display?.[key] === null || snapshot?.[key] === null ||
        events.some(evt => evt.type === "meta_replaced" && evt.communityDisplay[key] === null)) {
      removed[key] = null;
      kinds.push("community_" + slot);
    }
  }
  if (kinds.length === 0) return;
  await client.query(
    `UPDATE community_discovery_state SET display_json = display_json || $3::jsonb
      WHERE deployment_id=$1 AND community_id=$2 AND NOT (display_json @> $3::jsonb)`,
    [binding.deploymentId, binding.communityId, removed],
  );
  await client.query(
    `DELETE FROM blob_refs WHERE deployment_id=$1 AND community_id=$2 AND owner_kind=ANY($3::text[])`,
    [binding.deploymentId, binding.communityId, kinds],
  );
}

async function applyImmediateDynamicClears(
  client: PgClient,
  deploymentId: string,
  communityId: Hex,
  curFeatures: DiscoveryFeatures,
  nextFeatures: DiscoveryFeatures | null,
  page: ValidatedSnapshotResponse | ValidatedDeltaResponse,
): Promise<void> {
  let effective = curFeatures;
  if (nextFeatures !== null) {
    effective = {
      study: curFeatures.study && nextFeatures.study,
      karaoke: curFeatures.karaoke && nextFeatures.karaoke,
      dance: curFeatures.dance && nextFeatures.dance,
      rewards: curFeatures.rewards && nextFeatures.rewards,
      live: curFeatures.live && nextFeatures.live,
      videos: curFeatures.videos && nextFeatures.videos,
    };
  }
  // The active grant also bounds author credits and unchanged Live cards.
  await client.query(
    `UPDATE community_discovery_state
        SET features_json = $3::jsonb, grant_expires_at_ms = LEAST(grant_expires_at_ms, $4::bigint)
      WHERE deployment_id = $1 AND community_id = $2
        AND (features_json IS DISTINCT FROM $3::jsonb OR grant_expires_at_ms > $4)`,
    [deploymentId, communityId, JSON.stringify(effective), page.effectiveGrantExpiresAtMs],
  );
  // Each version binds the generation, community, post and replay deadlines.
  // Staging can only retain an exact match, even when the new set is nonempty.
  const versions = page.livePostsComplete && effective.live ? page.livePosts.map(card => card.liveVersion) : [];
  await client.query(
    `DELETE FROM community_live_cards WHERE deployment_id = $1 AND community_id = $2
        AND NOT (live_version = ANY($3::text[]))`,
    [deploymentId, communityId, versions],
  );
  // An offer that disappears or changes its interval is no longer current,
  // even when a different draw is still present on this partial page.
  const draws = page.openDrawsComplete && effective.rewards && effective.karaoke ? page.openDraws : [];
  await client.query(
    `DELETE FROM community_open_draws d WHERE deployment_id=$1 AND community_id=$2
        AND NOT EXISTS (
          SELECT FROM jsonb_to_recordset($3::jsonb) AS x(
            "postId" text, "songKey" text, "opensAtMs" bigint, "cutoffAtMs" bigint
          ) WHERE d.post_id=x."postId" AND d.song_key=x."songKey"
            AND d.opens_at_ms=x."opensAtMs" AND d.cutoff_at_ms=x."cutoffAtMs"
        )`,
    [deploymentId, communityId, JSON.stringify(draws)],
  );
}

/**
 * Stages one validated snapshot page under a tracked attempt row without extending
 * any existing discovery grant. Enforces per-generation monotonic watermarks before
 * any mutation, direct same-generation rebind invalidation, immediate dynamic-set and
 * negative-post suppression on fresh matching pages, immutable totalCount, contiguous
 * offsets, cross-page order, unique postIds across kinds, 60-second snapshot window,
 * live binding, and single terminal page.
 */
export async function stageDiscoverySnapshotPage(
  pool: PgPool,
  page: ValidatedSnapshotResponse,
  options?: {
    readonly enforceEligibilityAtMs?: number;
    readonly clock?: () => number;
    readonly expectedLease?: { readonly leaseKey: string; readonly ownerId: string };
  },
): Promise<{ readonly attemptId: string }> {
  const { verifiedBinding } = page;

  const outcome = await withTransaction(
    pool,
    async (client): Promise<{ readonly ok: true; readonly attemptId: string } | { readonly ok: false; readonly error: AggregateError }> => {
    const { matches, live } = await lockAndCheckLiveBinding(client, verifiedBinding);
    let active = await fetchActiveDiscovery(client, verifiedBinding.deploymentId, verifiedBinding.communityId);

    if (options?.expectedLease !== undefined) {
      await assertWorkerLeaseOwnedInTx(
        client,
        options.expectedLease.leaseKey,
        options.expectedLease.ownerId,
        options.clock ?? Math.max(page.receivedAtMs, options.enforceEligibilityAtMs ?? page.receivedAtMs),
      );
    }
    if (!matches) {
      if (active !== null && !activeMatchesLive(active, live)) {
        await revokeCommunityDiscoveryUnderLock(
          client,
          verifiedBinding.deploymentId,
          verifiedBinding.communityId,
          "binding_changed",
          !active.resync_required,
        );
      }
      return { ok: false, error: new AggregateError("binding_changed", "Live community binding changed before staging", 409) };
    }
    const baseNowMs = Math.max(page.receivedAtMs, options?.enforceEligibilityAtMs ?? page.receivedAtMs);
    const lockedNowMs = options?.clock ? options.clock() : baseNowMs;
    insist(
      lockedNowMs >= page.receivedAtMs && lockedNowMs >= baseNowMs,
      "discovery_clock_regressed",
      "Clock regressed while awaiting snapshot lock",
      409,
    );
    if (options?.enforceEligibilityAtMs !== undefined || options?.clock !== undefined) {
      await assertCommunityEligibleForHttpsInTx(
        client,
        verifiedBinding.deploymentId,
        verifiedBinding.communityId,
        lockedNowMs,
      );
    }

    // Check monotonic generation watermarks BEFORE any mutation (prevents stale pages from suppressing newer state).
    const wm = await fetchGenerationWatermark(client, verifiedBinding.deploymentId, verifiedBinding.communityId, page.generation);
    assertWatermarkMonotonic(wm, active, page);
    if (
      active !== null &&
      active.pending_generation !== null &&
      active.pending_generation !== page.generation
    ) {
      if (page.generation === active.generation) {
        return {
          ok: false,
          error: new AggregateError(
            "stale_generation",
            "Active generation already superseded by a newer pending generation",
            409,
          ),
        };
      }
      const pendingWm = await fetchGenerationWatermark(
        client,
        verifiedBinding.deploymentId,
        verifiedBinding.communityId,
        active.pending_generation,
      );
      if (pendingWm !== null) {
        insist(
          page.issuedAtMs >= Number(pendingWm.max_issued_at_ms),
          "discovery_clock_regressed",
          "Cannot preempt a newer pending generation with an older issuedAtMs",
          409,
        );
      }
    }

    // Blocking 1: Check per-post tombstones BEFORE staging so a snapshot at the exact removal sequence
    // (or at a higher sequence where every intervening event was observed without restoration)
    // cannot restore a withdrawn post without evidence of a strictly higher-sequence restoration!
    for (const post of page.posts) {
      const serialized = serializePostForStage(post);
      if (isNegativePost(serialized)) continue;
      const tombRes = await client.query<{ removed_at_seq: string; restored_at_seq: string | null }>(
        `SELECT removed_at_seq, restored_at_seq FROM discovery_post_tombstones
          WHERE deployment_id = $1 AND community_id = $2 AND generation = $3 AND post_id = $4`,
        [verifiedBinding.deploymentId, verifiedBinding.communityId, page.generation, post.postId],
      );
      if (tombRes.rowCount === 1) {
        const removedAt = BigInt(tombRes.rows[0]!.removed_at_seq);
        const restoredAt =
          tombRes.rows[0]!.restored_at_seq === null ? null : BigInt(tombRes.rows[0]!.restored_at_seq);
        let conflict = page.baseSeq === removedAt;
        if (!conflict && page.baseSeq > removedAt && (restoredAt === null || page.baseSeq < restoredAt)) {
          const obsRes = await client.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt FROM discovery_observed_event_digests
              WHERE deployment_id = $1 AND community_id = $2 AND generation = $3
                AND event_seq > $4 AND event_seq <= $5`,
            [
              verifiedBinding.deploymentId,
              verifiedBinding.communityId,
              page.generation,
              removedAt.toString(),
              page.baseSeq.toString(),
            ],
          );
          if (BigInt(obsRes.rows[0]!.cnt) === page.baseSeq - removedAt) {
            conflict = true;
          }
        }
        if (conflict) {
          await recordGenerationWatermark(client, verifiedBinding.deploymentId, verifiedBinding.communityId, page);
          if (active !== null) {
            await revokeCommunityDiscoveryUnderLock(
              client,
              verifiedBinding.deploymentId,
              verifiedBinding.communityId,
              "conflicting_snapshot_post",
              true,
            );
          } else {
            const retired = await client.query<{ attempt_id: string }>(
              `UPDATE discovery_snapshot_attempts
                  SET retired = TRUE
                WHERE deployment_id = $1 AND community_id = $2 AND generation = $3 AND snapshot_id = $4
                RETURNING attempt_id`,
              [verifiedBinding.deploymentId, verifiedBinding.communityId, page.generation, page.snapshotId],
            );
            if (retired.rowCount === 1) {
              await client.query(`DELETE FROM staged_local_overlays WHERE attempt_id = $1`, [retired.rows[0]!.attempt_id]);
            }
          }
          return {
            ok: false,
            error: new AggregateError(
              "conflicting_snapshot_post",
              `Snapshot at baseSeq ${page.baseSeq} conflicts with prior removal of ${post.postId} at seq ${removedAt}`,
              409,
            ),
          };
        }
      }
    }

    // When no active discovery state exists yet, fence any unretired attempts/chains from older generations.
    if (active === null) {
      const otherPending = await client.query<{ max_issued: string | null }>(
        `SELECT MAX(last_issued_at_ms)::text AS max_issued
           FROM discovery_snapshot_attempts
          WHERE deployment_id = $1 AND community_id = $2 AND retired = FALSE AND generation <> $3`,
        [verifiedBinding.deploymentId, verifiedBinding.communityId, page.generation],
      );
      const maxOther = otherPending.rows[0]?.max_issued;
      if (maxOther !== null && maxOther !== undefined) {
        insist(
          page.issuedAtMs >= Number(maxOther),
          "discovery_clock_regressed",
          "Cannot preempt a newer pending generation with an older issuedAtMs",
          409,
        );
        const retiredOtherAtts = await client.query<{ attempt_id: string }>(
          `UPDATE discovery_snapshot_attempts
              SET retired = TRUE
            WHERE deployment_id = $1 AND community_id = $2 AND retired = FALSE AND generation <> $3
            RETURNING attempt_id`,
          [verifiedBinding.deploymentId, verifiedBinding.communityId, page.generation],
        );
        if (retiredOtherAtts.rows.length > 0) {
          await client.query(
            `DELETE FROM staged_local_overlays WHERE attempt_id = ANY($1::uuid[])`,
            [retiredOtherAtts.rows.map((r) => r.attempt_id)],
          );
        }
        const retiredOtherChains = await client.query<{ chain_id: string }>(
          `UPDATE discovery_delta_chains
              SET retired = TRUE
            WHERE deployment_id = $1 AND community_id = $2 AND retired = FALSE AND generation <> $3
            RETURNING chain_id`,
          [verifiedBinding.deploymentId, verifiedBinding.communityId, page.generation],
        );
        if (retiredOtherChains.rows.length > 0) {
          await client.query(
            `DELETE FROM staged_delta_events WHERE chain_id = ANY($1::uuid[])`,
            [retiredOtherChains.rows.map((r) => r.chain_id)],
          );
        }
      }
    }

    // Direct rebind OR generation transition (including a second overlapping rotation B -> C during resync):
    // persist pending_generation under the community lock, revoke prior state, and fence superseded
    // attempts on EVERY transition while allowing retries of the current pending_generation after expiry.
    const bindingChanged = active !== null && !activeMatchesLive(active, live);
    const generationChanged = active !== null && active.generation !== page.generation;
    const pendingTransition =
      active !== null &&
      ((bindingChanged && !active.resync_required) ||
        (generationChanged &&
          (!active.resync_required || active.pending_generation !== page.generation)));
    if (active !== null && pendingTransition) {
      await revokeCommunityDiscoveryUnderLock(
        client,
        verifiedBinding.deploymentId,
        verifiedBinding.communityId,
        bindingChanged ? "binding_changed" : "generation_rotated",
        true,
      );
      await client.query(
        `UPDATE community_discovery_state
            SET pending_generation = $3
          WHERE deployment_id = $1 AND community_id = $2`,
        [verifiedBinding.deploymentId, verifiedBinding.communityId, page.generation],
      );
      active = await fetchActiveDiscovery(client, verifiedBinding.deploymentId, verifiedBinding.communityId);
    }

    const currentResyncEpoch = active !== null ? BigInt(active.resync_epoch) : 0n;

    const existingAttempt = await client.query<{
      attempt_id: string;
      binding_digest: string;
      reconciliation_version: string;
      resync_epoch: string;
      base_seq: string;
      highest_head_seq: string;
      compaction_floor_seq: string;
      total_count: number;
      next_offset: number;
      last_order_key: string | null;
      last_response_version: string;
      last_issued_at_ms: string;
      started_at_ms: string;
      expires_at_ms: string;
      terminal_received: boolean;
      retired: boolean;
    }>(
      `SELECT attempt_id, binding_digest, reconciliation_version, resync_epoch, base_seq,
              highest_head_seq, compaction_floor_seq, total_count, next_offset, last_order_key,
              last_response_version, last_issued_at_ms, started_at_ms, expires_at_ms,
              terminal_received, retired
         FROM discovery_snapshot_attempts
        WHERE deployment_id = $1 AND community_id = $2 AND generation = $3 AND snapshot_id = $4
        FOR UPDATE`,
      [verifiedBinding.deploymentId, verifiedBinding.communityId, page.generation, page.snapshotId],
    );

    const firstKey = page.posts.length > 0 ? `${page.posts[0]!.kind}:${page.posts[0]!.postId}` : null;
    const lastKey =
      page.posts.length > 0
        ? `${page.posts[page.posts.length - 1]!.kind}:${page.posts[page.posts.length - 1]!.postId}`
        : null;

    let attemptIdOut: string;
    if (existingAttempt.rowCount === 0) {
      insist(page.offset === 0, "snapshot_must_start_at_zero", "First snapshot page must have offset 0", 409);
      attemptIdOut = randomUUID();
      await client.query(
        `INSERT INTO discovery_snapshot_attempts (
           attempt_id, deployment_id, community_id, generation, snapshot_id, binding_digest,
           reconciliation_version, resync_epoch, base_seq, highest_head_seq, compaction_floor_seq,
           total_count, next_offset, last_order_key, last_response_version, last_issued_at_ms,
           started_at_ms, expires_at_ms, terminal_received, retired, features_json, display_json
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,FALSE,$20::jsonb,$21::jsonb)`,
        [
          attemptIdOut,
          verifiedBinding.deploymentId,
          verifiedBinding.communityId,
          page.generation,
          page.snapshotId,
          page.bindingDigest,
          verifiedBinding.reconciliationVersion.toString(),
          currentResyncEpoch.toString(),
          page.baseSeq.toString(),
          page.headSeq.toString(),
          page.compactionFloorSeq.toString(),
          page.totalCount,
          page.posts.length,
          lastKey,
          page.responseVersion.toString(),
          page.issuedAtMs,
          page.receivedAtMs,
          page.receivedAtMs + SNAPSHOT_LIFETIME_MS,
          page.complete,
          page.features !== null ? JSON.stringify(page.features) : null,
          page.communityDisplay !== null ? JSON.stringify(page.communityDisplay) : null,
        ],
      );
    } else {
      const a = existingAttempt.rows[0]!;
      if (a.retired || BigInt(a.resync_epoch) !== currentResyncEpoch) {
        await client.query(
          `UPDATE discovery_snapshot_attempts SET retired = TRUE
            WHERE attempt_id = $1 AND deployment_id = $2 AND community_id = $3`,
          [a.attempt_id, verifiedBinding.deploymentId, verifiedBinding.communityId],
        );
        await client.query(`DELETE FROM staged_local_overlays WHERE attempt_id = $1`, [a.attempt_id]);
        return { ok: false, error: new AggregateError("snapshot_attempt_retired", "Snapshot attempt already retired or superseded by resync", 409) };
      }
      if (page.receivedAtMs > Number(a.expires_at_ms)) {
        // Retire ONLY this attempt (never the producer generation itself).
        await client.query(
          `UPDATE discovery_snapshot_attempts SET retired = TRUE
            WHERE attempt_id = $1 AND deployment_id = $2 AND community_id = $3`,
          [a.attempt_id, verifiedBinding.deploymentId, verifiedBinding.communityId],
        );
        await client.query(`DELETE FROM staged_local_overlays WHERE attempt_id = $1`, [a.attempt_id]);
        return { ok: false, error: new AggregateError("snapshot_expired", "Snapshot exceeded 60-second window", 409) };
      }
      insist(page.receivedAtMs >= Number(a.started_at_ms), "discovery_clock_regressed", "Local clock regressed mid-snapshot", 409);
      insist(!a.terminal_received, "duplicate_terminal_snapshot_page", "Terminal snapshot page already received", 409);
      insist(
        a.binding_digest === page.bindingDigest &&
          BigInt(a.reconciliation_version) === verifiedBinding.reconciliationVersion,
        "snapshot_binding_mismatch",
        "Binding or reconciliation version changed mid-snapshot",
        409,
      );
      insist(BigInt(a.base_seq) === page.baseSeq, "snapshot_base_seq_changed", "baseSeq changed mid-snapshot", 409);
      insist(a.total_count === page.totalCount, "snapshot_total_count_changed", "totalCount changed mid-snapshot", 409);
      insist(a.next_offset === page.offset, "snapshot_offset_mismatch", "Contiguous snapshot offset required", 409);
      insist(page.responseVersion > BigInt(a.last_response_version), "stale_response_version", "Non-monotonic snapshot responseVersion", 409);
      insist(page.issuedAtMs >= Number(a.last_issued_at_ms), "discovery_clock_regressed", "Snapshot issuedAtMs regressed", 409);
      insist(page.headSeq >= BigInt(a.highest_head_seq), "snapshot_head_regressed", "Snapshot headSeq regressed", 409);
      insist(page.compactionFloorSeq >= BigInt(a.compaction_floor_seq), "compaction_floor_regressed", "compactionFloorSeq regressed", 409);
      if (a.last_order_key !== null && firstKey !== null) {
        insist(firstKey > a.last_order_key, "snapshot_cross_page_order_violation", "Cross-page deterministic order violated", 409);
      }

      attemptIdOut = a.attempt_id;
      await client.query(
        `UPDATE discovery_snapshot_attempts
            SET highest_head_seq = $2,
                compaction_floor_seq = $3,
                next_offset = $4,
                last_order_key = COALESCE($5, last_order_key),
                last_response_version = $6,
                last_issued_at_ms = $7,
                terminal_received = $8,
                features_json = COALESCE($9::jsonb, features_json),
                display_json = COALESCE($10::jsonb, display_json)
          WHERE attempt_id = $1`,
        [
          a.attempt_id,
          page.headSeq.toString(),
          page.compactionFloorSeq.toString(),
          page.offset + page.posts.length,
          lastKey,
          page.responseVersion.toString(),
          page.issuedAtMs,
          page.complete,
          page.features !== null ? JSON.stringify(page.features) : null,
          page.communityDisplay !== null ? JSON.stringify(page.communityDisplay) : null,
        ],
      );
    }

    if (page.posts.length > 0) {
      const postIds = page.posts.map((p) => p.postId);
      const dupCheck = await client.query<{ post_id: string }>(
        `SELECT post_id FROM staged_local_overlays
          WHERE attempt_id = $1 AND post_id = ANY($2::text[])`,
        [attemptIdOut, postIds],
      );
      insist(
        dupCheck.rowCount === 0,
        "duplicate_snapshot_post_id",
        "Duplicate or conflicting-kind postId across snapshot pages",
        409,
      );
    }

    // Advance highest observed generation watermark once this page is accepted.
    await recordGenerationWatermark(client, verifiedBinding.deploymentId, verifiedBinding.communityId, page);

    const canApplyImmediateNegatives =
      active !== null &&
      !active.resync_required &&
      active.generation === page.generation &&
      activeMatchesLive(active, live);

    for (const post of page.posts) {
      const serialized = serializePostForStage(post);
      await client.query(
        `INSERT INTO staged_local_overlays (
           attempt_id, deployment_id, community_id, generation, snapshot_id, base_seq, kind, post_id, payload_json
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
        [
          attemptIdOut,
          verifiedBinding.deploymentId,
          verifiedBinding.communityId,
          page.generation,
          page.snapshotId,
          page.baseSeq.toString(),
          post.kind,
          post.postId,
          JSON.stringify(serialized),
        ],
      );
      if (canApplyImmediateNegatives) {
        await applyImmediateNegativePostSuppression(
          client,
          verifiedBinding.deploymentId,
          verifiedBinding.communityId,
          page.generation,
          serialized,
        );
      }
    }

    if (canApplyImmediateNegatives && active !== null) {
      // Only a complete snapshot at or beyond the active sequence establishes
      // absence. An omitted backing song must also stop authorizing its videos.
      if (page.complete && page.baseSeq >= BigInt(active.active_seq)) {
        await client.query(
          `WITH omitted AS (
             UPDATE community_post_overlays o
                SET visible = FALSE, approved_for_display = FALSE, has_artwork = FALSE,
                    artwork_sha256 = NULL, updated_at = now()
              WHERE deployment_id=$1 AND community_id=$2 AND bound_generation=$3
                AND NOT EXISTS (SELECT FROM staged_local_overlays s
                                 WHERE s.attempt_id=$4 AND s.post_id=o.post_id)
              RETURNING post_id, kind, chain_revision, manifest_sha256
           ), cleared AS (
             DELETE FROM blob_refs b USING omitted o
              WHERE b.deployment_id=$1 AND b.community_id=$2 AND b.owner_kind='artwork'
                AND o.kind='song' AND b.owner_id=o.post_id AND b.owner_rev=o.chain_revision
                AND COALESCE(to_jsonb(b)->>'picture_manifest', o.manifest_sha256)=o.manifest_sha256
           )
           DELETE FROM community_open_draws d USING omitted o
            WHERE d.deployment_id=$1 AND d.community_id=$2 AND d.bound_generation=$3 AND d.post_id=o.post_id`,
          [verifiedBinding.deploymentId, verifiedBinding.communityId, page.generation, attemptIdOut],
        );
      }
      await applyPictureRemovals(client, verifiedBinding, [], page.communityDisplay);
      await applyImmediateDynamicClears(
        client,
        verifiedBinding.deploymentId,
        verifiedBinding.communityId,
        active.features_json,
        page.features,
        page,
      );
    }

    return { ok: true, attemptId: attemptIdOut };
  });

  if (!outcome.ok) throw outcome.error;
  return { attemptId: outcome.attemptId };
}

interface SnapshotAttemptRow {
  readonly attempt_id: string;
  readonly deployment_id: string;
  readonly community_id: Hex;
  readonly generation: string;
  readonly binding_digest: Hex;
  readonly reconciliation_version: string;
  readonly resync_epoch: string;
  readonly base_seq: string;
  readonly highest_head_seq: string;
  readonly compaction_floor_seq: string;
  readonly total_count: number;
  readonly next_offset: number;
  readonly last_response_version: string;
  readonly last_issued_at_ms: string;
  readonly started_at_ms: string;
  readonly expires_at_ms: string;
  readonly terminal_received: boolean;
  readonly retired: boolean;
  readonly features_json: DiscoveryFeatures | null;
  readonly display_json: DiscoveryCommunityDisplay | null;
}

interface DeltaChainRow {
  readonly chain_id: string;
  readonly deployment_id: string;
  readonly community_id: Hex;
  readonly attempt_id: string | null;
  readonly generation: string;
  readonly binding_digest: Hex;
  readonly reconciliation_version: string;
  readonly resync_epoch: string;
  readonly next_since: string;
  readonly highest_head_seq: string;
  readonly compaction_floor_seq: string;
  readonly last_response_version: string;
  readonly last_issued_at_ms: string;
  readonly retired: boolean;
}

/**
 * Stages one validated delta page (supporting both steady-state multi-page deltas
 * and snapshot catch-up chains).
 * - Verifies caller-supplied attemptId/chainId ownership BEFORE any error cleanup.
 * - Enforces resync_required & resync_epoch so steady deltas and pre-invalidation
 *   attempts cannot bypass a required full snapshot resync.
 * - Enforces global per-generation monotonic watermarks across all chains/attempts
 *   before any mutation.
 * - Non-terminal pages (hasMore=true) immediately apply negative evidence without
 *   advancing active_seq, extending grant_expires_at_ms, or publishing positives.
 * - Caught-up tail (hasMore=false) atomically commits all staged events (and snapshot
 *   promotion if attemptId is set), retires superseded generations ONLY on confirmed
 *   transition, and cleans up only its own staged rows.
 */
export async function stageDiscoveryDeltaPage(
  pool: PgPool,
  input: {
    readonly page: ValidatedDeltaResponse;
    readonly chainId?: string;
    readonly attemptId?: string;
    readonly nowMs: number;
    readonly receivedAtMs?: number;
    readonly clock?: () => number;
    readonly enforceEligibility?: boolean;
    readonly expectedLease?: { readonly leaseKey: string; readonly ownerId: string };
  },
): Promise<{ readonly chainId: string; readonly committed: boolean }> {
  const { page } = input;
  const binding = page.verifiedBinding;
  const receiptFloorMs = Math.max(page.receivedAtMs, input.receivedAtMs ?? page.receivedAtMs);
  insist(
    input.nowMs >= receiptFloorMs,
    "discovery_clock_regressed",
    "Discovery commit clock regressed relative to response receipt time",
    409,
  );

  const outcome = await withTransaction(
    pool,
    async (
      client,
    ): Promise<
      | { readonly ok: true; readonly chainId: string; readonly committed: boolean }
      | { readonly ok: false; readonly error: AggregateError }
    > => {
    const { matches, live } = await lockAndCheckLiveBinding(client, binding);
    const active = await fetchActiveDiscovery(client, binding.deploymentId, binding.communityId);
    // Resample trusted clock AFTER acquiring deployments/communities locks and enforce strict
    // monotonicity from response receipt time through lock acquisition (PR2-R2 #9, PR2-R3 #9).
    const nowMs = input.clock ? input.clock() : input.nowMs;
    insist(
      nowMs >= input.nowMs && nowMs >= receiptFloorMs,
      "discovery_clock_regressed",
      "Clock regressed while awaiting discovery lock",
      409,
    );
    if (input.expectedLease !== undefined) {
      await assertWorkerLeaseOwnedInTx(
        client,
        input.expectedLease.leaseKey,
        input.expectedLease.ownerId,
        input.clock ?? nowMs,
      );
    }

    if (input.enforceEligibility === true) {
      await assertCommunityEligibleForHttpsInTx(
        client,
        binding.deploymentId,
        binding.communityId,
        nowMs,
      );
    }

    // Ownership checks BEFORE any cleanup so mixed-deployment IDs can never retire another deployment's work.
    let preloadedAttempt: SnapshotAttemptRow | null = null;
    if (input.attemptId !== undefined) {
      const attRes = await client.query<SnapshotAttemptRow>(
        `SELECT attempt_id, deployment_id, community_id, generation, binding_digest,
                reconciliation_version, resync_epoch, base_seq, highest_head_seq,
                compaction_floor_seq, total_count, next_offset, last_response_version,
                last_issued_at_ms, started_at_ms, expires_at_ms, terminal_received, retired,
                features_json, display_json
           FROM discovery_snapshot_attempts
          WHERE attempt_id = $1
          FOR UPDATE`,
        [input.attemptId],
      );
      insist(attRes.rowCount === 1, "snapshot_attempt_not_found", "Unknown snapshot attempt", 409);
      preloadedAttempt = attRes.rows[0]!;
      insist(
        preloadedAttempt.deployment_id === binding.deploymentId &&
          preloadedAttempt.community_id === binding.communityId,
        "attempt_binding_mismatch",
        "Cross-deployment or cross-community snapshot attempt mismatch",
        409,
      );
    }

    let preloadedChain: DeltaChainRow | null = null;
    if (input.chainId !== undefined) {
      const chainRes = await client.query<DeltaChainRow>(
        `SELECT chain_id, deployment_id, community_id, attempt_id, generation, binding_digest,
                reconciliation_version, resync_epoch, next_since, highest_head_seq,
                compaction_floor_seq, last_response_version, last_issued_at_ms, retired
           FROM discovery_delta_chains
          WHERE chain_id = $1
          FOR UPDATE`,
        [input.chainId],
      );
      insist(chainRes.rowCount === 1, "delta_chain_not_found", "Unknown delta chain", 409);
      preloadedChain = chainRes.rows[0]!;
      insist(
        preloadedChain.deployment_id === binding.deploymentId &&
          preloadedChain.community_id === binding.communityId &&
          (preloadedChain.attempt_id ?? undefined) === input.attemptId,
        "delta_binding_mismatch",
        "Cross-deployment, cross-community, or cross-attempt delta chain mismatch",
        409,
      );
    }

    const retireChainOwnRows = async (cid: string | undefined): Promise<void> => {
      if (!cid) return;
      const owned = await client.query<{ chain_id: string }>(
        `UPDATE discovery_delta_chains
            SET retired = TRUE
          WHERE chain_id = $1
            AND deployment_id = $2
            AND community_id = $3
            AND (($4::uuid IS NULL AND attempt_id IS NULL) OR attempt_id = $4::uuid)
          RETURNING chain_id`,
        [cid, binding.deploymentId, binding.communityId, input.attemptId ?? null],
      );
      if (owned.rowCount === 1) {
        await client.query(`DELETE FROM staged_delta_events WHERE chain_id = $1`, [cid]);
      }
    };

    const retireAttemptOwnRows = async (aid: string | undefined): Promise<void> => {
      if (!aid) return;
      const owned = await client.query<{ attempt_id: string }>(
        `UPDATE discovery_snapshot_attempts
            SET retired = TRUE
          WHERE attempt_id = $1
            AND deployment_id = $2
            AND community_id = $3
          RETURNING attempt_id`,
        [aid, binding.deploymentId, binding.communityId],
      );
      if (owned.rowCount === 1) {
        await client.query(`DELETE FROM staged_local_overlays WHERE attempt_id = $1`, [aid]);
      }
    };

    if (!matches) {
      if (active !== null && !activeMatchesLive(active, live)) {
        await revokeCommunityDiscoveryUnderLock(
          client,
          binding.deploymentId,
          binding.communityId,
          "binding_changed",
          !active.resync_required,
        );
      }
      await retireChainOwnRows(input.chainId);
      await retireAttemptOwnRows(input.attemptId);
      return { ok: false, error: new AggregateError("binding_changed", "Live community binding drifted before delta step", 409) };
    }

    const currentResyncEpoch = active !== null ? BigInt(active.resync_epoch) : 0n;
    const wm = await fetchGenerationWatermark(client, binding.deploymentId, binding.communityId, page.generation);

    let expectedNextSince: bigint;
    let minResp: bigint;
    let minIssued: number;
    let minHead: bigint;
    let minFloor: bigint;

    if (preloadedAttempt !== null) {
      const attemptRow = preloadedAttempt;
      if (attemptRow.retired || BigInt(attemptRow.resync_epoch) !== currentResyncEpoch) {
        await retireChainOwnRows(input.chainId);
        await retireAttemptOwnRows(attemptRow.attempt_id);
        return { ok: false, error: new AggregateError("snapshot_attempt_retired", "Snapshot attempt already retired or superseded by resync", 409) };
      }
      if (nowMs > Number(attemptRow.expires_at_ms)) {
        // Retire ONLY this attempt (never the producer generation itself).
        await retireChainOwnRows(input.chainId);
        await retireAttemptOwnRows(attemptRow.attempt_id);
        return { ok: false, error: new AggregateError("snapshot_expired", "Snapshot attempt expired", 409) };
      }
      insist(nowMs >= Number(attemptRow.started_at_ms), "discovery_clock_regressed", "Clock regressed below snapshot start", 409);
      insist(
        attemptRow.terminal_received && attemptRow.next_offset === attemptRow.total_count,
        "snapshot_not_terminal",
        "Snapshot paging incomplete",
        409,
      );
      insist(
        attemptRow.binding_digest === page.bindingDigest &&
          BigInt(attemptRow.reconciliation_version) === binding.reconciliationVersion,
        "attempt_binding_mismatch",
        "Snapshot attempt binding or reconciliation version mismatch",
        409,
      );
      insist(attemptRow.generation === page.generation, "generation_mismatch", "Catch-up delta generation mismatch", 409);

      if (wm !== null && wm.retired) {
        await retireChainOwnRows(input.chainId);
        await retireAttemptOwnRows(attemptRow.attempt_id);
        return { ok: false, error: new AggregateError("stale_generation", "Cannot promote previously retired generation", 409) };
      }

      expectedNextSince = BigInt(attemptRow.base_seq);
      minResp = BigInt(attemptRow.last_response_version);
      minIssued = Number(attemptRow.last_issued_at_ms);
      minHead = BigInt(attemptRow.highest_head_seq);
      minFloor = BigInt(attemptRow.compaction_floor_seq);

      if (active !== null) {
        if (active.generation !== attemptRow.generation) {
          if (Number(active.issued_at_ms) > minIssued) minIssued = Number(active.issued_at_ms);
        } else {
          if (BigInt(active.response_version) > minResp) minResp = BigInt(active.response_version);
          if (Number(active.issued_at_ms) > minIssued) minIssued = Number(active.issued_at_ms);
          if (BigInt(active.highest_head_seq) > minHead) minHead = BigInt(active.highest_head_seq);
          if (BigInt(active.compaction_floor_seq) > minFloor) minFloor = BigInt(active.compaction_floor_seq);
        }
      }
    } else {
      insist(active !== null, "discovery_state_missing", "Must complete snapshot before steady delta", 409);
      if (active.resync_required) {
        await retireChainOwnRows(input.chainId);
        return { ok: false, error: new AggregateError("discovery_resync_required", "Full snapshot resync required before steady delta", 409) };
      }
      if (!activeMatchesLive(active, live)) {
        await revokeCommunityDiscoveryUnderLock(client, binding.deploymentId, binding.communityId, "discovery_resync_required", true);
        await retireChainOwnRows(input.chainId);
        return { ok: false, error: new AggregateError("discovery_resync_required", "Active discovery state no longer matches live binding", 409) };
      }
      if (active.generation !== page.generation) {
        if ((wm !== null && wm.retired) || page.issuedAtMs < Number(active.issued_at_ms)) {
          await retireChainOwnRows(input.chainId);
          return { ok: false, error: new AggregateError("stale_generation", "Ignoring stale delta from superseded generation", 409) };
        }
        await revokeCommunityDiscoveryUnderLock(client, binding.deploymentId, binding.communityId, "discovery_resync_required", true);
        await retireChainOwnRows(input.chainId);
        return { ok: false, error: new AggregateError("discovery_resync_required", "Generation mismatch requires snapshot resync", 409) };
      }
      expectedNextSince = BigInt(active.active_seq);
      minResp = BigInt(active.response_version);
      minIssued = Number(active.issued_at_ms);
      minHead = BigInt(active.highest_head_seq);
      minFloor = BigInt(active.compaction_floor_seq);
    }

    // Apply global per-generation watermark floors across ALL attempts/chains before any mutation.
    if (wm !== null) {
      insist(!wm.retired, "stale_generation", "Generation was retired by a confirmed transition", 409);
      if (BigInt(wm.max_response_version) > minResp) minResp = BigInt(wm.max_response_version);
      if (Number(wm.max_issued_at_ms) > minIssued) minIssued = Number(wm.max_issued_at_ms);
      if (BigInt(wm.max_head_seq) > minHead) minHead = BigInt(wm.max_head_seq);
      if (BigInt(wm.max_compaction_floor_seq) > minFloor) minFloor = BigInt(wm.max_compaction_floor_seq);
    }

    if (preloadedChain !== null) {
      const ch = preloadedChain;
      if (ch.retired || BigInt(ch.resync_epoch) !== currentResyncEpoch) {
        await retireChainOwnRows(ch.chain_id);
        return { ok: false, error: new AggregateError("delta_chain_retired", "Delta chain already retired or superseded by resync", 409) };
      }
      insist(
        ch.generation === page.generation &&
          ch.binding_digest === page.bindingDigest &&
          BigInt(ch.reconciliation_version) === binding.reconciliationVersion,
        "delta_binding_mismatch",
        "Delta continuation does not match chain binding",
        409,
      );
      expectedNextSince = BigInt(ch.next_since);
      if (BigInt(ch.last_response_version) > minResp) minResp = BigInt(ch.last_response_version);
      if (Number(ch.last_issued_at_ms) > minIssued) minIssued = Number(ch.last_issued_at_ms);
      if (BigInt(ch.highest_head_seq) > minHead) minHead = BigInt(ch.highest_head_seq);
      if (BigInt(ch.compaction_floor_seq) > minFloor) minFloor = BigInt(ch.compaction_floor_seq);
    }

    // Check monotonic response/clock/head/floor BEFORE handling mid-run compaction so stale input cannot trigger spurious revokes.
    insist(page.responseVersion > minResp, "stale_response_version", "Non-monotonic delta responseVersion", 409);
    insist(page.issuedAtMs >= minIssued, "discovery_clock_regressed", "Delta issuedAtMs regressed", 409);
    insist(page.headSeq >= minHead, "delta_head_regressed", "Delta headSeq regressed", 409);
    insist(page.compactionFloorSeq >= minFloor, "compaction_floor_regressed", "Delta compactionFloorSeq regressed", 409);

    if (page.compactionFloorSeq > expectedNextSince) {
      await recordGenerationWatermark(client, binding.deploymentId, binding.communityId, page);
      if (active !== null && active.generation === page.generation && activeMatchesLive(active, live)) {
        await revokeCommunityDiscoveryUnderLock(client, binding.deploymentId, binding.communityId, "compaction_mid_run", true);
      }
      await retireChainOwnRows(input.chainId);
      await retireAttemptOwnRows(input.attemptId);
      return { ok: false, error: new AggregateError("discovery_resync_required", "History compacted past expected sequence", 409) };
    }

    insist(page.since === expectedNextSince, "delta_chain_gap", "Non-contiguous delta since sequence", 409);

    const serializedEvents = page.events.map(serializeDeltaEventForStage);

    // Two-pass cross-attempt canonical event replay check: verify ALL events against observed
    // digests before inserting any new digests so a conflicting page never records partial digests.
    // Track exact replayed sequences so identical historical edit-then-remove retries do not
    // falsely conflict with an already-recorded later removal.
    const pendingDigests: { readonly seq: string; readonly digest: Hex }[] = [];
    const replayedSeqs = new Set<string>();
    for (const evt of serializedEvents) {
      const digest = hashJson(evt);
      const existingEvt = await client.query<{ event_sha256: string }>(
        `SELECT event_sha256 FROM discovery_observed_event_digests
          WHERE deployment_id = $1 AND community_id = $2 AND generation = $3 AND event_seq = $4`,
        [binding.deploymentId, binding.communityId, page.generation, evt.seq],
      );
      if (existingEvt.rowCount === 1) {
        if (existingEvt.rows[0]!.event_sha256 !== digest) {
          await recordGenerationWatermark(client, binding.deploymentId, binding.communityId, page);
          await revokeCommunityDiscoveryUnderLock(
            client,
            binding.deploymentId,
            binding.communityId,
            "conflicting_delta_event",
            true,
          );
          await retireChainOwnRows(input.chainId);
          await retireAttemptOwnRows(input.attemptId);
          return {
            ok: false,
            error: new AggregateError(
              "conflicting_delta_event",
              `Conflicting event content observed at sequence ${evt.seq}; full resync required`,
              409,
            ),
          };
        }
        replayedSeqs.add(evt.seq);
      } else {
        pendingDigests.push({ seq: evt.seq, digest });
      }
    }
    for (const item of pendingDigests) {
      await client.query(
        `INSERT INTO discovery_observed_event_digests (
           deployment_id, community_id, generation, event_seq, event_sha256
         ) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (deployment_id, community_id, generation, event_seq) DO NOTHING`,
        [binding.deploymentId, binding.communityId, page.generation, item.seq, item.digest],
      );
    }

    // Update per-post removal/restoration tombstones for newly observed events only.
    // Verified identical historical replays keep their already-recorded tombstone state intact.
    for (const evt of serializedEvents) {
      if (replayedSeqs.has(evt.seq)) continue;
      const evtSeq = BigInt(evt.seq);
      if (evt.type === "post_removed" || (evt.type === "post_upsert" && isNegativePost(evt.post))) {
        const postId = evt.type === "post_removed" ? evt.postId : evt.post.postId;
        await client.query(
          `INSERT INTO discovery_post_tombstones (
             deployment_id, community_id, generation, post_id, removed_at_seq, restored_at_seq
           ) VALUES ($1,$2,$3,$4,$5,NULL)
           ON CONFLICT (deployment_id, community_id, generation, post_id) DO UPDATE SET
             removed_at_seq = GREATEST(discovery_post_tombstones.removed_at_seq, EXCLUDED.removed_at_seq),
             restored_at_seq = CASE
               WHEN discovery_post_tombstones.restored_at_seq IS NOT NULL
                    AND discovery_post_tombstones.restored_at_seq > GREATEST(discovery_post_tombstones.removed_at_seq, EXCLUDED.removed_at_seq)
               THEN discovery_post_tombstones.restored_at_seq
               ELSE NULL
             END`,
          [binding.deploymentId, binding.communityId, page.generation, postId, evt.seq],
        );
      } else if (evt.type === "post_upsert") {
        const tomb = await client.query<{ removed_at_seq: string }>(
          `SELECT removed_at_seq FROM discovery_post_tombstones
            WHERE deployment_id = $1 AND community_id = $2 AND generation = $3 AND post_id = $4`,
          [binding.deploymentId, binding.communityId, page.generation, evt.post.postId],
        );
        if (tomb.rowCount === 1) {
          const removedAt = BigInt(tomb.rows[0]!.removed_at_seq);
          if (evtSeq <= removedAt) {
            await recordGenerationWatermark(client, binding.deploymentId, binding.communityId, page);
            await revokeCommunityDiscoveryUnderLock(
              client,
              binding.deploymentId,
              binding.communityId,
              "conflicting_delta_event",
              true,
            );
            await retireChainOwnRows(input.chainId);
            await retireAttemptOwnRows(input.attemptId);
            return {
              ok: false,
              error: new AggregateError(
                "conflicting_delta_event",
                `Positive upsert at seq ${evtSeq} cannot precede or equal removal at seq ${removedAt}`,
                409,
              ),
            };
          }
          await client.query(
            `UPDATE discovery_post_tombstones
                SET restored_at_seq = COALESCE(LEAST(restored_at_seq, $5::numeric), $5::numeric)
              WHERE deployment_id = $1 AND community_id = $2 AND generation = $3 AND post_id = $4`,
            [binding.deploymentId, binding.communityId, page.generation, evt.post.postId, evt.seq],
          );
        }
      }
    }

    if (page.hasMore) {
      insist(page.events.length > 0 && page.seq > page.since, "empty_nonterminal_delta_page", "Non-terminal delta page must make progress", 409);

      await recordGenerationWatermark(client, binding.deploymentId, binding.communityId, page);

      let activeChainId: string;
      if (input.chainId === undefined) {
        activeChainId = randomUUID();
        await client.query(
          `INSERT INTO discovery_delta_chains (
             chain_id, deployment_id, community_id, attempt_id, generation, binding_digest,
             reconciliation_version, resync_epoch, start_since, next_since, highest_head_seq,
             compaction_floor_seq, last_response_version, last_issued_at_ms, retired
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,FALSE)`,
          [
            activeChainId,
            binding.deploymentId,
            binding.communityId,
            input.attemptId ?? null,
            page.generation,
            page.bindingDigest,
            binding.reconciliationVersion.toString(),
            currentResyncEpoch.toString(),
            page.since.toString(),
            page.seq.toString(),
            page.headSeq.toString(),
            page.compactionFloorSeq.toString(),
            page.responseVersion.toString(),
            page.issuedAtMs,
          ],
        );
      } else {
        activeChainId = input.chainId;
        await client.query(
          `UPDATE discovery_delta_chains
              SET next_since = $2,
                  highest_head_seq = $3,
                  compaction_floor_seq = $4,
                  last_response_version = $5,
                  last_issued_at_ms = $6
            WHERE chain_id = $1`,
          [
            activeChainId,
            page.seq.toString(),
            page.headSeq.toString(),
            page.compactionFloorSeq.toString(),
            page.responseVersion.toString(),
            page.issuedAtMs,
          ],
        );
      }

      for (const evt of serializedEvents) {
        await client.query(
          `INSERT INTO staged_delta_events (chain_id, event_seq, event_json)
           VALUES ($1,$2,$3::jsonb)`,
          [activeChainId, evt.seq, JSON.stringify(evt)],
        );
      }

      // Immediately apply negative evidence to matching active state without extending grant or publishing positives.
      if (active !== null && !active.resync_required && active.generation === page.generation && activeMatchesLive(active, live)) {
        await applyPictureRemovals(client, binding, serializedEvents, page.communityDisplay);
        let curFeatures = page.features ?? active.features_json;
        let featuresRestricted = page.features !== null;
        for (const evt of serializedEvents) {
          if (evt.type === "post_removed") {
            const { rows: [removed] } = await client.query<OverlayEdition & { kind: string }>(
              `DELETE FROM community_post_overlays
                WHERE deployment_id=$1 AND community_id=$2 AND post_id=$3 AND bound_generation=$4
                RETURNING kind, chain_revision, manifest_sha256`,
              [binding.deploymentId, binding.communityId, evt.postId, page.generation],
            );
            if (removed?.kind === "song") {
              await clearStagedArtwork(client, binding.deploymentId, binding.communityId, evt.postId, removed);
            }
          } else if (evt.type === "post_upsert") {
            await applyImmediateNegativePostSuppression(client, binding.deploymentId, binding.communityId, page.generation, evt.post);
          } else if (evt.type === "meta_replaced") {
            curFeatures = {
              study: curFeatures.study && evt.features.study,
              karaoke: curFeatures.karaoke && evt.features.karaoke,
              dance: curFeatures.dance && evt.features.dance,
              rewards: curFeatures.rewards && evt.features.rewards,
              live: curFeatures.live && evt.features.live,
              videos: curFeatures.videos && evt.features.videos,
            };
            featuresRestricted = true;
          }
        }
        await applyImmediateDynamicClears(
          client,
          binding.deploymentId,
          binding.communityId,
          active.features_json,
          featuresRestricted ? curFeatures : null,
          page,
        );
      }

      return { ok: true, chainId: activeChainId, committed: false };
    }

    // Caught-up tail (hasMore === false): resample clock right before promotion so any
    // processing time after lock acquisition still enforces fresh grants, snapshot window,
    // and live HTTPS eligibility (PR2-R2 #9).
    const promoteNowMs = input.clock ? input.clock() : nowMs;
    insist(promoteNowMs >= nowMs, "discovery_clock_regressed", "Clock regressed before discovery promotion", 409);
    if (preloadedAttempt !== null && promoteNowMs > Number(preloadedAttempt.expires_at_ms)) {
      await retireChainOwnRows(input.chainId);
      await retireAttemptOwnRows(preloadedAttempt.attempt_id);
      return { ok: false, error: new AggregateError("snapshot_expired", "Snapshot attempt expired before promotion", 409) };
    }
    if (input.enforceEligibility === true) {
      await assertCommunityEligibleForHttpsInTx(
        client,
        binding.deploymentId,
        binding.communityId,
        promoteNowMs,
      );
    }
    const highestHeadSeq = page.headSeq > minHead ? page.headSeq : minHead;
    insist(page.seq >= highestHeadSeq, "delta_did_not_reach_highest_head", "Catch-up must reach highest observed headSeq", 409);
    insist(page.effectiveGrantExpiresAtMs > promoteNowMs, "discovery_already_expired", "Delta grant already expired", 409);
    insist(page.features !== null && page.communityDisplay !== null, "delta_meta_missing", "Caught-up delta requires full metadata", 400);

    await recordGenerationWatermark(client, binding.deploymentId, binding.communityId, page);

    const priorEvents: StagedDeltaEventPayload[] = [];
    if (input.chainId !== undefined) {
      const stagedEvts = await client.query<{ event_json: StagedDeltaEventPayload }>(
        `SELECT event_json FROM staged_delta_events
          WHERE chain_id = $1
          ORDER BY event_seq ASC`,
        [input.chainId],
      );
      for (const row of stagedEvts.rows) {
        priorEvents.push(row.event_json);
      }
    }
    const allEvents: readonly StagedDeltaEventPayload[] = [...priorEvents, ...serializedEvents];

    const features: DiscoveryFeatures = page.features;
    const display: DiscoveryCommunityDisplay = page.communityDisplay;
    let lastMetaEvent: Extract<StagedDeltaEventPayload, { readonly type: "meta_replaced" }> | null = null;
    for (const evt of allEvents) {
      if (evt.type === "meta_replaced") lastMetaEvent = evt;
    }
    if (lastMetaEvent !== null) {
      insist(
        canonicalJson(lastMetaEvent.features) === canonicalJson(features) &&
          canonicalJson(lastMetaEvent.communityDisplay) === canonicalJson(display),
        "delta_meta_mismatch",
        "Last meta_replaced event does not match caught-up delta features/communityDisplay",
        400,
      );
    } else if (preloadedAttempt !== null) {
      if (preloadedAttempt.features_json !== null && preloadedAttempt.display_json !== null) {
        insist(
          canonicalJson(preloadedAttempt.features_json) === canonicalJson(features) &&
            canonicalJson(preloadedAttempt.display_json) === canonicalJson(display),
          "delta_meta_mismatch",
          "Caught-up delta features/communityDisplay changed from snapshot without meta_replaced",
          400,
        );
      }
    } else if (active !== null) {
      insist(
        canonicalJson(active.features_json) === canonicalJson(features) &&
          canonicalJson(active.display_json) === canonicalJson(display),
        "delta_meta_mismatch",
        "Steady delta features/communityDisplay changed from active state without meta_replaced",
        400,
      );
    }

    if (preloadedAttempt !== null) {
      const attemptRow = preloadedAttempt;
      if (
        active !== null &&
        active.pending_generation !== null &&
        active.pending_generation !== page.generation
      ) {
        await retireChainOwnRows(input.chainId);
        await retireAttemptOwnRows(attemptRow.attempt_id);
        return {
          ok: false,
          error: new AggregateError(
            "snapshot_attempt_retired",
            "Snapshot attempt superseded by a newer pending generation",
            409,
          ),
        };
      }
      const stagedRes = await client.query<{ post_id: Hex; payload_json: StagedPostPayload }>(
        `SELECT post_id, payload_json
           FROM staged_local_overlays
          WHERE attempt_id = $1
          ORDER BY kind ASC, post_id ASC`,
        [attemptRow.attempt_id],
      );
      insist(stagedRes.rowCount === attemptRow.total_count, "staged_snapshot_count_mismatch");

      const effectivePosts = new Map<Hex, StagedPostPayload>();
      for (const row of stagedRes.rows) {
        effectivePosts.set(row.post_id, row.payload_json);
      }
      await applyArtworkRemovals(client, binding, page.generation, allEvents, effectivePosts);
      for (const evt of allEvents) {
        if (evt.type === "post_removed") {
          effectivePosts.delete(evt.postId);
        } else if (evt.type === "post_upsert") {
          effectivePosts.set(evt.post.postId, evt.post);
        }
      }

      // Enforce SPEC.md:125 on snapshot promotion: never infer restoration from missing history
      // or a snapshot alone. Reject contradictory observed history and suppress any tombstoned
      // post (and its dependent openDraws) until an explicit higher-sequence positive post_upsert
      // has been accepted.
      const suppressedTombstonedIds: Hex[] = [];
      for (const post of effectivePosts.values()) {
        if (isNegativePost(post)) continue;
        const tomb = await client.query<{ removed_at_seq: string; restored_at_seq: string | null }>(
          `SELECT removed_at_seq, restored_at_seq FROM discovery_post_tombstones
            WHERE deployment_id = $1 AND community_id = $2 AND generation = $3 AND post_id = $4`,
          [binding.deploymentId, binding.communityId, page.generation, post.postId],
        );
        if (tomb.rowCount === 1) {
          const removedAt = BigInt(tomb.rows[0]!.removed_at_seq);
          const restoredAt = tomb.rows[0]!.restored_at_seq === null ? null : BigInt(tomb.rows[0]!.restored_at_seq);
          const hasVerifiedRestoration =
            restoredAt !== null && restoredAt > removedAt && page.seq >= restoredAt;
          if (!hasVerifiedRestoration) {
            let conflict = page.seq <= removedAt;
            if (!conflict) {
              const obsRes = await client.query<{ cnt: string }>(
                `SELECT COUNT(*)::text AS cnt FROM discovery_observed_event_digests
                  WHERE deployment_id = $1 AND community_id = $2 AND generation = $3
                    AND event_seq > $4 AND event_seq <= $5`,
                [binding.deploymentId, binding.communityId, page.generation, removedAt.toString(), page.seq.toString()],
              );
              if (BigInt(obsRes.rows[0]!.cnt) === page.seq - removedAt) {
                conflict = true;
              }
            }
            if (conflict) {
              await revokeCommunityDiscoveryUnderLock(client, binding.deploymentId, binding.communityId, "conflicting_snapshot_post", true);
              await retireChainOwnRows(input.chainId);
              await retireAttemptOwnRows(attemptRow.attempt_id);
              return {
                ok: false,
                error: new AggregateError(
                  "conflicting_snapshot_post",
                  `Snapshot promotion at seq ${page.seq} conflicts with prior removal of ${post.postId} at seq ${removedAt}`,
                  409,
                ),
              };
            }
            // Missing history between removedAt and page.seq proves nothing about restoration:
            // keep this post and its dependent items suppressed without altering the tombstone.
            suppressedTombstonedIds.push(post.postId);
          }
        }
      }
      for (const suppressedId of suppressedTombstonedIds) {
        effectivePosts.delete(suppressedId);
      }

      const bindingOrGenerationChanged =
        active === null || active.generation !== page.generation || !activeMatchesLive(active, live);

      await client.query(`DELETE FROM community_open_draws WHERE deployment_id = $1 AND community_id = $2`, [binding.deploymentId, binding.communityId]);
      await client.query(`DELETE FROM community_live_cards WHERE deployment_id = $1 AND community_id = $2`, [binding.deploymentId, binding.communityId]);
      await client.query(`DELETE FROM community_post_overlays WHERE deployment_id = $1 AND community_id = $2`, [binding.deploymentId, binding.communityId]);
      if (bindingOrGenerationChanged) {
        await client.query(
          `DELETE FROM community_authors WHERE deployment_id = $1 AND community_id = $2`,
          [binding.deploymentId, binding.communityId],
        );
      }
      await applyPictureRemovals(client, binding, allEvents, display, attemptRow.display_json);
      const survivingArtworkIds = [...effectivePosts.values()]
        .filter((p) => p.kind === "song" && p.hasArtwork && p.artworkSha256 !== null)
        .map((p) => p.postId);
      if (survivingArtworkIds.length === 0) {
        await client.query(
          `DELETE FROM blob_refs WHERE deployment_id = $1 AND community_id = $2 AND owner_kind = 'artwork'`,
          [binding.deploymentId, binding.communityId],
        );
      } else {
        await client.query(
          `DELETE FROM blob_refs
            WHERE deployment_id = $1 AND community_id = $2 AND owner_kind = 'artwork'
              AND NOT (owner_id = ANY($3::text[]))`,
          [binding.deploymentId, binding.communityId, survivingArtworkIds],
        );
      }

      for (const post of effectivePosts.values()) {
        await upsertOverlayRow(client, binding.deploymentId, binding.communityId, page.generation, post);
      }
      if (page.livePostsComplete && features.live) {
        await replaceLiveCards(client, binding.deploymentId, binding.communityId, page.generation, page.effectiveGrantExpiresAtMs, page.livePosts, promoteNowMs);
      }
      if (page.openDrawsComplete && features.rewards && features.karaoke) {
        await replaceOpenDraws(client, binding.deploymentId, binding.communityId, page.generation, page.effectiveGrantExpiresAtMs, effectivePosts, page.openDraws, promoteNowMs);
      }

      await client.query(
        `INSERT INTO community_discovery_state (
           deployment_id, community_id, verified_origin, bound_config_rev, bound_config_sha256,
           bound_controller_rev, bound_origin_rev, installation_id, bound_reconciliation_version,
           generation, active_seq, highest_head_seq, compaction_floor_seq, response_version,
           issued_at_ms, grant_expires_at_ms, resync_required, resync_epoch, pending_generation,
           features_json, display_json, last_ok_at, last_error
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,FALSE,$17,NULL,$18::jsonb,$19::jsonb,now(),NULL)
         ON CONFLICT (deployment_id, community_id) DO UPDATE SET
           verified_origin = EXCLUDED.verified_origin,
           bound_config_rev = EXCLUDED.bound_config_rev,
           bound_config_sha256 = EXCLUDED.bound_config_sha256,
           bound_controller_rev = EXCLUDED.bound_controller_rev,
           bound_origin_rev = EXCLUDED.bound_origin_rev,
           installation_id = EXCLUDED.installation_id,
           bound_reconciliation_version = EXCLUDED.bound_reconciliation_version,
           generation = EXCLUDED.generation,
           active_seq = EXCLUDED.active_seq,
           highest_head_seq = EXCLUDED.highest_head_seq,
           compaction_floor_seq = EXCLUDED.compaction_floor_seq,
           response_version = EXCLUDED.response_version,
           issued_at_ms = EXCLUDED.issued_at_ms,
           grant_expires_at_ms = EXCLUDED.grant_expires_at_ms,
           resync_required = FALSE,
           pending_generation = NULL,
           features_json = EXCLUDED.features_json,
           display_json = EXCLUDED.display_json,
           last_ok_at = now(),
           last_error = NULL`,
        [
          binding.deploymentId,
          binding.communityId,
          binding.canonicalOrigin,
          binding.configurationRevision.toString(),
          binding.configurationSha256,
          binding.controllerRevision.toString(),
          binding.originRevision.toString(),
          binding.installationId,
          binding.reconciliationVersion.toString(),
          page.generation,
          page.seq.toString(),
          highestHeadSeq.toString(),
          page.compactionFloorSeq.toString(),
          page.responseVersion.toString(),
          page.issuedAtMs,
          page.effectiveGrantExpiresAtMs,
          currentResyncEpoch.toString(),
          JSON.stringify(features),
          JSON.stringify(display),
        ],
      );

      // Retire ONLY confirmed predecessors (previous active generation if any, plus older
      // superseded generations whose max_issued_at_ms <= page.issuedAtMs) — never retiring a newer generation!
      const prevActiveGen = active !== null && active.generation !== page.generation ? active.generation : null;
      if (prevActiveGen !== null && active !== null) {
        await client.query(
          `INSERT INTO community_generation_watermarks (
             deployment_id, community_id, generation, max_response_version,
             max_issued_at_ms, max_head_seq, max_compaction_floor_seq, retired
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE)
           ON CONFLICT (deployment_id, community_id, generation) DO UPDATE SET retired = TRUE`,
          [
            binding.deploymentId,
            binding.communityId,
            active.generation,
            active.response_version,
            active.issued_at_ms,
            active.highest_head_seq,
            active.compaction_floor_seq,
          ],
        );
      }
      const retiredGens = await client.query<{ generation: string }>(
        `UPDATE community_generation_watermarks
            SET retired = TRUE
          WHERE deployment_id = $1 AND community_id = $2
            AND generation <> $3
            AND (($4::text IS NOT NULL AND generation = $4::text) OR max_issued_at_ms <= $5)
          RETURNING generation`,
        [binding.deploymentId, binding.communityId, page.generation, prevActiveGen, page.issuedAtMs],
      );
      const retiredGenIds = [
        ...new Set([...(prevActiveGen !== null ? [prevActiveGen] : []), ...retiredGens.rows.map((r) => r.generation)]),
      ];
      if (retiredGenIds.length > 0) {
        await client.query(
          `DELETE FROM discovery_observed_event_digests
            WHERE deployment_id = $1 AND community_id = $2 AND generation = ANY($3::text[])`,
          [binding.deploymentId, binding.communityId, retiredGenIds],
        );
        await client.query(
          `DELETE FROM discovery_post_tombstones
            WHERE deployment_id = $1 AND community_id = $2 AND generation = ANY($3::text[])`,
          [binding.deploymentId, binding.communityId, retiredGenIds],
        );
      }

      // Retire this attempt, superseded same-generation attempts, and older-generation attempts,
      // and delete staged_local_overlays for ALL newly retired attempts in scope.
      const retiredAttempts = await client.query<{ attempt_id: string }>(
        `UPDATE discovery_snapshot_attempts
            SET retired = TRUE
          WHERE deployment_id = $1 AND community_id = $2
            AND (
              attempt_id = $3
              OR (retired = FALSE AND generation = $4 AND last_response_version <= $5)
              OR (retired = FALSE AND generation <> $4 AND last_issued_at_ms <= $6)
            )
          RETURNING attempt_id`,
        [
          binding.deploymentId,
          binding.communityId,
          attemptRow.attempt_id,
          page.generation,
          page.responseVersion.toString(),
          page.issuedAtMs,
        ],
      );
      if (retiredAttempts.rows.length > 0) {
        await client.query(
          `DELETE FROM staged_local_overlays WHERE attempt_id = ANY($1::uuid[])`,
          [retiredAttempts.rows.map((r) => r.attempt_id)],
        );
      }
    } else {
      await applyArtworkRemovals(client, binding, page.generation, allEvents);
      // Reduce allEvents per postId into final resulting disposition so historical edit-then-remove
      // replays resolve cleanly to removal, while verifying resulting positive states against tombstones.
      const finalPostState = new Map<
        Hex,
        | { readonly type: "removed" }
        | { readonly type: "upsert"; readonly seq: bigint; readonly post: StagedPostPayload }
      >();
      for (const evt of allEvents) {
        if (evt.type === "post_removed") {
          finalPostState.set(evt.postId, { type: "removed" });
        } else if (evt.type === "post_upsert") {
          finalPostState.set(evt.post.postId, { type: "upsert", seq: BigInt(evt.seq), post: evt.post });
        }
      }
      for (const [postId, disp] of finalPostState.entries()) {
        if (disp.type === "removed") {
          await client.query(
            `DELETE FROM community_post_overlays
              WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
            [binding.deploymentId, binding.communityId, postId],
          );
          await client.query(
            `DELETE FROM blob_refs
              WHERE deployment_id = $1 AND community_id = $2 AND owner_kind = 'artwork' AND owner_id = $3`,
            [binding.deploymentId, binding.communityId, postId],
          );
          continue;
        }
        if (!isNegativePost(disp.post)) {
          const tomb = await client.query<{ removed_at_seq: string; restored_at_seq: string | null }>(
            `SELECT removed_at_seq, restored_at_seq FROM discovery_post_tombstones
              WHERE deployment_id = $1 AND community_id = $2 AND generation = $3 AND post_id = $4`,
            [binding.deploymentId, binding.communityId, page.generation, postId],
          );
          if (tomb.rowCount === 1) {
            const removedAt = BigInt(tomb.rows[0]!.removed_at_seq);
            const restoredAt = tomb.rows[0]!.restored_at_seq === null ? null : BigInt(tomb.rows[0]!.restored_at_seq);
            if (disp.seq <= removedAt || restoredAt === null || restoredAt <= removedAt) {
              await revokeCommunityDiscoveryUnderLock(
                client,
                binding.deploymentId,
                binding.communityId,
                "conflicting_delta_event",
                true,
              );
              await retireChainOwnRows(input.chainId);
              return {
                ok: false,
                error: new AggregateError(
                  "conflicting_delta_event",
                  `Resulting positive state for ${postId} at seq ${disp.seq} violates removal at seq ${removedAt}`,
                  409,
                ),
              };
            }
          }
        }
        await upsertOverlayRow(client, binding.deploymentId, binding.communityId, page.generation, disp.post);
      }

      await client.query(`DELETE FROM community_live_cards WHERE deployment_id = $1 AND community_id = $2`, [binding.deploymentId, binding.communityId]);
      if (page.livePostsComplete && features.live) {
        await replaceLiveCards(client, binding.deploymentId, binding.communityId, page.generation, page.effectiveGrantExpiresAtMs, page.livePosts, promoteNowMs);
      }

      await client.query(`DELETE FROM community_open_draws WHERE deployment_id = $1 AND community_id = $2`, [binding.deploymentId, binding.communityId]);
      if (page.openDrawsComplete && features.rewards && features.karaoke && page.openDraws.length > 0) {
        const overlayRows = await client.query<{
          post_id: Hex;
          kind: "song" | "video";
          visible: boolean;
          withdrawn: boolean;
          lost_files: boolean;
          catalog_state: "waiting" | "published" | "unavailable" | null;
          approved_for_display: boolean;
          activities_json: { study: boolean; karaoke: boolean; dance: boolean } | null;
          chain_revision: string;
          manifest_sha256: Hex;
          item_expires_at_ms: string | null;
        }>(
          `SELECT post_id, kind, visible, withdrawn, lost_files, catalog_state,
                  approved_for_display, activities_json, chain_revision, manifest_sha256,
                  item_expires_at_ms
             FROM community_post_overlays
            WHERE deployment_id = $1 AND community_id = $2 AND bound_generation = $3`,
          [binding.deploymentId, binding.communityId, page.generation],
        );
        const map = new Map<Hex, StagedPostPayload>();
        for (const r of overlayRows.rows) {
          map.set(r.post_id, {
            kind: r.kind,
            postId: r.post_id,
            chainRevision: r.chain_revision,
            manifestSha256: r.manifest_sha256,
            visible: r.visible,
            withdrawn: r.withdrawn,
            lostFiles: r.lost_files,
            catalogState: r.catalog_state,
            titleOverride: null,
            artistOverride: null,
            hasArtwork: false,
            artworkSha256: null,
            approvedForDisplay: r.approved_for_display,
            activities: r.activities_json,
            videoUuid: null,
            expiresAtMs: r.item_expires_at_ms === null ? null : Number(r.item_expires_at_ms),
          });
        }
        await replaceOpenDraws(client, binding.deploymentId, binding.communityId, page.generation, page.effectiveGrantExpiresAtMs, map, page.openDraws, promoteNowMs);
      }

      await applyPictureRemovals(client, binding, allEvents, display);

      await client.query(
        `UPDATE community_discovery_state
            SET active_seq = $3,
                highest_head_seq = $4,
                compaction_floor_seq = $5,
                response_version = $6,
                issued_at_ms = $7,
                grant_expires_at_ms = $8,
                features_json = $9::jsonb,
                display_json = $10::jsonb,
                last_ok_at = now(),
                last_error = NULL
          WHERE deployment_id = $1 AND community_id = $2`,
        [
          binding.deploymentId,
          binding.communityId,
          page.seq.toString(),
          highestHeadSeq.toString(),
          page.compactionFloorSeq.toString(),
          page.responseVersion.toString(),
          page.issuedAtMs,
          page.effectiveGrantExpiresAtMs,
          JSON.stringify(features),
          JSON.stringify(display),
        ],
      );
    }

    // Prune compacted observed event digests while keeping active window digests for replay checks.
    await client.query(
      `DELETE FROM discovery_observed_event_digests
        WHERE deployment_id = $1 AND community_id = $2 AND generation = $3 AND event_seq < $4`,
      [binding.deploymentId, binding.communityId, page.generation, page.compactionFloorSeq.toString()],
    );

    // Retire this chain and all superseded chains in scope, deleting staged_delta_events for ALL newly retired chains.
    const retiredChains = await client.query<{ chain_id: string }>(
      `UPDATE discovery_delta_chains
          SET retired = TRUE
        WHERE deployment_id = $1 AND community_id = $2
          AND (
            ($3::uuid IS NOT NULL AND chain_id = $3::uuid)
            OR (retired = FALSE AND generation = $4 AND last_response_version <= $5)
            OR (retired = FALSE AND generation <> $4 AND last_issued_at_ms <= $6)
          )
        RETURNING chain_id`,
      [
        binding.deploymentId,
        binding.communityId,
        input.chainId ?? null,
        page.generation,
        page.responseVersion.toString(),
        page.issuedAtMs,
      ],
    );
    if (retiredChains.rows.length > 0) {
      await client.query(
        `DELETE FROM staged_delta_events WHERE chain_id = ANY($1::uuid[])`,
        [retiredChains.rows.map((r) => r.chain_id)],
      );
    }

    // Final pre-commit authorization, lease ownership, snapshot-window, and grant-expiry check
    // AFTER all replay/overlay/live/draw writes so delays during promotion roll back the entire
    // transaction if any deadline expired (PR2-R3 #7, PR2-R3 #9).
    const finalNowMs = input.clock ? input.clock() : promoteNowMs;
    insist(
      finalNowMs >= promoteNowMs,
      "discovery_clock_regressed",
      "Clock regressed before discovery promotion commit",
      409,
    );
    insist(
      page.effectiveGrantExpiresAtMs > finalNowMs,
      "discovery_already_expired",
      "Discovery grant expired during promotion replay",
      409,
    );
    if (preloadedAttempt !== null) {
      insist(
        finalNowMs <= Number(preloadedAttempt.expires_at_ms),
        "snapshot_expired",
        "Snapshot window expired during promotion replay",
        409,
      );
    }
    if (input.expectedLease !== undefined) {
      await assertWorkerLeaseOwnedInTx(
        client,
        input.expectedLease.leaseKey,
        input.expectedLease.ownerId,
        finalNowMs,
      );
    }
    if (input.enforceEligibility === true) {
      await assertCommunityEligibleForHttpsInTx(
        client,
        binding.deploymentId,
        binding.communityId,
        finalNowMs,
      );
    }

    return { ok: true, chainId: input.chainId ?? "", committed: true };
  });

  if (!outcome.ok) throw outcome.error;
  return { chainId: outcome.chainId, committed: outcome.committed };
}

/**
 * Convenience wrapper committing a complete 1-or-multi-page delta catch-up chain
 * for a completed snapshot attempt.
 */
export async function commitSnapshotAttemptWithDeltaChain(
  pool: PgPool,
  input: {
    readonly attemptId: string;
    readonly deltaPages: readonly ValidatedDeltaResponse[];
    readonly nowMs: number;
  },
): Promise<void> {
  insist(input.deltaPages.length > 0, "empty_delta_chain", "At least one delta page required");
  let chainId: string | undefined;
  let lastCommitted = false;
  for (const page of input.deltaPages) {
    const res = await stageDiscoveryDeltaPage(pool, {
      page,
      chainId,
      attemptId: input.attemptId,
      nowMs: input.nowMs,
    });
    chainId = res.chainId || chainId;
    lastCommitted = res.committed;
  }
  insist(lastCommitted, "delta_not_caught_up", "Final delta page must be caught up (hasMore=false)", 409);
}

/**
 * Convenience wrapper applying a complete 1-or-multi-page steady-state delta chain.
 */
export async function applyDiscoveryDeltaChain(
  pool: PgPool,
  input: {
    readonly deltaPages: readonly ValidatedDeltaResponse[];
    readonly nowMs: number;
  },
): Promise<void> {
  insist(input.deltaPages.length > 0, "empty_delta_chain", "At least one delta page required");
  let chainId: string | undefined;
  let lastCommitted = false;
  for (const page of input.deltaPages) {
    const res = await stageDiscoveryDeltaPage(pool, {
      page,
      chainId,
      nowMs: input.nowMs,
    });
    chainId = res.chainId || chainId;
    lastCommitted = res.committed;
  }
  insist(lastCommitted, "delta_not_caught_up", "Final delta page must be caught up (hasMore=false)", 409);
}

async function upsertOverlayRow(
  client: PgClient,
  deploymentId: string,
  communityId: Hex,
  generation: string,
  post: StagedPostPayload,
): Promise<void> {
  await client.query(
    `INSERT INTO community_post_overlays (
       deployment_id, community_id, post_id, kind, bound_generation, chain_revision,
       manifest_sha256, visible, withdrawn, lost_files, catalog_state, title_override,
       artist_override, has_artwork, artwork_sha256, approved_for_display, activities_json,
       video_uuid, item_expires_at_ms, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18,$19,now())
     ON CONFLICT (deployment_id, community_id, post_id) DO UPDATE SET
       kind = EXCLUDED.kind,
       bound_generation = EXCLUDED.bound_generation,
       chain_revision = EXCLUDED.chain_revision,
       manifest_sha256 = EXCLUDED.manifest_sha256,
       visible = EXCLUDED.visible,
       withdrawn = EXCLUDED.withdrawn,
       lost_files = EXCLUDED.lost_files,
       catalog_state = EXCLUDED.catalog_state,
       title_override = EXCLUDED.title_override,
       artist_override = EXCLUDED.artist_override,
       has_artwork = EXCLUDED.has_artwork,
       artwork_sha256 = EXCLUDED.artwork_sha256,
       approved_for_display = EXCLUDED.approved_for_display,
       activities_json = EXCLUDED.activities_json,
       video_uuid = EXCLUDED.video_uuid,
       item_expires_at_ms = EXCLUDED.item_expires_at_ms,
       updated_at = now()`,
    [
      deploymentId,
      communityId,
      post.postId,
      post.kind,
      generation,
      post.chainRevision,
      post.manifestSha256,
      post.visible,
      post.withdrawn,
      post.lostFiles,
      post.catalogState,
      post.titleOverride,
      post.artistOverride,
      post.hasArtwork,
      post.artworkSha256,
      post.approvedForDisplay,
      post.activities === null ? null : JSON.stringify(post.activities),
      post.videoUuid,
      post.expiresAtMs,
    ],
  );
  if (post.kind === "song") {
    const digest = !isNegativePost(post) && post.hasArtwork ? post.artworkSha256 : null;
    await client.query(
      `DELETE FROM blob_refs b
        WHERE deployment_id=$1 AND community_id=$2 AND owner_kind='artwork' AND owner_id=$3
          AND (sha256 IS DISTINCT FROM $4::text OR owner_rev <> $5
            OR COALESCE(to_jsonb(b)->>'picture_manifest', $6::text) <> $6)`,
      [deploymentId, communityId, post.postId, digest, post.chainRevision, post.manifestSha256],
    );
  }
}

async function replaceLiveCards(
  client: PgClient,
  deploymentId: string,
  communityId: Hex,
  generation: string,
  grantExpiresAtMs: number,
  livePosts: readonly DiscoveryLivePost[],
  nowMs: number,
): Promise<void> {
  for (const card of livePosts) {
    if (card.state === "ended" && card.effectiveExpiresAtMs === null) continue;
    const cappedGrant =
      card.effectiveExpiresAtMs !== null
        ? Math.min(grantExpiresAtMs, card.effectiveExpiresAtMs)
        : grantExpiresAtMs;
    if (cappedGrant <= nowMs) continue;
    await client.query(
      `INSERT INTO community_live_cards (
         deployment_id, community_id, post_id, slug, bound_generation, live_version,
         title, author_id, state, post_path, interrupted, started_at_ms, ended_at_ms,
         replay_until_ms, replay_lost_at_ms, replay_state, grant_expires_at_ms
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [
        deploymentId,
        communityId,
        card.postId,
        card.slug,
        generation,
        card.liveVersion,
        card.title,
        card.authorId,
        card.state,
        card.postPath,
        card.interrupted,
        card.startedAtMs,
        card.endedAtMs,
        card.replayUntilMs,
        card.replayLostAtMs,
        card.replayState,
        cappedGrant,
      ],
    );
  }
}

async function replaceOpenDraws(
  client: PgClient,
  deploymentId: string,
  communityId: Hex,
  generation: string,
  grantExpiresAtMs: number,
  overlays: ReadonlyMap<Hex, StagedPostPayload>,
  draws: readonly DiscoveryOpenDraw[],
  nowMs: number,
): Promise<void> {
  for (const draw of draws) {
    const song = overlays.get(draw.postId);
    if (
      !song ||
      song.kind !== "song" ||
      !song.visible ||
      song.withdrawn ||
      song.lostFiles ||
      !song.approvedForDisplay ||
      song.catalogState !== "published" ||
      !song.activities?.karaoke
    ) {
      continue;
    }
    const caps = [grantExpiresAtMs, draw.cutoffAtMs];
    if (song.expiresAtMs !== null) caps.push(song.expiresAtMs);
    const cappedGrant = Math.min(...caps);
    if (cappedGrant <= nowMs || !(draw.opensAtMs <= nowMs && nowMs < draw.cutoffAtMs)) continue;
    await client.query(
      `INSERT INTO community_open_draws (
         deployment_id, community_id, post_id, song_key, bound_generation, activity,
         mode, practice_only, opens_at_ms, cutoff_at_ms, grant_expires_at_ms
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        deploymentId,
        communityId,
        draw.postId,
        draw.songKey,
        generation,
        draw.activity,
        draw.mode,
        draw.practiceOnly,
        draw.opensAtMs,
        draw.cutoffAtMs,
        cappedGrant,
      ],
    );
  }
}

export type AppliedEventKind =
  | "community_registered"
  | "community_delisted"
  | "community_relisted"
  | "community_config_updated"
  | "origin_configured"
  | "proof_invalidated"
  | "proof_verifier_rotated"
  | "proof_verified"
  | "proof_revoked"
  | "registry_admitted"
  | "post_revision_applied";

const SAFE_REDUCTION_BRAND: unique symbol = Symbol("SafeReductionContext");

/**
 * Sealed reducer transaction context constructed exclusively by publishSafeStateAndResolveHolds
 * after locking the deployment row and verifying version, freeze state, and safe upper bound.
 */
export interface SafeReductionContext {
  readonly [SAFE_REDUCTION_BRAND]: true;
  readonly client: PgClient;
  readonly deploymentId: string;
  readonly chainId: number;
  readonly directoryAddress: string;
  readonly postsAddress: string;
  readonly reconciliationVersion: bigint;
  readonly safeBlockNumber: bigint;
}

async function verifyCanonicalLogAndReplay(
  ctx: SafeReductionContext,
  input: {
    readonly contractAddress: string;
    readonly blockNumber: bigint;
    readonly blockHash: Hex;
    readonly txHash: Hex;
    readonly logIndex: number;
    readonly eventKind: AppliedEventKind;
    readonly communityId: Hex | null;
    readonly targetId: string | null;
    readonly effectJson: Record<string, unknown>;
    readonly expectedTopic0?: Hex;
  },
): Promise<{
  readonly alreadyApplied: boolean;
  readonly txIndex: number;
  readonly topic0: string;
  readonly topicsJson: unknown;
  readonly dataHex: string;
}> {
  insist(
    ctx[SAFE_REDUCTION_BRAND] === true,
    "invalid_reduction_context",
    "Reducer helpers must run inside publishSafeStateAndResolveHolds",
    400,
  );
  insist(
    input.blockNumber <= ctx.safeBlockNumber,
    "event_ahead_of_safe_block",
    `Event at block ${input.blockNumber} exceeds published safe block ${ctx.safeBlockNumber}`,
    409,
  );
  const canonHdr = await ctx.client.query(
    `SELECT 1 FROM block_headers
      WHERE deployment_id = $1 AND block_number = $2 AND block_hash = $3 AND canonical = TRUE`,
    [ctx.deploymentId, input.blockNumber.toString(), input.blockHash],
  );
  insist(canonHdr.rowCount === 1, "applied_event_header_not_canonical", "Cannot apply event from non-canonical header", 409);

  const canonicalLog = await ctx.client.query<{
    tx_index: number;
    topic0: string;
    topics_json: unknown;
    data_hex: string;
  }>(
    `SELECT tx_index, topic0, topics_json, data_hex FROM raw_logs
      WHERE deployment_id = $1 AND contract_address = $2 AND block_hash = $3
        AND block_number = $4 AND tx_hash = $5 AND log_index = $6 AND canonical = TRUE`,
    [
      ctx.deploymentId,
      input.contractAddress,
      input.blockHash,
      input.blockNumber.toString(),
      input.txHash,
      input.logIndex,
    ],
  );
  insist(canonicalLog.rowCount === 1, "applied_event_log_not_canonical", "Cannot apply non-canonical log", 409);
  const rawLog = canonicalLog.rows[0]!;
  if (input.expectedTopic0 !== undefined) {
    insist(
      rawLog.topic0.toLowerCase() === input.expectedTopic0.toLowerCase(),
      "applied_event_topic_mismatch",
      `Canonical log topic0 does not match expected ${input.eventKind} topic`,
      409,
    );
  }
  const txIndex = rawLog.tx_index;

  const existing = await ctx.client.query<{
    event_kind: AppliedEventKind;
    community_id: Hex | null;
    target_id: string | null;
    effect_json: Record<string, unknown>;
  }>(
    `SELECT event_kind, community_id, target_id, effect_json
       FROM projection_applied_events
      WHERE deployment_id = $1 AND contract_address = $2 AND block_hash = $3
        AND tx_hash = $4 AND log_index = $5`,
    [ctx.deploymentId, input.contractAddress, input.blockHash, input.txHash, input.logIndex],
  );
  if (existing.rowCount === 1) {
    const row = existing.rows[0]!;
    const identical =
      row.event_kind === input.eventKind &&
      row.community_id === input.communityId &&
      row.target_id === input.targetId &&
      hashJson(row.effect_json) === hashJson(input.effectJson);
    insist(identical, "conflicting_event_replay", "Conflicting replay for already-applied canonical log", 409);
    return {
      alreadyApplied: true,
      txIndex,
      topic0: rawLog.topic0,
      topicsJson: rawLog.topics_json,
      dataHex: rawLog.data_hex,
    };
  }
  return {
    alreadyApplied: false,
    txIndex,
    topic0: rawLog.topic0,
    topicsJson: rawLog.topics_json,
    dataHex: rawLog.data_hex,
  };
}

function isTupleAfter(
  a: { readonly block: bigint; readonly txIndex: number; readonly logIndex: number },
  b: { readonly block: bigint; readonly txIndex: number; readonly logIndex: number },
): boolean {
  if (a.block !== b.block) return a.block > b.block;
  if (a.txIndex !== b.txIndex) return a.txIndex > b.txIndex;
  return a.logIndex > b.logIndex;
}

/**
 * Atomically applies a canonical Directory ListingChanged event to communities AND
 * records its typed checkpoint in projection_applied_events. Enforces safe upper bound,
 * Directory contract binding, strictly ascending canonical event order, idempotent
 * identical replay, and rejection of conflicting replays.
 */
export async function applyCommunityListingChangeInTx(
  ctx: SafeReductionContext,
  input: {
    readonly blockHash: Hex;
    readonly txHash: Hex;
    readonly logIndex: number;
    readonly blockNumber: bigint;
    readonly communityId: Hex;
    readonly listed: boolean;
    readonly listingRevision: bigint;
  },
): Promise<{ readonly applied: boolean }> {
  const eventKind: AppliedEventKind = input.listed ? "community_relisted" : "community_delisted";
  const effectJson = { listed: input.listed, listingRevision: input.listingRevision.toString() };
  const check = await verifyCanonicalLogAndReplay(ctx, {
    contractAddress: ctx.directoryAddress,
    blockNumber: input.blockNumber,
    blockHash: input.blockHash,
    txHash: input.txHash,
    logIndex: input.logIndex,
    eventKind,
    communityId: input.communityId,
    targetId: null,
    effectJson,
  });
  if (check.alreadyApplied) return { applied: false };

  const latest = await ctx.client.query<{ block_number: string; tx_index: number; log_index: number }>(
    `SELECT block_number, tx_index, log_index
       FROM projection_applied_events
      WHERE deployment_id = $1 AND community_id = $2
        AND event_kind IN ('community_delisted', 'community_relisted', 'community_config_updated')
      ORDER BY block_number DESC, tx_index DESC, log_index DESC
      LIMIT 1`,
    [ctx.deploymentId, input.communityId],
  );
  if (latest.rowCount === 1) {
    const prev = latest.rows[0]!;
    insist(
      isTupleAfter(
        { block: input.blockNumber, txIndex: check.txIndex, logIndex: input.logIndex },
        { block: BigInt(prev.block_number), txIndex: prev.tx_index, logIndex: prev.log_index },
      ),
      "out_of_order_event_replay",
      "Listing event precedes or equals an already-applied listing event",
      409,
    );
  }

  const curComm = await ctx.client.query<{ listing_revision: string }>(
    `SELECT listing_revision FROM communities
      WHERE deployment_id = $1 AND community_id = $2
      FOR UPDATE`,
    [ctx.deploymentId, input.communityId],
  );
  insist(curComm.rowCount === 1, "hold_projection_missing", "Community projection row missing for listing change", 409);
  insist(
    input.listingRevision > BigInt(curComm.rows[0]!.listing_revision),
    "listing_revision_did_not_advance",
    "Listing change must advance listing_revision strictly",
    409,
  );

  await ctx.client.query(
    `UPDATE communities
        SET listed_at_block = $3,
            listing_revision = $4
      WHERE deployment_id = $1 AND community_id = $2`,
    [ctx.deploymentId, input.communityId, input.listed, input.listingRevision.toString()],
  );

  await ctx.client.query(
    `INSERT INTO projection_applied_events (
       deployment_id, contract_address, block_hash, tx_hash, log_index,
       block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL,$10::jsonb,$11)`,
    [
      ctx.deploymentId,
      ctx.directoryAddress,
      input.blockHash,
      input.txHash,
      input.logIndex,
      input.blockNumber.toString(),
      check.txIndex,
      eventKind,
      input.communityId,
      JSON.stringify(effectJson),
      ctx.reconciliationVersion.toString(),
    ],
  );
  return { applied: true };
}

/**
 * Atomically applies a global Directory Web2ProofsInvalidated or HnsProofsInvalidated
 * event to proof_authorities AND records its scoped checkpoint.
 */
export async function applyProofAuthorityInvalidationInTx(
  ctx: SafeReductionContext,
  input: {
    readonly blockHash: Hex;
    readonly txHash: Hex;
    readonly logIndex: number;
    readonly blockNumber: bigint;
    readonly proofType: "web2" | "hns";
    readonly verifier: string;
    readonly newGeneration: bigint;
    readonly invalidatedAtSec: number;
  },
): Promise<{ readonly applied: boolean }> {
  insist(input.newGeneration >= 1n, "invalid_generation", "Proof authority generation must be >= 1", 400);
  insist(
    typeof input.verifier === "string" && /^0x[0-9a-fA-F]{40}$/.test(input.verifier),
    "invalid_address",
    "Invalid 20-byte hex verifier address",
  );
  const normalizedVerifier = requireHexAddress(input.verifier.toLowerCase(), "verifier");
  const effectJson = {
    proofType: input.proofType,
    verifier: normalizedVerifier,
    generation: input.newGeneration.toString(),
    invalidatedAtSec: input.invalidatedAtSec,
  };
  const check = await verifyCanonicalLogAndReplay(ctx, {
    contractAddress: ctx.directoryAddress,
    blockNumber: input.blockNumber,
    blockHash: input.blockHash,
    txHash: input.txHash,
    logIndex: input.logIndex,
    eventKind: "proof_invalidated",
    communityId: null,
    targetId: input.proofType,
    effectJson,
  });
  if (check.alreadyApplied) return { applied: false };

  const latest = await ctx.client.query<{ block_number: string; tx_index: number; log_index: number }>(
    `SELECT block_number, tx_index, log_index
       FROM projection_applied_events
      WHERE deployment_id = $1 AND community_id IS NULL AND target_id IN ($2, 'both')
        AND event_kind IN ('proof_invalidated', 'proof_verifier_rotated')
      ORDER BY block_number DESC, tx_index DESC, log_index DESC
      LIMIT 1`,
    [ctx.deploymentId, input.proofType],
  );
  if (latest.rowCount === 1) {
    const prev = latest.rows[0]!;
    insist(
      isTupleAfter(
        { block: input.blockNumber, txIndex: check.txIndex, logIndex: input.logIndex },
        { block: BigInt(prev.block_number), txIndex: prev.tx_index, logIndex: prev.log_index },
      ),
      "out_of_order_event_replay",
      "Proof invalidation event precedes or equals an already-applied proof authority event",
      409,
    );
  }

  const curAuth = await ctx.client.query<{ generation: string }>(
    `SELECT generation FROM proof_authorities WHERE deployment_id = $1 AND proof_type = $2`,
    [ctx.deploymentId, input.proofType],
  );
  if (curAuth.rowCount === 1) {
    insist(
      input.newGeneration > BigInt(curAuth.rows[0]!.generation),
      "proof_generation_did_not_advance",
      "Proof authority invalidation must advance generation strictly",
      409,
    );
  }

  await ctx.client.query(
    `INSERT INTO proof_authorities (
       deployment_id, proof_type, verifier, generation, invalidated_at, block_number
     ) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (deployment_id, proof_type) DO UPDATE SET
       verifier = EXCLUDED.verifier,
       generation = EXCLUDED.generation,
       invalidated_at = EXCLUDED.invalidated_at,
       block_number = EXCLUDED.block_number`,
    [
      ctx.deploymentId,
      input.proofType,
      normalizedVerifier,
      input.newGeneration.toString(),
      input.invalidatedAtSec,
      input.blockNumber.toString(),
    ],
  );

  await ctx.client.query(
    `INSERT INTO projection_applied_events (
       deployment_id, contract_address, block_hash, tx_hash, log_index,
       block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'proof_invalidated',NULL,$8,$9::jsonb,$10)`,
    [
      ctx.deploymentId,
      ctx.directoryAddress,
      input.blockHash,
      input.txHash,
      input.logIndex,
      input.blockNumber.toString(),
      check.txIndex,
      input.proofType,
      JSON.stringify(effectJson),
      ctx.reconciliationVersion.toString(),
    ],
  );
  return { applied: true };
}

/**
 * Atomically applies an ordinary Directory verifier rotation (within the same proof
 * authority generation, keeping existing valid leases intact per SPEC.md:816) AND
 * records its ordered checkpoint in projection_applied_events.
 */
export async function applyProofVerifierRotationInTx(
  ctx: SafeReductionContext,
  input: {
    readonly blockHash: Hex;
    readonly txHash: Hex;
    readonly logIndex: number;
    readonly blockNumber: bigint;
    readonly proofType: "web2" | "hns";
    readonly verifier: string;
  },
): Promise<{ readonly applied: boolean }> {
  insist(
    typeof input.verifier === "string" && /^0x[0-9a-fA-F]{40}$/.test(input.verifier),
    "invalid_address",
    "Invalid 20-byte hex verifier address",
  );
  const normalizedVerifier = requireHexAddress(input.verifier.toLowerCase(), "verifier");
  const effectJson = {
    proofType: input.proofType,
    verifier: normalizedVerifier,
  };
  const check = await verifyCanonicalLogAndReplay(ctx, {
    contractAddress: ctx.directoryAddress,
    blockNumber: input.blockNumber,
    blockHash: input.blockHash,
    txHash: input.txHash,
    logIndex: input.logIndex,
    eventKind: "proof_verifier_rotated",
    communityId: null,
    targetId: input.proofType,
    effectJson,
  });
  if (check.alreadyApplied) return { applied: false };

  const latest = await ctx.client.query<{ block_number: string; tx_index: number; log_index: number }>(
    `SELECT block_number, tx_index, log_index
       FROM projection_applied_events
      WHERE deployment_id = $1 AND community_id IS NULL AND target_id IN ($2, 'both')
        AND event_kind IN ('proof_invalidated', 'proof_verifier_rotated')
      ORDER BY block_number DESC, tx_index DESC, log_index DESC
      LIMIT 1`,
    [ctx.deploymentId, input.proofType],
  );
  if (latest.rowCount === 1) {
    const prev = latest.rows[0]!;
    insist(
      isTupleAfter(
        { block: input.blockNumber, txIndex: check.txIndex, logIndex: input.logIndex },
        { block: BigInt(prev.block_number), txIndex: prev.tx_index, logIndex: prev.log_index },
      ),
      "out_of_order_event_replay",
      "Proof verifier rotation precedes or equals an already-applied proof authority event",
      409,
    );
  }

  const updated = await ctx.client.query(
    `UPDATE proof_authorities
        SET verifier = $3,
            block_number = $4
      WHERE deployment_id = $1 AND proof_type = $2`,
    [ctx.deploymentId, input.proofType, normalizedVerifier, input.blockNumber.toString()],
  );
  insist(updated.rowCount === 1, "proof_authority_missing", "Proof authority row required before verifier rotation", 409);

  await ctx.client.query(
    `INSERT INTO projection_applied_events (
       deployment_id, contract_address, block_hash, tx_hash, log_index,
       block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'proof_verifier_rotated',NULL,$8,$9::jsonb,$10)`,
    [
      ctx.deploymentId,
      ctx.directoryAddress,
      input.blockHash,
      input.txHash,
      input.logIndex,
      input.blockNumber.toString(),
      check.txIndex,
      input.proofType,
      JSON.stringify(effectJson),
      ctx.reconciliationVersion.toString(),
    ],
  );
  return { applied: true };
}

export type PostRecoveryState =
  | "ok"
  | "recovered"
  | "quarantined"
  | "policy_pending"
  | "hidden"
  | "pending";

interface RecomputeEditionOptions {
  readonly targetHeadBlock: bigint;
  readonly postsAddress: string;
  readonly maxReconciliationVersion: bigint;
  readonly nextChainLatestRev?: bigint;
  readonly allowRewind?: boolean;
}

/**
 * Atomically selects displayed_rev and recovery_state for a post strictly from
 * canonical applied revisions at or below targetHeadBlock, evaluating each candidate's
 * own historical config_revisions publisher against current inclusive publisher_revocations
 * under SPEC.md:814-820:
 * - Never selects a revision ahead of targetHeadBlock (no applied event -> leaves post pending).
 * - Policy quarantine (post_revisions.quarantined, invalid config, or inclusive publisher
 *   revocation) stays strictly under reducer/policy control for both latest and fallback candidates.
 * - Songs select the highest validated non-quarantined applied revision <= latestAppliedRev:
 *   'ok' iff latest applied revision is hydrated 'ok' and not quarantined; 'recovered' when
 *   latest failed/quarantined (not pending/hidden) and an older valid non-quarantined revision
 *   exists; otherwise displayed_rev = NULL.
 * - Videos accept only valid non-quarantined revision 1 with no successor; any successor
 *   is 'hidden', 'pending', or 'quarantined' with displayed_rev = NULL (no fallback).
 */
async function recomputePostEditionSelectionInTx(
  client: PgClient,
  deploymentId: string,
  communityId: Hex,
  postId: Hex,
  options: RecomputeEditionOptions,
): Promise<{
  readonly chainLatestRev: bigint;
  readonly displayedRev: bigint | null;
  readonly recoveryState: PostRecoveryState;
}> {
  // Acquire community share lock strictly BEFORE post update lock (independent of join plan)
  // to maintain global lock hierarchy deployments -> communities -> config_revisions -> posts.
  const commRes = await client.query<{
    policy_state: "ok" | "pending" | "invalid";
    config_revision: string;
  }>(
    `SELECT policy_state, config_revision
       FROM communities
      WHERE deployment_id = $1 AND community_id = $2
      FOR SHARE`,
    [deploymentId, communityId],
  );
  insist(commRes.rowCount === 1, "hold_projection_missing", "Community row missing for edition selection", 409);
  const comm = commRes.rows[0]!;

  const postRes = await client.query<{
    kind: "song" | "video";
    chain_latest_rev: string;
    displayed_rev: string | null;
    recovery_state: PostRecoveryState;
  }>(
    `SELECT kind, chain_latest_rev, displayed_rev, recovery_state
       FROM posts
      WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3
      FOR UPDATE`,
    [deploymentId, communityId, postId],
  );
  insist(postRes.rowCount === 1, "hold_projection_not_applied", "Post row missing for edition selection", 409);
  const post = postRes.rows[0]!;
  const currentLatest = BigInt(post.chain_latest_rev);
  if (options.nextChainLatestRev !== undefined) {
    insist(options.nextChainLatestRev >= currentLatest, "hold_projection_not_applied", "Post row ahead of target revision", 409);
  }

  const revCap = options.nextChainLatestRev !== undefined ? options.nextChainLatestRev.toString() : null;
  const revs = await client.query<{
    revision: string;
    hydration_state: "pending" | "ok" | "invalid" | "missing" | "hidden" | "suppressed";
    quarantined: boolean;
    config_validation_state: "ok" | "missing" | "invalid";
    publisher_revoked: boolean;
    backing_song_post_id: string | null;
    backing_song_rev: string | null;
    backing_song_manifest_sha256: string | null;
    backing_audio_sha256: string | null;
    backing_start_sample: string | null;
    backing_duration_samples: string | null;
  }>(
    `SELECT pr.revision,
            pr.hydration_state,
            pr.quarantined,
            cr.validation_state AS config_validation_state,
            EXISTS (
              SELECT 1
                FROM publisher_revocations rev
                JOIN config_revisions cr_auth
                  ON cr_auth.deployment_id = rev.deployment_id
                 AND cr_auth.community_id = rev.community_id
                 AND cr_auth.config_revision = rev.authorized_config_rev
               WHERE rev.deployment_id = pr.deployment_id
                 AND rev.community_id = pr.community_id
                 AND rev.posts_address = $4
                 AND rev.publisher = cr.publisher
                 AND rev.from_block <= pr.block_number
                 AND rev.authorized_config_rev <= $8
                 AND cr_auth.block_number <= $5
            ) AS publisher_revoked,
            pr.backing_song_post_id,
            pr.backing_song_rev::text AS backing_song_rev,
            pr.backing_song_manifest_sha256,
            pr.backing_audio_sha256,
            pr.backing_start_sample::text AS backing_start_sample,
            pr.backing_duration_samples::text AS backing_duration_samples
       FROM post_revisions pr
       JOIN config_revisions cr
         ON cr.deployment_id = pr.deployment_id
        AND cr.community_id = pr.community_id
        AND cr.config_revision = pr.config_revision
       JOIN projection_applied_events pae
         ON pae.deployment_id = pr.deployment_id
        AND pae.contract_address = $4
        AND pae.block_hash = pr.block_hash
        AND pae.tx_hash = pr.tx_hash
        AND pae.log_index = pr.log_index
        AND pae.block_number = pr.block_number
        AND pae.event_kind = 'post_revision_applied'
        AND pae.community_id = pr.community_id
        AND pae.target_id = pr.post_id
        AND (pae.effect_json->>'revision')::numeric = pr.revision
        AND pae.block_number <= $5
        AND pae.reconciliation_version <= $6
       JOIN raw_logs rl
         ON rl.deployment_id = pae.deployment_id
        AND rl.contract_address = pae.contract_address
        AND rl.block_hash = pae.block_hash
        AND rl.tx_hash = pae.tx_hash
        AND rl.log_index = pae.log_index
        AND rl.canonical = TRUE
       JOIN block_headers bh
         ON bh.deployment_id = pae.deployment_id
        AND bh.block_hash = pae.block_hash
        AND bh.block_number = pae.block_number
        AND bh.canonical = TRUE
      WHERE pr.deployment_id = $1
        AND pr.community_id = $2
        AND pr.post_id = $3
        AND ($7::numeric IS NULL OR pr.revision <= $7::numeric)
      ORDER BY pr.revision DESC`,
    [
      deploymentId,
      communityId,
      postId,
      options.postsAddress,
      options.targetHeadBlock.toString(),
      options.maxReconciliationVersion.toString(),
      revCap,
      comm.config_revision,
    ],
  );

  // If no applied event exists at or below targetHeadBlock:
  // - For safe publication (nextChainLatestRev set), fail closed (missing checkpoint).
  // - For worker hydration or rollback with only scanned unapplied revisions, leave display withheld.
  if (revs.rows.length === 0) {
    insist(
      options.nextChainLatestRev === undefined,
      "post_revision_not_applied",
      "Target post revision has no matching canonical applied event at or below safe head",
      409,
    );
    if (options.allowRewind) {
      await client.query(
        `UPDATE posts
            SET displayed_rev = NULL,
                recovery_state = 'pending'
          WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
        [deploymentId, communityId, postId],
      );
      return { chainLatestRev: currentLatest, displayedRev: null, recoveryState: "pending" };
    }
    return {
      chainLatestRev: currentLatest,
      displayedRev: post.displayed_rev === null ? null : BigInt(post.displayed_rev),
      recoveryState: post.recovery_state,
    };
  }

  const highestAppliedRev = BigInt(revs.rows[0]!.revision);
  if (options.nextChainLatestRev !== undefined) {
    insist(
      highestAppliedRev === options.nextChainLatestRev,
      "post_revision_not_applied",
      "Target post revision checkpoint missing at or below safe head",
      409,
    );
  }
  const latestRev = options.nextChainLatestRev ?? (options.allowRewind ? highestAppliedRev : highestAppliedRev);
  if (!options.allowRewind && options.nextChainLatestRev === undefined && latestRev !== currentLatest) {
    // Post has a scanned chain_latest_rev ahead of the published head; never promote unapplied revisions.
    return {
      chainLatestRev: currentLatest,
      displayedRev: post.displayed_rev === null ? null : BigInt(post.displayed_rev),
      recoveryState: post.recovery_state,
    };
  }

  const latestRow = revs.rows[0]!;
  const isCandidateQuarantined = (r: (typeof revs.rows)[number]): boolean =>
    r.quarantined || r.config_validation_state !== "ok" || r.publisher_revoked;
  const latestQuarantined = isCandidateQuarantined(latestRow);

  let displayedRev: bigint | null = null;
  let recoveryState: PostRecoveryState;

  if (comm.policy_state !== "ok") {
    displayedRev = null;
    recoveryState = "policy_pending";
  } else if (post.kind === "song") {
    if (!latestQuarantined && latestRow.hydration_state === "hidden") {
      displayedRev = null;
      recoveryState = "hidden";
    } else if (!latestQuarantined && latestRow.hydration_state === "ok") {
      displayedRev = latestRev;
      recoveryState = "ok";
    } else if (!latestQuarantined && latestRow.hydration_state === "pending") {
      displayedRev = null;
      recoveryState = "pending";
    } else {
      const bestValid = revs.rows.find((r) => !isCandidateQuarantined(r) && r.hydration_state === "ok");
      if (bestValid !== undefined && BigInt(bestValid.revision) < latestRev) {
        displayedRev = BigInt(bestValid.revision);
        recoveryState = "recovered";
      } else if (
        latestQuarantined ||
        latestRow.hydration_state === "invalid" ||
        latestRow.hydration_state === "suppressed"
      ) {
        displayedRev = null;
        recoveryState = "quarantined";
      } else {
        displayedRev = null;
        recoveryState = "pending";
      }
    }
  } else {
    // Require affirmative verified backing-song evidence for videos (never default true when null).
    let backingSongOk = false;
    if (
      latestRev === 1n &&
      !latestQuarantined &&
      latestRow.hydration_state === "ok" &&
      latestRow.backing_song_post_id !== null &&
      latestRow.backing_song_rev !== null &&
      latestRow.backing_song_manifest_sha256 !== null &&
      latestRow.backing_audio_sha256 !== null
    ) {
      const backingRes = await client.query<{
        displayed_rev: string | null;
        manifest_sha256: string;
        rating: string | null;
        allows_derivatives: boolean | null;
        audio_duration_samples_48k: string | null;
        hydration_state: string;
        quarantined: boolean;
        audio_match: boolean;
      }>(
        `SELECT p.displayed_rev::text AS displayed_rev,
                pr.manifest_sha256,
                pr.rating,
                pr.allows_derivatives,
                pr.audio_duration_samples_48k::text AS audio_duration_samples_48k,
                pr.hydration_state,
                pr.quarantined,
                EXISTS (
                  SELECT 1 FROM blob_refs br
                   WHERE br.deployment_id = pr.deployment_id
                     AND br.community_id = pr.community_id
                     AND br.owner_kind = 'audio'
                     AND br.owner_id = pr.post_id
                     AND br.owner_rev = pr.revision
                     AND br.sha256 = $5
                ) AS audio_match
           FROM posts p
           JOIN post_revisions pr
             ON pr.deployment_id = p.deployment_id
            AND pr.community_id = p.community_id
            AND pr.post_id = p.post_id
            AND pr.revision = $4::numeric
          WHERE p.deployment_id = $1
            AND p.community_id = $2
            AND p.post_id = $3
            AND p.kind = 'song'`,
        [
          deploymentId,
          communityId,
          latestRow.backing_song_post_id,
          latestRow.backing_song_rev,
          latestRow.backing_audio_sha256,
        ],
      );
      if (backingRes.rowCount === 1) {
        const bs = backingRes.rows[0]!;
        const songDur =
          bs.audio_duration_samples_48k !== null ? Number(bs.audio_duration_samples_48k) : null;
        const backingStart =
          latestRow.backing_start_sample !== null ? Number(latestRow.backing_start_sample) : null;
        const backingDur =
          latestRow.backing_duration_samples !== null ? Number(latestRow.backing_duration_samples) : null;
        const clipBoundsOk =
          backingStart !== null &&
          backingDur !== null &&
          songDur !== null &&
          Number.isSafeInteger(backingStart) &&
          Number.isSafeInteger(backingDur) &&
          Number.isSafeInteger(songDur) &&
          backingStart >= 0 &&
          backingDur > 0 &&
          backingStart <= songDur - backingDur;
        backingSongOk =
          bs.displayed_rev === latestRow.backing_song_rev &&
          bs.hydration_state === "ok" &&
          !bs.quarantined &&
          bs.rating === "general" &&
          bs.allows_derivatives !== false &&
          bs.manifest_sha256 === latestRow.backing_song_manifest_sha256 &&
          bs.audio_match &&
          clipBoundsOk;
      }
    }

    if (latestRev === 1n && !latestQuarantined && latestRow.hydration_state === "ok" && backingSongOk) {
      displayedRev = 1n;
      recoveryState = "ok";
    } else if (!latestQuarantined && latestRow.hydration_state === "hidden") {
      displayedRev = null;
      recoveryState = "hidden";
    } else if (!latestQuarantined && latestRow.hydration_state === "pending") {
      displayedRev = null;
      recoveryState = "pending";
    } else {
      displayedRev = null;
      recoveryState = "quarantined";
    }
  }

  await client.query(
    `UPDATE posts
        SET chain_latest_rev = $4,
            displayed_rev = $5,
            recovery_state = $6
      WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
    [deploymentId, communityId, postId, latestRev.toString(), displayedRev?.toString() ?? null, recoveryState],
  );
  return { chainLatestRev: latestRev, displayedRev, recoveryState };
}

/**
 * Reconstructs live proof_authorities state for one proofType by replaying all surviving
 * canonical proof_invalidated and proof_verifier_rotated checkpoints at <= maxBlockStr in
 * ascending canonical order over proof_authority_baselines.
 */
async function replayProofAuthorityFromBaselineInTx(
  client: PgClient,
  deploymentId: string,
  proofType: "web2" | "hns",
  maxBlockStr: string,
): Promise<{
  readonly verifier: string;
  readonly generation: string;
  readonly invalidatedAtSec: number;
  readonly blockNumber: string;
} | null> {
  let state: {
    verifier: string;
    generation: string;
    invalidatedAtSec: number;
    blockNumber: string;
  } | null = null;

  const baseRes = await client.query<{
    verifier: string;
    generation: string;
    invalidated_at: string;
    block_number: string;
  }>(
    `SELECT verifier, generation, invalidated_at, block_number
       FROM proof_authority_baselines
      WHERE deployment_id = $1 AND proof_type = $2 AND block_number <= $3`,
    [deploymentId, proofType, maxBlockStr],
  );
  if (baseRes.rowCount === 1) {
    const b = baseRes.rows[0]!;
    state = {
      verifier: b.verifier,
      generation: b.generation,
      invalidatedAtSec: Number(b.invalidated_at),
      blockNumber: b.block_number,
    };
  }

  const survivingEvents = await client.query<{
    block_number: string;
    event_kind: "proof_invalidated" | "proof_verifier_rotated";
    effect_json: Record<string, unknown>;
  }>(
    `SELECT pae.block_number, pae.event_kind, pae.effect_json
       FROM projection_applied_events pae
       JOIN raw_logs rl
         ON rl.deployment_id = pae.deployment_id
        AND rl.contract_address = pae.contract_address
        AND rl.block_hash = pae.block_hash
        AND rl.tx_hash = pae.tx_hash
        AND rl.log_index = pae.log_index
        AND rl.canonical = TRUE
       JOIN block_headers bh
         ON bh.deployment_id = pae.deployment_id
        AND bh.block_hash = pae.block_hash
        AND bh.block_number = pae.block_number
        AND bh.canonical = TRUE
      WHERE pae.deployment_id = $1
        AND pae.community_id IS NULL
        AND pae.target_id IN ($2, 'both')
        AND pae.event_kind IN ('proof_invalidated', 'proof_verifier_rotated')
        AND pae.block_number <= $3
      ORDER BY pae.block_number ASC, pae.tx_index ASC, pae.log_index ASC`,
    [deploymentId, proofType, maxBlockStr],
  );
  for (const ev of survivingEvents.rows) {
    if (ev.event_kind === "proof_invalidated") {
      const verifier = ev.effect_json.verifier;
      const generation = ev.effect_json.generation;
      const invalidatedAtSec = ev.effect_json.invalidatedAtSec;
      insist(
        typeof verifier === "string" &&
          HEX_ADDRESS_RE.test(verifier) &&
          typeof generation === "string" &&
          /^\d+$/.test(generation) &&
          typeof invalidatedAtSec === "number" &&
          Number.isSafeInteger(invalidatedAtSec),
        "rollback_proof_checkpoint_corrupt",
        "Surviving proof_invalidated checkpoint has corrupt effect_json",
        409,
      );
      state = { verifier, generation, invalidatedAtSec, blockNumber: ev.block_number };
    } else {
      insist(
        state !== null,
        "rollback_proof_checkpoint_corrupt",
        "Surviving proof_verifier_rotated checkpoint precedes any baseline or invalidation",
        409,
      );
      const verifier =
        ev.effect_json.verifier ??
        (proofType === "web2" ? ev.effect_json.web2Verifier : ev.effect_json.hnsVerifier);
      insist(
        typeof verifier === "string" && HEX_ADDRESS_RE.test(verifier),
        "rollback_proof_checkpoint_corrupt",
        "Surviving proof_verifier_rotated checkpoint has corrupt verifier",
        409,
      );
      state = { ...state, verifier, blockNumber: ev.block_number };
    }
  }

  return state;
}

/**
 * Persists the initial deployment-start proof authority baseline once under the deployment
 * lock, rejects conflicting baselines on restart, leaves an already-advanced live
 * proof_authorities row untouched on identical retries, and restores missing live state
 * via ordered replay of surviving canonical checkpoints over the baseline (SPEC.md:802,816).
 */
export async function initializeProofAuthorityBaseline(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly scannerLease?: ScannerLease;
    readonly proofType: "web2" | "hns";
    readonly verifier: string;
    readonly generation: bigint;
    readonly invalidatedAtSec: number;
    readonly blockNumber: bigint;
    readonly blockHash?: Hex;
    readonly expectedReconciliationVersion?: bigint;
    readonly allowWhileFrozen?: boolean;
  },
): Promise<void> {
  insist(input.generation >= 1n, "invalid_generation", "Baseline proof authority generation must be >= 1", 400);
  insist(
    Number.isSafeInteger(input.invalidatedAtSec) && input.invalidatedAtSec >= 0,
    "invalid_timestamp",
    "Baseline invalidatedAtSec must be a non-negative safe integer",
    400,
  );
  insist(input.blockNumber >= 0n, "invalid_block_number", "Baseline blockNumber must be >= 0", 400);
  insist(
    typeof input.verifier === "string" && /^0x[0-9a-fA-F]{40}$/.test(input.verifier),
    "invalid_address",
    "Invalid 20-byte hex verifier address",
  );
  const normalizedVerifier = requireHexAddress(input.verifier.toLowerCase(), "verifier");
  const normalizedBlockHash =
    input.blockHash !== undefined ? requireBytes32(input.blockHash.toLowerCase(), "blockHash") : null;
  const genStr = input.generation.toString();
  const blockStr = input.blockNumber.toString();

  await withScannerWrite(pool, input.deploymentId, input.scannerLease, async (client) => {
    const depRes = await client.query<{
      served_block: string | null;
      reconciliation_version: string;
      freeze_reason: string | null;
    }>(
      `SELECT served_block, reconciliation_version::text AS reconciliation_version, freeze_reason
         FROM deployments
        WHERE deployment_id = $1
        FOR UPDATE`,
      [input.deploymentId],
    );
    insist(depRes.rowCount === 1, "deployment_not_found", "Unknown deployment for proof authority baseline", 404);
    const depRow = depRes.rows[0]!;
    if (
      input.expectedReconciliationVersion !== undefined &&
      BigInt(depRow.reconciliation_version) !== input.expectedReconciliationVersion
    ) {
      throw new AggregateError(
        "reconciliation_version_mismatch",
        "Deployment reconciliation_version changed before proof baseline initialization",
        409,
      );
    }
    if (depRow.freeze_reason !== null && input.allowWhileFrozen !== true) {
      throw new AggregateError(
        "deployment_frozen",
        "Cannot initialize proof authority baseline while deployment is frozen",
        409,
      );
    }
    const servedBlock = depRow.served_block;

    const existingBase = await client.query<{
      verifier: string;
      generation: string;
      invalidated_at: string;
      block_number: string;
      block_hash: string | null;
    }>(
      `SELECT verifier, generation, invalidated_at, block_number, block_hash
         FROM proof_authority_baselines
        WHERE deployment_id = $1 AND proof_type = $2
        FOR UPDATE`,
      [input.deploymentId, input.proofType],
    );
    if (existingBase.rowCount === 1) {
      const b = existingBase.rows[0]!;
      insist(
        b.verifier === normalizedVerifier &&
          b.generation === genStr &&
          Number(b.invalidated_at) === input.invalidatedAtSec &&
          b.block_number === blockStr &&
          (b.block_hash === null || normalizedBlockHash === null || b.block_hash === normalizedBlockHash),
        "conflicting_proof_baseline",
        "Existing proof authority baseline differs from initialization input",
        409,
      );
      if (b.block_hash === null && normalizedBlockHash !== null) {
        await client.query(
          `UPDATE proof_authority_baselines SET block_hash = $3
            WHERE deployment_id = $1 AND proof_type = $2`,
          [input.deploymentId, input.proofType, normalizedBlockHash],
        );
      }
    } else {
      await client.query(
        `INSERT INTO proof_authority_baselines (
           deployment_id, proof_type, verifier, generation, invalidated_at, block_number, block_hash
         ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          input.deploymentId,
          input.proofType,
          normalizedVerifier,
          genStr,
          input.invalidatedAtSec,
          blockStr,
          normalizedBlockHash,
        ],
      );
    }

    const existingLive = await client.query(
      `SELECT 1 FROM proof_authorities
        WHERE deployment_id = $1 AND proof_type = $2
        FOR UPDATE`,
      [input.deploymentId, input.proofType],
    );
    if (existingLive.rowCount === 1) {
      return;
    }

    const restored =
      servedBlock !== null
        ? await replayProofAuthorityFromBaselineInTx(client, input.deploymentId, input.proofType, servedBlock)
        : {
            verifier: normalizedVerifier,
            generation: genStr,
            invalidatedAtSec: input.invalidatedAtSec,
            blockNumber: blockStr,
          };

    if (restored !== null) {
      await client.query(
        `INSERT INTO proof_authorities (
           deployment_id, proof_type, verifier, generation, invalidated_at, block_number
         ) VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          input.deploymentId,
          input.proofType,
          restored.verifier,
          restored.generation,
          restored.invalidatedAtSec,
          restored.blockNumber,
        ],
      );
    }
  });
}

function revocationSetKeys(
  revs: readonly { readonly publisher: string; readonly fromBlock: string }[],
): readonly string[] {
  return [...new Set(revs.map((r) => `${r.publisher.toLowerCase()}:${r.fromBlock}`))].sort();
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function parseVerifiedRevocationKeys(raw: unknown): readonly string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    out.push(item);
  }
  return [...new Set(out)].sort();
}

/**
 * Atomically applies a canonical Directory ConfigurationPublished event paired with its
 * exact OriginConfigured log in the same receipt (SPEC.md:809,814-816).
 * - Separates immutable on-chain event identity in projection_applied_events from mutable
 *   config hydration results so later manifest repair via commitFencedConfigHydration never
 *   conflicts with the original checkpoint.
 * - Requires contiguous verified config_revisions from 1 before setting policy_state = 'ok'.
 * - Advances origin_revision/controller_revision, invalidates affected proofs and active
 *   discovery joins on binding drift, enforces cumulative publisher_revocations, and
 *   derives publisher suppression cleanly from publisher_revocations (leaving post_revisions.quarantined
 *   strictly for independent non-revocation quarantines).
 */
export async function applyCommunityConfigAndRevocationsInTx(
  ctx: SafeReductionContext,
  input: {
    readonly blockHash: Hex;
    readonly txHash: Hex;
    readonly logIndex: number;
    readonly originLogIndex: number;
    readonly blockNumber: bigint;
    readonly communityId: Hex;
    readonly configRevision: bigint;
    readonly publisher: Address;
    readonly controller: Address;
    readonly originUrl: string | null;
    readonly originSha256: Hex | null;
    readonly originRevision: bigint;
    readonly controllerRevision: bigint;
    readonly manifestUri: string;
    readonly manifestSha256: Hex;
    readonly rawManifestBytes: Uint8Array | null;
    readonly validationState: "ok" | "missing" | "invalid";
    readonly revocations: readonly {
      readonly publisher: Address;
      readonly fromBlock: bigint;
    }[];
  },
): Promise<{ readonly applied: boolean; readonly policyState: "ok" | "pending" }> {
  insist(
    input.originLogIndex < input.logIndex,
    "invalid_origin_log_pairing",
    "Paired OriginConfigured log must precede ConfigurationPublished in the same receipt",
    400,
  );
  if (input.originSha256 === null) {
    insist(
      input.originUrl === null,
      "origin_sha256_mismatch",
      "originUrl must be null when on-chain originSha256 is null",
      400,
    );
  } else if (input.originUrl !== null) {
    insist(
      sha256Hex(input.originUrl) === input.originSha256,
      "origin_sha256_mismatch",
      "originSha256 must match SHA-256 of originUrl",
      400,
    );
  } else {
    insist(
      input.validationState !== "ok",
      "origin_sha256_mismatch",
      "Validated configuration with nonzero originSha256 requires matching originUrl",
      400,
    );
  }
  if (input.validationState === "ok") {
    insist(
      input.rawManifestBytes !== null && sha256Hex(input.rawManifestBytes) === input.manifestSha256,
      "config_manifest_sha256_mismatch",
      "Validated configuration bytes must match manifestSha256",
      400,
    );
  }

  const normPublisher = requireHexAddress(input.publisher.toLowerCase(), "publisher");
  const normController = requireHexAddress(input.controller.toLowerCase(), "controller");
  const normRevocations = input.revocations.map((r) => ({
    publisher: requireHexAddress(r.publisher.toLowerCase(), "revokedPublisher"),
    fromBlock: r.fromBlock.toString(),
  }));

  // Immutable on-chain event identity ONLY (excludes off-chain hydrated originUrl, validationState, and revocations).
  const configEffectJson = {
    configRevision: input.configRevision.toString(),
    publisher: normPublisher,
    controller: normController,
    originSha256: input.originSha256,
    originRevision: input.originRevision.toString(),
    controllerRevision: input.controllerRevision.toString(),
    manifestUri: input.manifestUri,
    manifestSha256: input.manifestSha256,
    originLogIndex: input.originLogIndex,
  };
  const originEffectJson = {
    configRevision: input.configRevision.toString(),
    originSha256: input.originSha256,
    originRevision: input.originRevision.toString(),
    controllerRevision: input.controllerRevision.toString(),
    configLogIndex: input.logIndex,
  };

  const checkConfig = await verifyCanonicalLogAndReplay(ctx, {
    contractAddress: ctx.directoryAddress,
    blockNumber: input.blockNumber,
    blockHash: input.blockHash,
    txHash: input.txHash,
    logIndex: input.logIndex,
    eventKind: "community_config_updated",
    communityId: input.communityId,
    targetId: null,
    effectJson: configEffectJson,
    expectedTopic0: DIRECTORY_TOPIC_CONFIGURATION_PUBLISHED,
  });
  const checkOrigin = await verifyCanonicalLogAndReplay(ctx, {
    contractAddress: ctx.directoryAddress,
    blockNumber: input.blockNumber,
    blockHash: input.blockHash,
    txHash: input.txHash,
    logIndex: input.originLogIndex,
    eventKind: "origin_configured",
    communityId: input.communityId,
    targetId: null,
    effectJson: originEffectJson,
    expectedTopic0: DIRECTORY_TOPIC_ORIGIN_CONFIGURED,
  });
  insist(
    checkConfig.txIndex === checkOrigin.txIndex,
    "origin_log_receipt_mismatch",
    "Paired OriginConfigured log must be in the same transaction receipt as ConfigurationPublished",
    409,
  );

  // Independently ABI-decode BOTH canonical logs from raw_logs and verify exact communityId,
  // configRevision, publisher, controller, manifestSha256, manifestUri, originSha256,
  // originRevision, controllerRevision, and exact 1-to-1 pair uniqueness in the receipt.
  const decodedCfg = decodeDirectoryConfigurationPublishedLog({
    topic0: checkConfig.topic0,
    topicsJson: checkConfig.topicsJson,
    dataHex: checkConfig.dataHex,
  });
  insist(
    decodedCfg.communityId === input.communityId.toLowerCase() &&
      decodedCfg.configRevision === input.configRevision &&
      decodedCfg.controller === normController &&
      decodedCfg.publisher === normPublisher &&
      decodedCfg.manifestSha256 === input.manifestSha256.toLowerCase() &&
      decodedCfg.manifestUri === input.manifestUri,
    "config_log_payload_mismatch",
    "Decoded ConfigurationPublished log fields do not match caller input",
    409,
  );
  const decodedOrigin = decodeDirectoryOriginConfiguredLog({
    topic0: checkOrigin.topic0,
    topicsJson: checkOrigin.topicsJson,
    dataHex: checkOrigin.dataHex,
  });
  insist(
    decodedOrigin.communityId === input.communityId.toLowerCase() &&
      decodedOrigin.configRevision === input.configRevision &&
      decodedOrigin.originSha256 === (input.originSha256?.toLowerCase() ?? null) &&
      decodedOrigin.originRevision === input.originRevision &&
      decodedOrigin.controllerRevision === input.controllerRevision,
    "origin_log_payload_mismatch",
    "Decoded OriginConfigured log fields do not match ConfigurationPublished or caller input",
    409,
  );

  const receiptDirLogs = await ctx.client.query<{
    log_index: number;
    topic0: string;
    topics_json: unknown;
    data_hex: string;
  }>(
    `SELECT log_index, topic0, topics_json, data_hex
       FROM raw_logs
      WHERE deployment_id = $1 AND contract_address = $2 AND block_hash = $3
        AND block_number = $4 AND tx_hash = $5 AND canonical = TRUE
        AND LOWER(topic0) IN ($6, $7)
      ORDER BY log_index ASC`,
    [
      ctx.deploymentId,
      ctx.directoryAddress,
      input.blockHash,
      input.blockNumber.toString(),
      input.txHash,
      DIRECTORY_TOPIC_ORIGIN_CONFIGURED,
      DIRECTORY_TOPIC_CONFIGURATION_PUBLISHED,
    ],
  );
  const matchingOriginIndices: number[] = [];
  const matchingConfigIndices: number[] = [];
  for (const rl of receiptDirLogs.rows) {
    if (rl.topic0.toLowerCase() === DIRECTORY_TOPIC_ORIGIN_CONFIGURED) {
      const dec = decodeDirectoryOriginConfiguredLog({
        topic0: rl.topic0,
        topicsJson: rl.topics_json,
        dataHex: rl.data_hex,
      });
      if (dec.communityId === decodedCfg.communityId && dec.configRevision === decodedCfg.configRevision) {
        matchingOriginIndices.push(rl.log_index);
      }
    } else if (rl.topic0.toLowerCase() === DIRECTORY_TOPIC_CONFIGURATION_PUBLISHED) {
      const dec = decodeDirectoryConfigurationPublishedLog({
        topic0: rl.topic0,
        topicsJson: rl.topics_json,
        dataHex: rl.data_hex,
      });
      if (dec.communityId === decodedCfg.communityId && dec.configRevision === decodedCfg.configRevision) {
        matchingConfigIndices.push(rl.log_index);
      }
    }
  }
  insist(
    matchingOriginIndices.length === 1 && matchingOriginIndices[0] === input.originLogIndex,
    matchingOriginIndices.length > 1 ? "duplicate_origin_configured_log" : "origin_log_pairing_mismatch",
    "Receipt must contain exactly one matching OriginConfigured log for this community and revision",
    409,
  );
  insist(
    matchingConfigIndices.length === 1 && matchingConfigIndices[0] === input.logIndex,
    matchingConfigIndices.length > 1 ? "duplicate_config_published_log" : "config_log_pairing_mismatch",
    "Receipt must contain exactly one matching ConfigurationPublished log for this community and revision",
    409,
  );

  if (checkConfig.alreadyApplied || checkOrigin.alreadyApplied) {
    insist(
      checkConfig.alreadyApplied && checkOrigin.alreadyApplied,
      "conflicting_event_replay",
      "Partial replay of paired ConfigurationPublished / OriginConfigured logs",
      409,
    );
    const curPol = await ctx.client.query<{ policy_state: "ok" | "pending" | "invalid" }>(
      `SELECT policy_state FROM communities WHERE deployment_id = $1 AND community_id = $2`,
      [ctx.deploymentId, input.communityId],
    );
    return { applied: false, policyState: curPol.rows[0]?.policy_state === "ok" ? "ok" : "pending" };
  }

  const latest = await ctx.client.query<{ block_number: string; tx_index: number; log_index: number }>(
    `SELECT block_number, tx_index, log_index
       FROM projection_applied_events
      WHERE deployment_id = $1 AND community_id = $2
        AND event_kind IN ('community_delisted', 'community_relisted', 'community_config_updated')
      ORDER BY block_number DESC, tx_index DESC, log_index DESC
      LIMIT 1`,
    [ctx.deploymentId, input.communityId],
  );
  if (latest.rowCount === 1) {
    const prev = latest.rows[0]!;
    insist(
      isTupleAfter(
        { block: input.blockNumber, txIndex: checkConfig.txIndex, logIndex: input.logIndex },
        { block: BigInt(prev.block_number), txIndex: prev.tx_index, logIndex: prev.log_index },
      ),
      "out_of_order_event_replay",
      "Configuration event precedes or equals an already-applied configuration event",
      409,
    );
  }

  const curComm = await ctx.client.query<{
    config_revision: string;
    origin_url: string | null;
    origin_sha256: string | null;
    origin_revision: string;
    controller: string;
    controller_revision: string;
  }>(
    `SELECT config_revision, origin_url, origin_sha256, origin_revision, controller, controller_revision
       FROM communities
      WHERE deployment_id = $1 AND community_id = $2
      FOR UPDATE`,
    [ctx.deploymentId, input.communityId],
  );
  insist(curComm.rowCount === 1, "hold_projection_missing", "Community missing for configuration update", 409);
  const cur = curComm.rows[0]!;
  insist(
    input.configRevision === BigInt(cur.config_revision) + 1n,
    "config_revision_gap",
    `Configuration update must advance config_revision consecutively from ${cur.config_revision} to ${BigInt(cur.config_revision) + 1n}`,
    409,
  );
  const curOriginRev = BigInt(cur.origin_revision);
  const curControllerRev = BigInt(cur.controller_revision);
  insist(input.originRevision >= curOriginRev, "origin_revision_regressed", "originRevision cannot regress", 409);
  insist(input.controllerRevision >= curControllerRev, "controller_revision_regressed", "controllerRevision cannot regress", 409);
  let resolvedOriginUrl: string | null =
    input.originUrl !== null
      ? input.originUrl
      : input.originSha256 !== null &&
          input.originSha256 === cur.origin_sha256 &&
          cur.origin_url !== null &&
          sha256Hex(cur.origin_url) === input.originSha256
        ? cur.origin_url
        : null;
  const originChanged =
    input.originSha256 !== cur.origin_sha256 ||
    (resolvedOriginUrl !== null && cur.origin_url !== null && resolvedOriginUrl !== cur.origin_url);
  const controllerChanged = normController !== cur.controller;
  if (originChanged) {
    insist(input.originRevision > curOriginRev, "origin_revision_did_not_advance", "Origin change must advance originRevision", 409);
  }
  if (controllerChanged) {
    insist(
      input.controllerRevision > curControllerRev,
      "controller_revision_did_not_advance",
      "Controller change must advance controllerRevision",
      409,
    );
  }

  // Query prior applied publishers AND exact prior publisher_revocations strictly from
  // predecessor revisions (< input.configRevision and <= cur.config_revision at <= ctx.safeBlockNumber),
  // matching pirate-operators packages/community/web2-config-manifest.ts:228-245.
  const priorPublishersRes = await ctx.client.query<{ publisher: Address }>(
    `SELECT DISTINCT publisher
       FROM config_revisions
      WHERE deployment_id = $1
        AND community_id = $2
        AND config_revision < $3
        AND config_revision <= $4
        AND block_number <= $5`,
    [
      ctx.deploymentId,
      input.communityId,
      input.configRevision.toString(),
      cur.config_revision,
      ctx.safeBlockNumber.toString(),
    ],
  );
  const priorPublishers = new Set<string>(priorPublishersRes.rows.map((r) => r.publisher.toLowerCase()));

  const priorAppliedRevs = await ctx.client.query<{ publisher: Address; from_block: string }>(
    `SELECT DISTINCT rev.publisher, rev.from_block::text AS from_block
       FROM publisher_revocations rev
       JOIN config_revisions cr_auth
         ON cr_auth.deployment_id = rev.deployment_id
        AND cr_auth.community_id = rev.community_id
        AND cr_auth.config_revision = rev.authorized_config_rev
      WHERE rev.deployment_id = $1
        AND rev.community_id = $2
        AND rev.posts_address = $3
        AND rev.authorized_config_rev < $4
        AND rev.authorized_config_rev <= $5
        AND cr_auth.block_number <= $6`,
    [
      ctx.deploymentId,
      input.communityId,
      ctx.postsAddress,
      input.configRevision.toString(),
      cur.config_revision,
      ctx.safeBlockNumber.toString(),
    ],
  );

  const incomingKeys = revocationSetKeys(normRevocations);

  // Check for a retained scanned config_revisions row surviving a lagging rewind (nextServed < nextScanned)
  // BEFORE running new-config revocation validation so any replay altering an already-verified
  // retained revision always surfaces conflicting_config_revision / conflicting_config_revocations.
  const existingCfg = await ctx.client.query<{
    block_number: string;
    block_hash: string;
    tx_hash: string;
    tx_index: number;
    log_index: number;
    publisher: string;
    controller: string;
    origin_url: string | null;
    origin_sha256: string | null;
    origin_revision: string;
    controller_revision: string;
    manifest_uri: string;
    manifest_sha256: string;
    raw_manifest_bytes: Buffer | null;
    verified_revocations_json: unknown;
    validation_state: "ok" | "missing" | "invalid";
  }>(
    `SELECT block_number, block_hash, tx_hash, tx_index, log_index,
            publisher, controller, origin_url, origin_sha256,
            origin_revision, controller_revision, manifest_uri, manifest_sha256,
            raw_manifest_bytes, verified_revocations_json, validation_state
       FROM config_revisions
      WHERE deployment_id = $1 AND community_id = $2 AND config_revision = $3
      FOR UPDATE`,
    [ctx.deploymentId, input.communityId, input.configRevision.toString()],
  );

  let verifiedRetainedKeys: readonly string[] | null = null;
  let retainedOriginUrlValid = false;
  let storedSameRevKeys: readonly string[] = [];
  if (existingCfg.rowCount === 1) {
    const ec = existingCfg.rows[0]!;
    insist(
      ec.block_number === input.blockNumber.toString() &&
        ec.block_hash === input.blockHash &&
        ec.tx_hash === input.txHash &&
        ec.tx_index === checkConfig.txIndex &&
        ec.log_index === input.logIndex &&
        ec.publisher === normPublisher &&
        ec.controller === normController &&
        ec.origin_sha256 === input.originSha256 &&
        ec.origin_revision === input.originRevision.toString() &&
        ec.controller_revision === input.controllerRevision.toString() &&
        ec.manifest_uri === input.manifestUri &&
        ec.manifest_sha256 === input.manifestSha256,
      "conflicting_config_revision",
      "Existing retained config_revisions row conflicts with canonical ConfigurationPublished event",
      409,
    );
    retainedOriginUrlValid =
      ec.origin_sha256 === null
        ? ec.origin_url === null
        : ec.origin_url !== null && sha256Hex(ec.origin_url) === ec.origin_sha256.toLowerCase();
    if (resolvedOriginUrl === null && ec.origin_url !== null && retainedOriginUrlValid) {
      resolvedOriginUrl = ec.origin_url;
    }

    const storedSameRevRes = await ctx.client.query<{ publisher: string; from_block: string }>(
      `SELECT publisher, from_block::text AS from_block
         FROM publisher_revocations
        WHERE deployment_id = $1 AND community_id = $2 AND posts_address = $3 AND authorized_config_rev = $4`,
      [ctx.deploymentId, input.communityId, ctx.postsAddress, input.configRevision.toString()],
    );
    const storedSameRev = storedSameRevRes.rows.map((r) => ({ publisher: r.publisher, fromBlock: r.from_block }));
    storedSameRevKeys = revocationSetKeys(storedSameRev);
    verifiedRetainedKeys =
      parseVerifiedRevocationKeys(ec.verified_revocations_json) ??
      (ec.validation_state === "ok" || storedSameRev.length > 0 ? storedSameRevKeys : null);

    if (input.validationState === "ok" && verifiedRetainedKeys !== null) {
      insist(
        sameStringList(verifiedRetainedKeys, incomingKeys),
        "conflicting_config_revocations",
        "Retained verified configuration revision cannot alter or erase its authenticated revocations",
        409,
      );
    }
  }

  if (input.validationState === "ok") {
    const incomingKeySet = new Set(incomingKeys);
    insist(
      incomingKeySet.size === normRevocations.length,
      "duplicate_revocation",
      "Duplicate publisher revocation entry in configuration",
      409,
    );
    for (const r of normRevocations) {
      insist(
        BigInt(r.fromBlock) <= input.blockNumber &&
          r.publisher !== normPublisher &&
          priorPublishers.has(r.publisher),
        "invalid_publisher_revocation",
        `Config rev ${input.configRevision} revokes invalid or non-prior publisher ${r.publisher}`,
        409,
      );
    }
    for (const prevRev of priorAppliedRevs.rows) {
      const exactKey = `${prevRev.publisher.toLowerCase()}:${prevRev.from_block}`;
      insist(
        incomingKeySet.has(exactKey),
        "non_cumulative_publisher_revocations",
        `New config rev ${input.configRevision} dropped or altered exact prior revocation ${exactKey}`,
        409,
      );
    }
  }

  if (existingCfg.rowCount === 1) {
    const ec = existingCfg.rows[0]!;

    if (input.validationState === "ok") {
      // Always persist the freshly authenticated bytes and verified origin_url, clearing stale parsed JSON.
      await ctx.client.query(
        `UPDATE config_revisions
            SET origin_url = $6,
                raw_manifest_bytes = $4,
                parsed_manifest_json = NULL,
                verified_revocations_json = COALESCE(verified_revocations_json, $5::jsonb),
                validation_state = 'ok'
          WHERE deployment_id = $1 AND community_id = $2 AND config_revision = $3`,
        [
          ctx.deploymentId,
          input.communityId,
          input.configRevision.toString(),
          Buffer.from(input.rawManifestBytes!),
          JSON.stringify(incomingKeys),
          resolvedOriginUrl,
        ],
      );
      for (const rev of normRevocations) {
        await ctx.client.query(
          `INSERT INTO publisher_revocations (
             deployment_id, community_id, posts_address, publisher, from_block, authorized_config_rev
           ) VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (deployment_id, community_id, posts_address, publisher, from_block, authorized_config_rev) DO NOTHING`,
          [
            ctx.deploymentId,
            input.communityId,
            ctx.postsAddress,
            rev.publisher,
            rev.fromBlock,
            input.configRevision.toString(),
          ],
        );
      }
    } else if (input.validationState === "invalid") {
      await ctx.client.query(
        `UPDATE config_revisions
            SET origin_url = COALESCE(origin_url, $6),
                raw_manifest_bytes = CASE
                  WHEN verified_revocations_json IS NOT NULL OR validation_state = 'ok' THEN raw_manifest_bytes
                  ELSE COALESCE($4, raw_manifest_bytes)
                END,
                parsed_manifest_json = CASE
                  WHEN verified_revocations_json IS NOT NULL OR validation_state = 'ok' THEN parsed_manifest_json
                  ELSE NULL
                END,
                verified_revocations_json = COALESCE(
                  verified_revocations_json,
                  CASE WHEN validation_state = 'ok' THEN $5::jsonb ELSE NULL END
                ),
                validation_state = 'invalid'
          WHERE deployment_id = $1 AND community_id = $2 AND config_revision = $3`,
        [
          ctx.deploymentId,
          input.communityId,
          input.configRevision.toString(),
          input.rawManifestBytes === null ? null : Buffer.from(input.rawManifestBytes),
          JSON.stringify(storedSameRevKeys),
          resolvedOriginUrl,
        ],
      );
    } else if (ec.validation_state === "ok") {
      // Metadata-only reuse requires retained bytes to match canonical manifest_sha256,
      // origin_url to match canonical origin_sha256, and stored revocations to cover every
      // applied predecessor revocation; otherwise keep pending.
      const retainedDigestOk =
        ec.raw_manifest_bytes !== null &&
        sha256Hex(ec.raw_manifest_bytes) === ec.manifest_sha256 &&
        retainedOriginUrlValid;
      let retainedStillCumulative = true;
      if (retainedDigestOk) {
        for (const prevRev of priorAppliedRevs.rows) {
          const covered = await ctx.client.query(
            `SELECT 1 FROM publisher_revocations
              WHERE deployment_id = $1 AND community_id = $2 AND posts_address = $3
                AND authorized_config_rev = $4 AND publisher = $5 AND from_block = $6`,
            [
              ctx.deploymentId,
              input.communityId,
              ctx.postsAddress,
              input.configRevision.toString(),
              prevRev.publisher,
              prevRev.from_block,
            ],
          );
          if (covered.rowCount === 0) {
            retainedStillCumulative = false;
            break;
          }
        }
      }
      if (!retainedDigestOk || !retainedStillCumulative) {
        await ctx.client.query(
          `UPDATE config_revisions
              SET parsed_manifest_json = CASE WHEN $6 THEN parsed_manifest_json ELSE NULL END,
                  verified_revocations_json = COALESCE(verified_revocations_json, $4::jsonb),
                  validation_state = $5
            WHERE deployment_id = $1 AND community_id = $2 AND config_revision = $3`,
          [
            ctx.deploymentId,
            input.communityId,
            input.configRevision.toString(),
            JSON.stringify(storedSameRevKeys),
            retainedDigestOk ? "invalid" : "missing",
            retainedDigestOk,
          ],
        );
      }
    } else if (resolvedOriginUrl !== null && ec.origin_url === null) {
      await ctx.client.query(
        `UPDATE config_revisions
            SET origin_url = $4
          WHERE deployment_id = $1 AND community_id = $2 AND config_revision = $3`,
        [ctx.deploymentId, input.communityId, input.configRevision.toString(), resolvedOriginUrl],
      );
    }
  } else {
    await ctx.client.query(
      `INSERT INTO config_revisions (
         deployment_id, community_id, config_revision, block_number, block_hash, tx_hash,
         tx_index, log_index, publisher, controller, origin_url, origin_sha256,
         origin_revision, controller_revision, manifest_uri, manifest_sha256,
         raw_manifest_bytes, verified_revocations_json, validation_state
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19)`,
      [
        ctx.deploymentId,
        input.communityId,
        input.configRevision.toString(),
        input.blockNumber.toString(),
        input.blockHash,
        input.txHash,
        checkConfig.txIndex,
        input.logIndex,
        normPublisher,
        normController,
        resolvedOriginUrl,
        input.originSha256,
        input.originRevision.toString(),
        input.controllerRevision.toString(),
        input.manifestUri,
        input.manifestSha256,
        input.rawManifestBytes === null ? null : Buffer.from(input.rawManifestBytes),
        input.validationState === "ok" ? JSON.stringify(incomingKeys) : null,
        input.validationState,
      ],
    );

    if (input.validationState === "ok") {
      for (const rev of normRevocations) {
        await ctx.client.query(
          `INSERT INTO publisher_revocations (
             deployment_id, community_id, posts_address, publisher, from_block, authorized_config_rev
           ) VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (deployment_id, community_id, posts_address, publisher, from_block, authorized_config_rev) DO NOTHING`,
          [
            ctx.deploymentId,
            input.communityId,
            ctx.postsAddress,
            rev.publisher,
            rev.fromBlock,
            input.configRevision.toString(),
          ],
        );
      }
    }
  }

  // Require contiguous verified config_revisions from 1..input.configRevision at <= safe head
  // AND a resolved origin_url whenever on-chain originSha256 is nonzero!
  const contiguousRes = await ctx.client.query<{ ok_cnt: string }>(
    `SELECT COUNT(*) FILTER (WHERE config_revision BETWEEN 1 AND $3 AND validation_state = 'ok' AND block_number <= $4)::text AS ok_cnt
       FROM config_revisions
      WHERE deployment_id = $1 AND community_id = $2`,
    [ctx.deploymentId, input.communityId, input.configRevision.toString(), ctx.safeBlockNumber.toString()],
  );
  const originResolved = input.originSha256 === null || resolvedOriginUrl !== null;
  const nextPolicyState: "ok" | "pending" =
    originResolved &&
    input.configRevision >= 1n &&
    BigInt(contiguousRes.rows[0]!.ok_cnt) === input.configRevision
      ? "ok"
      : "pending";

  const originOrControllerBumped = input.originRevision > curOriginRev || input.controllerRevision > curControllerRev;
  const controllerBumped = input.controllerRevision > curControllerRev;

  await ctx.client.query(
    `UPDATE communities
        SET config_revision = $3,
            config_sha256 = $4,
            config_uri = $14,
            publisher = $5,
            controller = $6,
            origin_url = $7,
            origin_sha256 = $8,
            origin_revision = $9,
            controller_revision = $10,
            policy_state = $11,
            web2_verified_at_block = CASE WHEN $12 THEN FALSE ELSE web2_verified_at_block END,
            hns_verified_at_block = CASE WHEN $13 THEN FALSE ELSE hns_verified_at_block END,
            listed_at_block = CASE WHEN $13 THEN FALSE ELSE listed_at_block END
      WHERE deployment_id = $1 AND community_id = $2`,
    [
      ctx.deploymentId,
      input.communityId,
      input.configRevision.toString(),
      input.manifestSha256,
      normPublisher,
      normController,
      resolvedOriginUrl,
      input.originSha256,
      input.originRevision.toString(),
      input.controllerRevision.toString(),
      nextPolicyState,
      originOrControllerBumped,
      controllerBumped,
      input.manifestUri,
    ],
  );

  // Revoke any active discovery joins bound to the superseded config/origin/controller tuple.
  await revokeCommunityDiscoveryUnderLock(ctx.client, ctx.deploymentId, input.communityId, "binding_changed", true);

  // Record BOTH immutable checkpoints in the same receipt: ConfigurationPublished + paired OriginConfigured.
  await ctx.client.query(
    `INSERT INTO projection_applied_events (
       deployment_id, contract_address, block_hash, tx_hash, log_index,
       block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
     ) VALUES
       ($1,$2,$3,$4,$5,$6,$7,'community_config_updated',$8,NULL,$9::jsonb,$10),
       ($1,$2,$3,$4,$11,$6,$7,'origin_configured',$8,NULL,$12::jsonb,$10)`,
    [
      ctx.deploymentId,
      ctx.directoryAddress,
      input.blockHash,
      input.txHash,
      input.logIndex,
      input.blockNumber.toString(),
      checkConfig.txIndex,
      input.communityId,
      JSON.stringify(configEffectJson),
      ctx.reconciliationVersion.toString(),
      input.originLogIndex,
      JSON.stringify(originEffectJson),
    ],
  );

  // Recompute edition selection for every post in this community (songs first, then dependent videos).
  const commPosts = await ctx.client.query<{ post_id: Hex }>(
    `SELECT post_id FROM posts
      WHERE deployment_id = $1 AND community_id = $2
      ORDER BY CASE WHEN kind = 'song' THEN 0 ELSE 1 END, post_id ASC`,
    [ctx.deploymentId, input.communityId],
  );
  for (const row of commPosts.rows) {
    await recomputePostEditionSelectionInTx(
      ctx.client,
      ctx.deploymentId,
      input.communityId,
      row.post_id,
      {
        targetHeadBlock: ctx.safeBlockNumber,
        postsAddress: ctx.postsAddress,
        maxReconciliationVersion: ctx.reconciliationVersion,
      },
    );
  }
  return { applied: true, policyState: nextPolicyState };
}

/**
 * Fenced worker repair path for a previously missing/unhydrated config_revisions row:
 * verifies reconciliation_version, canonical block_header + Directory raw_log, and
 * exact manifestSha256 without touching the immutable on-chain projection_applied_events
 * checkpoint. Enforces cumulative publisher revocations against both earlier and later
 * revisions, and unlocks policy_state = 'ok' ONLY for this community when unfrozen and
 * every revision 1..communities.config_revision at <= served_block is validated 'ok'.
 */
export async function commitFencedConfigHydration(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly expectedReconciliationVersion: bigint;
    readonly expectedBlockHash: Hex;
    readonly expectedTxHash: Hex;
    readonly expectedLogIndex: number;
    readonly communityId: Hex;
    readonly configRevision: bigint;
    readonly originUrl?: string | null;
    readonly rawManifestBytes: Uint8Array;
    readonly parsedManifestJson?: Record<string, unknown> | null;
    readonly validationState: "ok" | "invalid";
    readonly revocations: readonly {
      readonly publisher: Address;
      readonly fromBlock: bigint;
    }[];
    readonly blob?: VerifiedBlobRefInput;
  },
): Promise<{
  readonly applied: boolean;
  readonly validationState: "ok" | "invalid" | null;
  readonly policyState: "ok" | "pending" | null;
}> {
  const normRevocations = input.revocations.map((r) => ({
    publisher: requireHexAddress(r.publisher.toLowerCase(), "revokedPublisher"),
    fromBlock: r.fromBlock.toString(),
  }));

  return withTransaction(pool, async (client) => {
    const dep = await client.query<{
      reconciliation_version: string;
      directory_address: string;
      posts_address: string;
      served_block: string | null;
      freeze_reason: string | null;
    }>(
      `SELECT reconciliation_version, directory_address, posts_address, served_block, freeze_reason
         FROM deployments
        WHERE deployment_id = $1
        FOR SHARE`,
      [input.deploymentId],
    );
    if (dep.rowCount !== 1 || BigInt(dep.rows[0]!.reconciliation_version) !== input.expectedReconciliationVersion) {
      return { applied: false, validationState: null, policyState: null };
    }
    const depRow = dep.rows[0]!;
    // Defer config repair while the deployment is frozen or has no published safe head so
    // config_revisions, communities.policy_state, and post editions always update atomically.
    if (depRow.freeze_reason !== null || depRow.served_block === null) {
      return { applied: false, validationState: null, policyState: null };
    }

    const canonicalHeader = await client.query<{ block_number: string }>(
      `SELECT block_number FROM block_headers
        WHERE deployment_id = $1 AND block_hash = $2 AND canonical = TRUE`,
      [input.deploymentId, input.expectedBlockHash],
    );
    if (canonicalHeader.rowCount !== 1) return { applied: false, validationState: null, policyState: null };
    const blockNumber = canonicalHeader.rows[0]!.block_number;
    if (BigInt(blockNumber) > BigInt(depRow.served_block)) {
      return { applied: false, validationState: null, policyState: null };
    }

    const canonicalLog = await client.query<{
      topic0: string;
      topics_json: unknown;
      data_hex: string;
    }>(
      `SELECT topic0, topics_json, data_hex FROM raw_logs
        WHERE deployment_id = $1 AND contract_address = $2 AND block_hash = $3
          AND block_number = $4 AND tx_hash = $5 AND log_index = $6
          AND LOWER(topic0) = $7 AND canonical = TRUE`,
      [
        input.deploymentId,
        depRow.directory_address,
        input.expectedBlockHash,
        blockNumber,
        input.expectedTxHash,
        input.expectedLogIndex,
        DIRECTORY_TOPIC_CONFIGURATION_PUBLISHED,
      ],
    );
    if (canonicalLog.rowCount !== 1) return { applied: false, validationState: null, policyState: null };
    const decodedRepairLog = decodeDirectoryConfigurationPublishedLog({
      topic0: canonicalLog.rows[0]!.topic0,
      topicsJson: canonicalLog.rows[0]!.topics_json,
      dataHex: canonicalLog.rows[0]!.data_hex,
    });
    if (
      decodedRepairLog.communityId !== input.communityId.toLowerCase() ||
      decodedRepairLog.configRevision !== input.configRevision
    ) {
      return { applied: false, validationState: null, policyState: null };
    }

    const commLock = await client.query<{
      config_revision: string;
      policy_state: "ok" | "pending" | "invalid";
      origin_url: string | null;
      origin_sha256: string | null;
      origin_revision: string;
    }>(
      `SELECT config_revision, policy_state, origin_url, origin_sha256, origin_revision FROM communities
        WHERE deployment_id = $1 AND community_id = $2
        FOR UPDATE`,
      [input.deploymentId, input.communityId],
    );
    if (commLock.rowCount !== 1) return { applied: false, validationState: null, policyState: null };
    const commRow = commLock.rows[0]!;
    const currentCfgRev = BigInt(commRow.config_revision);
    if (input.configRevision > currentCfgRev) {
      return { applied: false, validationState: null, policyState: null };
    }

    const cfgRow = await client.query<{
      publisher: Address;
      manifest_sha256: Hex;
      origin_url: string | null;
      origin_sha256: string | null;
      origin_revision: string;
      validation_state: "ok" | "missing" | "invalid";
      verified_revocations_json: unknown;
    }>(
      `SELECT publisher, manifest_sha256, origin_url, origin_sha256, origin_revision,
              validation_state, verified_revocations_json
         FROM config_revisions
        WHERE deployment_id = $1 AND community_id = $2 AND config_revision = $3
          AND block_number = $4 AND block_hash = $5 AND tx_hash = $6 AND log_index = $7
        FOR UPDATE`,
      [
        input.deploymentId,
        input.communityId,
        input.configRevision.toString(),
        blockNumber,
        input.expectedBlockHash,
        input.expectedTxHash,
        input.expectedLogIndex,
      ],
    );
    if (cfgRow.rowCount !== 1) return { applied: false, validationState: null, policyState: null };
    const cfg = cfgRow.rows[0]!;
    if (decodedRepairLog.manifestSha256 !== cfg.manifest_sha256.toLowerCase()) {
      return { applied: false, validationState: null, policyState: null };
    }
    // Never allow a stale or transient invalid completion to downgrade an already-verified config row!
    if (cfg.validation_state === "ok" && input.validationState === "invalid") {
      return {
        applied: false,
        validationState: "ok",
        policyState: commRow.policy_state === "ok" ? "ok" : "pending",
      };
    }

    const storedSameRevRes = await client.query<{ publisher: string; from_block: string }>(
      `SELECT publisher, from_block::text AS from_block
         FROM publisher_revocations
        WHERE deployment_id = $1 AND community_id = $2 AND posts_address = $3 AND authorized_config_rev = $4`,
      [input.deploymentId, input.communityId, depRow.posts_address, input.configRevision.toString()],
    );
    const storedSameRev = storedSameRevRes.rows.map((r) => ({ publisher: r.publisher, fromBlock: r.from_block }));
    const storedSameRevKeys = revocationSetKeys(storedSameRev);
    const verifiedKeys =
      parseVerifiedRevocationKeys(cfg.verified_revocations_json) ??
      (cfg.validation_state === "ok" || storedSameRev.length > 0 ? storedSameRevKeys : null);
    const incomingKeys = revocationSetKeys(normRevocations);

    let effectiveValidation: "ok" | "invalid" = input.validationState;
    let verifiedOriginUrl: string | null = cfg.origin_url;
    if (effectiveValidation === "ok") {
      insist(
        sha256Hex(input.rawManifestBytes) === cfg.manifest_sha256,
        "config_manifest_sha256_mismatch",
        "Repaired configuration bytes do not match on-chain manifestSha256",
        409,
      );
      if (cfg.origin_sha256 === null) {
        insist(
          input.originUrl === undefined || input.originUrl === null,
          "origin_sha256_mismatch",
          "Repaired configuration originUrl must be null when on-chain originSha256 is null",
          409,
        );
        verifiedOriginUrl = null;
      } else {
        const candidateOriginUrl = input.originUrl !== undefined ? input.originUrl : cfg.origin_url;
        insist(
          candidateOriginUrl !== null && sha256Hex(candidateOriginUrl) === cfg.origin_sha256.toLowerCase(),
          "origin_sha256_mismatch",
          "Repaired configuration originUrl does not match on-chain originSha256",
          409,
        );
        verifiedOriginUrl = candidateOriginUrl;
      }
      if (verifiedKeys !== null) {
        insist(
          sameStringList(verifiedKeys, incomingKeys),
          "conflicting_config_revocations",
          "Retry for already-verified configuration revision cannot alter or erase its authenticated revocations",
          409,
        );
      }
      // Match packages/community/web2-config-manifest.ts:228-245:
      // Every revoked publisher must be an earlier config publisher (< input.configRevision),
      // distinct from this revision's active publisher, with fromBlock <= blockNumber, and
      // every exact prior revocation entry must be retained verbatim.
      const priorPubsRes = await client.query<{ publisher: string }>(
        `SELECT DISTINCT publisher FROM config_revisions
          WHERE deployment_id = $1 AND community_id = $2
            AND config_revision < $3 AND block_number <= $4`,
        [input.deploymentId, input.communityId, input.configRevision.toString(), depRow.served_block],
      );
      const priorPubs = new Set(priorPubsRes.rows.map((r) => r.publisher.toLowerCase()));
      const incomingKeySet = new Set(incomingKeys);
      const blockNumBig = BigInt(blockNumber);
      if (incomingKeySet.size !== normRevocations.length) {
        effectiveValidation = "invalid";
      } else {
        for (const r of normRevocations) {
          if (
            BigInt(r.fromBlock) > blockNumBig ||
            r.publisher === cfg.publisher.toLowerCase() ||
            !priorPubs.has(r.publisher)
          ) {
            effectiveValidation = "invalid";
            break;
          }
        }
      }
      if (effectiveValidation === "ok") {
        const earlierRevs = await client.query<{ publisher: Address; from_block: string }>(
          `SELECT DISTINCT rev.publisher, rev.from_block::text AS from_block
             FROM publisher_revocations rev
             JOIN config_revisions cr_auth
               ON cr_auth.deployment_id = rev.deployment_id
              AND cr_auth.community_id = rev.community_id
              AND cr_auth.config_revision = rev.authorized_config_rev
            WHERE rev.deployment_id = $1 AND rev.community_id = $2 AND rev.posts_address = $3
              AND rev.authorized_config_rev < $4
              AND cr_auth.block_number <= $5`,
          [
            input.deploymentId,
            input.communityId,
            depRow.posts_address,
            input.configRevision.toString(),
            depRow.served_block,
          ],
        );
        for (const prev of earlierRevs.rows) {
          const exactKey = `${prev.publisher.toLowerCase()}:${prev.from_block}`;
          if (!incomingKeySet.has(exactKey)) {
            effectiveValidation = "invalid";
            break;
          }
        }
      }
    }

    if (effectiveValidation === "ok") {
      await client.query(
        `UPDATE config_revisions
            SET origin_url = $7,
                raw_manifest_bytes = $4,
                parsed_manifest_json = $5::jsonb,
                verified_revocations_json = COALESCE(verified_revocations_json, $6::jsonb),
                validation_state = 'ok',
                retry_after_ms = 0,
                last_hydration_attempt_at = now()
          WHERE deployment_id = $1 AND community_id = $2 AND config_revision = $3`,
        [
          input.deploymentId,
          input.communityId,
          input.configRevision.toString(),
          Buffer.from(input.rawManifestBytes),
          input.parsedManifestJson ? JSON.stringify(input.parsedManifestJson) : null,
          JSON.stringify(incomingKeys),
          verifiedOriginUrl,
        ],
      );
      for (const rev of normRevocations) {
        await client.query(
          `INSERT INTO publisher_revocations (
             deployment_id, community_id, posts_address, publisher, from_block, authorized_config_rev
           ) VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (deployment_id, community_id, posts_address, publisher, from_block, authorized_config_rev) DO NOTHING`,
          [
            input.deploymentId,
            input.communityId,
            depRow.posts_address,
            rev.publisher,
            rev.fromBlock,
            input.configRevision.toString(),
          ],
        );
      }
      if (input.blob !== undefined) {
        await upsertVerifiedBlobInTx(client, input.deploymentId, input.communityId, input.blob);
      }
      // Revalidate the full ordered history of all validated revisions 1..currentCfgRev so late
      // repairs immediately catch any later revision that dropped, altered, or mis-targeted a revocation.
      // MUST order by qualified numeric config_revisions.config_revision (NOT the text output alias!).
      const orderedHistory = await client.query<{
        config_revision: string;
        publisher: string;
        block_number: string;
        validation_state: "ok" | "missing" | "invalid";
      }>(
        `SELECT cr.config_revision::text AS config_revision, cr.publisher, cr.block_number::text AS block_number, cr.validation_state
           FROM config_revisions cr
          WHERE cr.deployment_id = $1 AND cr.community_id = $2 AND cr.block_number <= $3
          ORDER BY cr.config_revision ASC`,
        [input.deploymentId, input.communityId, depRow.served_block],
      );
      const seenHistoryPubs = new Set<string>();
      const cumulativeExactKeys = new Set<string>();
      for (const hRow of orderedHistory.rows) {
        const revNum = BigInt(hRow.config_revision);
        if (hRow.validation_state === "ok") {
          const revRows = await client.query<{ publisher: string; from_block: string }>(
            `SELECT publisher, from_block::text AS from_block
               FROM publisher_revocations
              WHERE deployment_id = $1 AND community_id = $2 AND posts_address = $3
                AND authorized_config_rev = $4`,
            [input.deploymentId, input.communityId, depRow.posts_address, hRow.config_revision],
          );
          const rowKeySet = new Set(revRows.rows.map((r) => `${r.publisher.toLowerCase()}:${r.from_block}`));
          let rowValid = true;
          for (const oldKey of cumulativeExactKeys) {
            if (!rowKeySet.has(oldKey)) {
              rowValid = false;
              break;
            }
          }
          if (rowValid) {
            for (const rr of revRows.rows) {
              const pubLow = rr.publisher.toLowerCase();
              if (
                BigInt(rr.from_block) > BigInt(hRow.block_number) ||
                pubLow === hRow.publisher.toLowerCase() ||
                !seenHistoryPubs.has(pubLow)
              ) {
                rowValid = false;
                break;
              }
            }
          }
          if (!rowValid && revNum > input.configRevision) {
            await client.query(
              `UPDATE config_revisions SET validation_state = 'invalid'
                WHERE deployment_id = $1 AND community_id = $2 AND config_revision = $3`,
              [input.deploymentId, input.communityId, hRow.config_revision],
            );
          } else if (rowValid) {
            for (const k of rowKeySet) cumulativeExactKeys.add(k);
          }
        }
        seenHistoryPubs.add(hRow.publisher.toLowerCase());
      }
      await client.query(
        `UPDATE worker_pending_jobs
            SET status = 'done', last_error = NULL, updated_at = now()
          WHERE deployment_id = $1 AND job_kind = 'config_hydrate'
            AND community_id = $2 AND target_rev = $3
            AND block_hash = $4 AND tx_hash = $5 AND log_index = $6
            AND status = 'pending'`,
        [
          input.deploymentId,
          input.communityId,
          input.configRevision.toString(),
          input.expectedBlockHash,
          input.expectedTxHash,
          input.expectedLogIndex,
        ],
      );
    } else {
      await client.query(
        `UPDATE config_revisions
            SET raw_manifest_bytes = CASE
                  WHEN verified_revocations_json IS NOT NULL OR validation_state = 'ok' THEN raw_manifest_bytes
                  ELSE $4
                END,
                parsed_manifest_json = CASE
                  WHEN verified_revocations_json IS NOT NULL OR validation_state = 'ok' THEN parsed_manifest_json
                  ELSE NULL
                END,
                verified_revocations_json = COALESCE(
                  verified_revocations_json,
                  CASE WHEN validation_state = 'ok' THEN $5::jsonb ELSE NULL END
                ),
                validation_state = 'invalid',
                retry_after_ms = 0,
                last_hydration_attempt_at = now()
          WHERE deployment_id = $1 AND community_id = $2 AND config_revision = $3`,
        [
          input.deploymentId,
          input.communityId,
          input.configRevision.toString(),
          Buffer.from(input.rawManifestBytes),
          JSON.stringify(storedSameRevKeys),
        ],
      );
      await client.query(
        `UPDATE worker_pending_jobs
            SET status = 'done', last_error = 'config_invalid', updated_at = now()
          WHERE deployment_id = $1 AND job_kind = 'config_hydrate'
            AND community_id = $2 AND target_rev = $3
            AND block_hash = $4 AND tx_hash = $5 AND log_index = $6
            AND status = 'pending'`,
        [
          input.deploymentId,
          input.communityId,
          input.configRevision.toString(),
          input.expectedBlockHash,
          input.expectedTxHash,
          input.expectedLogIndex,
        ],
      );
    }

    const stillApplicableOrigin =
      effectiveValidation === "ok" &&
      commRow.origin_sha256 === cfg.origin_sha256 &&
      commRow.origin_revision === cfg.origin_revision &&
      (input.configRevision === currentCfgRev || commRow.origin_url === null);
    const nextCommunityOriginUrl = stillApplicableOrigin ? verifiedOriginUrl : commRow.origin_url;

    const contiguous = await client.query<{ ok_cnt: string }>(
      `SELECT COUNT(*) FILTER (WHERE config_revision BETWEEN 1 AND $3 AND validation_state = 'ok' AND block_number <= $4)::text AS ok_cnt
         FROM config_revisions
        WHERE deployment_id = $1 AND community_id = $2`,
      [input.deploymentId, input.communityId, currentCfgRev.toString(), depRow.served_block],
    );
    const originResolvedForCurrent = commRow.origin_sha256 === null || nextCommunityOriginUrl !== null;
    const nextPolicyState: "ok" | "pending" =
      originResolvedForCurrent &&
      currentCfgRev >= 1n &&
      BigInt(contiguous.rows[0]!.ok_cnt) === currentCfgRev
        ? "ok"
        : "pending";

    await client.query(
      `UPDATE communities
          SET policy_state = $3,
              origin_url = $4
        WHERE deployment_id = $1 AND community_id = $2`,
      [input.deploymentId, input.communityId, nextPolicyState, nextCommunityOriginUrl],
    );

    const commPosts = await client.query<{ post_id: Hex }>(
      `SELECT post_id FROM posts
        WHERE deployment_id = $1 AND community_id = $2
        ORDER BY CASE WHEN kind = 'song' THEN 0 ELSE 1 END, post_id ASC`,
      [input.deploymentId, input.communityId],
    );
    for (const row of commPosts.rows) {
      await recomputePostEditionSelectionInTx(
        client,
        input.deploymentId,
        input.communityId,
        row.post_id,
        {
          targetHeadBlock: BigInt(depRow.served_block),
          postsAddress: depRow.posts_address,
          maxReconciliationVersion: input.expectedReconciliationVersion,
        },
      );
    }

    return { applied: true, validationState: effectiveValidation, policyState: nextPolicyState };
  });
}

/**
 * Atomically applies a canonical Posts PostRevisionPublished update to posts,
 * records its scoped checkpoint tied to the exact post_revisions row, and
 * recomputes displayed_rev and recovery_state against ctx.safeBlockNumber.
 */
export async function applyPostRevisionUpdateInTx(
  ctx: SafeReductionContext,
  input: {
    readonly blockHash: Hex;
    readonly txHash: Hex;
    readonly logIndex: number;
    readonly blockNumber: bigint;
    readonly communityId: Hex;
    readonly postId: Hex;
    readonly revision: bigint;
  },
): Promise<{
  readonly applied: boolean;
  readonly displayedRev: bigint | null;
  readonly recoveryState: PostRecoveryState;
}> {
  const effectJson = { revision: input.revision.toString() };
  const check = await verifyCanonicalLogAndReplay(ctx, {
    contractAddress: ctx.postsAddress,
    blockNumber: input.blockNumber,
    blockHash: input.blockHash,
    txHash: input.txHash,
    logIndex: input.logIndex,
    eventKind: "post_revision_applied",
    communityId: input.communityId,
    targetId: input.postId,
    effectJson,
  });
  if (check.alreadyApplied) {
    const cur = await ctx.client.query<{ displayed_rev: string | null; recovery_state: PostRecoveryState }>(
      `SELECT displayed_rev, recovery_state FROM posts
        WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
      [ctx.deploymentId, input.communityId, input.postId],
    );
    insist(cur.rowCount === 1, "hold_projection_not_applied", "Post row missing on replay", 409);
    return {
      applied: false,
      displayedRev: cur.rows[0]!.displayed_rev === null ? null : BigInt(cur.rows[0]!.displayed_rev),
      recoveryState: cur.rows[0]!.recovery_state,
    };
  }

  const latest = await ctx.client.query<{
    block_number: string;
    tx_index: number;
    log_index: number;
    revision_text: string;
  }>(
    `SELECT block_number, tx_index, log_index, effect_json->>'revision' AS revision_text
       FROM projection_applied_events
      WHERE deployment_id = $1 AND community_id = $2 AND target_id = $3
        AND event_kind = 'post_revision_applied'
      ORDER BY block_number DESC, tx_index DESC, log_index DESC
      LIMIT 1`,
    [ctx.deploymentId, input.communityId, input.postId],
  );
  if (latest.rowCount === 1) {
    const prev = latest.rows[0]!;
    insist(
      isTupleAfter(
        { block: input.blockNumber, txIndex: check.txIndex, logIndex: input.logIndex },
        { block: BigInt(prev.block_number), txIndex: prev.tx_index, logIndex: prev.log_index },
      ),
      "out_of_order_event_replay",
      "Post revision event precedes or equals an already-applied revision",
      409,
    );
    const prevRev = BigInt(prev.revision_text);
    insist(
      input.revision === prevRev + 1n,
      "post_revision_gap",
      `Expected consecutive post revision ${prevRev + 1n}, got ${input.revision}`,
      409,
    );
  } else {
    insist(
      input.revision === 1n,
      "post_revision_gap",
      `First applied post revision must be 1, got ${input.revision}`,
      409,
    );
  }

  const revRow = await ctx.client.query(
    `SELECT 1 FROM post_revisions
      WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND revision = $4
        AND block_number = $5 AND block_hash = $6 AND tx_hash = $7 AND log_index = $8`,
    [
      ctx.deploymentId,
      input.communityId,
      input.postId,
      input.revision.toString(),
      input.blockNumber.toString(),
      input.blockHash,
      input.txHash,
      input.logIndex,
    ],
  );
  insist(revRow.rowCount === 1, "post_revision_row_missing", "Matching post_revisions row required for post revision update", 409);

  await ctx.client.query(
    `INSERT INTO projection_applied_events (
       deployment_id, contract_address, block_hash, tx_hash, log_index,
       block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'post_revision_applied',$8,$9,$10::jsonb,$11)`,
    [
      ctx.deploymentId,
      ctx.postsAddress,
      input.blockHash,
      input.txHash,
      input.logIndex,
      input.blockNumber.toString(),
      check.txIndex,
      input.communityId,
      input.postId,
      JSON.stringify(effectJson),
      ctx.reconciliationVersion.toString(),
    ],
  );

  const selection = await recomputePostEditionSelectionInTx(
    ctx.client,
    ctx.deploymentId,
    input.communityId,
    input.postId,
    {
      targetHeadBlock: ctx.safeBlockNumber,
      postsAddress: ctx.postsAddress,
      maxReconciliationVersion: ctx.reconciliationVersion,
      nextChainLatestRev: input.revision,
    },
  );
  await reevaluateDependentVideosInTx(
    ctx.client,
    ctx.deploymentId,
    input.communityId,
    input.postId,
    {
      targetHeadBlock: ctx.safeBlockNumber,
      postsAddress: ctx.postsAddress,
      maxReconciliationVersion: ctx.reconciliationVersion,
    },
  );
  return { applied: true, displayedRev: selection.displayedRev, recoveryState: selection.recoveryState };
}

/**
 * Idempotently records an active adverse hold. Repeated observation of the exact
 * same active hold returns the existing hold_id without error.
 */
export async function recordAdverseHold(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly scopeKind: "deployment" | "proof_type" | "community" | "post";
    readonly communityId?: Hex | null;
    readonly targetId?: string | null;
    readonly proofType?: "web2" | "hns" | null;
    readonly reasonCode: string;
    readonly observedBlockNumber: bigint;
    readonly observedBlockHash: Hex;
    readonly logIdentity: string;
    /** Optional deployment fence preventing suspended watcher passes from reinstating orphan holds after rollback. */
    readonly expectedReconciliationVersion?: bigint;
    readonly expectedServedBlock?: bigint | null;
    readonly expectedServedBlockHash?: Hex | null;
  },
): Promise<{ readonly holdId: string; readonly created: boolean; readonly fenced?: boolean }> {
  const newId = randomUUID();
  return withTransaction(pool, async (client) => {
    if (
      input.expectedReconciliationVersion !== undefined ||
      input.expectedServedBlock !== undefined
    ) {
      const depRes = await client.query<{
        reconciliation_version: string;
        freeze_reason: string | null;
        served_block: string | null;
        served_block_hash: string | null;
      }>(
        `SELECT reconciliation_version::text AS reconciliation_version, freeze_reason,
                served_block::text AS served_block, served_block_hash
           FROM deployments
          WHERE deployment_id = $1
          FOR SHARE`,
        [input.deploymentId],
      );
      if (depRes.rowCount !== 1 || depRes.rows[0]!.freeze_reason !== null) {
        return { holdId: "", created: false, fenced: true };
      }
      const dep = depRes.rows[0]!;
      if (
        input.expectedReconciliationVersion !== undefined &&
        BigInt(dep.reconciliation_version) !== input.expectedReconciliationVersion
      ) {
        return { holdId: "", created: false, fenced: true };
      }
      if (input.expectedServedBlock !== undefined) {
        const liveServed = dep.served_block === null ? null : BigInt(dep.served_block);
        if (
          liveServed !== input.expectedServedBlock ||
          dep.served_block_hash !== (input.expectedServedBlockHash ?? null)
        ) {
          return { holdId: "", created: false, fenced: true };
        }
      }
    }
    const inserted = await client.query<{ hold_id: string }>(
      `INSERT INTO adverse_holds (
         hold_id, deployment_id, scope_kind, community_id, target_id, proof_type,
         reason_code, observed_block_number, observed_block_hash, log_identity
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (
         deployment_id,
         scope_kind,
         COALESCE(community_id, ''),
         COALESCE(target_id, ''),
         COALESCE(proof_type, ''),
         observed_block_hash,
         log_identity
       ) WHERE cleared_at IS NULL DO NOTHING
       RETURNING hold_id`,
      [
        newId,
        input.deploymentId,
        input.scopeKind,
        input.communityId ?? null,
        input.targetId ?? null,
        input.proofType ?? null,
        input.reasonCode,
        input.observedBlockNumber.toString(),
        input.observedBlockHash,
        input.logIdentity,
      ],
    );
    if (inserted.rowCount === 1) {
      return { holdId: inserted.rows[0]!.hold_id, created: true };
    }
    const existing = await client.query<{ hold_id: string }>(
      `SELECT hold_id FROM adverse_holds
        WHERE deployment_id = $1
          AND scope_kind = $2
          AND COALESCE(community_id, '') = COALESCE($3, '')
          AND COALESCE(target_id, '') = COALESCE($4, '')
          AND COALESCE(proof_type, '') = COALESCE($5, '')
          AND observed_block_hash = $6
          AND log_identity = $7
          AND cleared_at IS NULL`,
      [
        input.deploymentId,
        input.scopeKind,
        input.communityId ?? null,
        input.targetId ?? null,
        input.proofType ?? null,
        input.observedBlockHash,
        input.logIdentity,
      ],
    );
    insist(existing.rowCount === 1, "adverse_hold_conflict_unresolved", "Active hold disappeared concurrently", 409);
    return { holdId: existing.rows[0]!.hold_id, created: false };
  });
}

export interface HoldResolutionInput {
  readonly holdId: string;
  readonly outcome: "applied" | "orphaned";
  /** Required when outcome === 'applied' to verify exact canonical raw_logs and projection checkpoint. */
  readonly contractAddress?: string;
  readonly txHash?: Hex;
  readonly logIndex?: number;
}

type ScanRangeIssueCode =
  | "scan_range_boundary_mismatch"
  | "scan_range_overlap_detected"
  | "scan_range_log_count_mismatch";

type ScanRangeInspectionResult =
  | { readonly ok: true; readonly covered: bigint | null }
  | { readonly ok: false; readonly code: ScanRangeIssueCode; readonly message: string };

/**
 * Single set-based SQL check verifying every canonical scan_ranges row for a contract:
 * - Joins both start and end boundaries to canonical block_headers;
 * - Rejects any overlapping ranges via a running prior-max window;
 * - Rejects negative log_count or any mismatch against actual canonical raw_logs in [from_block, to_block];
 * - Computes proven contiguous coverage starting at or before startBlock.
 * Runs in one bounded query per contract regardless of historical range count.
 */
async function inspectCanonicalScanRangesInTx(
  client: PgClient,
  deploymentId: string,
  contractAddr: string,
  startBlock: bigint,
): Promise<ScanRangeInspectionResult> {
  const res = await client.query<{
    issue_code: ScanRangeIssueCode | null;
    issue_from: string | null;
    issue_to: string | null;
    issue_prev_max_to: string | null;
    issue_recorded_count: number | null;
    issue_actual_count: string | null;
    covered: string | null;
  }>(
    `WITH ordered AS (
       SELECT
         sr.from_block,
         sr.to_block,
         sr.from_block_hash,
         sr.to_block_hash,
         sr.log_count,
         bh_from.block_hash AS canon_from_hash,
         bh_to.block_hash AS canon_to_hash,
         MAX(sr.to_block) OVER (
           ORDER BY sr.from_block ASC, sr.to_block ASC
           ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
         ) AS prev_max_to,
         (
           SELECT COUNT(*)::bigint
             FROM raw_logs rl
            WHERE rl.deployment_id = sr.deployment_id
              AND rl.contract_address = sr.contract_address
              AND rl.canonical = TRUE
              AND rl.block_number >= sr.from_block
              AND rl.block_number <= sr.to_block
         ) AS actual_log_count
       FROM scan_ranges sr
       LEFT JOIN block_headers bh_from
         ON bh_from.deployment_id = sr.deployment_id
        AND bh_from.block_number = sr.from_block
        AND bh_from.canonical = TRUE
       LEFT JOIN block_headers bh_to
         ON bh_to.deployment_id = sr.deployment_id
        AND bh_to.block_number = sr.to_block
        AND bh_to.canonical = TRUE
       WHERE sr.deployment_id = $1
         AND sr.contract_address = $2
         AND sr.canonical = TRUE
     ),
     first_issue AS (
       SELECT
         CASE
           WHEN canon_from_hash IS NULL OR canon_from_hash <> from_block_hash THEN 'scan_range_boundary_mismatch'
           WHEN canon_to_hash IS NULL OR canon_to_hash <> to_block_hash THEN 'scan_range_boundary_mismatch'
           WHEN prev_max_to IS NOT NULL AND from_block <= prev_max_to THEN 'scan_range_overlap_detected'
           WHEN log_count < 0 OR actual_log_count <> log_count THEN 'scan_range_log_count_mismatch'
           ELSE NULL
         END AS issue_code,
         from_block::text AS issue_from,
         to_block::text AS issue_to,
         prev_max_to::text AS issue_prev_max_to,
         log_count AS issue_recorded_count,
         actual_log_count::text AS issue_actual_count
       FROM ordered
       WHERE (canon_from_hash IS NULL OR canon_from_hash <> from_block_hash)
          OR (canon_to_hash IS NULL OR canon_to_hash <> to_block_hash)
          OR (prev_max_to IS NOT NULL AND from_block <= prev_max_to)
          OR (log_count < 0 OR actual_log_count <> log_count)
       ORDER BY from_block ASC, to_block ASC
       LIMIT 1
     ),
     starting AS (
       SELECT
         from_block,
         to_block,
         LAG(to_block) OVER (ORDER BY from_block ASC, to_block ASC) AS rel_prev_to
       FROM ordered
       WHERE to_block >= $3::numeric
     ),
     contig AS (
       SELECT
         from_block,
         to_block,
         SUM(
           CASE
             WHEN rel_prev_to IS NULL THEN
               CASE WHEN from_block <= $3::numeric THEN 0 ELSE 1 END
             WHEN from_block = rel_prev_to + 1 THEN 0
             ELSE 1
           END
         ) OVER (
           ORDER BY from_block ASC, to_block ASC
           ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
         ) AS gap_count
       FROM starting
     ),
     coverage AS (
       SELECT MAX(to_block)::text AS covered
       FROM contig
       WHERE gap_count = 0
     )
     SELECT
       (SELECT issue_code FROM first_issue) AS issue_code,
       (SELECT issue_from FROM first_issue) AS issue_from,
       (SELECT issue_to FROM first_issue) AS issue_to,
       (SELECT issue_prev_max_to FROM first_issue) AS issue_prev_max_to,
       (SELECT issue_recorded_count FROM first_issue) AS issue_recorded_count,
       (SELECT issue_actual_count FROM first_issue) AS issue_actual_count,
       (SELECT covered FROM coverage) AS covered`,
    [deploymentId, contractAddr, startBlock.toString()],
  );
  const row = res.rows[0]!;
  if (row.issue_code !== null) {
    if (row.issue_code === "scan_range_boundary_mismatch") {
      return {
        ok: false,
        code: "scan_range_boundary_mismatch",
        message: `Canonical range boundary mismatch for ${contractAddr} on [${row.issue_from}, ${row.issue_to}]`,
      };
    }
    if (row.issue_code === "scan_range_overlap_detected") {
      return {
        ok: false,
        code: "scan_range_overlap_detected",
        message: `Overlapping canonical scan ranges detected at block ${row.issue_from} <= ${row.issue_prev_max_to} for ${contractAddr}`,
      };
    }
    return {
      ok: false,
      code: "scan_range_log_count_mismatch",
      message: `Canonical scan range [${row.issue_from}, ${row.issue_to}] for ${contractAddr} recorded log_count=${row.issue_recorded_count} but canonical raw_logs has ${row.issue_actual_count}`,
    };
  }
  return { ok: true, covered: row.covered === null ? null : BigInt(row.covered) };
}

/**
 * Single set-based SQL check verifying one contiguous, parent-linked canonical block_headers
 * chain across [startBlock, endBlock], optionally anchored to exact start and end hashes.
 */
async function verifyCanonicalHeaderChainInTx(
  client: PgClient,
  deploymentId: string,
  startBlock: bigint,
  startExpectedHash: string | null,
  endBlock: bigint,
  endExpectedHash: string | null,
): Promise<boolean> {
  if (endBlock < startBlock) return false;
  const expectedCount = endBlock - startBlock + 1n;
  const res = await client.query<{
    row_count: string;
    min_block: string | null;
    max_block: string | null;
    first_hash: string | null;
    last_hash: string | null;
    broken_links: string;
  }>(
    `WITH ordered AS (
       SELECT
         bh.block_number,
         bh.block_hash,
         bh.parent_hash,
         LAG(bh.block_number) OVER (ORDER BY bh.block_number ASC) AS prev_number,
         LAG(bh.block_hash) OVER (ORDER BY bh.block_number ASC) AS prev_hash
       FROM block_headers bh
       WHERE bh.deployment_id = $1
         AND bh.canonical = TRUE
         AND bh.block_number >= $2::numeric
         AND bh.block_number <= $3::numeric
     )
     SELECT
       COUNT(*)::text AS row_count,
       MIN(block_number)::text AS min_block,
       MAX(block_number)::text AS max_block,
       (SELECT block_hash FROM ordered ORDER BY block_number ASC LIMIT 1) AS first_hash,
       (SELECT block_hash FROM ordered ORDER BY block_number DESC LIMIT 1) AS last_hash,
       COUNT(*) FILTER (
         WHERE prev_number IS NOT NULL
           AND (block_number <> prev_number + 1 OR parent_hash <> prev_hash)
       )::text AS broken_links
     FROM ordered`,
    [deploymentId, startBlock.toString(), endBlock.toString()],
  );
  const row = res.rows[0]!;
  if (BigInt(row.row_count) !== expectedCount) return false;
  if (row.min_block !== startBlock.toString() || row.max_block !== endBlock.toString()) return false;
  if (BigInt(row.broken_links) !== 0n) return false;
  if (startExpectedHash !== null && row.first_hash !== startExpectedHash) return false;
  if (endExpectedHash !== null && row.last_hash !== endExpectedHash) return false;
  return true;
}

/**
 * Atomically reduces and publishes a new safe reconciled/served block (deriving its
 * timestamp from canonical block_headers), checking expectedReconciliationVersion,
 * validating every persisted database anchor (served, reconciled, scanned) BEFORE
 * comparing candidate heights/hashes, proving one contiguous parent-linked canonical
 * block_headers chain all the way through scanned_block_hash (including initial
 * publication and same-height retries) plus contiguous boundary- and log-count-verified
 * scan_ranges for each started contract through scanned_block, recording any proven
 * coverage-break freeze under the already-held deployments FOR UPDATE lock, keeping
 * reduction limited to safeBlockNumber while verifying complete Directory configuration
 * reduction independently of the callback, and resolving each named hold.
 */
export async function publishSafeStateAndResolveHolds(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly scannerLease?: ScannerLease;
    readonly expectedReconciliationVersion: bigint;
    readonly safeBlockNumber: bigint;
    readonly safeBlockHash: Hex;
    readonly applyReduction?: (ctx: SafeReductionContext) => Promise<void>;
    readonly resolutions: readonly HoldResolutionInput[];
    /** Recovery-only flag allowing fenced publication while frozen and atomic unfreeze on commit. */
    readonly allowWhileFrozen?: boolean;
    readonly clearFreezeOnPublish?: boolean;
  },
): Promise<{ readonly resolvedCount: number }> {
  const outcome = await withScannerWrite(
    pool,
    input.deploymentId,
    input.scannerLease,
    async (
      client,
    ): Promise<
      | { readonly ok: true; readonly resolvedCount: number }
      | { readonly ok: false; readonly error: AggregateError }
    > => {
      const depRes = await client.query<{
        chain_id: string;
        directory_address: string;
        posts_address: string;
        directory_start_block: string;
        posts_start_block: string;
        reconciliation_version: string;
        scanned_block: string | null;
        scanned_block_hash: string | null;
        reconciled_block: string | null;
        reconciled_block_hash: string | null;
        served_block: string | null;
        served_block_hash: string | null;
        freeze_reason: string | null;
      }>(
        `SELECT chain_id, directory_address, posts_address, directory_start_block, posts_start_block,
                reconciliation_version, scanned_block, scanned_block_hash,
                reconciled_block, reconciled_block_hash, served_block, served_block_hash,
                freeze_reason
           FROM deployments
          WHERE deployment_id = $1
          FOR UPDATE`,
        [input.deploymentId],
      );
      insist(depRes.rowCount === 1, "deployment_not_found", "Unknown deployment", 404);
      const dep = depRes.rows[0]!;
      if (input.allowWhileFrozen !== true) {
        insist(dep.freeze_reason === null, "deployment_frozen", `Deployment frozen: ${dep.freeze_reason}`, 503);
      }
      insist(
        BigInt(dep.reconciliation_version) === input.expectedReconciliationVersion,
        "reconciliation_version_mismatch",
        "Expected reconciliation_version does not match live deployment",
        409,
      );

      // Helper committing a durable freeze + watcher reset + worker fence bump UNDER the
      // already-held deployments FOR UPDATE lock before any reducer mutation has occurred.
      const freezeUnderLock = async (
        reason: string,
        message: string,
      ): Promise<{ readonly ok: false; readonly error: AggregateError }> => {
        await client.query(
          `UPDATE deployments
              SET freeze_reason = $2,
                  reconciliation_version = reconciliation_version + 1
            WHERE deployment_id = $1`,
          [input.deploymentId, reason],
        );
        await client.query(
          `UPDATE tip_watcher_state
              SET observed_tip_block = NULL,
                  observed_tip_hash = NULL,
                  covered_from_block = NULL,
                  last_ok_at = NULL,
                  last_error = $2
            WHERE deployment_id = $1`,
          [input.deploymentId, reason],
        );
        return { ok: false, error: new PublicationFrozenError(reason, message, 409) };
      };

      // 1. Validate EVERY persisted database anchor (served, reconciled, scanned) against
      //    canonical block_headers BEFORE comparing candidate heights/hashes, so a replaced or
      //    missing stored anchor always freezes under lock regardless of candidate input.
      const persistedAnchors: { readonly label: string; readonly height: string; readonly hash: string | null }[] = [];
      if (dep.served_block !== null) {
        persistedAnchors.push({ label: "served_block", height: dep.served_block, hash: dep.served_block_hash });
      }
      if (
        dep.reconciled_block !== null &&
        !persistedAnchors.some((a) => a.height === dep.reconciled_block && a.hash === dep.reconciled_block_hash)
      ) {
        persistedAnchors.push({
          label: "reconciled_block",
          height: dep.reconciled_block,
          hash: dep.reconciled_block_hash,
        });
      }
      if (
        dep.scanned_block !== null &&
        !persistedAnchors.some((a) => a.height === dep.scanned_block && a.hash === dep.scanned_block_hash)
      ) {
        persistedAnchors.push({
          label: "scanned_block",
          height: dep.scanned_block,
          hash: dep.scanned_block_hash,
        });
      }
      for (const anchor of persistedAnchors) {
        const anchorCheck = await client.query(
          `SELECT 1 FROM block_headers
            WHERE deployment_id = $1 AND block_number = $2 AND block_hash = $3 AND canonical = TRUE`,
          [input.deploymentId, anchor.height, anchor.hash],
        );
        if (anchorCheck.rowCount !== 1) {
          return await freezeUnderLock(
            "canonical_header_coverage_break",
            `Persisted ${anchor.label} ${anchor.height} (${anchor.hash ?? "null"}) lacks a matching canonical block header`,
          );
        }
      }

      // 2. Validate candidate height bounds against the now-verified anchors.
      //    Defer equal-height hash comparisons until after the parent-linked chain check
      //    so a divergent same-height caller request cannot skip detecting a broken suffix.
      const dirStart = BigInt(dep.directory_start_block);
      const postsStart = BigInt(dep.posts_start_block);
      const admittedStart = dirStart < postsStart ? dirStart : postsStart;
      insist(
        input.safeBlockNumber >= admittedStart,
        "safe_below_admitted_start",
        `Safe block ${input.safeBlockNumber} precedes admitted start ${admittedStart}`,
        409,
      );
      insist(
        dep.scanned_block !== null && BigInt(dep.scanned_block) >= input.safeBlockNumber,
        "safe_ahead_of_scanned",
        "Safe block exceeds scanned block",
        409,
      );
      if (dep.reconciled_block !== null) {
        const curRec = BigInt(dep.reconciled_block);
        insist(
          input.safeBlockNumber >= curRec,
          "backward_publication_rejected",
          "Cannot publish a lower height outside rollback",
          409,
        );
      }
      if (dep.served_block !== null) {
        const curServed = BigInt(dep.served_block);
        insist(
          input.safeBlockNumber >= curServed,
          "backward_publication_rejected",
          "Cannot publish below served_block outside rollback",
          409,
        );
      }

      // 3. Verify one contiguous parent-linked canonical block_headers chain all the way through
      //    the persisted scanned_block_hash BEFORE comparing the candidate safeBlockHash or running
      //    any reducer callback:
      //    - When served_block is set: verify [served_block, scanned_block] from served_block_hash
      //      to scanned_block_hash (covers advancing publication, matching same-height retries, and
      //      divergent same-height caller requests).
      //    - When served_block is NULL: verify [admittedStart, scanned_block] through
      //      scanned_block_hash (ignoring unrelated headers predating both contracts).
      const scannedHeight = BigInt(dep.scanned_block!);
      const scannedHash = dep.scanned_block_hash!;
      const chainStart =
        dep.served_block !== null
          ? BigInt(dep.served_block)
          : dep.reconciled_block !== null && BigInt(dep.reconciled_block) < admittedStart
            ? BigInt(dep.reconciled_block)
            : admittedStart;
      const chainStartHash =
        dep.served_block !== null
          ? dep.served_block_hash
          : dep.reconciled_block !== null && chainStart === BigInt(dep.reconciled_block)
            ? dep.reconciled_block_hash
            : null;
      const chainIntact = await verifyCanonicalHeaderChainInTx(
        client,
        input.deploymentId,
        chainStart,
        chainStartHash,
        scannedHeight,
        scannedHash,
      );
      if (!chainIntact) {
        return await freezeUnderLock(
          "canonical_header_coverage_break",
          `Canonical block_headers gap or parent mismatch across [${chainStart}, ${scannedHeight}] through scanned_block_hash`,
        );
      }

      // 4. Now that the canonical chain through scanned_block_hash is proven intact,
      //    enforce equal-height anchor hash equality and verify candidate safeBlockHash
      //    (rejecting stale or divergent caller hashes normally without freezing).
      if (
        dep.reconciled_block !== null &&
        input.safeBlockNumber === BigInt(dep.reconciled_block) &&
        dep.reconciled_block_hash !== input.safeBlockHash
      ) {
        throw new AggregateError(
          "backward_publication_rejected",
          "Cannot publish a divergent hash at reconciled_block outside rollback",
          409,
        );
      }
      if (
        dep.served_block !== null &&
        input.safeBlockNumber === BigInt(dep.served_block) &&
        dep.served_block_hash !== input.safeBlockHash
      ) {
        throw new AggregateError(
          "backward_publication_rejected",
          "Cannot publish a divergent hash at served_block outside rollback",
          409,
        );
      }
      const canonAtSafeRes = await client.query<{ block_hash: string; block_timestamp: string }>(
        `SELECT block_hash, block_timestamp FROM block_headers
          WHERE deployment_id = $1 AND block_number = $2 AND canonical = TRUE`,
        [input.deploymentId, input.safeBlockNumber.toString()],
      );
      if (canonAtSafeRes.rowCount !== 1) {
        return await freezeUnderLock(
          "canonical_header_coverage_break",
          `No canonical block header exists at scanned target height ${input.safeBlockNumber}`,
        );
      }
      if (canonAtSafeRes.rows[0]!.block_hash !== input.safeBlockHash) {
        throw new AggregateError("safe_header_not_canonical", "Safe block header must be canonical", 409);
      }
      const safeBlockTs = Number(canonAtSafeRes.rows[0]!.block_timestamp);

      // 5. Verify contiguous, non-overlapping, boundary- and log-count-verified canonical scan_ranges
      //    for EACH started contract all the way through the persisted scanned_block height (not just
      //    safeBlockNumber), freezing under lock on any gap, overlap, boundary break, or log-count
      //    discrepancy before invoking the reducer callback.
      for (const [contractLabel, contractAddr, contractStart] of [
        ["directory", dep.directory_address, dirStart],
        ["posts", dep.posts_address, postsStart],
      ] as const) {
        const scanCheck = await inspectCanonicalScanRangesInTx(
          client,
          input.deploymentId,
          contractAddr,
          contractStart,
        );
        if (!scanCheck.ok) {
          return await freezeUnderLock(scanCheck.code, scanCheck.message);
        }
        if (
          scannedHeight >= contractStart &&
          (scanCheck.covered === null || scanCheck.covered < scannedHeight)
        ) {
          return await freezeUnderLock(
            "scan_range_coverage_gap",
            `Missing contiguous canonical ${contractLabel} scan_ranges coverage from ${contractStart} through claimed scanned_block ${scannedHeight} (covered=${scanCheck.covered ?? "none"})`,
          );
        }
      }

      // 6. Verify every canonical raw_log and config_revisions row through scanned_block
      //    has a consistent canonical block header (LEFT JOIN so missing/mismatched headers
      //    can never hide an unreduced configuration or misattribute a counted range log).
      const brokenLogHeader = await client.query<{
        block_number_text: string;
        block_hash: string;
        tx_hash: string;
        log_index: number;
      }>(
        `SELECT rl.block_number::text AS block_number_text, rl.block_hash, rl.tx_hash, rl.log_index
           FROM raw_logs rl
           LEFT JOIN block_headers bh
             ON bh.deployment_id = rl.deployment_id
            AND bh.block_number = rl.block_number
            AND bh.canonical = TRUE
          WHERE rl.deployment_id = $1
            AND rl.contract_address IN ($2, $3)
            AND rl.canonical = TRUE
            AND rl.block_number <= $4
            AND (
              bh.block_hash IS NULL
              OR bh.block_hash <> rl.block_hash
              OR bh.parent_hash <> rl.parent_hash
            )
          ORDER BY rl.block_number ASC, rl.tx_index ASC, rl.log_index ASC
          LIMIT 1`,
        [input.deploymentId, dep.directory_address, dep.posts_address, scannedHeight.toString()],
      );
      if (brokenLogHeader.rowCount !== 0) {
        const b = brokenLogHeader.rows[0]!;
        return await freezeUnderLock(
          "canonical_header_coverage_break",
          `Canonical log ${b.tx_hash}:${b.log_index} at block ${b.block_number_text} (${b.block_hash}) lacks a consistent canonical block header`,
        );
      }

      const brokenCfgHeader = await client.query<{
        community_id: string;
        config_revision: string;
        block_number_text: string;
      }>(
        `SELECT cr.community_id, cr.config_revision::text AS config_revision, cr.block_number::text AS block_number_text
           FROM config_revisions cr
           LEFT JOIN block_headers bh
             ON bh.deployment_id = cr.deployment_id
            AND bh.block_number = cr.block_number
            AND bh.canonical = TRUE
          WHERE cr.deployment_id = $1
            AND cr.block_number <= $2
            AND (bh.block_hash IS NULL OR bh.block_hash <> cr.block_hash)
          LIMIT 1`,
        [input.deploymentId, scannedHeight.toString()],
      );
      if (brokenCfgHeader.rowCount !== 0) {
        const b = brokenCfgHeader.rows[0]!;
        return await freezeUnderLock(
          "canonical_header_coverage_break",
          `Config revision ${b.config_revision} at block ${b.block_number_text} lacks a consistent canonical block header`,
        );
      }

      if (input.applyReduction) {
        await input.applyReduction({
          [SAFE_REDUCTION_BRAND]: true,
          client,
          deploymentId: input.deploymentId,
          chainId: Number(dep.chain_id),
          directoryAddress: dep.directory_address,
          postsAddress: dep.posts_address,
          reconciliationVersion: input.expectedReconciliationVersion,
          safeBlockNumber: input.safeBlockNumber,
        });
      }

      // Independently verify from raw_logs (already header-verified above) that EVERY canonical
      // Directory ConfigurationPublished and OriginConfigured log at <= safeBlockNumber has
      // its matching applied checkpoint BEFORE advancing served_block (SPEC.md:799-802,808-809,814-815).
      const unreducedLog = await client.query<{
        block_number: string;
        tx_hash: string;
        log_index: number;
        topic0: string;
      }>(
        `SELECT rl.block_number::text AS block_number, rl.tx_hash, rl.log_index, rl.topic0
           FROM raw_logs rl
          WHERE rl.deployment_id = $1
            AND rl.contract_address = $2
            AND rl.canonical = TRUE
            AND rl.block_number <= $3
            AND LOWER(rl.topic0) IN ($4, $5)
            AND NOT EXISTS (
              SELECT 1
                FROM projection_applied_events pae
               WHERE pae.deployment_id = rl.deployment_id
                 AND pae.contract_address = rl.contract_address
                 AND pae.block_hash = rl.block_hash
                 AND pae.tx_hash = rl.tx_hash
                 AND pae.log_index = rl.log_index
                 AND pae.block_number = rl.block_number
                 AND pae.event_kind = CASE
                   WHEN LOWER(rl.topic0) = $4 THEN 'community_config_updated'
                   ELSE 'origin_configured'
                 END
                 AND pae.reconciliation_version <= $6
            )
          ORDER BY rl.block_number ASC, rl.tx_index ASC, rl.log_index ASC
          LIMIT 1`,
        [
          input.deploymentId,
          dep.directory_address,
          input.safeBlockNumber.toString(),
          DIRECTORY_TOPIC_CONFIGURATION_PUBLISHED,
          DIRECTORY_TOPIC_ORIGIN_CONFIGURED,
          input.expectedReconciliationVersion.toString(),
        ],
      );
      insist(
        unreducedLog.rowCount === 0,
        "unreduced_config_log_at_safe_block",
        `Canonical Directory configuration log ${unreducedLog.rows[0]?.tx_hash ?? ""}:${unreducedLog.rows[0]?.log_index ?? ""} at block ${unreducedLog.rows[0]?.block_number ?? ""} must be reduced before publishing safe block ${input.safeBlockNumber}`,
        409,
      );

      // Also refuse to advance served_block past any canonical config_revisions row not yet reduced into communities.
      const unreducedCfg = await client.query<{
        community_id: string;
        config_revision: string;
        block_number: string;
      }>(
        `SELECT cr.community_id, cr.config_revision::text AS config_revision, cr.block_number::text AS block_number
           FROM config_revisions cr
           JOIN communities c
             ON c.deployment_id = cr.deployment_id
            AND c.community_id = cr.community_id
          WHERE cr.deployment_id = $1
            AND cr.block_number <= $2
            AND cr.config_revision > c.config_revision
          LIMIT 1`,
        [input.deploymentId, input.safeBlockNumber.toString()],
      );
      insist(
        unreducedCfg.rowCount === 0,
        "unreduced_config_revision_at_safe_block",
        `Canonical config revision ${unreducedCfg.rows[0]?.config_revision ?? ""} at block ${unreducedCfg.rows[0]?.block_number ?? ""} must be reduced before publishing safe block ${input.safeBlockNumber}`,
        409,
      );

    await client.query(
      `UPDATE deployments
          SET reconciled_block = $2,
              reconciled_block_hash = $3,
              reconciled_block_ts = $4,
              reconciled_at = now(),
              served_block = $2,
              served_block_hash = $3,
              served_block_ts = $4,
              projection_version = projection_version + 1,
              freeze_reason = CASE WHEN $5 THEN NULL ELSE freeze_reason END
        WHERE deployment_id = $1`,
      [
        input.deploymentId,
        input.safeBlockNumber.toString(),
        input.safeBlockHash,
        safeBlockTs,
        input.clearFreezeOnPublish === true,
      ],
    );

    let resolvedCount = 0;
    for (const r of input.resolutions) {
      const holdRes = await client.query<{
        scope_kind: "deployment" | "proof_type" | "community" | "post";
        community_id: Hex | null;
        target_id: string | null;
        proof_type: "web2" | "hns" | null;
        reason_code: string;
        observed_block_number: string;
        observed_block_hash: string;
        log_identity: string;
      }>(
        `SELECT scope_kind, community_id, target_id, proof_type, reason_code,
                observed_block_number, observed_block_hash, log_identity
           FROM adverse_holds
          WHERE hold_id = $1 AND deployment_id = $2 AND cleared_at IS NULL
          FOR UPDATE`,
        [r.holdId, input.deploymentId],
      );
      insist(holdRes.rowCount === 1, "adverse_hold_not_found", `Active hold ${r.holdId} not found`, 404);
      const hold = holdRes.rows[0]!;
      const holdHeight = BigInt(hold.observed_block_number);
      insist(
        holdHeight <= input.safeBlockNumber,
        "hold_ahead_of_safe_block",
        `Hold at block ${holdHeight} cannot be cleared by safe block ${input.safeBlockNumber}`,
        409,
      );

      if (r.outcome === "applied") {
        insist(
          r.contractAddress !== undefined && r.txHash !== undefined && r.logIndex !== undefined,
          "applied_hold_requires_log_proof",
          "Applied hold clearance requires contractAddress, txHash, and logIndex",
          400,
        );
        insist(
          r.contractAddress === dep.directory_address || r.contractAddress === dep.posts_address,
          "hold_contract_mismatch",
          "Applied hold contract must match a pinned deployment contract",
          409,
        );
        insist(
          hold.log_identity === `${r.txHash}:${r.logIndex}`,
          "hold_log_identity_mismatch",
          "Applied hold clearance log must match hold log_identity",
          409,
        );
        const canonicalHeader = await client.query(
          `SELECT 1 FROM block_headers
            WHERE deployment_id = $1 AND block_number = $2 AND block_hash = $3 AND canonical = TRUE`,
          [input.deploymentId, hold.observed_block_number, hold.observed_block_hash],
        );
        insist(canonicalHeader.rowCount === 1, "hold_block_not_canonical", "Applied hold block is not canonical", 409);

        const canonicalLog = await client.query(
          `SELECT 1 FROM raw_logs
            WHERE deployment_id = $1 AND contract_address = $2 AND block_hash = $3
              AND block_number = $4 AND tx_hash = $5 AND log_index = $6 AND canonical = TRUE`,
          [input.deploymentId, r.contractAddress, hold.observed_block_hash, hold.observed_block_number, r.txHash, r.logIndex],
        );
        insist(canonicalLog.rowCount === 1, "hold_log_not_canonical", "Applied hold log is not canonical", 409);

        const appliedCheckpoint = await client.query<{
          block_number: string;
          tx_index: number;
          log_index: number;
          event_kind: AppliedEventKind;
          community_id: Hex | null;
          target_id: string | null;
          effect_json: Record<string, unknown>;
        }>(
          `SELECT block_number, tx_index, log_index, event_kind, community_id, target_id, effect_json
             FROM projection_applied_events
            WHERE deployment_id = $1 AND contract_address = $2 AND block_hash = $3
              AND block_number = $4 AND tx_hash = $5 AND log_index = $6
              AND reconciliation_version <= $7`,
          [
            input.deploymentId,
            r.contractAddress,
            hold.observed_block_hash,
            hold.observed_block_number,
            r.txHash,
            r.logIndex,
            input.expectedReconciliationVersion.toString(),
          ],
        );
        insist(
          appliedCheckpoint.rowCount === 1,
          "hold_event_not_reduced",
          "Applied hold cannot clear before its canonical log is recorded as reduced into projection",
          409,
        );
        const cp = appliedCheckpoint.rows[0]!;

        if (hold.scope_kind === "community" && hold.reason_code === "delist_tip" && hold.community_id !== null) {
          insist(r.contractAddress === dep.directory_address, "hold_contract_mismatch", "Delisting hold requires Directory log", 409);
          insist(
            cp.event_kind === "community_delisted" && cp.community_id === hold.community_id,
            "hold_projection_not_applied",
            "Delisting hold requires a scoped community_delisted checkpoint",
            409,
          );
          const commRow = await client.query<{ listed_at_block: boolean }>(
            `SELECT listed_at_block FROM communities WHERE deployment_id = $1 AND community_id = $2`,
            [input.deploymentId, hold.community_id],
          );
          insist(commRow.rowCount === 1, "hold_projection_missing", "Community projection row missing for delisting hold", 409);
          if (commRow.rows[0]!.listed_at_block === true) {
            const laterRelist = await client.query(
              `SELECT 1
                 FROM projection_applied_events pae
                 JOIN raw_logs rl
                   ON rl.deployment_id = pae.deployment_id
                  AND rl.contract_address = pae.contract_address
                  AND rl.block_hash = pae.block_hash
                  AND rl.tx_hash = pae.tx_hash
                  AND rl.log_index = pae.log_index
                  AND rl.canonical = TRUE
                 JOIN block_headers bh
                   ON bh.deployment_id = pae.deployment_id
                  AND bh.block_hash = pae.block_hash
                  AND bh.block_number = pae.block_number
                  AND bh.canonical = TRUE
                WHERE pae.deployment_id = $1
                  AND pae.community_id = $2
                  AND pae.event_kind = 'community_relisted'
                  AND pae.block_number <= $3
                  AND pae.reconciliation_version <= $4
                  AND (pae.block_number, pae.tx_index, pae.log_index) > ($5, $6, $7)
                LIMIT 1`,
              [
                input.deploymentId,
                hold.community_id,
                input.safeBlockNumber.toString(),
                input.expectedReconciliationVersion.toString(),
                cp.block_number,
                cp.tx_index,
                cp.log_index,
              ],
            );
            insist(
              laterRelist.rowCount === 1,
              "hold_projection_not_applied",
              "Delisting hold cannot clear while community remains listed without a later canonical relisting",
              409,
            );
          }
        } else if (
          hold.scope_kind === "community" &&
          hold.reason_code === "origin_configured_tip" &&
          hold.community_id !== null
        ) {
          insist(r.contractAddress === dep.directory_address, "hold_contract_mismatch", "OriginConfigured hold requires Directory log", 409);
          insist(
            cp.event_kind === "origin_configured" && cp.community_id === hold.community_id,
            "hold_projection_not_applied",
            "OriginConfigured hold requires a matching origin_configured checkpoint",
            409,
          );
          const cpCfgRevRaw = cp.effect_json.configRevision;
          const cpOriginRevRaw = cp.effect_json.originRevision;
          const cpConfigLogIndex = cp.effect_json.configLogIndex;
          insist(
            typeof cpCfgRevRaw === "string" &&
              /^\d+$/.test(cpCfgRevRaw) &&
              typeof cpOriginRevRaw === "string" &&
              /^\d+$/.test(cpOriginRevRaw) &&
              typeof cpConfigLogIndex === "number" &&
              Number.isSafeInteger(cpConfigLogIndex) &&
              cpConfigLogIndex !== r.logIndex,
            "hold_projection_not_applied",
            "OriginConfigured checkpoint missing paired config metadata",
            409,
          );
          // Verify exact paired ConfigurationPublished checkpoint in the SAME receipt (block_hash, tx_hash).
          const pairedCfgCp = await client.query<{ effect_json: Record<string, unknown> }>(
            `SELECT effect_json FROM projection_applied_events
              WHERE deployment_id = $1 AND contract_address = $2 AND block_hash = $3
                AND block_number = $4 AND tx_hash = $5 AND log_index = $6
                AND event_kind = 'community_config_updated' AND community_id = $7
                AND reconciliation_version <= $8`,
            [
              input.deploymentId,
              dep.directory_address,
              hold.observed_block_hash,
              hold.observed_block_number,
              r.txHash,
              cpConfigLogIndex,
              hold.community_id,
              input.expectedReconciliationVersion.toString(),
            ],
          );
          insist(
            pairedCfgCp.rowCount === 1 &&
              pairedCfgCp.rows[0]!.effect_json.configRevision === cpCfgRevRaw &&
              pairedCfgCp.rows[0]!.effect_json.originLogIndex === r.logIndex,
            "hold_projection_not_applied",
            "OriginConfigured hold requires paired ConfigurationPublished checkpoint in same receipt",
            409,
          );
          const cfgRowExists = await client.query(
            `SELECT 1 FROM config_revisions
              WHERE deployment_id = $1 AND community_id = $2 AND config_revision = $3
                AND block_number = $4 AND block_hash = $5 AND tx_hash = $6 AND log_index = $7`,
            [
              input.deploymentId,
              hold.community_id,
              cpCfgRevRaw,
              hold.observed_block_number,
              hold.observed_block_hash,
              r.txHash,
              cpConfigLogIndex,
            ],
          );
          insist(cfgRowExists.rowCount === 1, "hold_projection_not_applied", "Matching config_revisions row missing for OriginConfigured hold", 409);
          const commRow = await client.query<{ config_revision: string; origin_revision: string }>(
            `SELECT config_revision, origin_revision FROM communities
              WHERE deployment_id = $1 AND community_id = $2`,
            [input.deploymentId, hold.community_id],
          );
          insist(
            commRow.rowCount === 1 &&
              BigInt(commRow.rows[0]!.config_revision) >= BigInt(cpCfgRevRaw) &&
              BigInt(commRow.rows[0]!.origin_revision) >= BigInt(cpOriginRevRaw),
            "hold_projection_not_applied",
            "Community projection has not reached paired OriginConfigured revision",
            409,
          );
        } else if (
          hold.scope_kind === "proof_type" &&
          hold.community_id === null &&
          hold.proof_type !== null &&
          (hold.reason_code === "web2_invalidated" || hold.reason_code === "hns_invalidated")
        ) {
          insist(r.contractAddress === dep.directory_address, "hold_contract_mismatch", "Proof invalidation hold requires Directory log", 409);
          const expectedProofType = hold.reason_code === "web2_invalidated" ? "web2" : "hns";
          insist(hold.proof_type === expectedProofType, "hold_scope_mismatch", "Hold proof_type does not match reason_code", 409);
          insist(
            cp.event_kind === "proof_invalidated" && cp.community_id === null && cp.target_id === hold.proof_type,
            "hold_projection_not_applied",
            "Global proof invalidation hold requires a matching proof_invalidated checkpoint",
            409,
          );
          const cpGenRaw = cp.effect_json.generation;
          const cpVerifierRaw = cp.effect_json.verifier;
          insist(
            cp.effect_json.proofType === hold.proof_type &&
              typeof cpVerifierRaw === "string" &&
              HEX_ADDRESS_RE.test(cpVerifierRaw) &&
              typeof cpGenRaw === "string" &&
              /^\d+$/.test(cpGenRaw) &&
              BigInt(cpGenRaw) >= 1n,
            "hold_projection_not_applied",
            "Checkpoint missing matching proofType, verifier, or positive proof generation",
            409,
          );
          const cpGen = BigInt(cpGenRaw);
          const authRow = await client.query<{ verifier: string; generation: string; block_number: string }>(
            `SELECT verifier, generation, block_number FROM proof_authorities WHERE deployment_id = $1 AND proof_type = $2`,
            [input.deploymentId, hold.proof_type],
          );
          insist(
            authRow.rowCount === 1 &&
              BigInt(authRow.rows[0]!.generation) >= cpGen &&
              BigInt(authRow.rows[0]!.block_number) >= BigInt(cp.block_number),
            "hold_projection_not_applied",
            "Global proof invalidation hold cannot clear without updated proof_authorities row",
            409,
          );
          // Within the same generation, accept a different current verifier ONLY if verified,
          // ordered proof_verifier_rotated evidence strictly after the invalidation installed it.
          if (BigInt(authRow.rows[0]!.generation) === cpGen && authRow.rows[0]!.verifier !== cpVerifierRaw) {
            const laterRotation = await client.query<{ effect_json: Record<string, unknown> }>(
              `SELECT pae.effect_json
                 FROM projection_applied_events pae
                 JOIN raw_logs rl
                   ON rl.deployment_id = pae.deployment_id
                  AND rl.contract_address = pae.contract_address
                  AND rl.block_hash = pae.block_hash
                  AND rl.tx_hash = pae.tx_hash
                  AND rl.log_index = pae.log_index
                  AND rl.canonical = TRUE
                 JOIN block_headers bh
                   ON bh.deployment_id = pae.deployment_id
                  AND bh.block_hash = pae.block_hash
                  AND bh.block_number = pae.block_number
                  AND bh.canonical = TRUE
                WHERE pae.deployment_id = $1
                  AND pae.community_id IS NULL
                  AND pae.target_id IN ($2, 'both')
                  AND pae.event_kind = 'proof_verifier_rotated'
                  AND pae.block_number <= $3
                  AND pae.reconciliation_version <= $4
                  AND (pae.block_number, pae.tx_index, pae.log_index) > ($5, $6, $7)
                ORDER BY pae.block_number DESC, pae.tx_index DESC, pae.log_index DESC
                LIMIT 1`,
              [
                input.deploymentId,
                hold.proof_type,
                input.safeBlockNumber.toString(),
                input.expectedReconciliationVersion.toString(),
                cp.block_number,
                cp.tx_index,
                cp.log_index,
              ],
            );
            const rotatedVerifier =
              laterRotation.rowCount === 1
                ? (laterRotation.rows[0]!.effect_json.verifier ??
                    (hold.proof_type === "web2"
                      ? laterRotation.rows[0]!.effect_json.web2Verifier
                      : laterRotation.rows[0]!.effect_json.hnsVerifier))
                : null;
            insist(
              rotatedVerifier === authRow.rows[0]!.verifier,
              "hold_projection_not_applied",
              "Current proof verifier differs from invalidation checkpoint without ordered rotation evidence",
              409,
            );
          }
        } else if (
          hold.scope_kind === "proof_type" &&
          hold.community_id !== null &&
          hold.proof_type !== null &&
          (hold.reason_code === "web2_revoked" || hold.reason_code === "hns_revoked")
        ) {
          insist(r.contractAddress === dep.directory_address, "hold_contract_mismatch", "Proof revocation hold requires Directory log", 409);
          const expectedProofType = hold.reason_code === "web2_revoked" ? "web2" : "hns";
          insist(hold.proof_type === expectedProofType, "hold_scope_mismatch", "Hold proof_type does not match reason_code", 409);
          insist(
            cp.event_kind === "proof_revoked" &&
              cp.community_id === hold.community_id &&
              cp.target_id === hold.proof_type,
            "hold_projection_not_applied",
            "Community proof revocation hold requires a matching proof_revoked checkpoint",
            409,
          );
          const cpRevRaw = cp.effect_json.proofRevision;
          insist(
            typeof cpRevRaw === "string" && /^\d+$/.test(cpRevRaw),
            "hold_projection_not_applied",
            "Proof revocation checkpoint missing proofRevision",
            409,
          );
          const commProof = await client.query<{ verified_at_block: boolean; proof_rev: string }>(
            hold.proof_type === "web2"
              ? `SELECT web2_verified_at_block AS verified_at_block, web2_revision::text AS proof_rev
                   FROM communities WHERE deployment_id = $1 AND community_id = $2`
              : `SELECT hns_verified_at_block AS verified_at_block, hns_revision::text AS proof_rev
                   FROM communities WHERE deployment_id = $1 AND community_id = $2`,
            [input.deploymentId, hold.community_id],
          );
          insist(
            commProof.rowCount === 1 && BigInt(commProof.rows[0]!.proof_rev) >= BigInt(cpRevRaw),
            "hold_projection_not_applied",
            "Community projection has not reached revoked proof revision",
            409,
          );
          if (commProof.rows[0]!.verified_at_block === true) {
            const laterVerify = await client.query(
              `SELECT 1
                 FROM projection_applied_events pae
                 JOIN raw_logs rl
                   ON rl.deployment_id = pae.deployment_id
                  AND rl.contract_address = pae.contract_address
                  AND rl.block_hash = pae.block_hash
                  AND rl.tx_hash = pae.tx_hash
                  AND rl.log_index = pae.log_index
                  AND rl.canonical = TRUE
                 JOIN block_headers bh
                   ON bh.deployment_id = pae.deployment_id
                  AND bh.block_hash = pae.block_hash
                  AND bh.block_number = pae.block_number
                  AND bh.canonical = TRUE
                WHERE pae.deployment_id = $1
                  AND pae.community_id = $2
                  AND pae.target_id = $3
                  AND pae.event_kind = 'proof_verified'
                  AND pae.block_number <= $4
                  AND pae.reconciliation_version <= $5
                  AND (pae.block_number, pae.tx_index, pae.log_index) > ($6, $7, $8)
                LIMIT 1`,
              [
                input.deploymentId,
                hold.community_id,
                hold.proof_type,
                input.safeBlockNumber.toString(),
                input.expectedReconciliationVersion.toString(),
                cp.block_number,
                cp.tx_index,
                cp.log_index,
              ],
            );
            insist(
              laterVerify.rowCount === 1,
              "hold_projection_not_applied",
              "Proof revocation hold cannot clear while proof remains verified without later canonical reverification",
              409,
            );
          }
        } else if (
          hold.scope_kind === "post" &&
          hold.reason_code === "post_update_tip" &&
          hold.community_id !== null &&
          hold.target_id !== null
        ) {
          insist(r.contractAddress === dep.posts_address, "hold_contract_mismatch", "Post update hold requires Posts log", 409);
          insist(
            cp.event_kind === "post_revision_applied" &&
              cp.community_id === hold.community_id &&
              cp.target_id === hold.target_id,
            "hold_projection_not_applied",
            "Post update hold requires a matching post_revision_applied checkpoint",
            409,
          );
          const cpRevRaw = cp.effect_json.revision;
          insist(typeof cpRevRaw === "string" && /^\d+$/.test(cpRevRaw), "hold_projection_not_applied", "Checkpoint missing post revision", 409);
          const cpRev = BigInt(cpRevRaw);
          const revExists = await client.query(
            `SELECT 1 FROM post_revisions
              WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND revision = $4
                AND block_number = $5 AND block_hash = $6 AND tx_hash = $7 AND log_index = $8`,
            [
              input.deploymentId,
              hold.community_id,
              hold.target_id,
              cpRev.toString(),
              hold.observed_block_number,
              hold.observed_block_hash,
              r.txHash,
              r.logIndex,
            ],
          );
          insist(revExists.rowCount === 1, "hold_projection_not_applied", "Matching post_revisions row missing for applied post hold", 409);
          const postRow = await client.query<{ chain_latest_rev: string }>(
            `SELECT chain_latest_rev FROM posts WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
            [input.deploymentId, hold.community_id, hold.target_id],
          );
          insist(
            postRow.rowCount === 1 && BigInt(postRow.rows[0]!.chain_latest_rev) >= cpRev,
            "hold_projection_not_applied",
            "Post update hold cannot clear while posts.chain_latest_rev has not reached reduced revision",
            409,
          );
        } else {
          throw new AggregateError(
            "unsupported_hold_resolution",
            `No verified scoped reducer exists for applied hold (${hold.scope_kind}, ${hold.reason_code})`,
            409,
          );
        }
      } else {
        const canonAtHeight = await client.query<{ block_hash: string }>(
          `SELECT block_hash FROM block_headers
            WHERE deployment_id = $1 AND block_number = $2 AND canonical = TRUE`,
          [input.deploymentId, hold.observed_block_number],
        );
        insist(
          canonAtHeight.rowCount === 1 && canonAtHeight.rows[0]!.block_hash !== hold.observed_block_hash,
          "hold_not_proven_orphaned",
          "Orphaned hold clearance requires a different canonical hash at observed_block_number",
          409,
        );
      }

      await client.query(
        `UPDATE adverse_holds
            SET cleared_at = now(),
                cleared_by_block = $2,
                cleared_reason = $3
          WHERE hold_id = $1`,
        [r.holdId, input.safeBlockNumber.toString(), r.outcome],
      );
      resolvedCount++;
    }

    await client.query(
      `UPDATE worker_pending_jobs
          SET status = 'done', last_error = NULL, updated_at = now()
        WHERE deployment_id = $1
          AND job_kind = 'reconcile_block'
          AND status = 'pending'
          AND block_number <= $2`,
      [input.deploymentId, input.safeBlockNumber.toString()],
    );

    return { ok: true, resolvedCount };
    },
  );
  if (!outcome.ok) throw outcome.error;
  return { resolvedCount: outcome.resolvedCount };
}

export async function recordModerationOverride(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly scopeKind: "community" | "post" | "author" | "live";
    readonly communityId: Hex;
    readonly targetId: string;
    readonly action: "hide" | "suppress_media";
    readonly reasonCode: string;
  },
): Promise<string> {
  const overrideId = randomUUID();
  await pool.query(
    `INSERT INTO moderation_overrides (
       override_id, deployment_id, scope_kind, community_id, target_id, action, reason_code
     ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      overrideId,
      input.deploymentId,
      input.scopeKind,
      input.communityId,
      input.targetId,
      input.action,
      input.reasonCode,
    ],
  );
  return overrideId;
}

/**
 * Atomic deployment-wide reorg rollback with freeze-first durability:
 * 1. Durably persists freeze_reason, clears tip_watcher_state freshness, and advances
 *    reconciliation_version in an immediate committed transaction so any later failure
 *    leaves the deployment frozen and fences outstanding pre-freeze workers without
 *    advancing projection_version on unchanged pointers.
 * 2. In the recovery transaction, locks deployment at the fenced reconciliation_version,
 *    marks orphaned block_headers, raw_logs, and crossing scan_ranges non-canonical,
 *    verifies every canonical scan_ranges boundary hash against canonical block_headers
 *    (rejecting overlaps and treating missing required ranges as unproven), preserves
 *    NULL or lagging heads, clears derived state & local discovery joins, and advances
 *    projection_version atomically with the served pointer switch.
 */
/**
 * Phase 1 pre-walk freeze: durably persists freeze_reason, clears tip_watcher_state,
 * and increments reconciliation_version BEFORE walking RPC headers for a common ancestor.
 */
export async function beginFencedReorgFreeze(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly scannerLease?: ScannerLease;
    readonly expectedHeads?: {
      readonly projection_version: string;
      readonly scanned_block: string | null;
      readonly scanned_block_hash: string | null;
      readonly served_block: string | null;
      readonly served_block_hash: string | null;
      readonly freeze_reason: string | null;
    };
    readonly expectedReconciliationVersion: bigint;
    readonly freezeReason: string;
  },
): Promise<{ readonly fencedVersion: bigint }> {
  return withScannerWrite(pool, input.deploymentId, input.scannerLease, async (client) => {
    if (input.expectedHeads) {
      const heads = input.expectedHeads;
      const matched = await client.query(
        `SELECT 1 FROM deployments
          WHERE deployment_id = $1 AND projection_version = $2
            AND scanned_block IS NOT DISTINCT FROM $3 AND scanned_block_hash IS NOT DISTINCT FROM $4
            AND served_block IS NOT DISTINCT FROM $5 AND served_block_hash IS NOT DISTINCT FROM $6
            AND freeze_reason IS NOT DISTINCT FROM $7 FOR UPDATE`,
        [input.deploymentId, heads.projection_version, heads.scanned_block, heads.scanned_block_hash,
          heads.served_block, heads.served_block_hash, heads.freeze_reason],
      );
      insist(matched.rowCount === 1, "reconciliation_version_mismatch", "Deployment changed before reorg freeze", 409);
    }
    const depFence = await client.query<{ reconciliation_version: string }>(
      `UPDATE deployments
          SET freeze_reason = $2,
              reconciliation_version = reconciliation_version + 1
        WHERE deployment_id = $1
          AND reconciliation_version = $3
        RETURNING reconciliation_version`,
      [input.deploymentId, input.freezeReason, input.expectedReconciliationVersion.toString()],
    );
    insist(
      depFence.rowCount === 1,
      "reconciliation_version_mismatch",
      "Concurrent reconciliation_version change prevented pre-walk reorg freeze",
      409,
    );
    await client.query(
      `UPDATE tip_watcher_state
          SET observed_tip_block = NULL,
              observed_tip_hash = NULL,
              covered_from_block = NULL,
              last_ok_at = NULL,
              observed_at_ms = NULL,
              last_error = $2
        WHERE deployment_id = $1`,
      [input.deploymentId, input.freezeReason],
    );
    return { fencedVersion: BigInt(depFence.rows[0]!.reconciliation_version) };
  });
}

export async function rollbackDeploymentToAncestor(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly scannerLease?: ScannerLease;
    readonly ancestorBlockNumber: bigint;
    readonly ancestorBlockHash: Hex;
    readonly freezeReason: string;
    /** Optional pre-walk fenced version acquired via beginFencedReorgFreeze. */
    readonly expectedFencedVersion?: bigint;
    /** Optional pre-start canonical ancestor header staged atomically inside Phase 2 under lock. */
    readonly preStartAncestorHeader?: ScannedBlockHeaderInput;
  },
): Promise<{
  readonly reconciliationVersion: bigint;
  readonly projectionVersion: bigint;
  readonly scannedBlock: bigint | null;
  readonly reconciledBlock: bigint | null;
  readonly servedBlock: bigint | null;
}> {
  // Phase 1: Use pre-walk fenced version when already acquired, or durably persist the freeze,
  // clear tip watcher freshness, AND advance reconciliation_version now.
  const fencedVersion =
    input.expectedFencedVersion !== undefined
      ? input.expectedFencedVersion
      : await withScannerWrite(pool, input.deploymentId, input.scannerLease, async (client): Promise<bigint> => {
          const depFence = await client.query<{ reconciliation_version: string }>(
            `UPDATE deployments
                SET freeze_reason = $2,
                    reconciliation_version = reconciliation_version + 1
              WHERE deployment_id = $1
              RETURNING reconciliation_version`,
            [input.deploymentId, input.freezeReason],
          );
          insist(depFence.rowCount === 1, "deployment_not_found", "Deployment missing during rollback", 404);
          await client.query(
            `UPDATE tip_watcher_state
                SET observed_tip_block = NULL,
                    observed_tip_hash = NULL,
                    covered_from_block = NULL,
                    last_ok_at = NULL,
                    observed_at_ms = NULL,
                    last_error = $2
              WHERE deployment_id = $1`,
            [input.deploymentId, input.freezeReason],
          );
          return BigInt(depFence.rows[0]!.reconciliation_version);
        });

  // Phase 2: Fallible rollback & cleanup bound to fencedVersion (Phase 1 freeze + fence stay persisted on failure).
  return withScannerWrite(pool, input.deploymentId, input.scannerLease, async (client) => {
    const depRes = await client.query<{
      directory_address: string;
      posts_address: string;
      directory_start_block: string;
      posts_start_block: string;
      reconciliation_version: string;
      scanned_block: string | null;
      scanned_block_hash: string | null;
      reconciled_block: string | null;
      reconciled_block_hash: string | null;
      served_block: string | null;
      served_block_hash: string | null;
    }>(
      `SELECT directory_address, posts_address, directory_start_block, posts_start_block,
              reconciliation_version, scanned_block, scanned_block_hash,
              reconciled_block, reconciled_block_hash, served_block, served_block_hash
         FROM deployments
        WHERE deployment_id = $1
        FOR UPDATE`,
      [input.deploymentId],
    );
    insist(depRes.rowCount === 1, "deployment_not_found", "Deployment missing during rollback", 404);
    const dep = depRes.rows[0]!;
    insist(
      BigInt(dep.reconciliation_version) === fencedVersion,
      "reconciliation_version_mismatch",
      "Concurrent reconciliation_version change detected during rollback",
      409,
    );

    if (input.preStartAncestorHeader !== undefined) {
      const pre = input.preStartAncestorHeader;
      insist(
        pre.blockNumber === input.ancestorBlockNumber && pre.blockHash === input.ancestorBlockHash,
        "ancestor_header_mismatch",
        "preStartAncestorHeader must match rollback ancestor height and hash",
        409,
      );
      requireBytes32(pre.blockHash, "preStartAncestorHeader.blockHash");
      requireBytes32(pre.parentHash, "preStartAncestorHeader.parentHash");
      await client.query(
        `UPDATE block_headers
            SET canonical = FALSE
          WHERE deployment_id = $1 AND block_number = $2 AND canonical = TRUE AND block_hash <> $3`,
        [input.deploymentId, pre.blockNumber.toString(), pre.blockHash],
      );
      const insPre = await client.query(
        `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
         VALUES ($1,$2,$3,$4,$5,TRUE)
         ON CONFLICT (deployment_id, block_hash) DO UPDATE
           SET canonical = TRUE
          WHERE block_headers.block_number = EXCLUDED.block_number
            AND block_headers.parent_hash = EXCLUDED.parent_hash
            AND block_headers.block_timestamp = EXCLUDED.block_timestamp`,
        [input.deploymentId, pre.blockNumber.toString(), pre.blockHash, pre.parentHash, pre.blockTimestampSec],
      );
      insist(
        insPre.rowCount === 1,
        "scan_header_conflict",
        `Conflicting attributes for existing pre-start ancestor block_hash ${pre.blockHash}`,
        409,
      );
    }

    const ancestorHeader = await client.query<{ block_timestamp: string }>(
      `SELECT block_timestamp FROM block_headers
        WHERE deployment_id = $1 AND block_number = $2 AND block_hash = $3 AND canonical = TRUE`,
      [input.deploymentId, input.ancestorBlockNumber.toString(), input.ancestorBlockHash],
    );
    insist(ancestorHeader.rowCount === 1, "ancestor_header_missing", "Verified canonical ancestor header required", 409);

    // 1. Mark orphaned headers, logs, and crossing ranges non-canonical (raw evidence preserved).
    await client.query(
      `UPDATE block_headers
          SET canonical = FALSE
        WHERE deployment_id = $1 AND block_number > $2 AND canonical = TRUE`,
      [input.deploymentId, input.ancestorBlockNumber.toString()],
    );
    await client.query(
      `UPDATE raw_logs
          SET canonical = FALSE
        WHERE deployment_id = $1 AND block_number > $2 AND canonical = TRUE`,
      [input.deploymentId, input.ancestorBlockNumber.toString()],
    );
    await client.query(
      `UPDATE scan_ranges
          SET canonical = FALSE
        WHERE deployment_id = $1 AND to_block > $2 AND canonical = TRUE`,
      [input.deploymentId, input.ancestorBlockNumber.toString()],
    );
    await client.query(
      `UPDATE worker_pending_jobs
          SET status = 'orphaned', last_error = $3, updated_at = now()
        WHERE deployment_id = $1 AND block_number > $2 AND status <> 'orphaned'`,
      [input.deploymentId, input.ancestorBlockNumber.toString(), input.freezeReason],
    );
    // Delete proof_authority_baselines whose anchor block was orphaned or predates the rewind.
    await client.query(
      `DELETE FROM proof_authority_baselines pab
        WHERE pab.deployment_id = $1
          AND (
            pab.block_number > $2
            OR (
              pab.block_hash IS NOT NULL
              AND NOT EXISTS (
                SELECT 1 FROM block_headers bh
                 WHERE bh.deployment_id = pab.deployment_id
                   AND bh.block_number = pab.block_number
                   AND bh.block_hash = pab.block_hash
                   AND bh.canonical = TRUE
              )
            )
          )`,
      [input.deploymentId, input.ancestorBlockNumber.toString()],
    );

    // 2. Verify canonical range boundaries & non-overlap and compute proven contiguous coverage.
    //    Missing required ranges are treated as unproven (NULL), never assumed covered.
    const maxContiguousForContract = async (contractAddr: string, startBlock: bigint): Promise<bigint | null> => {
      const inspection = await inspectCanonicalScanRangesInTx(client, input.deploymentId, contractAddr, startBlock);
      if (!inspection.ok) {
        throw new AggregateError(inspection.code, inspection.message, 409);
      }
      return inspection.covered;
    };

    const dirStart = BigInt(dep.directory_start_block);
    const postsStart = BigInt(dep.posts_start_block);
    const earliestStart = dirStart < postsStart ? dirStart : postsStart;

    let provenCap: bigint | null;
    if (input.ancestorBlockNumber < earliestStart) {
      // Still verify integrity of any surviving pre-start canonical scan_ranges, then reset
      // scanned/reconciled/served heads to NULL (retaining the canonical ancestor header as evidence)
      // so subsequent recovery starts cleanly from earliestStart without demanding pre-start headers.
      await maxContiguousForContract(dep.directory_address, dirStart);
      await maxContiguousForContract(dep.posts_address, postsStart);
      provenCap = null;
    } else {
      const inspectedDir = await maxContiguousForContract(dep.directory_address, dirStart);
      const inspectedPosts = await maxContiguousForContract(dep.posts_address, postsStart);
      const dirCov = dirStart > input.ancestorBlockNumber ? input.ancestorBlockNumber : inspectedDir;
      const postsCov = postsStart > input.ancestorBlockNumber ? input.ancestorBlockNumber : inspectedPosts;

      if (dirCov === null) {
        provenCap = null;
      } else if (postsCov === null) {
        const beforePosts = postsStart - 1n;
        if (beforePosts < dirStart) {
          provenCap = null;
        } else {
          const cap = dirCov < beforePosts ? dirCov : beforePosts;
          provenCap = cap < input.ancestorBlockNumber ? cap : input.ancestorBlockNumber;
        }
      } else {
        const minCov = dirCov < postsCov ? dirCov : postsCov;
        provenCap = minCov < input.ancestorBlockNumber ? minCov : input.ancestorBlockNumber;
      }
    }

    const clampHead = (current: string | null, ceiling: bigint | null): bigint | null => {
      if (current === null || ceiling === null) return null;
      const cur = BigInt(current);
      return cur < ceiling ? cur : ceiling;
    };

    const nextScanned = clampHead(dep.scanned_block, provenCap);
    const nextReconciled = clampHead(dep.reconciled_block, nextScanned);
    const nextServed = clampHead(dep.served_block, nextReconciled);

    const lookupHeader = async (height: bigint | null): Promise<{ hash: string | null; ts: number | null }> => {
      if (height === null) return { hash: null, ts: null };
      const res = await client.query<{ block_hash: string; block_timestamp: string }>(
        `SELECT block_hash, block_timestamp FROM block_headers
          WHERE deployment_id = $1 AND block_number = $2 AND canonical = TRUE`,
        [input.deploymentId, height.toString()],
      );
      insist(res.rowCount === 1, "rollback_target_header_missing", `Missing canonical header at ${height}`, 409);
      return { hash: res.rows[0]!.block_hash, ts: Number(res.rows[0]!.block_timestamp) };
    };

    const scannedMeta = await lookupHeader(nextScanned);
    const reconciledMeta = await lookupHeader(nextReconciled);
    const servedMeta = await lookupHeader(nextServed);

    // Verify any retained head kept at its prior height still matches its persisted hash,
    // and prove one unbroken parent-linked canonical chain from the lowest retained head
    // (or earliestStart when no served/reconciled head is retained) through nextScanned and
    // the rollback ancestorBlockHash before committing retained heads.
    if (nextServed !== null && dep.served_block !== null && nextServed === BigInt(dep.served_block)) {
      insist(
        servedMeta.hash === dep.served_block_hash,
        "rollback_header_chain_broken",
        `Retained served_block ${nextServed} canonical hash (${servedMeta.hash}) disagrees with persisted served_block_hash (${dep.served_block_hash})`,
        409,
      );
    }
    if (nextReconciled !== null && dep.reconciled_block !== null && nextReconciled === BigInt(dep.reconciled_block)) {
      insist(
        reconciledMeta.hash === dep.reconciled_block_hash,
        "rollback_header_chain_broken",
        `Retained reconciled_block ${nextReconciled} canonical hash (${reconciledMeta.hash}) disagrees with persisted reconciled_block_hash (${dep.reconciled_block_hash})`,
        409,
      );
    }
    if (nextScanned !== null && dep.scanned_block !== null && nextScanned === BigInt(dep.scanned_block)) {
      insist(
        scannedMeta.hash === dep.scanned_block_hash,
        "rollback_header_chain_broken",
        `Retained scanned_block ${nextScanned} canonical hash (${scannedMeta.hash}) disagrees with persisted scanned_block_hash (${dep.scanned_block_hash})`,
        409,
      );
    }
    if (nextScanned !== null) {
      const chainLow =
        nextServed !== null
          ? nextServed
          : nextReconciled !== null && nextReconciled < earliestStart
            ? nextReconciled
            : earliestStart;
      const chainLowHash =
        nextServed !== null
          ? servedMeta.hash
          : nextReconciled !== null && chainLow === nextReconciled
            ? reconciledMeta.hash
            : null;
      const retainedChainOk = await verifyCanonicalHeaderChainInTx(
        client,
        input.deploymentId,
        chainLow,
        chainLowHash,
        input.ancestorBlockNumber,
        input.ancestorBlockHash,
      );
      insist(
        retainedChainOk,
        "rollback_header_chain_broken",
        `Canonical block_headers chain is broken between retained head ${chainLow} and rollback ancestor ${input.ancestorBlockNumber}`,
        409,
      );
    }

    // 2b. Align ALL canonical coverage (scan_ranges, block_headers, raw_logs, pending jobs,
    //     baselines) strictly to the final common cursor nextScanned so asymmetric Directory vs
    //     Posts range splits never leave surviving trailing ranges above nextScanned (PR2-R3 #2).
    if (nextScanned === null) {
      await client.query(
        `UPDATE scan_ranges
            SET canonical = FALSE
          WHERE deployment_id = $1 AND canonical = TRUE`,
        [input.deploymentId],
      );
      await client.query(
        `UPDATE raw_logs
            SET canonical = FALSE
          WHERE deployment_id = $1 AND canonical = TRUE`,
        [input.deploymentId],
      );
      await client.query(
        `UPDATE block_headers
            SET canonical = FALSE
          WHERE deployment_id = $1 AND canonical = TRUE AND block_number >= $2`,
        [input.deploymentId, earliestStart.toString()],
      );
      await client.query(
        `UPDATE worker_pending_jobs
            SET status = 'orphaned', last_error = $2, updated_at = now()
          WHERE deployment_id = $1 AND status <> 'orphaned'`,
        [input.deploymentId, input.freezeReason],
      );
      await client.query(
        `DELETE FROM proof_authority_baselines WHERE deployment_id = $1`,
        [input.deploymentId],
      );
    } else if (nextScanned < input.ancestorBlockNumber) {
      await alignCanonicalCoverageToCutoffInTx(
        client,
        input.deploymentId,
        nextScanned,
        scannedMeta.hash!,
        input.freezeReason,
      );
      for (const [contractAddr, contractStart] of [
        [dep.directory_address, dirStart],
        [dep.posts_address, postsStart],
      ] as const) {
        const aligned = await inspectCanonicalScanRangesInTx(
          client,
          input.deploymentId,
          contractAddr,
          contractStart,
        );
        if (!aligned.ok) {
          throw new AggregateError(aligned.code, aligned.message, 409);
        }
        if (nextScanned >= contractStart) {
          insist(
            aligned.covered === nextScanned,
            "scan_range_coverage_gap",
            `Aligned rollback coverage for ${contractAddr} (${aligned.covered ?? "none"}) does not match common cursor ${nextScanned}`,
            409,
          );
        }
      }
    }

    // 3. Clear feed snapshots and invalidate local discovery joins across the frozen deployment.
    await client.query(`DELETE FROM feed_snapshots WHERE deployment_id = $1`, [input.deploymentId]);
    await client.query(`DELETE FROM community_open_draws WHERE deployment_id = $1`, [input.deploymentId]);
    await client.query(`DELETE FROM community_live_cards WHERE deployment_id = $1`, [input.deploymentId]);
    await client.query(`DELETE FROM community_post_overlays WHERE deployment_id = $1`, [input.deploymentId]);
    await client.query(`DELETE FROM community_authors WHERE deployment_id = $1`, [input.deploymentId]);
    await client.query(`DELETE FROM community_author_tombstones WHERE deployment_id = $1`, [input.deploymentId]);
    await client.query(
      `UPDATE community_discovery_state
          SET grant_expires_at_ms = 0,
              resync_required = TRUE,
              resync_epoch = resync_epoch + 1,
              pending_generation = NULL,
              last_error = $2
        WHERE deployment_id = $1`,
      [input.deploymentId, input.freezeReason],
    );
    await client.query(
      `DELETE FROM staged_delta_events
        WHERE chain_id IN (SELECT chain_id FROM discovery_delta_chains WHERE deployment_id = $1)`,
      [input.deploymentId],
    );
    await client.query(
      `UPDATE discovery_delta_chains SET retired = TRUE WHERE deployment_id = $1`,
      [input.deploymentId],
    );
    await client.query(
      `DELETE FROM staged_local_overlays WHERE deployment_id = $1`,
      [input.deploymentId],
    );
    await client.query(
      `UPDATE discovery_snapshot_attempts SET retired = TRUE WHERE deployment_id = $1`,
      [input.deploymentId],
    );

    // 4. Collect ALL affected entities BEFORE deleting anything, then delete in strict FK-safe
    //    order (dependent post_revisions BEFORE config_revisions), rebuild listings, complete
    //    surviving community bindings + proof state, replay proof_authorities from baseline,
    //    and recompute surviving post edition selections strictly at nextServed.
    const cutoffStr = nextScanned === null ? "-1" : nextScanned.toString();
    const appliedCutoffStr = nextServed === null ? "-1" : nextServed.toString();

    const affectedConfigCommIds =
      nextServed === null
        ? (
            await client.query<{ community_id: Hex }>(
              `SELECT community_id FROM communities WHERE deployment_id = $1`,
              [input.deploymentId],
            )
          ).rows.map((r) => r.community_id)
        : [
            ...new Set([
              ...(
                await client.query<{ community_id: Hex }>(
                  `SELECT DISTINCT community_id FROM config_revisions
                    WHERE deployment_id = $1 AND block_number > $2`,
                  [input.deploymentId, cutoffStr],
                )
              ).rows.map((r) => r.community_id),
              ...(
                await client.query<{ community_id: Hex }>(
                  `SELECT DISTINCT community_id FROM projection_applied_events
                    WHERE deployment_id = $1
                      AND block_number > $2
                      AND community_id IS NOT NULL
                      AND event_kind IN ('community_config_updated', 'origin_configured')`,
                  [input.deploymentId, appliedCutoffStr],
                )
              ).rows.map((r) => r.community_id),
            ]),
          ];

    const affectedListingComms =
      nextServed === null
        ? (
            await client.query<{ community_id: Hex }>(
              `SELECT community_id FROM communities WHERE deployment_id = $1`,
              [input.deploymentId],
            )
          ).rows.map((r) => r.community_id)
        : [
            ...new Set([
              ...(
                await client.query<{ community_id: Hex }>(
                  `SELECT DISTINCT community_id FROM projection_applied_events
                    WHERE deployment_id = $1
                      AND block_number > $2
                      AND community_id IS NOT NULL
                      AND event_kind IN ('community_delisted', 'community_relisted', 'community_config_updated')`,
                  [input.deploymentId, appliedCutoffStr],
                )
              ).rows.map((r) => r.community_id),
              ...affectedConfigCommIds,
            ]),
          ];

    const affectedProofTypes: ("web2" | "hns")[] =
      nextServed === null
        ? ["web2", "hns"]
        : [
            ...new Set([
              ...(
                await client.query<{ target_id: "web2" | "hns" | "both" }>(
                  `SELECT DISTINCT target_id FROM projection_applied_events
                    WHERE deployment_id = $1
                      AND block_number > $2
                      AND community_id IS NULL
                      AND event_kind IN ('proof_invalidated', 'proof_verifier_rotated')
                      AND target_id IN ('web2', 'hns', 'both')`,
                  [input.deploymentId, appliedCutoffStr],
                )
              ).rows.flatMap((r): ("web2" | "hns")[] => (r.target_id === "both" ? ["web2", "hns"] : [r.target_id])),
              ...(
                await client.query<{ proof_type: "web2" | "hns" }>(
                  `SELECT proof_type FROM proof_authorities
                    WHERE deployment_id = $1 AND block_number > $2`,
                  [input.deploymentId, appliedCutoffStr],
                )
              ).rows.map((r) => r.proof_type),
            ]),
          ];

    const orphanedPostIds = await client.query<{ community_id: Hex; post_id: Hex }>(
      `SELECT DISTINCT community_id, post_id FROM post_revisions
        WHERE deployment_id = $1 AND block_number > $2`,
      [input.deploymentId, cutoffStr],
    );
    const orphanedAppliedPostRows =
      nextServed === null
        ? (
            await client.query<{ community_id: Hex; post_id: Hex }>(
              `SELECT community_id, post_id FROM posts WHERE deployment_id = $1`,
              [input.deploymentId],
            )
          ).rows
        : (
            await client.query<{ community_id: Hex; post_id: Hex }>(
              `SELECT DISTINCT community_id, target_id AS post_id FROM projection_applied_events
                WHERE deployment_id = $1
                  AND block_number > $2
                  AND event_kind = 'post_revision_applied'
                  AND community_id IS NOT NULL
                  AND target_id IS NOT NULL`,
              [input.deploymentId, appliedCutoffStr],
            )
          ).rows;

    const orphanedRegisteredComms: Hex[] = (
      await client.query<{ community_id: Hex }>(
        `SELECT DISTINCT community_id FROM projection_applied_events
          WHERE deployment_id = $1
            AND block_number > $2
            AND event_kind = 'community_registered'
            AND community_id IS NOT NULL`,
        [input.deploymentId, appliedCutoffStr],
      )
    ).rows.map((r) => r.community_id);
    const orphanedRegisteredSet = new Set<string>(orphanedRegisteredComms);

    const affectedProofComms: Hex[] =
      nextServed === null
        ? (
            await client.query<{ community_id: Hex }>(
              `SELECT community_id FROM communities WHERE deployment_id = $1`,
              [input.deploymentId],
            )
          ).rows
            .map((r) => r.community_id)
            .filter((id) => !orphanedRegisteredSet.has(id))
        : [
            ...new Set([
              ...(
                await client.query<{ community_id: Hex }>(
                  `SELECT DISTINCT community_id FROM projection_applied_events
                    WHERE deployment_id = $1
                      AND block_number > $2
                      AND community_id IS NOT NULL
                      AND event_kind IN ('proof_verified', 'proof_revoked')`,
                  [input.deploymentId, appliedCutoffStr],
                )
              ).rows.map((r) => r.community_id),
              ...affectedConfigCommIds,
            ]),
          ].filter((id) => !orphanedRegisteredSet.has(id));

    const affectedPostMap = new Map<string, { readonly communityId: Hex; readonly postId: Hex }>();
    for (const row of orphanedPostIds.rows) {
      affectedPostMap.set(`${row.community_id}:${row.post_id}`, { communityId: row.community_id, postId: row.post_id });
    }
    for (const row of orphanedAppliedPostRows) {
      affectedPostMap.set(`${row.community_id}:${row.post_id}`, { communityId: row.community_id, postId: row.post_id });
    }
    if (affectedConfigCommIds.length > 0) {
      const cfgPosts = await client.query<{ community_id: Hex; post_id: Hex }>(
        `SELECT community_id, post_id FROM posts
          WHERE deployment_id = $1 AND community_id = ANY($2::text[])`,
        [input.deploymentId, affectedConfigCommIds],
      );
      for (const row of cfgPosts.rows) {
        affectedPostMap.set(`${row.community_id}:${row.post_id}`, { communityId: row.community_id, postId: row.post_id });
      }
    }

    // Phase A: Delete dependent post_revisions (and zero-revision posts) BEFORE deleting config_revisions
    // so immediate FK post_revisions -> config_revisions never rejects with 23503.
    // Clamp surviving posts to MIN(revision) (first pending revision) so lagging rewinds with no
    // surviving applied revision can publish revisions 1, 2, ... in canonical order.
    const survivingAffectedPosts: { readonly communityId: Hex; readonly postId: Hex }[] = [];
    for (const { communityId, postId } of affectedPostMap.values()) {
      await client.query(
        `DELETE FROM blob_refs
          WHERE deployment_id = $1 AND community_id = $2 AND owner_id = $3
            AND owner_kind IN ('post_manifest', 'audio', 'lyrics', 'video', 'artwork')
            AND owner_rev IN (
              SELECT revision FROM post_revisions
               WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND block_number > $4
            )`,
        [input.deploymentId, communityId, postId, cutoffStr],
      );
      const survivingScanned = await client.query<{ min_rev: string | null }>(
        `SELECT MIN(revision)::text AS min_rev FROM post_revisions
          WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND block_number <= $4`,
        [input.deploymentId, communityId, postId, cutoffStr],
      );
      const minScannedRev = survivingScanned.rows[0]?.min_rev;
      if (minScannedRev === null || minScannedRev === undefined) {
        await client.query(
          `DELETE FROM post_revisions WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
          [input.deploymentId, communityId, postId],
        );
        await client.query(
          `DELETE FROM posts WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
          [input.deploymentId, communityId, postId],
        );
      } else {
        await client.query(
          `UPDATE posts
              SET chain_latest_rev = $4,
                  displayed_rev = NULL,
                  recovery_state = 'pending'
            WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
          [input.deploymentId, communityId, postId, minScannedRev],
        );
        await client.query(
          `DELETE FROM post_revisions
            WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND block_number > $4`,
          [input.deploymentId, communityId, postId, cutoffStr],
        );
        survivingAffectedPosts.push({ communityId, postId });
      }
    }

    // Phase B: Delete orphaned checkpoints, admitted registries, and orphaned config_revisions / publisher_revocations.
    await client.query(
      `DELETE FROM projection_applied_events WHERE deployment_id = $1 AND block_number > $2`,
      [input.deploymentId, appliedCutoffStr],
    );
    await client.query(
      `DELETE FROM admitted_hns_registries WHERE deployment_id = $1 AND admitted_block > $2`,
      [input.deploymentId, appliedCutoffStr],
    );
    await client.query(
      `DELETE FROM blob_refs
        WHERE deployment_id = $1 AND owner_kind = 'config'
          AND (community_id, owner_rev) IN (
            SELECT community_id, config_revision FROM config_revisions
             WHERE deployment_id = $1 AND block_number > $2
          )`,
      [input.deploymentId, cutoffStr],
    );
    await client.query(
      `DELETE FROM publisher_revocations
        WHERE deployment_id = $1
          AND (community_id, authorized_config_rev) IN (
            SELECT community_id, config_revision FROM config_revisions
             WHERE deployment_id = $1 AND block_number > $2
          )`,
      [input.deploymentId, cutoffStr],
    );
    await client.query(
      `DELETE FROM config_revisions WHERE deployment_id = $1 AND block_number > $2`,
      [input.deploymentId, cutoffStr],
    );

    // Phase C1: Restore surviving listings strictly at nextServed by replaying explicit listing
    // events and controller-induced listing clears together in ascending canonical order.
    for (const commId of affectedListingComms) {
      let listed = false;
      let listingRev = "0";

      if (nextServed !== null) {
        const survivingEvents = await client.query<{
          event_kind: "community_delisted" | "community_relisted" | "community_config_updated";
          effect_json: Record<string, unknown>;
        }>(
          `SELECT pae.event_kind, pae.effect_json
             FROM projection_applied_events pae
             JOIN raw_logs rl
               ON rl.deployment_id = pae.deployment_id
              AND rl.contract_address = pae.contract_address
              AND rl.block_hash = pae.block_hash
              AND rl.tx_hash = pae.tx_hash
              AND rl.log_index = pae.log_index
              AND rl.canonical = TRUE
             JOIN block_headers bh
               ON bh.deployment_id = pae.deployment_id
              AND bh.block_hash = pae.block_hash
              AND bh.block_number = pae.block_number
              AND bh.canonical = TRUE
            WHERE pae.deployment_id = $1
              AND pae.community_id = $2
              AND pae.event_kind IN ('community_delisted', 'community_relisted', 'community_config_updated')
              AND pae.block_number <= $3
            ORDER BY pae.block_number ASC, pae.tx_index ASC, pae.log_index ASC`,
          [input.deploymentId, commId, appliedCutoffStr],
        );

        const firstCfgEv = survivingEvents.rows.find((ev) => ev.event_kind === "community_config_updated");
        let lastControllerRev = 0n;
        if (firstCfgEv !== undefined) {
          const firstCfgRevRaw = firstCfgEv.effect_json.configRevision;
          insist(
            typeof firstCfgRevRaw === "string" && /^\d+$/.test(firstCfgRevRaw),
            "rollback_config_checkpoint_corrupt",
            "Surviving configuration checkpoint missing numeric configRevision",
            409,
          );
          const preCfg = await client.query<{ controller_revision: string }>(
            `SELECT controller_revision
               FROM config_revisions
              WHERE deployment_id = $1
                AND community_id = $2
                AND block_number <= $3
                AND config_revision < $4
              ORDER BY config_revision DESC
              LIMIT 1`,
            [input.deploymentId, commId, appliedCutoffStr, firstCfgRevRaw],
          );
          if (preCfg.rowCount === 1) {
            lastControllerRev = BigInt(preCfg.rows[0]!.controller_revision);
          }
        }

        for (const ev of survivingEvents.rows) {
          if (ev.event_kind === "community_relisted" || ev.event_kind === "community_delisted") {
            const revRaw = ev.effect_json.listingRevision;
            insist(
              typeof revRaw === "string" && /^\d+$/.test(revRaw),
              "rollback_listing_checkpoint_corrupt",
              "Surviving listing checkpoint missing numeric listingRevision",
              409,
            );
            listed = ev.event_kind === "community_relisted";
            listingRev = revRaw;
          } else {
            const ctrlRevRaw = ev.effect_json.controllerRevision;
            insist(
              typeof ctrlRevRaw === "string" && /^\d+$/.test(ctrlRevRaw),
              "rollback_config_checkpoint_corrupt",
              "Surviving configuration checkpoint missing numeric controllerRevision",
              409,
            );
            const ctrlRev = BigInt(ctrlRevRaw);
            if (ctrlRev > lastControllerRev) {
              listed = false;
            }
            lastControllerRev = ctrlRev;
          }
        }
      }

      await client.query(
        `UPDATE communities
            SET listed_at_block = $3,
                listing_revision = $4
          WHERE deployment_id = $1 AND community_id = $2`,
        [input.deploymentId, commId, listed, listingRev],
      );
    }

    // Phase C2: Restore COMPLETE surviving config/origin/controller/publisher binding tuple at nextServed
    // and withhold unverified proof authority on rewound communities until proofs are rebuilt.
    for (const commId of affectedConfigCommIds) {
      const survCfg = await client.query<{
        config_revision: string;
        manifest_sha256: string;
        manifest_uri: string;
        publisher: string;
        controller: string;
        origin_url: string | null;
        origin_sha256: string | null;
        origin_revision: string;
        controller_revision: string;
      }>(
        `SELECT config_revision, manifest_sha256, manifest_uri, publisher, controller,
                origin_url, origin_sha256, origin_revision, controller_revision
           FROM config_revisions
          WHERE deployment_id = $1 AND community_id = $2 AND block_number <= $3
          ORDER BY config_revision DESC
          LIMIT 1`,
        [input.deploymentId, commId, appliedCutoffStr],
      );
      if (survCfg.rowCount === 1) {
        const sc = survCfg.rows[0]!;
        const maxCfgNum = BigInt(sc.config_revision);
        const okCntRes = await client.query<{ ok_cnt: string }>(
          `SELECT COUNT(*) FILTER (WHERE config_revision BETWEEN 1 AND $3 AND validation_state = 'ok' AND block_number <= $4)::text AS ok_cnt
             FROM config_revisions
            WHERE deployment_id = $1 AND community_id = $2`,
          [input.deploymentId, commId, sc.config_revision, appliedCutoffStr],
        );
        const restoredPolicy =
          maxCfgNum > 0n &&
          BigInt(okCntRes.rows[0]!.ok_cnt) === maxCfgNum &&
          (sc.origin_sha256 === null || sc.origin_url !== null)
            ? "ok"
            : "pending";
        await client.query(
          `UPDATE communities
              SET config_revision = $3,
                  config_sha256 = $4,
                  config_uri = $12,
                  publisher = $5,
                  controller = $6,
                  origin_url = $7,
                  origin_sha256 = $8,
                  origin_revision = $9,
                  controller_revision = $10,
                  policy_state = $11,
                  web2_verified_at_block = FALSE,
                  web2_observed_at = NULL,
                  web2_valid_until = NULL,
                  web2_bound_origin_rev = 0,
                  web2_bound_controller_rev = 0,
                  hns_verified_at_block = FALSE,
                  hns_observed_at = NULL,
                  hns_valid_until = NULL,
                  hns_bound_controller_rev = 0
            WHERE deployment_id = $1 AND community_id = $2`,
          [
            input.deploymentId,
            commId,
            sc.config_revision,
            sc.manifest_sha256,
            sc.publisher,
            sc.controller,
            sc.origin_url,
            sc.origin_sha256,
            sc.origin_revision,
            sc.controller_revision,
            restoredPolicy,
            sc.manifest_uri,
          ],
        );
      } else {
        await client.query(
          `UPDATE communities
              SET config_revision = 0,
                  config_sha256 = NULL,
                  config_uri = NULL,
                  origin_url = NULL,
                  origin_sha256 = NULL,
                  origin_revision = 0,
                  controller_revision = 0,
                  policy_state = 'pending',
                  web2_verified_at_block = FALSE,
                  web2_observed_at = NULL,
                  web2_valid_until = NULL,
                  web2_bound_origin_rev = 0,
                  web2_bound_controller_rev = 0,
                  hns_verified_at_block = FALSE,
                  hns_observed_at = NULL,
                  hns_valid_until = NULL,
                  hns_bound_controller_rev = 0
            WHERE deployment_id = $1 AND community_id = $2`,
          [input.deploymentId, commId],
        );
      }
    }

    // Phase C2b: Replay surviving canonical proof_verified and proof_revoked checkpoints for
    // affected communities (communities without surviving proof checkpoints stay cleanly withheld).
    for (const commId of affectedProofComms) {
      const curBindingRes = await client.query<{ origin_revision: string; controller_revision: string }>(
        `SELECT origin_revision::text AS origin_revision, controller_revision::text AS controller_revision
           FROM communities WHERE deployment_id = $1 AND community_id = $2`,
        [input.deploymentId, commId],
      );
      if (curBindingRes.rowCount !== 1) continue;
      const curOriginRev = BigInt(curBindingRes.rows[0]!.origin_revision);
      const curControllerRev = BigInt(curBindingRes.rows[0]!.controller_revision);

      let web2Verified = false;
      let web2Rev = "0";
      let web2Gen = "0";
      let web2Obs: number | null = null;
      let web2Until: number | null = null;
      let web2BoundOriginRev = "0";
      let web2BoundControllerRev = "0";
      let hnsVerified = false;
      let hnsRev = "0";
      let hnsGen = "0";
      let hnsObs: number | null = null;
      let hnsUntil: number | null = null;
      let hnsBoundControllerRev = "0";
      let hnsRegistry: string | null = null;
      let hnsRegistryValid = false;

      if (nextServed !== null) {
        const proofEvents = await client.query<{
          event_kind: "proof_verified" | "proof_revoked";
          target_id: "web2" | "hns";
          effect_json: Record<string, unknown>;
        }>(
          `SELECT pae.event_kind, pae.target_id, pae.effect_json
             FROM projection_applied_events pae
             JOIN raw_logs rl
               ON rl.deployment_id = pae.deployment_id
              AND rl.contract_address = pae.contract_address
              AND rl.block_hash = pae.block_hash
              AND rl.tx_hash = pae.tx_hash
              AND rl.log_index = pae.log_index
              AND rl.canonical = TRUE
             JOIN block_headers bh
               ON bh.deployment_id = pae.deployment_id
              AND bh.block_hash = pae.block_hash
              AND bh.block_number = pae.block_number
              AND bh.canonical = TRUE
            WHERE pae.deployment_id = $1
              AND pae.community_id = $2
              AND pae.event_kind IN ('proof_verified', 'proof_revoked')
              AND pae.target_id IN ('web2', 'hns')
              AND pae.block_number <= $3
            ORDER BY pae.block_number ASC, pae.tx_index ASC, pae.log_index ASC`,
          [input.deploymentId, commId, appliedCutoffStr],
        );
        for (const pev of proofEvents.rows) {
          const revStr = String(pev.effect_json.proofRevision ?? "0");
          if (pev.target_id === "web2") {
            if (pev.event_kind === "proof_revoked") {
              web2Verified = false;
              web2Rev = revStr;
              web2Until = 0;
            } else {
              const evOriginRev = BigInt(String(pev.effect_json.originRevision ?? "-1"));
              const evCtrlRev = BigInt(String(pev.effect_json.controllerRevision ?? "-1"));
              web2Rev = revStr;
              web2Gen = String(pev.effect_json.generation ?? "0");
              web2Obs = typeof pev.effect_json.observedAtSec === "number" ? pev.effect_json.observedAtSec : null;
              web2Until = typeof pev.effect_json.validUntilSec === "number" ? pev.effect_json.validUntilSec : null;
              web2BoundOriginRev = evOriginRev >= 0n ? evOriginRev.toString() : "0";
              web2BoundControllerRev = evCtrlRev >= 0n ? evCtrlRev.toString() : "0";
              web2Verified = evOriginRev === curOriginRev && evCtrlRev === curControllerRev;
            }
          } else {
            if (pev.event_kind === "proof_revoked") {
              hnsVerified = false;
              hnsRev = revStr;
              hnsUntil = 0;
            } else {
              const evCtrlRev = BigInt(String(pev.effect_json.controllerRevision ?? "-1"));
              hnsRev = revStr;
              hnsGen = String(pev.effect_json.generation ?? "0");
              hnsObs = typeof pev.effect_json.observedAtSec === "number" ? pev.effect_json.observedAtSec : null;
              hnsUntil = typeof pev.effect_json.validUntilSec === "number" ? pev.effect_json.validUntilSec : null;
              hnsBoundControllerRev = evCtrlRev >= 0n ? evCtrlRev.toString() : "0";
              hnsRegistry = typeof pev.effect_json.registry === "string" ? pev.effect_json.registry : null;
              hnsRegistryValid = pev.effect_json.registryValid === true;
              hnsVerified = evCtrlRev === curControllerRev;
            }
          }
        }
      }

      await client.query(
        `UPDATE communities
            SET web2_verified_at_block = $3,
                web2_revision = $4,
                web2_accepted_gen = $5,
                web2_observed_at = $6,
                web2_valid_until = $7,
                web2_bound_origin_rev = $15,
                web2_bound_controller_rev = $16,
                hns_verified_at_block = $8,
                hns_revision = $9,
                hns_accepted_gen = $10,
                hns_observed_at = $11,
                hns_valid_until = $12,
                hns_bound_controller_rev = $17,
                hns_registry = $13,
                hns_registry_valid = $14
          WHERE deployment_id = $1 AND community_id = $2`,
        [
          input.deploymentId,
          commId,
          web2Verified,
          web2Rev,
          web2Gen,
          web2Obs,
          web2Until,
          hnsVerified,
          hnsRev,
          hnsGen,
          hnsObs,
          hnsUntil,
          hnsRegistry,
          hnsRegistryValid,
          web2BoundOriginRev,
          web2BoundControllerRev,
          hnsBoundControllerRev,
        ],
      );
    }

    // Phase C3: Reconstruct proof_authorities by replaying ALL surviving canonical proof authority
    // checkpoints (invalidations + rotations) in ascending order over proof_authority_baselines,
    // restoring all four fields (verifier, generation, invalidated_at, block_number).
    for (const proofType of affectedProofTypes) {
      const state =
        nextServed !== null
          ? await replayProofAuthorityFromBaselineInTx(client, input.deploymentId, proofType, appliedCutoffStr)
          : null;

      if (state !== null) {
        await client.query(
          `INSERT INTO proof_authorities (
             deployment_id, proof_type, verifier, generation, invalidated_at, block_number
           ) VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (deployment_id, proof_type) DO UPDATE SET
             verifier = EXCLUDED.verifier,
             generation = EXCLUDED.generation,
             invalidated_at = EXCLUDED.invalidated_at,
             block_number = EXCLUDED.block_number`,
          [input.deploymentId, proofType, state.verifier, state.generation, state.invalidatedAtSec, state.blockNumber],
        );
      } else {
        await client.query(
          `DELETE FROM proof_authorities WHERE deployment_id = $1 AND proof_type = $2`,
          [input.deploymentId, proofType],
        );
      }
    }

    // Phase D: Recompute surviving post edition selections strictly against nextServed
    // after policy and publisher_revocations have been restored (songs first, then dependent videos).
    if (nextServed !== null) {
      const survivingNonOrphanPosts = survivingAffectedPosts.filter(
        ({ communityId }) => !orphanedRegisteredSet.has(communityId),
      );
      const songPosts: { readonly communityId: Hex; readonly postId: Hex }[] = [];
      const videoPosts: { readonly communityId: Hex; readonly postId: Hex }[] = [];
      for (const item of survivingNonOrphanPosts) {
        const kRes = await client.query<{ kind: "song" | "video" }>(
          `SELECT kind FROM posts WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
          [input.deploymentId, item.communityId, item.postId],
        );
        if (kRes.rowCount === 1) {
          if (kRes.rows[0]!.kind === "song") songPosts.push(item);
          else videoPosts.push(item);
        }
      }
      for (const { communityId, postId } of [...songPosts, ...videoPosts]) {
        await recomputePostEditionSelectionInTx(client, input.deploymentId, communityId, postId, {
          targetHeadBlock: nextServed,
          postsAddress: dep.posts_address,
          maxReconciliationVersion: fencedVersion,
          allowRewind: true,
        });
      }
      for (const { communityId, postId } of songPosts) {
        await reevaluateDependentVideosInTx(client, input.deploymentId, communityId, postId, {
          targetHeadBlock: nextServed,
          postsAddress: dep.posts_address,
          maxReconciliationVersion: fencedVersion,
          allowRewind: true,
        });
      }
    }

    // Phase E: Delete any communities whose community_registered checkpoint was orphaned,
    // including all non-cascading discovery watermark/digest/tombstone/job references
    // while preserving unrelated communities, moderation overrides, and raw chain evidence.
    for (const orphanCommId of orphanedRegisteredComms) {
      await client.query(`DELETE FROM worker_pending_jobs WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM community_open_draws WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM community_post_overlays WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM community_live_cards WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM community_authors WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM community_author_tombstones WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM community_discovery_state WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM staged_local_overlays WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM discovery_snapshot_attempts WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM discovery_delta_chains WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM discovery_post_tombstones WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM discovery_observed_event_digests WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM community_generation_watermarks WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM blob_refs WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM publisher_revocations WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM post_revisions WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM posts WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM config_revisions WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
      await client.query(`DELETE FROM communities WHERE deployment_id = $1 AND community_id = $2`, [input.deploymentId, orphanCommId]);
    }

    const updated = await client.query<{ reconciliation_version: string; projection_version: string }>(
      `UPDATE deployments
          SET scanned_block = $2,
              scanned_block_hash = $3,
              reconciled_block = $4,
              reconciled_block_hash = $5,
              reconciled_block_ts = $6,
              served_block = $7,
              served_block_hash = $8,
              served_block_ts = $9,
              projection_version = projection_version + 1,
              freeze_reason = $10
        WHERE deployment_id = $1 AND reconciliation_version = $11
        RETURNING reconciliation_version, projection_version`,
      [
        input.deploymentId,
        nextScanned?.toString() ?? null,
        scannedMeta.hash,
        nextReconciled?.toString() ?? null,
        reconciledMeta.hash,
        reconciledMeta.ts,
        nextServed?.toString() ?? null,
        servedMeta.hash,
        servedMeta.ts,
        input.freezeReason,
        fencedVersion.toString(),
      ],
    );
    insist(updated.rowCount === 1, "reconciliation_version_mismatch", "Rollback fence lost before pointer commit", 409);
    return {
      reconciliationVersion: BigInt(updated.rows[0]!.reconciliation_version),
      projectionVersion: BigInt(updated.rows[0]!.projection_version),
      scannedBlock: nextScanned,
      reconciledBlock: nextReconciled,
      servedBlock: nextServed,
    };
  });
}

export interface VerifiedBlobRefInput {
  readonly ownerKind:
    | "config"
    | "post_manifest"
    | "audio"
    | "lyrics"
    | "video"
    | "artwork"
    | "community_avatar"
    | "community_cover";
  readonly ownerId: string;
  readonly ownerRev: bigint;
  readonly storageKey: string;
  readonly sha256: Hex;
  readonly cid: string | null;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly storagePath: string;
  readonly pinnedPermanent?: boolean;
}

export async function upsertVerifiedBlobInTx(
  client: PgClient,
  deploymentId: string,
  communityId: Hex,
  blob: VerifiedBlobRefInput,
): Promise<void> {
  // Either unique index can detect a concurrent insert. Check the stored digest and length below.
  await client.query(
    `INSERT INTO blob_objects (storage_key, sha256, cid, media_type, byte_length, storage_path)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT DO NOTHING`,
    [blob.storageKey, blob.sha256, blob.cid, blob.mediaType, blob.byteLength, blob.storagePath],
  );
  const storedObj = await client.query<{ sha256: string; byte_length: string }>(
    `SELECT sha256, byte_length::text AS byte_length
       FROM blob_objects
      WHERE storage_key = $1`,
    [blob.storageKey],
  );
  insist(
    storedObj.rowCount === 1 &&
      storedObj.rows[0]!.sha256 === blob.sha256 &&
      Number(storedObj.rows[0]!.byte_length) === blob.byteLength,
    "blob_object_digest_conflict",
    `Existing blob_objects row for ${blob.storageKey} disagrees on sha256 or byte_length`,
    409,
  );
  await client.query(
    `INSERT INTO blob_refs (
       deployment_id, community_id, owner_kind, owner_id, owner_rev,
       sha256, cid, storage_key, pinned_permanent
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (deployment_id, community_id, owner_kind, owner_id, owner_rev, sha256)
     DO UPDATE SET
       -- A late IPFS hydration can share a locally verified artwork row.
       -- Older schemas have no picture binding and keep the usual CID update.
       cid = CASE WHEN blob_refs.owner_kind = 'artwork' AND blob_refs.cid IS NULL
                    AND blob_refs.storage_key = EXCLUDED.storage_key
                    AND to_jsonb(blob_refs)->>'picture_binding' IS NOT NULL
                  THEN NULL ELSE COALESCE(EXCLUDED.cid, blob_refs.cid) END,
       storage_key = EXCLUDED.storage_key,
       pinned_permanent = blob_refs.pinned_permanent OR EXCLUDED.pinned_permanent,
       last_accessed_at = now()`,
    [
      deploymentId,
      communityId,
      blob.ownerKind,
      blob.ownerId,
      blob.ownerRev.toString(),
      blob.sha256,
      blob.cid,
      blob.storageKey,
      blob.pinnedPermanent === true,
    ],
  );
}

async function reevaluateDependentVideosInTx(
  client: PgClient,
  deploymentId: string,
  communityId: Hex,
  backingSongPostId: Hex,
  options: {
    readonly targetHeadBlock: bigint;
    readonly postsAddress: string;
    readonly maxReconciliationVersion: bigint;
    readonly allowRewind?: boolean;
  },
): Promise<void> {
  const deps = await client.query<{ post_id: Hex }>(
    `SELECT DISTINCT pr.post_id
       FROM post_revisions pr
       JOIN posts p
         ON p.deployment_id = pr.deployment_id
        AND p.community_id = pr.community_id
        AND p.post_id = pr.post_id
        AND p.kind = 'video'
      WHERE pr.deployment_id = $1
        AND pr.community_id = $2
        AND pr.backing_song_post_id = $3
      ORDER BY pr.post_id ASC`,
    [deploymentId, communityId, backingSongPostId],
  );
  for (const row of deps.rows) {
    await recomputePostEditionSelectionInTx(client, deploymentId, communityId, row.post_id, options);
  }
}

/**
 * Fenced worker write guard: stores post_revisions hydration verification evidence only if
 * reconciliation_version matches AND the target block header AND raw log are still canonical.
 * Policy quarantine stays strictly under reducer control (workers cannot clear quarantined).
 * Display selection (posts.displayed_rev, posts.recovery_state) is updated ONLY when the
 * deployment is unfrozen and has a matching canonical applied event at or below served_block.
 * Updating a song automatically re-evaluates dependent videos referencing that backing song.
 */
export async function commitFencedHydration(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly expectedReconciliationVersion: bigint;
    readonly expectedBlockHash: Hex;
    readonly expectedTxHash: Hex;
    readonly expectedLogIndex: number;
    readonly communityId: Hex;
    readonly postId: Hex;
    readonly revision: bigint;
    readonly hydrationState: "ok" | "invalid" | "missing" | "hidden" | "suppressed";
    readonly hydrationReason: string | null;
    readonly schemaName?: string | null;
    readonly rating?: "general" | "adult" | null;
    readonly language?: string | null;
    readonly originalTitle?: string | null;
    readonly rawManifestBytes?: Buffer | null;
    readonly parsedManifestJson?: Record<string, unknown> | null;
    readonly backingSongPostId?: Hex | null;
    readonly backingSongRev?: bigint | null;
    readonly backingSongManifestSha256?: Hex | null;
    readonly backingAudioSha256?: Hex | null;
    readonly backingStartSample?: number | null;
    readonly backingDurationSamples?: number | null;
    readonly audioDurationSamples48k?: number | null;
    readonly allowsDerivatives?: boolean | null;
    readonly retryAfterMs?: number;
    readonly blobs?: readonly VerifiedBlobRefInput[];
  },
): Promise<{
  readonly applied: boolean;
  readonly displayedRev: bigint | null;
  readonly recoveryState: PostRecoveryState | null;
}> {
  return withTransaction(pool, async (client) => {
    const dep = await client.query<{
      reconciliation_version: string;
      posts_address: string;
      served_block: string | null;
      freeze_reason: string | null;
    }>(
      `SELECT reconciliation_version, posts_address, served_block, freeze_reason
         FROM deployments
        WHERE deployment_id = $1
        FOR SHARE`,
      [input.deploymentId],
    );
    if (dep.rowCount !== 1 || BigInt(dep.rows[0]!.reconciliation_version) !== input.expectedReconciliationVersion) {
      return { applied: false, displayedRev: null, recoveryState: null };
    }
    const depRow = dep.rows[0]!;
    const postsAddr = depRow.posts_address;

    const canonicalHeader = await client.query<{ block_number: string }>(
      `SELECT block_number FROM block_headers
        WHERE deployment_id = $1 AND block_hash = $2 AND canonical = TRUE`,
      [input.deploymentId, input.expectedBlockHash],
    );
    if (canonicalHeader.rowCount !== 1) return { applied: false, displayedRev: null, recoveryState: null };
    const blockNumber = canonicalHeader.rows[0]!.block_number;

    const canonicalLog = await client.query(
      `SELECT 1 FROM raw_logs
        WHERE deployment_id = $1 AND contract_address = $2 AND block_hash = $3
          AND block_number = $4 AND tx_hash = $5 AND log_index = $6 AND canonical = TRUE`,
      [input.deploymentId, postsAddr, input.expectedBlockHash, blockNumber, input.expectedTxHash, input.expectedLogIndex],
    );
    if (canonicalLog.rowCount !== 1) return { applied: false, displayedRev: null, recoveryState: null };

    // Defer updates to already-published revisions while frozen so post_revisions and posts
    // never diverge across a freeze; unpublished revisions ahead of served_block may still
    // store pre-hydration verification evidence without changing display pointers.
    if (
      depRow.freeze_reason !== null &&
      depRow.served_block !== null &&
      BigInt(blockNumber) <= BigInt(depRow.served_block)
    ) {
      return { applied: false, displayedRev: null, recoveryState: null };
    }

    // Acquire community FOR UPDATE lock BEFORE post update lock to enforce strict global
    // lock hierarchy (deployments -> communities -> posts -> leaf tables) AND serialize
    // concurrent first hydration of a song and its referencing videos so neither can miss
    // the other's committed backing state (PR2-R2 #13, Neon #3).
    const commLock = await client.query(
      `SELECT 1 FROM communities
        WHERE deployment_id = $1 AND community_id = $2
        FOR UPDATE`,
      [input.deploymentId, input.communityId],
    );
    if (commLock.rowCount !== 1) return { applied: false, displayedRev: null, recoveryState: null };

    const postLock = await client.query<{ kind: "song" | "video"; displayed_rev: string | null; recovery_state: PostRecoveryState }>(
      `SELECT kind, displayed_rev, recovery_state FROM posts
        WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3
        FOR UPDATE`,
      [input.deploymentId, input.communityId, input.postId],
    );
    if (postLock.rowCount !== 1) return { applied: false, displayedRev: null, recoveryState: null };

    const hasMetadata =
      input.schemaName !== undefined ||
      input.rating !== undefined ||
      input.language !== undefined ||
      input.originalTitle !== undefined ||
      input.rawManifestBytes !== undefined ||
      input.parsedManifestJson !== undefined ||
      input.backingSongPostId !== undefined ||
      input.backingSongRev !== undefined ||
      input.backingSongManifestSha256 !== undefined ||
      input.backingAudioSha256 !== undefined ||
      input.backingStartSample !== undefined ||
      input.backingDurationSamples !== undefined ||
      input.audioDurationSamples48k !== undefined ||
      input.allowsDerivatives !== undefined;

    const retryAfter = input.retryAfterMs ?? 0;

    const res = hasMetadata
      ? await client.query(
          `UPDATE post_revisions
              SET hydration_state = $8,
                  hydration_reason = $9,
                  schema_name = COALESCE($11, schema_name),
                  rating = COALESCE($12, rating),
                  language = COALESCE($13, language),
                  original_title = COALESCE($14, original_title),
                  raw_manifest_bytes = COALESCE($15, raw_manifest_bytes),
                  parsed_manifest_json = COALESCE($16::jsonb, parsed_manifest_json),
                  backing_song_post_id = COALESCE($17, backing_song_post_id),
                  backing_song_rev = COALESCE($18::numeric, backing_song_rev),
                  backing_song_manifest_sha256 = COALESCE($19, backing_song_manifest_sha256),
                  backing_audio_sha256 = COALESCE($20, backing_audio_sha256),
                  audio_duration_samples_48k = COALESCE($21, audio_duration_samples_48k),
                  allows_derivatives = COALESCE($22, allows_derivatives),
                  backing_start_sample = COALESCE($23, backing_start_sample),
                  backing_duration_samples = COALESCE($24, backing_duration_samples),
                  retry_after_ms = $25,
                  last_hydration_attempt_at = now()
            WHERE deployment_id = $1
              AND community_id = $2
              AND post_id = $3
              AND revision = $4
              AND block_number = $10
              AND block_hash = $5
              AND tx_hash = $6
              AND log_index = $7
              AND ($8 <> 'missing' OR hydration_state IN ('pending', 'missing'))`,
          [
            input.deploymentId,
            input.communityId,
            input.postId,
            input.revision.toString(),
            input.expectedBlockHash,
            input.expectedTxHash,
            input.expectedLogIndex,
            input.hydrationState,
            input.hydrationReason,
            blockNumber,
            input.schemaName ?? null,
            input.rating ?? null,
            input.language ?? null,
            input.originalTitle ?? null,
            input.rawManifestBytes ?? null,
            input.parsedManifestJson ? JSON.stringify(input.parsedManifestJson) : null,
            input.backingSongPostId ?? null,
            input.backingSongRev !== undefined && input.backingSongRev !== null
              ? input.backingSongRev.toString()
              : null,
            input.backingSongManifestSha256 ?? null,
            input.backingAudioSha256 ?? null,
            input.audioDurationSamples48k ?? null,
            input.allowsDerivatives ?? null,
            input.backingStartSample ?? null,
            input.backingDurationSamples ?? null,
            retryAfter,
          ],
        )
      : await client.query(
          `UPDATE post_revisions
              SET hydration_state = $8,
                  hydration_reason = $9,
                  retry_after_ms = $11,
                  last_hydration_attempt_at = now()
            WHERE deployment_id = $1
              AND community_id = $2
              AND post_id = $3
              AND revision = $4
              AND block_number = $10
              AND block_hash = $5
              AND tx_hash = $6
              AND log_index = $7
              AND ($8 <> 'missing' OR hydration_state IN ('pending', 'missing'))`,
          [
            input.deploymentId,
            input.communityId,
            input.postId,
            input.revision.toString(),
            input.expectedBlockHash,
            input.expectedTxHash,
            input.expectedLogIndex,
            input.hydrationState,
            input.hydrationReason,
            blockNumber,
            retryAfter,
          ],
        );
    if ((res.rowCount ?? 0) !== 1) {
      return { applied: false, displayedRev: null, recoveryState: null };
    }
    if (input.hydrationState !== "missing") {
      await client.query(
        `UPDATE worker_pending_jobs
            SET status = 'done', last_error = $5, updated_at = now()
          WHERE deployment_id = $1 AND job_kind = 'post_hydrate'
            AND community_id = $2 AND target_id = $3 AND target_rev = $4
            AND block_hash = $6 AND tx_hash = $7 AND log_index = $8
            AND status = 'pending'`,
        [
          input.deploymentId,
          input.communityId,
          input.postId,
          input.revision.toString(),
          input.hydrationReason,
          input.expectedBlockHash,
          input.expectedTxHash,
          input.expectedLogIndex,
        ],
      );
    } else {
      await client.query(
        `UPDATE worker_pending_jobs
            SET retry_after_ms = $5, attempts = attempts + 1, last_error = $6, updated_at = now()
          WHERE deployment_id = $1 AND job_kind = 'post_hydrate'
            AND community_id = $2 AND target_id = $3 AND target_rev = $4
            AND block_hash = $7 AND tx_hash = $8 AND log_index = $9
            AND status = 'pending'`,
        [
          input.deploymentId,
          input.communityId,
          input.postId,
          input.revision.toString(),
          retryAfter,
          input.hydrationReason,
          input.expectedBlockHash,
          input.expectedTxHash,
          input.expectedLogIndex,
        ],
      );
    }

    if (input.blobs && input.blobs.length > 0) {
      for (const blob of input.blobs) {
        await upsertVerifiedBlobInTx(client, input.deploymentId, input.communityId, blob);
      }
    }

    // Store verification evidence unconditionally when canonical, but never change display
    // pointers while frozen or ahead of the published safe head (served_block).
    if (depRow.freeze_reason !== null || depRow.served_block === null) {
      return {
        applied: true,
        displayedRev: postLock.rows[0]!.displayed_rev === null ? null : BigInt(postLock.rows[0]!.displayed_rev),
        recoveryState: postLock.rows[0]!.recovery_state,
      };
    }

    const selection = await recomputePostEditionSelectionInTx(
      client,
      input.deploymentId,
      input.communityId,
      input.postId,
      {
        targetHeadBlock: BigInt(depRow.served_block),
        postsAddress: postsAddr,
        maxReconciliationVersion: input.expectedReconciliationVersion,
      },
    );
    if (postLock.rows[0]!.kind === "song") {
      await reevaluateDependentVideosInTx(client, input.deploymentId, input.communityId, input.postId, {
        targetHeadBlock: BigInt(depRow.served_block),
        postsAddress: postsAddr,
        maxReconciliationVersion: input.expectedReconciliationVersion,
      });
    }
    return { applied: true, displayedRev: selection.displayedRev, recoveryState: selection.recoveryState };
  });
}

/**
 * Durably freezes a deployment under deployments FOR UPDATE, clears tip_watcher_state,
 * and increments reconciliation_version to fence in-flight workers.
 * When expectedReconciliationVersion, expectedProjectionVersion, expectedScannedBlock, or
 * expectedServedBlock are supplied, refuses to clobber a deployment that has already advanced
 * or recovered concurrently (PR2-R2 #6, PR2-R3 #4, Neon-R3 #2).
 */
export async function freezeDeployment(
  pool: PgPool,
  deploymentId: string,
  reason: string,
  options?: {
    readonly resumeScannedSuffix?: boolean;
    readonly scannerLease?: ScannerLease;
    readonly expectedReconciliationVersion?: bigint;
    readonly expectedProjectionVersion?: bigint;
    readonly expectedScannedBlock?: bigint | null;
    readonly expectedServedBlock?: bigint | null;
  },
): Promise<{ readonly frozen: boolean; readonly reconciliationVersion: bigint }> {
  return withScannerWrite(pool, deploymentId, options?.scannerLease, async (client) => {
    const curRes = await client.query<{
      reconciliation_version: string;
      projection_version: string;
      scanned_block: string | null;
      served_block: string | null;
    }>(
      `SELECT reconciliation_version::text AS reconciliation_version,
              projection_version::text AS projection_version,
              scanned_block::text AS scanned_block,
              served_block::text AS served_block
         FROM deployments
        WHERE deployment_id = $1
        FOR UPDATE`,
      [deploymentId],
    );
    insist(curRes.rowCount === 1, "deployment_not_found", "Unknown deployment", 404);
    const cur = curRes.rows[0]!;
    const curVer = BigInt(cur.reconciliation_version);
    const curProjVer = BigInt(cur.projection_version);
    const curScanned = cur.scanned_block === null ? null : BigInt(cur.scanned_block);
    const curServed = cur.served_block === null ? null : BigInt(cur.served_block);
    if (
      options?.expectedReconciliationVersion !== undefined &&
      curVer !== options.expectedReconciliationVersion
    ) {
      return { frozen: false, reconciliationVersion: curVer };
    }
    if (
      options?.expectedProjectionVersion !== undefined &&
      curProjVer !== options.expectedProjectionVersion
    ) {
      return { frozen: false, reconciliationVersion: curVer };
    }
    if (
      options?.expectedScannedBlock !== undefined &&
      curScanned !== options.expectedScannedBlock
    ) {
      return { frozen: false, reconciliationVersion: curVer };
    }
    if (
      options?.expectedServedBlock !== undefined &&
      curServed !== options.expectedServedBlock
    ) {
      return { frozen: false, reconciliationVersion: curVer };
    }
    const res = await client.query<{ reconciliation_version: string }>(
      `UPDATE deployments
          SET freeze_reason = $2,
              reconciliation_version = reconciliation_version + 1
        WHERE deployment_id = $1
        RETURNING reconciliation_version`,
      [deploymentId, options?.scannerLease && options.resumeScannedSuffix ? SCANNER_RESUME_PREFIX + reason : reason],
    );
    await client.query(
      `UPDATE tip_watcher_state
          SET observed_tip_block = NULL,
              observed_tip_hash = NULL,
              covered_from_block = NULL,
              last_ok_at = NULL,
              observed_at_ms = NULL,
              last_error = $2
        WHERE deployment_id = $1`,
      [deploymentId, reason],
    );
    return { frozen: true, reconciliationVersion: BigInt(res.rows[0]!.reconciliation_version) };
  });
}

/**
 * Updates tip_watcher_state fenced by reconciliation_version, unfrozen deployment state,
 * anchored served_block/hash, and monotonic pre-walk observation time so a delayed or
 * overtaken watcher pass can never renew freshness or roll back observed coverage (Finding 11).
 */
export async function updateTipWatcherState(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly expectedReconciliationVersion: bigint;
    readonly expectedServedBlock?: bigint | null;
    readonly expectedServedBlockHash?: Hex | null;
    readonly expectedPriorLastOkMs?: number | null;
    readonly observedTipBlock: bigint | null;
    readonly observedTipHash: Hex | null;
    readonly coveredFromBlock: bigint | null;
    readonly ok: boolean;
    readonly lastError: string | null;
    /** Pre-walk observation timestamp in milliseconds (used to stamp last_ok_at). */
    readonly observedAtMs?: number;
    readonly nowMs?: number;
    /** Explicit confirmation that the prior observed tip was replaced on a confirmed branch change. */
    readonly branchChanged?: boolean;
  },
): Promise<{ readonly updated: boolean; readonly reason?: string }> {
  return withTransaction(pool, async (client) => {
    const depRes = await client.query<{
      reconciliation_version: string;
      freeze_reason: string | null;
      served_block: string | null;
      served_block_hash: string | null;
    }>(
      `SELECT reconciliation_version, freeze_reason, served_block, served_block_hash
         FROM deployments
        WHERE deployment_id = $1
        FOR SHARE`,
      [input.deploymentId],
    );
    if (
      depRes.rowCount !== 1 ||
      depRes.rows[0]!.freeze_reason !== null ||
      BigInt(depRes.rows[0]!.reconciliation_version) !== input.expectedReconciliationVersion
    ) {
      return { updated: false, reason: "deployment_fenced_or_frozen" };
    }
    const dep = depRes.rows[0]!;
    if (input.expectedServedBlock !== undefined) {
      const liveServed = dep.served_block === null ? null : BigInt(dep.served_block);
      if (liveServed !== input.expectedServedBlock || dep.served_block_hash !== (input.expectedServedBlockHash ?? null)) {
        return { updated: false, reason: "served_anchor_changed" };
      }
    }

    const twRes = await client.query<{
      observed_tip_block: string | null;
      observed_at_ms: string | null;
      last_ok_ms: string | null;
    }>(
      `SELECT observed_tip_block::text AS observed_tip_block,
              observed_at_ms::text AS observed_at_ms,
              FLOOR(EXTRACT(EPOCH FROM last_ok_at) * 1000)::bigint::text AS last_ok_ms
         FROM tip_watcher_state
        WHERE deployment_id = $1
        FOR UPDATE`,
      [input.deploymentId],
    );
    if (twRes.rowCount !== 1) return { updated: false, reason: "watcher_state_missing" };
    const prevTw = twRes.rows[0]!;
    const prevLastOkMs = prevTw.last_ok_ms !== null ? Number(prevTw.last_ok_ms) : null;
    const prevObservedAtMs = prevTw.observed_at_ms !== null ? Number(prevTw.observed_at_ms) : prevLastOkMs;

    if (input.ok) {
      const stampMs = input.observedAtMs ?? input.nowMs ?? Date.now();
      const prevTipBlock = prevTw.observed_tip_block !== null ? BigInt(prevTw.observed_tip_block) : null;
      if (
        prevTipBlock !== null &&
        input.observedTipBlock !== null &&
        input.observedTipBlock < prevTipBlock &&
        input.branchChanged !== true
      ) {
        return { updated: false, reason: "tip_height_regressed" };
      }
      if (
        input.expectedPriorLastOkMs !== undefined &&
        prevLastOkMs !== null &&
        (input.expectedPriorLastOkMs === null || prevLastOkMs > input.expectedPriorLastOkMs)
      ) {
        return { updated: false, reason: "stale_watcher_pass" };
      }
      if (prevObservedAtMs !== null && stampMs < prevObservedAtMs) {
        return { updated: false, reason: "stale_watcher_observation_time" };
      }
      const tsSec = stampMs / 1000;
      await client.query(
        `UPDATE tip_watcher_state
            SET observed_tip_block = $2,
                observed_tip_hash = $3,
                covered_from_block = $4,
                last_ok_at = to_timestamp($5::double precision),
                observed_at_ms = $6,
                last_error = NULL
          WHERE deployment_id = $1`,
        [
          input.deploymentId,
          input.observedTipBlock?.toString() ?? null,
          input.observedTipHash,
          input.coveredFromBlock?.toString() ?? null,
          tsSec,
          Math.floor(stampMs),
        ],
      );
    } else {
      await client.query(
        `UPDATE tip_watcher_state
            SET last_error = $2
          WHERE deployment_id = $1`,
        [input.deploymentId, input.lastError ?? "tip_watcher_error"],
      );
    }
    return { updated: true };
  });
}

export interface PendingWorkerJobInput {
  readonly jobKind: "reconcile_block" | "config_hydrate" | "post_hydrate";
  readonly communityId: Hex;
  readonly targetId: string;
  readonly targetRev: bigint;
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  readonly txHash: Hex;
  readonly logIndex: number;
}

export interface ScannedBlockHeaderInput {
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  readonly parentHash: Hex;
  readonly blockTimestampSec: number;
}

export interface ScannedRawLogInput {
  readonly contractAddress: Address;
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  readonly parentHash: Hex;
  readonly txHash: Hex;
  readonly txIndex: number;
  readonly logIndex: number;
  readonly topic0: Hex;
  readonly topics: readonly Hex[];
  readonly dataHex: Hex;
}

export interface ScannedRangeInput {
  readonly contractAddress: Address;
  readonly fromBlock: bigint;
  readonly toBlock: bigint;
  readonly fromBlockHash: Hex;
  readonly toBlockHash: Hex;
  readonly logCount: number;
}

/**
 * Atomically commits canonical headers, raw logs, and contiguous scan ranges and
 * advances deployments.scanned_block / scanned_block_hash under deployments FOR UPDATE.
 */
export async function commitScannedBlockBatch(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly scannerLease?: ScannerLease;
    readonly expectedReconciliationVersion: bigint;
    readonly recoveryPhase?: "recovery_backfilling" | "recovery_validating";
    readonly headers: readonly ScannedBlockHeaderInput[];
    readonly rawLogs: readonly ScannedRawLogInput[];
    readonly scanRanges: readonly ScannedRangeInput[];
    readonly pendingJobs?: readonly PendingWorkerJobInput[];
    /** Recovery-only flag allowing fenced batch commits while frozen during same-hash repair. */
    readonly allowWhileFrozen?: boolean;
  },
): Promise<{ readonly scannedBlock: bigint; readonly scannedBlockHash: Hex }> {
  insist(input.headers.length > 0, "empty_scanned_batch", "Scanned batch requires at least one header");
  return withScannerWrite(pool, input.deploymentId, input.scannerLease, async (client) => {
    const depRes = await client.query<{
      directory_address: string;
      posts_address: string;
      directory_start_block: string;
      posts_start_block: string;
      reconciliation_version: string;
      scanned_block: string | null;
      scanned_block_hash: string | null;
      freeze_reason: string | null;
    }>(
      `SELECT directory_address, posts_address, directory_start_block, posts_start_block,
              reconciliation_version, scanned_block, scanned_block_hash, freeze_reason
         FROM deployments
        WHERE deployment_id = $1
        FOR UPDATE`,
      [input.deploymentId],
    );
    insist(depRes.rowCount === 1, "deployment_not_found", "Unknown deployment", 404);
    const dep = depRes.rows[0]!;
    if (input.allowWhileFrozen !== true) {
      insist(dep.freeze_reason === null, "deployment_frozen", `Deployment frozen: ${dep.freeze_reason}`, 503);
    }
    insist(
      BigInt(dep.reconciliation_version) === input.expectedReconciliationVersion,
      "reconciliation_version_mismatch",
      "Expected reconciliation_version does not match live deployment",
      409,
    );

    const dirStart = BigInt(dep.directory_start_block);
    const postsStart = BigInt(dep.posts_start_block);
    const admittedStart = dirStart < postsStart ? dirStart : postsStart;

    // Verify headers are strictly ascending, contiguous, and parent-linked.
    const sortedHeaders = [...input.headers].sort((a, b) =>
      a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : 0,
    );
    const firstHdr = sortedHeaders[0]!;
    const lastHdr = sortedHeaders[sortedHeaders.length - 1]!;
    if (dep.scanned_block === null) {
      insist(
        firstHdr.blockNumber === admittedStart,
        "scan_batch_start_mismatch",
        `Initial scan batch must start at admittedStart ${admittedStart}, got ${firstHdr.blockNumber}`,
        409,
      );
    } else {
      const curScanned = BigInt(dep.scanned_block);
      insist(
        firstHdr.blockNumber === curScanned + 1n && firstHdr.parentHash === dep.scanned_block_hash,
        "scan_batch_parent_mismatch",
        `Scan batch first header ${firstHdr.blockNumber} does not link to scanned_block ${curScanned}`,
        409,
      );
    }
    const headerByHeight = new Map<string, ScannedBlockHeaderInput>();
    for (let i = 0; i < sortedHeaders.length; i++) {
      const hdr = sortedHeaders[i]!;
      requireBytes32(hdr.blockHash, "header.blockHash");
      requireBytes32(hdr.parentHash, "header.parentHash");
      if (i > 0) {
        const prev = sortedHeaders[i - 1]!;
        insist(
          hdr.blockNumber === prev.blockNumber + 1n && hdr.parentHash === prev.blockHash,
          "scan_batch_header_gap",
          `Non-contiguous or unlinked header at ${hdr.blockNumber}`,
          409,
        );
      }
      headerByHeight.set(hdr.blockNumber.toString(), hdr);
    }

    for (const hdr of sortedHeaders) {
      const insHdr = await client.query(
        `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
         VALUES ($1,$2,$3,$4,$5,TRUE)
         ON CONFLICT (deployment_id, block_hash) DO UPDATE
           SET canonical = TRUE
          WHERE block_headers.block_number = EXCLUDED.block_number
            AND block_headers.parent_hash = EXCLUDED.parent_hash
            AND block_headers.block_timestamp = EXCLUDED.block_timestamp`,
        [
          input.deploymentId,
          hdr.blockNumber.toString(),
          hdr.blockHash,
          hdr.parentHash,
          hdr.blockTimestampSec,
        ],
      );
      insist(
        insHdr.rowCount === 1,
        "scan_header_conflict",
        `Conflicting attributes for existing block_hash ${hdr.blockHash}`,
        409,
      );
    }

    const validContracts = new Set([dep.directory_address, dep.posts_address]);
    for (const log of input.rawLogs) {
      insist(validContracts.has(log.contractAddress), "scan_log_unknown_contract", "Log contract mismatch", 409);
      const hdr = headerByHeight.get(log.blockNumber.toString());
      insist(
        hdr !== undefined && hdr.blockHash === log.blockHash && hdr.parentHash === log.parentHash,
        "scan_log_header_mismatch",
        `Log ${log.txHash}:${log.logIndex} does not match canonical batch header at ${log.blockNumber}`,
        409,
      );
      const insLog = await client.query(
        `INSERT INTO raw_logs (
           deployment_id, contract_address, block_hash, tx_hash, log_index,
           block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,TRUE)
         ON CONFLICT (deployment_id, contract_address, block_hash, tx_hash, log_index)
         DO UPDATE SET canonical = TRUE
          WHERE raw_logs.block_number = EXCLUDED.block_number
            AND raw_logs.parent_hash = EXCLUDED.parent_hash
            AND raw_logs.tx_index = EXCLUDED.tx_index
            AND raw_logs.topic0 = EXCLUDED.topic0
            AND raw_logs.topics_json = EXCLUDED.topics_json
            AND raw_logs.data_hex = EXCLUDED.data_hex`,
        [
          input.deploymentId,
          log.contractAddress,
          log.blockHash,
          log.txHash,
          log.logIndex,
          log.blockNumber.toString(),
          log.parentHash,
          log.txIndex,
          log.topic0,
          JSON.stringify(log.topics),
          log.dataHex,
        ],
      );
      insist(
        insLog.rowCount === 1,
        "scan_log_conflict",
        `Conflicting attributes for existing raw_log ${log.txHash}:${log.logIndex}`,
        409,
      );
    }

    for (const range of input.scanRanges) {
      insist(validContracts.has(range.contractAddress), "scan_range_unknown_contract", "Range contract mismatch", 409);
      insist(range.fromBlock <= range.toBlock && range.logCount >= 0, "invalid_scan_range", "Invalid scan range", 409);
      const fromHdr = headerByHeight.get(range.fromBlock.toString());
      const toHdr = headerByHeight.get(range.toBlock.toString());
      insist(
        fromHdr !== undefined &&
          fromHdr.blockHash === range.fromBlockHash &&
          toHdr !== undefined &&
          toHdr.blockHash === range.toBlockHash,
        "scan_range_boundary_mismatch",
        `Scan range [${range.fromBlock}, ${range.toBlock}] boundary hash mismatch`,
        409,
      );
      await client.query(
        `INSERT INTO scan_ranges (
           deployment_id, contract_address, from_block, to_block,
           from_block_hash, to_block_hash, log_count, canonical
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE)
         ON CONFLICT (deployment_id, contract_address, from_block, to_block, to_block_hash)
         DO UPDATE SET canonical = TRUE, log_count = EXCLUDED.log_count`,
        [
          input.deploymentId,
          range.contractAddress,
          range.fromBlock.toString(),
          range.toBlock.toString(),
          range.fromBlockHash,
          range.toBlockHash,
          range.logCount,
        ],
      );
    }

    // Verify complete canonical scan_ranges integrity for every started contract through lastHdr.
    for (const [contractAddr, contractStart] of [
      [dep.directory_address, dirStart],
      [dep.posts_address, postsStart],
    ] as const) {
      const check = await inspectCanonicalScanRangesInTx(client, input.deploymentId, contractAddr, contractStart);
      if (!check.ok) {
        throw new AggregateError(check.code, check.message, 409);
      }
      if (lastHdr.blockNumber >= contractStart) {
        insist(
          check.covered !== null && check.covered >= lastHdr.blockNumber,
          "scan_range_coverage_gap",
          `Incomplete scan_ranges coverage for ${contractAddr}: covered=${check.covered ?? "none"}, target=${lastHdr.blockNumber}`,
          409,
        );
      }
    }

    if (input.pendingJobs && input.pendingJobs.length > 0) {
      for (const job of input.pendingJobs) {
        await client.query(
          `INSERT INTO worker_pending_jobs (
             deployment_id, job_kind, community_id, target_id, target_rev,
             block_number, block_hash, tx_hash, log_index, status
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending')
           ON CONFLICT (deployment_id, job_kind, community_id, target_id, target_rev, block_hash, tx_hash, log_index)
           DO UPDATE SET status = CASE WHEN worker_pending_jobs.status = 'orphaned' THEN 'pending' ELSE worker_pending_jobs.status END,
                         updated_at = now()`,
          [
            input.deploymentId,
            job.jobKind,
            job.communityId,
            job.targetId,
            job.targetRev.toString(),
            job.blockNumber.toString(),
            job.blockHash,
            job.txHash,
            job.logIndex,
          ],
        );
      }
    }

    await client.query(
      `UPDATE deployments
          SET scanned_block = $2,
              scanned_block_hash = $3,
              freeze_reason = COALESCE($4::text, freeze_reason)
        WHERE deployment_id = $1`,
      [input.deploymentId, lastHdr.blockNumber.toString(), lastHdr.blockHash,
        input.allowWhileFrozen && input.scannerLease ? input.recoveryPhase ?? null : null],
    );
    return { scannedBlock: lastHdr.blockNumber, scannedBlockHash: lastHdr.blockHash };
  });
}

/**
 * Verifies persisted canonical block_headers chain and scan_ranges coverage integrity
 * for every started contract through targetBlock (used on idle cycles & recovery checks).
 */
export async function verifyPersistedCoverageIntegrity(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly targetBlockNumber: bigint;
    readonly targetBlockHash: Hex;
  },
): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string }> {
  return withTransaction(pool, async (client) => {
    const depRes = await client.query<{
      directory_address: string;
      posts_address: string;
      directory_start_block: string;
      posts_start_block: string;
      scanned_block: string | null;
      scanned_block_hash: string | null;
    }>(
      `SELECT directory_address, posts_address, directory_start_block, posts_start_block,
              scanned_block, scanned_block_hash
         FROM deployments
        WHERE deployment_id = $1`,
      [input.deploymentId],
    );
    if (depRes.rowCount !== 1) {
      return { ok: false, code: "deployment_not_found", message: "Unknown deployment" };
    }
    const dep = depRes.rows[0]!;
    const dirStart = BigInt(dep.directory_start_block);
    const postsStart = BigInt(dep.posts_start_block);
    const earliestStart = dirStart < postsStart ? dirStart : postsStart;
    if (dep.scanned_block === null || dep.scanned_block_hash === null) {
      if (input.targetBlockNumber >= earliestStart) {
        return { ok: false, code: "scan_range_coverage_gap", message: "No scanned block recorded" };
      }
      return { ok: true };
    }
    const scannedHeight = BigInt(dep.scanned_block);
    if (scannedHeight < input.targetBlockNumber) {
      return { ok: false, code: "scan_range_coverage_gap", message: "Persisted scanned_block lags target" };
    }
    const chainOk = await verifyCanonicalHeaderChainInTx(
      client,
      input.deploymentId,
      earliestStart,
      null,
      input.targetBlockNumber,
      input.targetBlockHash,
    );
    if (!chainOk) {
      return { ok: false, code: "canonical_header_coverage_break", message: "Canonical header chain broken" };
    }
    for (const [addr, start] of [
      [dep.directory_address, dirStart],
      [dep.posts_address, postsStart],
    ] as const) {
      const check = await inspectCanonicalScanRangesInTx(client, input.deploymentId, addr, start);
      if (!check.ok) {
        return { ok: false, code: check.code, message: check.message };
      }
      if (input.targetBlockNumber >= start && (check.covered === null || check.covered < input.targetBlockNumber)) {
        return {
          ok: false,
          code: "scan_range_coverage_gap",
          message: `Missing canonical scan_ranges coverage for ${addr}`,
        };
      }
    }
    return { ok: true };
  });
}

/**
 * Shared transactional helper aligning all canonical scan_ranges, block_headers, raw_logs,
 * pending worker jobs, and proof authority baselines cleanly to a common cutoff block,
 * preserving superseded evidence rows (canonical = FALSE) and splitting any crossing
 * scan_range into its exact verified [from_block .. cutoffBlock] prefix (PR2-R3 #2, #11).
 */
async function alignCanonicalCoverageToCutoffInTx(
  client: PgClient,
  deploymentId: string,
  cutoffBlock: bigint,
  cutoffBlockHash: string,
  jobReason: string,
): Promise<void> {
  const cutoffStr = cutoffBlock.toString();

  // First trim any canonical scan_ranges that cross cutoffBlock into their verified retained
  // prefix [from_block .. cutoffBlock] using canonical raw_logs counts, while marking the
  // original crossing range non-canonical to preserve evidence.
  const crossingRanges = await client.query<{
    contract_address: string;
    from_block: string;
    to_block: string;
    from_block_hash: string;
    to_block_hash: string;
  }>(
    `SELECT contract_address, from_block::text AS from_block, to_block::text AS to_block,
            from_block_hash, to_block_hash
       FROM scan_ranges
      WHERE deployment_id = $1
        AND canonical = TRUE
        AND to_block > $2
      ORDER BY contract_address ASC, from_block ASC`,
    [deploymentId, cutoffStr],
  );
  for (const r of crossingRanges.rows) {
    await client.query(
      `UPDATE scan_ranges
          SET canonical = FALSE
        WHERE deployment_id = $1
          AND contract_address = $2
          AND from_block = $3
          AND to_block = $4
          AND to_block_hash = $5`,
      [deploymentId, r.contract_address, r.from_block, r.to_block, r.to_block_hash],
    );
    if (BigInt(r.from_block) <= cutoffBlock) {
      const cntRes = await client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
           FROM raw_logs
          WHERE deployment_id = $1
            AND contract_address = $2
            AND canonical = TRUE
            AND block_number >= $3
            AND block_number <= $4`,
        [deploymentId, r.contract_address, r.from_block, cutoffStr],
      );
      const exactCount = Number(cntRes.rows[0]!.cnt);
      await client.query(
        `INSERT INTO scan_ranges (
           deployment_id, contract_address, from_block, to_block,
           from_block_hash, to_block_hash, log_count, canonical
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE)
         ON CONFLICT (deployment_id, contract_address, from_block, to_block, to_block_hash)
         DO UPDATE SET from_block_hash = EXCLUDED.from_block_hash,
                       log_count = EXCLUDED.log_count,
                       canonical = TRUE`,
        [
          deploymentId,
          r.contract_address,
          r.from_block,
          cutoffStr,
          r.from_block_hash,
          cutoffBlockHash,
          exactCount,
        ],
      );
    }
  }

  await client.query(
    `UPDATE block_headers
        SET canonical = FALSE
      WHERE deployment_id = $1 AND block_number > $2 AND canonical = TRUE`,
    [deploymentId, cutoffStr],
  );
  await client.query(
    `UPDATE raw_logs
        SET canonical = FALSE
      WHERE deployment_id = $1 AND block_number > $2 AND canonical = TRUE`,
    [deploymentId, cutoffStr],
  );
  await client.query(
    `UPDATE worker_pending_jobs
        SET status = 'orphaned', last_error = $3, updated_at = now()
      WHERE deployment_id = $1 AND block_number > $2 AND status <> 'orphaned'`,
    [deploymentId, cutoffStr, jobReason],
  );
  await client.query(
    `DELETE FROM proof_authority_baselines pab
      WHERE pab.deployment_id = $1
        AND (
          pab.block_number > $2
          OR (
            pab.block_hash IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM block_headers bh
               WHERE bh.deployment_id = pab.deployment_id
                 AND bh.block_number = pab.block_number
                 AND bh.block_hash = pab.block_hash
                 AND bh.canonical = TRUE
            )
          )
        )`,
    [deploymentId, cutoffStr],
  );
}

/**
 * Fenced recovery completion: atomically refreshes HNS registry validity and clears
 * freeze_reason = NULL strictly under deployments FOR UPDATE when reconciliation_version,
 * frozen state, expected authorized served head, and persisted coverage integrity all match
 * (Finding 10, PR2-R3 #3, PR2-R3 #5).
 */
export async function unfreezeDeploymentAfterRecovery(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly scannerLease?: ScannerLease;
    readonly expectedReconciliationVersion: bigint;
    readonly expectedServedBlock?: bigint | null;
    readonly expectedServedBlockHash?: Hex | null;
    readonly registryValidity?: ReadonlyMap<string, boolean>;
  },
): Promise<{ readonly unfrozen: boolean; readonly reconciliationVersion: bigint }> {
  return withScannerWrite(pool, input.deploymentId, input.scannerLease, async (client) => {
    const depRes = await client.query<{
      directory_address: string;
      posts_address: string;
      directory_start_block: string;
      posts_start_block: string;
      reconciliation_version: string;
      scanned_block: string | null;
      scanned_block_hash: string | null;
      served_block: string | null;
      served_block_hash: string | null;
      freeze_reason: string | null;
    }>(
      `SELECT directory_address, posts_address, directory_start_block, posts_start_block,
              reconciliation_version, scanned_block, scanned_block_hash,
              served_block, served_block_hash, freeze_reason
         FROM deployments
        WHERE deployment_id = $1
        FOR UPDATE`,
      [input.deploymentId],
    );
    insist(depRes.rowCount === 1, "deployment_not_found", "Unknown deployment", 404);
    const dep = depRes.rows[0]!;
    insist(dep.freeze_reason !== null, "deployment_not_frozen", "Deployment is not frozen", 409);
    insist(
      BigInt(dep.reconciliation_version) === input.expectedReconciliationVersion,
      "reconciliation_version_mismatch",
      "Expected reconciliation_version changed before unfreeze",
      409,
    );
    if (input.expectedServedBlock !== undefined) {
      const actualServed = dep.served_block === null ? null : BigInt(dep.served_block);
      insist(
        actualServed === input.expectedServedBlock,
        "served_head_changed_during_recovery",
        "Persisted served_block disagrees with authorized recovery head",
        409,
      );
    }
    if (input.expectedServedBlockHash !== undefined) {
      insist(
        dep.served_block_hash === input.expectedServedBlockHash,
        "served_head_changed_during_recovery",
        "Persisted served_block_hash disagrees with authorized recovery head",
        409,
      );
    }
    const dirStart = BigInt(dep.directory_start_block);
    const postsStart = BigInt(dep.posts_start_block);
    const earliestStart = dirStart < postsStart ? dirStart : postsStart;
    if (dep.scanned_block !== null && dep.scanned_block_hash !== null) {
      const scannedNum = BigInt(dep.scanned_block);
      const chainOk = await verifyCanonicalHeaderChainInTx(
        client,
        input.deploymentId,
        earliestStart,
        null,
        scannedNum,
        dep.scanned_block_hash,
      );
      insist(chainOk, "canonical_header_coverage_break", "Cannot unfreeze with broken canonical header chain", 409);
      for (const [addr, start] of [
        [dep.directory_address, dirStart],
        [dep.posts_address, postsStart],
      ] as const) {
        const check = await inspectCanonicalScanRangesInTx(client, input.deploymentId, addr, start);
        insist(check.ok, check.ok ? "ok" : check.code, check.ok ? "" : check.message, 409);
        if (scannedNum >= start) {
          insist(
            check.covered !== null && check.covered >= scannedNum,
            "scan_range_coverage_gap",
            `Cannot unfreeze with incomplete scan_ranges for ${addr}`,
            409,
          );
        }
      }
    }
    if (input.registryValidity !== undefined) {
      const rows = await client.query<{ community_id: Hex; hns_registry: string }>(
        `SELECT community_id, hns_registry
           FROM communities
          WHERE deployment_id = $1 AND hns_registry IS NOT NULL
          ORDER BY community_id ASC
          FOR UPDATE`,
        [input.deploymentId],
      );
      for (const row of rows.rows) {
        const valid = input.registryValidity.get(row.hns_registry.toLowerCase()) === true;
        await client.query(
          `UPDATE communities SET hns_registry_valid = $3
            WHERE deployment_id = $1 AND community_id = $2`,
          [input.deploymentId, row.community_id, valid],
        );
      }
    }
    await client.query(
      `UPDATE deployments
          SET freeze_reason = NULL
        WHERE deployment_id = $1 AND reconciliation_version = $2`,
      [input.deploymentId, input.expectedReconciliationVersion.toString()],
    );
    return { unfrozen: true, reconciliationVersion: input.expectedReconciliationVersion };
  });
}

/**
 * Recovery-only helper (PR2-R2 #1, PR2-R3 #6, PR2-R3 #11): while a deployment remains frozen,
 * discards suspect unserved scanned/reconciled coverage, headers, raw logs, staged unserved
 * revisions, and pending jobs strictly above served_block (preserving any crossing range's
 * verified prefix up to served_block and clearing orphaned baselines when served_block IS NULL),
 * clamping BOTH reconciled_block and scanned_block back to served_block and bumping
 * reconciliation_version so recovery can refetch and reconcile cleanly before unfreezing.
 */
export async function resetUnservedScannedSuffixFenced(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly scannerLease?: ScannerLease;
    readonly expectedReconciliationVersion: bigint;
    readonly nextFreezeReason?: string;
  },
): Promise<{
  readonly reconciliationVersion: bigint;
  readonly scannedBlock: bigint | null;
  readonly scannedBlockHash: Hex | null;
}> {
  return withScannerWrite(pool, input.deploymentId, input.scannerLease, async (client) => {
    const depRes = await client.query<{
      reconciliation_version: string;
      served_block: string | null;
      served_block_hash: Hex | null;
      served_block_ts: string | null;
      scanned_block: string | null;
      freeze_reason: string | null;
    }>(
      `SELECT reconciliation_version::text AS reconciliation_version,
              served_block::text AS served_block,
              served_block_hash,
              served_block_ts::text AS served_block_ts,
              scanned_block::text AS scanned_block,
              freeze_reason
         FROM deployments
        WHERE deployment_id = $1
        FOR UPDATE`,
      [input.deploymentId],
    );
    insist(depRes.rowCount === 1, "deployment_not_found", "Unknown deployment", 404);
    const dep = depRes.rows[0]!;
    insist(dep.freeze_reason !== null, "deployment_not_frozen", "Unserved suffix reset requires frozen deployment", 409);
    insist(
      BigInt(dep.reconciliation_version) === input.expectedReconciliationVersion,
      "reconciliation_version_mismatch",
      "Expected reconciliation_version changed before unserved suffix reset",
      409,
    );

    const cutoffStr = dep.served_block ?? "-1";

    // Clean any unserved projection checkpoints above served_block (e.g. if reconciled_block > served_block).
    await client.query(
      `DELETE FROM projection_applied_events
        WHERE deployment_id = $1 AND block_number > $2`,
      [input.deploymentId, cutoffStr],
    );

    // Align headers, raw_logs, scan_ranges (preserving crossing prefixes up to served_block!),
    // pending jobs, and baselines cleanly to served_block.
    if (dep.served_block !== null && dep.served_block_hash !== null) {
      await alignCanonicalCoverageToCutoffInTx(
        client,
        input.deploymentId,
        BigInt(dep.served_block),
        dep.served_block_hash,
        "recovery_suffix_reset",
      );
    } else {
      await client.query(
        `UPDATE block_headers
            SET canonical = FALSE
          WHERE deployment_id = $1 AND canonical = TRUE`,
        [input.deploymentId],
      );
      await client.query(
        `UPDATE raw_logs
            SET canonical = FALSE
          WHERE deployment_id = $1 AND canonical = TRUE`,
        [input.deploymentId],
      );
      await client.query(
        `UPDATE scan_ranges
            SET canonical = FALSE
          WHERE deployment_id = $1 AND canonical = TRUE`,
        [input.deploymentId],
      );
      await client.query(
        `UPDATE worker_pending_jobs
            SET status = 'orphaned', last_error = 'recovery_suffix_reset', updated_at = now()
          WHERE deployment_id = $1 AND status <> 'orphaned'`,
        [input.deploymentId],
      );
    }

    // Clean any unserved post_revisions/posts and config_revisions strictly above served_block.
    const unservedPosts = await client.query<{ community_id: Hex; post_id: Hex }>(
      `SELECT DISTINCT community_id, post_id FROM post_revisions
        WHERE deployment_id = $1 AND block_number > $2`,
      [input.deploymentId, cutoffStr],
    );
    for (const { community_id: commId, post_id: postId } of unservedPosts.rows) {
      await client.query(
        `DELETE FROM blob_refs
          WHERE deployment_id = $1 AND community_id = $2 AND owner_id = $3
            AND owner_kind IN ('post_manifest', 'audio', 'lyrics', 'video', 'artwork')
            AND owner_rev IN (
              SELECT revision FROM post_revisions
               WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND block_number > $4
            )`,
        [input.deploymentId, commId, postId, cutoffStr],
      );
      const surv = await client.query<{ max_rev: string | null }>(
        `SELECT MAX(revision)::text AS max_rev FROM post_revisions
          WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND block_number <= $4`,
        [input.deploymentId, commId, postId, cutoffStr],
      );
      if (surv.rows[0]?.max_rev === null || surv.rows[0]?.max_rev === undefined) {
        await client.query(
          `DELETE FROM post_revisions WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
          [input.deploymentId, commId, postId],
        );
        await client.query(
          `DELETE FROM posts WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
          [input.deploymentId, commId, postId],
        );
      } else {
        await client.query(
          `UPDATE posts SET chain_latest_rev = $4
            WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
          [input.deploymentId, commId, postId, surv.rows[0]!.max_rev],
        );
        await client.query(
          `DELETE FROM post_revisions
            WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND block_number > $4`,
          [input.deploymentId, commId, postId, cutoffStr],
        );
      }
    }
    await client.query(
      `DELETE FROM blob_refs
        WHERE deployment_id = $1 AND owner_kind = 'config'
          AND (community_id, owner_rev) IN (
            SELECT community_id, config_revision FROM config_revisions
             WHERE deployment_id = $1 AND block_number > $2
          )`,
      [input.deploymentId, cutoffStr],
    );
    await client.query(
      `DELETE FROM publisher_revocations
        WHERE deployment_id = $1
          AND (community_id, authorized_config_rev) IN (
            SELECT community_id, config_revision FROM config_revisions
             WHERE deployment_id = $1 AND block_number > $2
          )`,
      [input.deploymentId, cutoffStr],
    );
    await client.query(
      `DELETE FROM config_revisions WHERE deployment_id = $1 AND block_number > $2`,
      [input.deploymentId, cutoffStr],
    );
    if (dep.served_block === null) {
      await client.query(
        `DELETE FROM proof_authority_baselines WHERE deployment_id = $1`,
        [input.deploymentId],
      );
      await client.query(
        `DELETE FROM proof_authorities WHERE deployment_id = $1`,
        [input.deploymentId],
      );
    }

    const upd = await client.query<{ reconciliation_version: string }>(
      `UPDATE deployments
          SET scanned_block = served_block,
              scanned_block_hash = served_block_hash,
              reconciled_block = served_block,
              reconciled_block_hash = served_block_hash,
              reconciled_block_ts = served_block_ts,
              freeze_reason = COALESCE($3::text, freeze_reason),
              reconciliation_version = reconciliation_version + 1
        WHERE deployment_id = $1 AND reconciliation_version = $2
        RETURNING reconciliation_version`,
      [input.deploymentId, input.expectedReconciliationVersion.toString(), input.nextFreezeReason ?? null],
    );
    insist(upd.rowCount === 1, "reconciliation_version_mismatch", "Lost fence during unserved suffix reset", 409);
    return {
      reconciliationVersion: BigInt(upd.rows[0]!.reconciliation_version),
      scannedBlock: dep.served_block === null ? null : BigInt(dep.served_block),
      scannedBlockHash: dep.served_block_hash,
    };
  });
}

/**
 * Records retry backoff on a pending config_revisions row after a transient operational error
 * (IPFS/backup/DB) inside ONE transaction strictly fenced to reconciliation_version, canonical
 * block/log identity, and missing/pending state so a delayed failure can never defer a
 * replacement branch's job or overwrite completed work (PR2-R2 #12).
 */
export async function deferConfigHydrationRetry(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly expectedReconciliationVersion: bigint;
    readonly expectedBlockHash: Hex;
    readonly expectedTxHash: Hex;
    readonly expectedLogIndex: number;
    readonly communityId: Hex;
    readonly configRevision: bigint;
    readonly retryAfterMs: number;
    readonly lastError: string;
  },
): Promise<{ readonly deferred: boolean }> {
  return withTransaction(pool, async (client) => {
    const dep = await client.query<{ reconciliation_version: string; directory_address: string }>(
      `SELECT reconciliation_version::text AS reconciliation_version, directory_address
         FROM deployments WHERE deployment_id = $1 FOR SHARE`,
      [input.deploymentId],
    );
    if (dep.rowCount !== 1 || BigInt(dep.rows[0]!.reconciliation_version) !== input.expectedReconciliationVersion) {
      return { deferred: false };
    }
    const canon = await client.query<{ block_number: string }>(
      `SELECT bh.block_number::text AS block_number
         FROM block_headers bh
         JOIN raw_logs rl
           ON rl.deployment_id = bh.deployment_id
          AND rl.contract_address = $3
          AND rl.block_hash = bh.block_hash
          AND rl.block_number = bh.block_number
          AND rl.tx_hash = $4
          AND rl.log_index = $5
          AND rl.canonical = TRUE
        WHERE bh.deployment_id = $1 AND bh.block_hash = $2 AND bh.canonical = TRUE`,
      [
        input.deploymentId,
        input.expectedBlockHash,
        dep.rows[0]!.directory_address,
        input.expectedTxHash,
        input.expectedLogIndex,
      ],
    );
    if (canon.rowCount !== 1) return { deferred: false };
    const cfgUpd = await client.query(
      `UPDATE config_revisions
          SET retry_after_ms = $4,
              last_hydration_attempt_at = now()
        WHERE deployment_id = $1 AND community_id = $2 AND config_revision = $3
          AND block_hash = $5 AND tx_hash = $6 AND log_index = $7
          AND validation_state = 'missing'`,
      [
        input.deploymentId,
        input.communityId,
        input.configRevision.toString(),
        Math.floor(input.retryAfterMs),
        input.expectedBlockHash,
        input.expectedTxHash,
        input.expectedLogIndex,
      ],
    );
    if ((cfgUpd.rowCount ?? 0) !== 1) return { deferred: false };
    await client.query(
      `UPDATE worker_pending_jobs
          SET retry_after_ms = $4, attempts = attempts + 1, last_error = $5, updated_at = now()
        WHERE deployment_id = $1 AND job_kind = 'config_hydrate'
          AND community_id = $2 AND target_rev = $3
          AND block_hash = $6 AND tx_hash = $7 AND log_index = $8
          AND status = 'pending'`,
      [
        input.deploymentId,
        input.communityId,
        input.configRevision.toString(),
        Math.floor(input.retryAfterMs),
        input.lastError,
        input.expectedBlockHash,
        input.expectedTxHash,
        input.expectedLogIndex,
      ],
    );
    return { deferred: true };
  });
}

/**
 * Records retry backoff on a pending/missing post_revisions row inside ONE transaction
 * strictly fenced to reconciliation_version, canonical block/log identity, and
 * pending/missing state (PR2-R2 #12).
 */
export async function deferPostHydrationRetry(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly expectedReconciliationVersion: bigint;
    readonly expectedBlockHash: Hex;
    readonly expectedTxHash: Hex;
    readonly expectedLogIndex: number;
    readonly communityId: Hex;
    readonly postId: Hex;
    readonly revision: bigint;
    readonly retryAfterMs: number;
    readonly lastError: string;
  },
): Promise<{ readonly deferred: boolean }> {
  return withTransaction(pool, async (client) => {
    const dep = await client.query<{ reconciliation_version: string; posts_address: string }>(
      `SELECT reconciliation_version::text AS reconciliation_version, posts_address
         FROM deployments WHERE deployment_id = $1 FOR SHARE`,
      [input.deploymentId],
    );
    if (dep.rowCount !== 1 || BigInt(dep.rows[0]!.reconciliation_version) !== input.expectedReconciliationVersion) {
      return { deferred: false };
    }
    const canon = await client.query<{ block_number: string }>(
      `SELECT bh.block_number::text AS block_number
         FROM block_headers bh
         JOIN raw_logs rl
           ON rl.deployment_id = bh.deployment_id
          AND rl.contract_address = $3
          AND rl.block_hash = bh.block_hash
          AND rl.block_number = bh.block_number
          AND rl.tx_hash = $4
          AND rl.log_index = $5
          AND rl.canonical = TRUE
        WHERE bh.deployment_id = $1 AND bh.block_hash = $2 AND bh.canonical = TRUE`,
      [
        input.deploymentId,
        input.expectedBlockHash,
        dep.rows[0]!.posts_address,
        input.expectedTxHash,
        input.expectedLogIndex,
      ],
    );
    if (canon.rowCount !== 1) return { deferred: false };
    const postUpd = await client.query(
      `UPDATE post_revisions
          SET retry_after_ms = $5,
              last_hydration_attempt_at = now()
        WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND revision = $4
          AND block_hash = $6 AND tx_hash = $7 AND log_index = $8
          AND hydration_state IN ('pending', 'missing')`,
      [
        input.deploymentId,
        input.communityId,
        input.postId,
        input.revision.toString(),
        Math.floor(input.retryAfterMs),
        input.expectedBlockHash,
        input.expectedTxHash,
        input.expectedLogIndex,
      ],
    );
    if ((postUpd.rowCount ?? 0) !== 1) return { deferred: false };
    await client.query(
      `UPDATE worker_pending_jobs
          SET retry_after_ms = $5, attempts = attempts + 1, last_error = $6, updated_at = now()
        WHERE deployment_id = $1 AND job_kind = 'post_hydrate'
          AND community_id = $2 AND target_id = $3 AND target_rev = $4
          AND block_hash = $7 AND tx_hash = $8 AND log_index = $9
          AND status = 'pending'`,
      [
        input.deploymentId,
        input.communityId,
        input.postId,
        input.revision.toString(),
        Math.floor(input.retryAfterMs),
        input.lastError,
        input.expectedBlockHash,
        input.expectedTxHash,
        input.expectedLogIndex,
      ],
    );
    return { deferred: true };
  });
}

/**
 * Registers a community inside publishSafeStateAndResolveHolds from paired canonical
 * CommunityRegistered and CommunityBound logs in the same transaction, verifying
 * communityId === communityIdFor(ctx.chainId, communityKey).
 */
export async function applyCommunityRegistrationInTx(
  ctx: SafeReductionContext,
  input: {
    readonly blockHash: Hex;
    readonly txHash: Hex;
    readonly registeredLogIndex: number;
    readonly boundLogIndex: number;
    readonly blockNumber: bigint;
    readonly communityId: Hex;
    readonly communityKey: Hex;
    readonly installationId: Hex;
  },
): Promise<{ readonly applied: boolean }> {
  const derivedId = communityIdFor(ctx.chainId, input.communityKey);
  insist(
    derivedId === input.communityId,
    "community_identity_mismatch",
    `CommunityBound communityKey derives ${derivedId}, not ${input.communityId}`,
    409,
  );
  const effectJson = {
    communityKey: input.communityKey,
    installationId: input.installationId,
    registeredLogIndex: input.registeredLogIndex,
  };
  const check = await verifyCanonicalLogAndReplay(ctx, {
    contractAddress: ctx.directoryAddress,
    blockNumber: input.blockNumber,
    blockHash: input.blockHash,
    txHash: input.txHash,
    logIndex: input.boundLogIndex,
    eventKind: "community_registered",
    communityId: input.communityId,
    targetId: null,
    effectJson,
    expectedTopic0: DIRECTORY_EVENT_TOPICS.CommunityBound,
  });
  if (check.alreadyApplied) {
    return { applied: false };
  }

  const regLog = await ctx.client.query(
    `SELECT 1 FROM raw_logs
      WHERE deployment_id = $1 AND contract_address = $2 AND block_hash = $3
        AND block_number = $4 AND tx_hash = $5 AND log_index = $6
        AND LOWER(topic0) = $7 AND LOWER(topics_json->>1) = $8 AND canonical = TRUE`,
    [
      ctx.deploymentId,
      ctx.directoryAddress,
      input.blockHash,
      input.blockNumber.toString(),
      input.txHash,
      input.registeredLogIndex,
      DIRECTORY_EVENT_TOPICS.CommunityRegistered,
      input.communityId.toLowerCase(),
    ],
  );
  insist(regLog.rowCount === 1, "community_registered_log_missing", "Paired CommunityRegistered log missing", 409);

  const zeroAddr = "0x0000000000000000000000000000000000000000";
  await ctx.client.query(
    `INSERT INTO communities (
       deployment_id, community_id, community_key, installation_id,
       controller, publisher, policy_state
     ) VALUES ($1,$2,$3,$4,$5,$5,'pending')`,
    [ctx.deploymentId, input.communityId, input.communityKey, input.installationId, zeroAddr],
  );
  await ctx.client.query(
    `INSERT INTO projection_applied_events (
       deployment_id, contract_address, block_hash, tx_hash, log_index,
       block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'community_registered',$8,NULL,$9::jsonb,$10)`,
    [
      ctx.deploymentId,
      ctx.directoryAddress,
      input.blockHash,
      input.txHash,
      input.boundLogIndex,
      input.blockNumber.toString(),
      check.txIndex,
      input.communityId,
      JSON.stringify(effectJson),
      ctx.reconciliationVersion.toString(),
    ],
  );
  return { applied: true };
}

/**
 * Records a canonical RegistryAdmitted event for HNS registry runtime verification.
 */
export async function applyRegistryAdmittedInTx(
  ctx: SafeReductionContext,
  input: {
    readonly blockHash: Hex;
    readonly txHash: Hex;
    readonly logIndex: number;
    readonly blockNumber: bigint;
    readonly registry: Address;
    readonly runtimeCodeHash: Hex;
    readonly sourceCommit: string;
    readonly abiSha256: Hex;
  },
): Promise<{ readonly applied: boolean }> {
  const effectJson = {
    registry: input.registry,
    runtimeCodeHash: input.runtimeCodeHash,
    sourceCommit: input.sourceCommit,
    abiSha256: input.abiSha256,
  };
  const check = await verifyCanonicalLogAndReplay(ctx, {
    contractAddress: ctx.directoryAddress,
    blockNumber: input.blockNumber,
    blockHash: input.blockHash,
    txHash: input.txHash,
    logIndex: input.logIndex,
    eventKind: "registry_admitted",
    communityId: null,
    targetId: input.registry,
    effectJson,
    expectedTopic0: DIRECTORY_EVENT_TOPICS.RegistryAdmitted,
  });
  if (check.alreadyApplied) {
    return { applied: false };
  }
  await ctx.client.query(
    `INSERT INTO admitted_hns_registries (
       deployment_id, registry_address, runtime_code_hash, source_commit, abi_sha256, admitted_block
     ) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (deployment_id, registry_address) DO NOTHING`,
    [
      ctx.deploymentId,
      input.registry,
      input.runtimeCodeHash,
      input.sourceCommit,
      input.abiSha256,
      input.blockNumber.toString(),
    ],
  );
  await ctx.client.query(
    `INSERT INTO projection_applied_events (
       deployment_id, contract_address, block_hash, tx_hash, log_index,
       block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'registry_admitted',NULL,$8,$9::jsonb,$10)`,
    [
      ctx.deploymentId,
      ctx.directoryAddress,
      input.blockHash,
      input.txHash,
      input.logIndex,
      input.blockNumber.toString(),
      check.txIndex,
      input.registry,
      JSON.stringify(effectJson),
      ctx.reconciliationVersion.toString(),
    ],
  );
  return { applied: true };
}

/**
 * Applies a canonical Web2Verified + paired Web2ProofGenerationAccepted pair.
 */
export async function applyCommunityWeb2VerifiedInTx(
  ctx: SafeReductionContext,
  input: {
    readonly blockHash: Hex;
    readonly txHash: Hex;
    readonly logIndex: number;
    readonly generationLogIndex: number;
    readonly blockNumber: bigint;
    readonly communityId: Hex;
    readonly verificationRevision: bigint;
    readonly originRevision: bigint;
    readonly controllerRevision: bigint;
    readonly generation: bigint;
    readonly observedAtSec: number;
    readonly validUntilSec: number;
  },
): Promise<{ readonly applied: boolean }> {
  insist(
    input.validUntilSec > input.observedAtSec &&
      input.validUntilSec - input.observedAtSec <= MAX_WEB2_PROOF_AGE_SEC,
    "invalid_web2_proof_lifetime",
    "Web2 proof lifetime exceeds 30-day maximum",
    409,
  );
  const effectJson = {
    proofRevision: input.verificationRevision.toString(),
    originRevision: input.originRevision.toString(),
    controllerRevision: input.controllerRevision.toString(),
    generation: input.generation.toString(),
    observedAtSec: input.observedAtSec,
    validUntilSec: input.validUntilSec,
    generationLogIndex: input.generationLogIndex,
  };
  const check = await verifyCanonicalLogAndReplay(ctx, {
    contractAddress: ctx.directoryAddress,
    blockNumber: input.blockNumber,
    blockHash: input.blockHash,
    txHash: input.txHash,
    logIndex: input.logIndex,
    eventKind: "proof_verified",
    communityId: input.communityId,
    targetId: "web2",
    effectJson,
    expectedTopic0: DIRECTORY_EVENT_TOPICS.Web2Verified,
  });
  if (check.alreadyApplied) {
    return { applied: false };
  }
  const genLog = await ctx.client.query(
    `SELECT 1 FROM raw_logs
      WHERE deployment_id = $1 AND contract_address = $2 AND block_hash = $3
        AND block_number = $4 AND tx_hash = $5 AND log_index = $6
        AND LOWER(topic0) = $7 AND LOWER(topics_json->>1) = $8 AND canonical = TRUE`,
    [
      ctx.deploymentId,
      ctx.directoryAddress,
      input.blockHash,
      input.blockNumber.toString(),
      input.txHash,
      input.generationLogIndex,
      DIRECTORY_EVENT_TOPICS.Web2ProofGenerationAccepted,
      input.communityId.toLowerCase(),
    ],
  );
  insist(genLog.rowCount === 1, "web2_generation_log_missing", "Paired Web2ProofGenerationAccepted log missing", 409);

  const commRes = await ctx.client.query<{ origin_revision: string; controller_revision: string }>(
    `SELECT origin_revision::text AS origin_revision, controller_revision::text AS controller_revision
       FROM communities
      WHERE deployment_id = $1 AND community_id = $2
      FOR UPDATE`,
    [ctx.deploymentId, input.communityId],
  );
  insist(commRes.rowCount === 1, "community_not_found", "Unknown community for Web2Verified", 404);
  const bindingMatches =
    BigInt(commRes.rows[0]!.origin_revision) === input.originRevision &&
    BigInt(commRes.rows[0]!.controller_revision) === input.controllerRevision;

  await ctx.client.query(
    `UPDATE communities
        SET web2_verified_at_block = $3,
            web2_revision = $4,
            web2_accepted_gen = $5,
            web2_observed_at = $6,
            web2_valid_until = $7,
            web2_bound_origin_rev = $8,
            web2_bound_controller_rev = $9
      WHERE deployment_id = $1 AND community_id = $2`,
    [
      ctx.deploymentId,
      input.communityId,
      bindingMatches,
      input.verificationRevision.toString(),
      input.generation.toString(),
      input.observedAtSec,
      input.validUntilSec,
      input.originRevision.toString(),
      input.controllerRevision.toString(),
    ],
  );
  await ctx.client.query(
    `INSERT INTO projection_applied_events (
       deployment_id, contract_address, block_hash, tx_hash, log_index,
       block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'proof_verified',$8,'web2',$9::jsonb,$10)`,
    [
      ctx.deploymentId,
      ctx.directoryAddress,
      input.blockHash,
      input.txHash,
      input.logIndex,
      input.blockNumber.toString(),
      check.txIndex,
      input.communityId,
      JSON.stringify(effectJson),
      ctx.reconciliationVersion.toString(),
    ],
  );
  return { applied: true };
}

/**
 * Applies a canonical Web2Revoked event and revokes active local discovery joins.
 */
export async function applyCommunityWeb2RevokedInTx(
  ctx: SafeReductionContext,
  input: {
    readonly blockHash: Hex;
    readonly txHash: Hex;
    readonly logIndex: number;
    readonly blockNumber: bigint;
    readonly communityId: Hex;
    readonly verificationRevision: bigint;
  },
): Promise<{ readonly applied: boolean }> {
  const effectJson = { proofRevision: input.verificationRevision.toString() };
  const check = await verifyCanonicalLogAndReplay(ctx, {
    contractAddress: ctx.directoryAddress,
    blockNumber: input.blockNumber,
    blockHash: input.blockHash,
    txHash: input.txHash,
    logIndex: input.logIndex,
    eventKind: "proof_revoked",
    communityId: input.communityId,
    targetId: "web2",
    effectJson,
    expectedTopic0: DIRECTORY_EVENT_TOPICS.Web2Revoked,
  });
  if (check.alreadyApplied) {
    return { applied: false };
  }
  await ctx.client.query(
    `UPDATE communities
        SET web2_verified_at_block = FALSE,
            web2_revision = $3,
            web2_valid_until = 0
      WHERE deployment_id = $1 AND community_id = $2`,
    [ctx.deploymentId, input.communityId, input.verificationRevision.toString()],
  );
  await revokeCommunityDiscoveryUnderLock(ctx.client, ctx.deploymentId, input.communityId, "web2_revoked", true);
  await ctx.client.query(
    `INSERT INTO projection_applied_events (
       deployment_id, contract_address, block_hash, tx_hash, log_index,
       block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'proof_revoked',$8,'web2',$9::jsonb,$10)`,
    [
      ctx.deploymentId,
      ctx.directoryAddress,
      input.blockHash,
      input.txHash,
      input.logIndex,
      input.blockNumber.toString(),
      check.txIndex,
      input.communityId,
      JSON.stringify(effectJson),
      ctx.reconciliationVersion.toString(),
    ],
  );
  return { applied: true };
}

/**
 * Applies a canonical HnsAttached + paired HnsProofGenerationAccepted pair.
 */
export async function applyCommunityHnsAttachedInTx(
  ctx: SafeReductionContext,
  input: {
    readonly blockHash: Hex;
    readonly txHash: Hex;
    readonly logIndex: number;
    readonly generationLogIndex: number;
    readonly blockNumber: bigint;
    readonly communityId: Hex;
    readonly attachmentRevision: bigint;
    readonly controllerRevision: bigint;
    readonly generation: bigint;
    readonly registry: Address;
    readonly registryValid: boolean;
    readonly observedAtSec: number;
    readonly validUntilSec: number;
  },
): Promise<{ readonly applied: boolean }> {
  insist(
    input.validUntilSec > input.observedAtSec &&
      input.validUntilSec - input.observedAtSec <= MAX_HNS_PROOF_AGE_SEC,
    "invalid_hns_proof_lifetime",
    "HNS proof lifetime exceeds 24-hour maximum",
    409,
  );
  const effectJson = {
    proofRevision: input.attachmentRevision.toString(),
    controllerRevision: input.controllerRevision.toString(),
    generation: input.generation.toString(),
    registry: input.registry,
    registryValid: input.registryValid,
    observedAtSec: input.observedAtSec,
    validUntilSec: input.validUntilSec,
    generationLogIndex: input.generationLogIndex,
  };
  const check = await verifyCanonicalLogAndReplay(ctx, {
    contractAddress: ctx.directoryAddress,
    blockNumber: input.blockNumber,
    blockHash: input.blockHash,
    txHash: input.txHash,
    logIndex: input.logIndex,
    eventKind: "proof_verified",
    communityId: input.communityId,
    targetId: "hns",
    effectJson,
    expectedTopic0: DIRECTORY_EVENT_TOPICS.HnsAttached,
  });
  if (check.alreadyApplied) {
    return { applied: false };
  }
  const genLog = await ctx.client.query(
    `SELECT 1 FROM raw_logs
      WHERE deployment_id = $1 AND contract_address = $2 AND block_hash = $3
        AND block_number = $4 AND tx_hash = $5 AND log_index = $6
        AND LOWER(topic0) = $7 AND LOWER(topics_json->>1) = $8 AND canonical = TRUE`,
    [
      ctx.deploymentId,
      ctx.directoryAddress,
      input.blockHash,
      input.blockNumber.toString(),
      input.txHash,
      input.generationLogIndex,
      DIRECTORY_EVENT_TOPICS.HnsProofGenerationAccepted,
      input.communityId.toLowerCase(),
    ],
  );
  insist(genLog.rowCount === 1, "hns_generation_log_missing", "Paired HnsProofGenerationAccepted log missing", 409);

  const commRes = await ctx.client.query<{ controller_revision: string }>(
    `SELECT controller_revision::text AS controller_revision
       FROM communities
      WHERE deployment_id = $1 AND community_id = $2
      FOR UPDATE`,
    [ctx.deploymentId, input.communityId],
  );
  insist(commRes.rowCount === 1, "community_not_found", "Unknown community for HnsAttached", 404);
  const bindingMatches = BigInt(commRes.rows[0]!.controller_revision) === input.controllerRevision;

  await ctx.client.query(
    `UPDATE communities
        SET hns_verified_at_block = $3,
            hns_revision = $4,
            hns_accepted_gen = $5,
            hns_observed_at = $6,
            hns_valid_until = $7,
            hns_bound_controller_rev = $10,
            hns_registry = $8,
            hns_registry_valid = $9
      WHERE deployment_id = $1 AND community_id = $2`,
    [
      ctx.deploymentId,
      input.communityId,
      bindingMatches,
      input.attachmentRevision.toString(),
      input.generation.toString(),
      input.observedAtSec,
      input.validUntilSec,
      input.registry,
      input.registryValid,
      input.controllerRevision.toString(),
    ],
  );
  await ctx.client.query(
    `INSERT INTO projection_applied_events (
       deployment_id, contract_address, block_hash, tx_hash, log_index,
       block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'proof_verified',$8,'hns',$9::jsonb,$10)`,
    [
      ctx.deploymentId,
      ctx.directoryAddress,
      input.blockHash,
      input.txHash,
      input.logIndex,
      input.blockNumber.toString(),
      check.txIndex,
      input.communityId,
      JSON.stringify(effectJson),
      ctx.reconciliationVersion.toString(),
    ],
  );
  return { applied: true };
}

/**
 * Applies a canonical HnsRevoked event.
 */
export async function applyCommunityHnsRevokedInTx(
  ctx: SafeReductionContext,
  input: {
    readonly blockHash: Hex;
    readonly txHash: Hex;
    readonly logIndex: number;
    readonly blockNumber: bigint;
    readonly communityId: Hex;
    readonly attachmentRevision: bigint;
  },
): Promise<{ readonly applied: boolean }> {
  const effectJson = { proofRevision: input.attachmentRevision.toString() };
  const check = await verifyCanonicalLogAndReplay(ctx, {
    contractAddress: ctx.directoryAddress,
    blockNumber: input.blockNumber,
    blockHash: input.blockHash,
    txHash: input.txHash,
    logIndex: input.logIndex,
    eventKind: "proof_revoked",
    communityId: input.communityId,
    targetId: "hns",
    effectJson,
    expectedTopic0: DIRECTORY_EVENT_TOPICS.HnsRevoked,
  });
  if (check.alreadyApplied) {
    return { applied: false };
  }
  await ctx.client.query(
    `UPDATE communities
        SET hns_verified_at_block = FALSE,
            hns_revision = $3,
            hns_valid_until = 0
      WHERE deployment_id = $1 AND community_id = $2`,
    [ctx.deploymentId, input.communityId, input.attachmentRevision.toString()],
  );
  await ctx.client.query(
    `INSERT INTO projection_applied_events (
       deployment_id, contract_address, block_hash, tx_hash, log_index,
       block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'proof_revoked',$8,'hns',$9::jsonb,$10)`,
    [
      ctx.deploymentId,
      ctx.directoryAddress,
      input.blockHash,
      input.txHash,
      input.logIndex,
      input.blockNumber.toString(),
      check.txIndex,
      input.communityId,
      JSON.stringify(effectJson),
      ctx.reconciliationVersion.toString(),
    ],
  );
  return { applied: true };
}

/**
 * Refreshes communities.hns_registry_valid at the pinned safe block even without new Directory events (SPEC.md:817).
 */
export async function refreshHnsRegistryValidityInTx(
  ctx: SafeReductionContext,
  registryValidity: ReadonlyMap<string, boolean>,
): Promise<void> {
  const rows = await ctx.client.query<{ community_id: Hex; hns_registry: string }>(
    `SELECT community_id, hns_registry
       FROM communities
      WHERE deployment_id = $1 AND hns_registry IS NOT NULL
      ORDER BY community_id ASC
      FOR UPDATE`,
    [ctx.deploymentId],
  );
  for (const row of rows.rows) {
    const valid = registryValidity.get(row.hns_registry.toLowerCase()) === true;
    await ctx.client.query(
      `UPDATE communities
          SET hns_registry_valid = $3
        WHERE deployment_id = $1 AND community_id = $2`,
      [ctx.deploymentId, row.community_id, valid],
    );
  }
}

/**
 * Stages a newly observed canonical PostRevisionPublished row into posts/post_revisions
 * (idempotently on replay) and applies its scoped checkpoint and edition selection.
 */
export async function stageAndApplyPostRevisionInTx(
  ctx: SafeReductionContext,
  input: {
    readonly blockHash: Hex;
    readonly blockNumber: bigint;
    readonly blockTimestampSec: number;
    readonly txHash: Hex;
    readonly txIndex: number;
    readonly logIndex: number;
    readonly communityId: Hex;
    readonly postId: Hex;
    readonly authorId: Hex;
    readonly kind: "song" | "video";
    readonly revision: bigint;
    readonly configurationRevision: bigint;
    readonly manifestUri: string;
    readonly manifestSha256: Hex;
  },
): Promise<{
  readonly applied: boolean;
  readonly displayedRev: bigint | null;
  readonly recoveryState: PostRecoveryState;
}> {
  const rawLogCheck = await ctx.client.query(
    `SELECT 1 FROM raw_logs
      WHERE deployment_id = $1 AND contract_address = $2 AND block_hash = $3
        AND block_number = $4 AND tx_hash = $5 AND log_index = $6
        AND LOWER(topic0) = $7 AND canonical = TRUE`,
    [
      ctx.deploymentId,
      ctx.postsAddress,
      input.blockHash,
      input.blockNumber.toString(),
      input.txHash,
      input.logIndex,
      POSTS_EVENT_TOPICS.PostRevisionPublished,
    ],
  );
  insist(rawLogCheck.rowCount === 1, "applied_event_log_not_canonical", "Canonical PostRevisionPublished log required", 409);

  const existingPost = await ctx.client.query<{
    author_id: string;
    kind: "song" | "video";
    chain_latest_rev: string;
  }>(
    `SELECT author_id, kind, chain_latest_rev::text AS chain_latest_rev
       FROM posts
      WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3
      FOR UPDATE`,
    [ctx.deploymentId, input.communityId, input.postId],
  );

  if (existingPost.rowCount === 0) {
    insist(input.revision === 1n, "post_first_revision_must_be_one", "First post revision must be 1", 409);
    const derivedSongKey =
      input.kind === "song"
        ? songKeyOf({
            chainId: ctx.chainId,
            posts: ctx.postsAddress as Address,
            communityId: input.communityId,
            postId: input.postId,
          })
        : null;
    await ctx.client.query(
      `INSERT INTO posts (
         deployment_id, community_id, post_id, song_key, author_id, kind,
         chain_latest_rev, displayed_rev, recovery_state,
         first_block_number, first_tx_index, first_log_index, first_block_ts
       ) VALUES ($1,$2,$3,$4,$5,$6,1,NULL,'pending',$7,$8,$9,$10)`,
      [
        ctx.deploymentId,
        input.communityId,
        input.postId,
        derivedSongKey,
        input.authorId,
        input.kind,
        input.blockNumber.toString(),
        input.txIndex,
        input.logIndex,
        input.blockTimestampSec,
      ],
    );
  } else {
    insist(
      existingPost.rows[0]!.author_id === input.authorId &&
        existingPost.rows[0]!.kind === input.kind,
      "post_immutable_identity_changed",
      "Post authorId and kind are immutable across revisions",
      409,
    );
    const prevAppliedRes = await ctx.client.query<{ rev_text: string | null }>(
      `SELECT MAX((effect_json->>'revision')::numeric)::text AS rev_text
         FROM projection_applied_events
        WHERE deployment_id = $1 AND community_id = $2 AND target_id = $3
          AND event_kind = 'post_revision_applied'`,
      [ctx.deploymentId, input.communityId, input.postId],
    );
    const prevAppliedRev = prevAppliedRes.rows[0]?.rev_text;
    if (prevAppliedRev !== null && prevAppliedRev !== undefined) {
      const expectedNext = BigInt(prevAppliedRev) + 1n;
      insist(
        input.revision === expectedNext || input.revision <= BigInt(prevAppliedRev),
        "post_revision_gap",
        `Expected consecutive post revision ${expectedNext}, got ${input.revision}`,
        409,
      );
    } else {
      insist(input.revision === 1n, "post_revision_gap", `First applied post revision must be 1, got ${input.revision}`, 409);
    }
  }

  await ctx.client.query(
    `INSERT INTO post_revisions (
       deployment_id, community_id, post_id, revision, config_revision,
       block_number, block_hash, tx_hash, tx_index, log_index,
       manifest_uri, manifest_sha256, hydration_state
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'pending')
     ON CONFLICT (deployment_id, community_id, post_id, revision) DO NOTHING`,
    [
      ctx.deploymentId,
      input.communityId,
      input.postId,
      input.revision.toString(),
      input.configurationRevision.toString(),
      input.blockNumber.toString(),
      input.blockHash,
      input.txHash,
      input.txIndex,
      input.logIndex,
      input.manifestUri,
      input.manifestSha256,
    ],
  );

  return applyPostRevisionUpdateInTx(ctx, {
    blockHash: input.blockHash,
    txHash: input.txHash,
    logIndex: input.logIndex,
    blockNumber: input.blockNumber,
    communityId: input.communityId,
    postId: input.postId,
    revision: input.revision,
  });
}

/**
 * Fenced upsert + omitted-deletion of public author profiles (pirate.community-profile/1)
 * bound strictly to live eligibility, active discovery generation, response_version,
 * and monotonic per-author profile revision (Finding 14).
 */
/**
 * Shared DB-backed lease helper enforcing single active worker per lease key across
 * multiple processes/instances (PR2-R2 #9).
 */
export async function tryAcquireWorkerLease(
  pool: PgPool,
  input: {
    readonly leaseKey: string;
    readonly ownerId: string;
    readonly nowMs: number;
    readonly ttlMs: number;
  },
): Promise<boolean> {
  const expiresAtMs = Math.floor(input.nowMs + input.ttlMs);
  const res = await pool.query(
    `INSERT INTO worker_leases (lease_key, owner_id, expires_at_ms)
     VALUES ($1, $2, $3)
     ON CONFLICT (lease_key) DO UPDATE
       SET owner_id = EXCLUDED.owner_id,
           expires_at_ms = EXCLUDED.expires_at_ms
      WHERE worker_leases.expires_at_ms <= $4
         OR worker_leases.owner_id = EXCLUDED.owner_id`,
    [input.leaseKey, input.ownerId, expiresAtMs, Math.floor(input.nowMs)],
  );
  return (res.rowCount ?? 0) === 1;
}

export async function renewWorkerLease(
  pool: PgPool,
  input: {
    readonly leaseKey: string;
    readonly ownerId: string;
    readonly nowMs: number;
    readonly ttlMs: number;
  },
): Promise<boolean> {
  const expiresAtMs = Math.floor(input.nowMs + input.ttlMs);
  const res = await pool.query(
    `UPDATE worker_leases
        SET expires_at_ms = $4
      WHERE lease_key = $1
        AND owner_id = $2
        AND expires_at_ms > $3`,
    [input.leaseKey, input.ownerId, Math.floor(input.nowMs), expiresAtMs],
  );
  return (res.rowCount ?? 0) === 1;
}

async function assertWorkerLeaseOwnedInTx(
  client: PgClient,
  leaseKey: string,
  ownerId: string,
  nowMs: number | (() => number),
): Promise<void> {
  const res = await client.query<{ expires_at_ms: string }>(
    `SELECT expires_at_ms FROM worker_leases WHERE lease_key = $1 AND owner_id = $2 FOR SHARE`,
    [leaseKey, ownerId],
  );
  const now = typeof nowMs === "function" ? nowMs() : nowMs;
  insist(
    res.rowCount === 1 && Number(res.rows[0]!.expires_at_ms) > now,
    "worker_lease_lost", "Worker lease expired or superseded", 409,
  );
}

export async function releaseWorkerLease(
  pool: PgPool,
  leaseKey: string,
  ownerId: string,
): Promise<void> {
  await pool.query(
    `DELETE FROM worker_leases WHERE lease_key = $1 AND owner_id = $2`,
    [leaseKey, ownerId],
  );
}

/**
 * Allocates a monotonically increasing per-community author poll sequence under
 * deployments FOR SHARE -> communities FOR UPDATE, verifying live HTTPS eligibility
 * under the lock so proof loss, holds, or expiry during lock wait blocks allocation
 * before any HTTP request is issued (PR2-R2 #11, PR2-R3 #9).
 */
export async function allocateAuthorPollSeq(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly communityId: Hex;
    readonly expectedReconciliationVersion: bigint;
    readonly expectedGeneration: string;
    readonly nowMs?: number;
    readonly clock?: () => number;
  },
): Promise<bigint | null> {
  return withTransaction(pool, async (client) => {
    const dep = await client.query<{ reconciliation_version: string; freeze_reason: string | null }>(
      `SELECT reconciliation_version, freeze_reason FROM deployments WHERE deployment_id = $1 FOR SHARE`,
      [input.deploymentId],
    );
    if (
      dep.rowCount !== 1 ||
      dep.rows[0]!.freeze_reason !== null ||
      BigInt(dep.rows[0]!.reconciliation_version) !== input.expectedReconciliationVersion
    ) {
      return null;
    }
    const comm = await client.query(
      `SELECT 1 FROM communities WHERE deployment_id = $1 AND community_id = $2 FOR UPDATE`,
      [input.deploymentId, input.communityId],
    );
    if (comm.rowCount !== 1) return null;
    if (input.nowMs !== undefined || input.clock !== undefined) {
      const lockedNowMs = input.clock ? input.clock() : input.nowMs!;
      try {
        await assertCommunityEligibleForHttpsInTx(client, input.deploymentId, input.communityId, lockedNowMs);
      } catch {
        return null;
      }
    }
    const upd = await client.query<{ author_poll_seq: string }>(
      `UPDATE community_discovery_state
          SET author_poll_seq = author_poll_seq + 1
        WHERE deployment_id = $1
          AND community_id = $2
          AND generation = $3
          AND resync_required = FALSE
        RETURNING author_poll_seq::text AS author_poll_seq`,
      [input.deploymentId, input.communityId, input.expectedGeneration],
    );
    if (upd.rowCount !== 1) return null;
    return BigInt(upd.rows[0]!.author_poll_seq);
  });
}

/**
 * Fenced upsert + omitted-deletion of public author profiles (pirate.community-profile/1)
 * bound strictly to live eligibility, strict lock hierarchy (deployments -> communities ->
 * community_discovery_state -> community_authors), active discovery generation, response_version,
 * monotonic per-author profile revision, and monotonic pollSeq omission tombstones (Neon #3, PR2-R2 #11).
 */
export async function upsertCommunityAuthors(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly communityId: Hex;
    readonly expectedReconciliationVersion: bigint;
    readonly expectedGeneration: string;
    readonly expectedResponseVersion?: bigint;
    readonly pollSeq?: bigint;
    readonly nowMs: number;
    readonly clock?: () => number;
    readonly requestedAuthorIds: readonly Hex[];
    readonly authors: readonly {
      readonly authorId: Hex;
      readonly profileRevision: number;
      readonly displayName: string | null;
      readonly bio: string | null;
      readonly avatarRef: string | null;
      readonly coverRef: string | null;
      readonly expiresAtMs: number;
    }[];
  },
): Promise<{ readonly applied: boolean; readonly count: number; readonly deleted: number }> {
  return withTransaction(pool, async (client) => {
    const dep = await client.query<{ reconciliation_version: string; freeze_reason: string | null }>(
      `SELECT reconciliation_version, freeze_reason FROM deployments WHERE deployment_id = $1 FOR SHARE`,
      [input.deploymentId],
    );
    if (
      dep.rowCount !== 1 ||
      dep.rows[0]!.freeze_reason !== null ||
      BigInt(dep.rows[0]!.reconciliation_version) !== input.expectedReconciliationVersion
    ) {
      return { applied: false, count: 0, deleted: 0 };
    }
    const commLock = await client.query(
      `SELECT 1 FROM communities WHERE deployment_id = $1 AND community_id = $2 FOR UPDATE`,
      [input.deploymentId, input.communityId],
    );
    if (commLock.rowCount !== 1) return { applied: false, count: 0, deleted: 0 };

    const lockedNowMs = input.clock ? input.clock() : input.nowMs;
    try {
      await assertCommunityEligibleForHttpsInTx(client, input.deploymentId, input.communityId, lockedNowMs);
    } catch {
      return { applied: false, count: 0, deleted: 0 };
    }
    const state = await client.query<{
      generation: string;
      response_version: string;
      grant_expires_at_ms: string;
      resync_required: boolean;
      author_poll_seq: string;
    }>(
      `SELECT generation, response_version::text AS response_version,
              grant_expires_at_ms::text AS grant_expires_at_ms, resync_required,
              author_poll_seq::text AS author_poll_seq
         FROM community_discovery_state
        WHERE deployment_id = $1 AND community_id = $2
        FOR UPDATE`,
      [input.deploymentId, input.communityId],
    );
    if (
      state.rowCount !== 1 ||
      state.rows[0]!.resync_required ||
      state.rows[0]!.generation !== input.expectedGeneration ||
      Number(state.rows[0]!.grant_expires_at_ms) <= lockedNowMs ||
      (input.expectedResponseVersion !== undefined &&
        BigInt(state.rows[0]!.response_version) > input.expectedResponseVersion)
    ) {
      return { applied: false, count: 0, deleted: 0 };
    }

    let effectivePollSeq: bigint;
    if (input.pollSeq !== undefined) {
      effectivePollSeq = input.pollSeq;
    } else {
      effectivePollSeq = BigInt(state.rows[0]!.author_poll_seq) + 1n;
      await client.query(
        `UPDATE community_discovery_state
            SET author_poll_seq = $3
          WHERE deployment_id = $1 AND community_id = $2`,
        [input.deploymentId, input.communityId, effectivePollSeq.toString()],
      );
    }

    const returnedIds = new Set<string>();
    let upserted = 0;
    for (const a of input.authors) {
      requireBytes32(a.authorId, "authorId");
      returnedIds.add(a.authorId);

      // Guard against stale profile response resurrecting an author omitted by a newer pollSeq.
      const tombRes = await client.query<{ bound_generation: string; deleted_at_poll_seq: string }>(
        `SELECT bound_generation, deleted_at_poll_seq::text AS deleted_at_poll_seq
           FROM community_author_tombstones
          WHERE deployment_id = $1 AND community_id = $2 AND author_id = $3`,
        [input.deploymentId, input.communityId, a.authorId],
      );
      if (
        tombRes.rowCount === 1 &&
        tombRes.rows[0]!.bound_generation === input.expectedGeneration &&
        BigInt(tombRes.rows[0]!.deleted_at_poll_seq) > effectivePollSeq
      ) {
        continue;
      }

      const res = await client.query(
        `INSERT INTO community_authors (
           deployment_id, community_id, author_id, bound_generation,
           profile_revision, display_name, bio, avatar_sha256, avatar_ref, cover_ref,
           fetched_at, expires_at_ms, last_poll_seq
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,$8,$9,now(),$10,$11)
         ON CONFLICT (deployment_id, community_id, author_id)
         DO UPDATE SET
           bound_generation = EXCLUDED.bound_generation,
           profile_revision = EXCLUDED.profile_revision,
           display_name = EXCLUDED.display_name,
           bio = EXCLUDED.bio,
           avatar_ref = EXCLUDED.avatar_ref,
           cover_ref = EXCLUDED.cover_ref,
           fetched_at = now(),
           expires_at_ms = EXCLUDED.expires_at_ms,
           last_poll_seq = GREATEST(community_authors.last_poll_seq, EXCLUDED.last_poll_seq)
         WHERE community_authors.bound_generation <> EXCLUDED.bound_generation
            OR (
              EXCLUDED.last_poll_seq >= community_authors.last_poll_seq
              AND EXCLUDED.profile_revision >= community_authors.profile_revision
            )`,
        [
          input.deploymentId,
          input.communityId,
          a.authorId,
          input.expectedGeneration,
          a.profileRevision.toString(),
          a.displayName,
          a.bio,
          a.avatarRef,
          a.coverRef,
          a.expiresAtMs,
          effectivePollSeq.toString(),
        ],
      );
      if ((res.rowCount ?? 0) === 1) {
        upserted++;
        if (tombRes.rowCount === 1) {
          await client.query(
            `DELETE FROM community_author_tombstones
              WHERE deployment_id = $1 AND community_id = $2 AND author_id = $3`,
            [input.deploymentId, input.communityId, a.authorId],
          );
        }
      }
    }
    const omittedIds = input.requestedAuthorIds.filter((id) => !returnedIds.has(id));
    let deleted = 0;
    for (const omittedId of omittedIds) {
      // Only delete if no strictly newer pollSeq has already refreshed this author.
      const existingAuth = await client.query<{ bound_generation: string; last_poll_seq: string }>(
        `SELECT bound_generation, last_poll_seq::text AS last_poll_seq
           FROM community_authors
          WHERE deployment_id = $1 AND community_id = $2 AND author_id = $3`,
        [input.deploymentId, input.communityId, omittedId],
      );
      if (
        existingAuth.rowCount === 1 &&
        existingAuth.rows[0]!.bound_generation === input.expectedGeneration &&
        BigInt(existingAuth.rows[0]!.last_poll_seq) > effectivePollSeq
      ) {
        continue;
      }
      const delRes = await client.query(
        `DELETE FROM community_authors
          WHERE deployment_id = $1
            AND community_id = $2
            AND bound_generation = $3
            AND author_id = $4
            AND last_poll_seq <= $5`,
        [input.deploymentId, input.communityId, input.expectedGeneration, omittedId, effectivePollSeq.toString()],
      );
      deleted += delRes.rowCount ?? 0;
      await client.query(
        `INSERT INTO community_author_tombstones (
           deployment_id, community_id, author_id, bound_generation, deleted_at_poll_seq
         ) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (deployment_id, community_id, author_id) DO UPDATE SET
           bound_generation = EXCLUDED.bound_generation,
           deleted_at_poll_seq = CASE
             WHEN community_author_tombstones.bound_generation = EXCLUDED.bound_generation
             THEN GREATEST(community_author_tombstones.deleted_at_poll_seq, EXCLUDED.deleted_at_poll_seq)
             ELSE EXCLUDED.deleted_at_poll_seq
           END`,
        [input.deploymentId, input.communityId, omittedId, input.expectedGeneration, effectivePollSeq.toString()],
      );
    }
    return { applied: true, count: upserted, deleted };
  });
}

interface PollDiscoveryRow extends ActiveDiscoveryRow {
  readonly bound_config_sha256: Hex;
  readonly installation_id: Hex;
  readonly grant_expires_at_ms: string;
  readonly max_local_grant_seconds: number;
  readonly receipt_ms: string;
  readonly needs_snapshot: boolean;
  readonly picture_binding: string | null;
  readonly avatar_binding: string | null;
  readonly cover_binding: string | null;
  readonly avatar_poll: string | null;
  readonly cover_poll: string | null;
}

// Keep the old state visible to discovery so it can replace an unusable grant.
export async function readDiscoveryPollState(
  client: PgPool | PgClient, deploymentId: string, communityId: Hex, lock?: "share" | "update",
): Promise<PollDiscoveryRow | undefined> {
  const result = await client.query<PollDiscoveryRow>(
    `SELECT s.*, d.max_local_grant_seconds, floor(extract(epoch FROM s.last_ok_at)*1000) AS receipt_ms,
            (s.resync_required OR s.pending_generation IS NOT NULL
             OR s.bound_reconciliation_version <> d.reconciliation_version
             OR s.active_seq <> s.highest_head_seq OR s.compaction_floor_seq > s.active_seq
             OR EXISTS (SELECT FROM community_generation_watermarks w
               WHERE w.deployment_id=s.deployment_id AND w.community_id=s.community_id
                 AND w.generation=s.generation AND w.retired)) AS needs_snapshot
       FROM community_discovery_state s JOIN deployments d USING (deployment_id)
      WHERE s.deployment_id=$1 AND s.community_id=$2
      ${lock === "update" ? "FOR UPDATE OF s" : lock === "share" ? "FOR SHARE OF s" : ""}`,
    [deploymentId, communityId],
  );
  const row = result.rows[0];
  if (!row) return;
  // Worker-only schemas before 0004 have no picture bindings or reservations.
  return { ...row, picture_binding: row.picture_binding ?? null, avatar_binding: row.avatar_binding ?? null,
    cover_binding: row.cover_binding ?? null, avatar_poll: row.avatar_poll ?? null, cover_poll: row.cover_poll ?? null };
}

export function pictureGrantDeadline(state: PollDiscoveryRow, nowMs: number): number {
  const issued = Number(state.issued_at_ms), grant = Number(state.grant_expires_at_ms);
  // Legacy workers rely on the receipt cap already applied by the wire validator.
  const receipt = state.picture_binding === null ? issued : Number(state.receipt_ms);
  const span = state.max_local_grant_seconds * 1000;
  if (state.needs_snapshot || !LOWER_UUID_V4_RE.test(state.generation) ||
      ![issued,receipt,grant].every(Number.isSafeInteger) || issued <= 0 || issued > nowMs ||
      receipt <= 0 || receipt > nowMs || issued >= grant ||
      span < 1000 || span > MAX_PRODUCTION_LOCAL_GRANT_SECONDS * 1000) return 0;
  return Math.min(grant, issued + span, receipt + span);
}

interface ImageRequest {
  readonly web2Generation: bigint;
  readonly binding: ExpectedDiscoveryBinding;
  readonly slot: "avatar" | "cover";
  readonly generation: string;
  readonly responseVersion: bigint;
  readonly pictureBinding: string | null;
  readonly checkedAtMs: number;
  readonly deadlineMs: number;
  readonly clock: () => number;
}

interface ImagePoll extends ImageRequest {
  readonly token: string | null;
}

// Use the same lock order and authority checks at reservation and completion.
// Older worker-only schemas have neither slot bindings nor poll columns.
async function lockImageSlot(client: PgClient, input: ImageRequest) {
  const { binding, slot } = input;
  const { deploymentId, communityId } = binding;
  const { matches, live } = await lockAndCheckLiveBinding(client, binding);
  if (!matches) return;
  const state = await readDiscoveryPollState(client, deploymentId, communityId, "update");
  if (!state || !activeMatchesLive(state, live) || state.generation !== input.generation ||
      BigInt(state.response_version) !== input.responseVersion ||
      state[slot === "avatar" ? "avatar_binding" : "cover_binding"] !== input.pictureBinding) return;

  const checkedAtMs = input.clock();
  if (!(input.checkedAtMs <= checkedAtMs && checkedAtMs < input.deadlineMs)) return;
  const { httpsDeadlineMs, web2Generation } = await assertCommunityEligibleForHttpsInTx(
    client, deploymentId, communityId, checkedAtMs, true,
  );
  if (input.web2Generation !== web2Generation) return;
  const deadlineMs = Math.min(input.deadlineMs, httpsDeadlineMs ?? 0, pictureGrantDeadline(state, checkedAtMs));
  if (!(checkedAtMs < deadlineMs)) return;
  const path = slot === "avatar" ? state.display_json.avatarUrl : state.display_json.coverUrl;
  return { path, token: slot === "avatar" ? state.avatar_poll : state.cover_poll, checkedAtMs, deadlineMs };
}

async function deleteImageSlot(client: PgClient, input: ImageRequest) {
  await client.query(
    `DELETE FROM blob_refs WHERE deployment_id=$1 AND community_id=$2 AND owner_kind=$3 AND owner_id=$2`,
    [input.binding.deploymentId, input.binding.communityId, "community_" + input.slot],
  );
}

// Commit a new marker before any network I/O. Deleting a reference never
// deletes this marker, so even a newer failed poll fences an older success.
export async function reserveCommunityImagePoll(pool: PgPool, input: ImageRequest): Promise<ImagePoll | undefined> {
  return withTransaction(pool, async client => {
    const current = await lockImageSlot(client, input);
    if (!current) return;
    if (current.path === null) {
      await deleteImageSlot(client, input);
      const finished = input.clock();
      insist(current.checkedAtMs <= finished && finished < current.deadlineMs, "image_clear_expired");
      return;
    }
    if (current.path !== "/api/public/community/" + input.slot + ".jpg") return;
    const token = input.pictureBinding === null ? null : randomUUID();
    if (token !== null) {
      const column = input.slot === "avatar" ? "avatar_poll" : "cover_poll";
      await client.query(
        `UPDATE community_discovery_state SET ${column}=$3 WHERE deployment_id=$1 AND community_id=$2`,
        [input.binding.deploymentId, input.binding.communityId, token],
      );
    }
    const checkedAtMs = input.clock();
    insist(current.checkedAtMs <= checkedAtMs && checkedAtMs < current.deadlineMs, "image_reservation_expired");
    return { ...input, token, checkedAtMs, deadlineMs: current.deadlineMs };
  });
}

// A null result is a failed fetch. Both outcomes must still own the slot.
export async function commitCommunityImageBlob(
  pool: PgPool,
  poll: ImagePoll,
  blob: { readonly sha256: Hex; readonly byteLength: number; readonly storagePath: string } | null,
): Promise<boolean> {
  // Only legacy ingestion can write without a reservation. It never clears
  // a still-advertised path on a failed fetch.
  if (poll.token === null && (poll.pictureBinding !== null || blob === null)) return false;
  return withTransaction(pool, async client => {
    const current = await lockImageSlot(client, poll);
    if (!current || current.token !== poll.token || current.path !== "/api/public/community/" + poll.slot + ".jpg")
      return false;
    const { deploymentId, communityId, configurationRevision } = poll.binding;
    const ownerKind = poll.slot === "avatar" ? "community_avatar" : "community_cover";
    await deleteImageSlot(client, poll);
    if (blob) {
      await upsertVerifiedBlobInTx(client, deploymentId, communityId, {
        ...blob, ownerKind, ownerId: communityId, ownerRev: configurationRevision,
        storageKey: blob.sha256, cid: null, mediaType: "image/jpeg",
      });
      if (poll.pictureBinding !== null) {
        await client.query(
          `UPDATE blob_refs SET picture_binding=$5, picture_web2_generation=$7
            WHERE deployment_id=$1 AND community_id=$2 AND owner_kind=$3 AND owner_id=$2
              AND owner_rev=$4 AND sha256=$6`,
          [deploymentId, communityId, ownerKind, configurationRevision.toString(), poll.pictureBinding, blob.sha256,
            poll.web2Generation.toString()],
        );
      }
    }
    const finished = poll.clock();
    insist(current.checkedAtMs <= finished && finished < current.deadlineMs, "image_commit_expired");
    return blob !== null;
  });
}

export interface SongArtworkEligibilitySnapshot {
  readonly eligible: boolean;
  readonly web2Generation?: bigint;
  readonly deadlineMs?: number;
  readonly reason: string;
  readonly displayedRev?: bigint;
  readonly pictureBinding?: string | null;
  readonly pictureManifest?: Hex;
  readonly expectedArtworkSha256?: Hex;
  readonly expectedGeneration?: string;
  readonly expectedResponseVersion?: bigint;
  readonly expectedReconciliationVersion?: bigint;
  readonly canonicalOrigin?: string;
}

/**
 * Shared song artwork eligibility evaluation using evaluatePostVisibility (SPEC.md:828-832, 836):
 * enforces live HTTPS community eligibility, live discovery binding match, exact overlay kind and
 * displayed manifest_sha256, rating='general', catalog eligibility, item expiry, zero active post
 * adverse holds, and zero active community/post/author hide or suppress_media overrides (PR2-R2 #16).
 */
async function evaluateSongArtworkEligibilityInTx(
  client: PgClient,
  input: {
    readonly deploymentId: string;
    readonly communityId: Hex;
    readonly postId: Hex;
    readonly nowMs: number;
    readonly expectedReconciliationVersion?: bigint;
    readonly expectedGeneration?: string;
    readonly expectedResponseVersion?: bigint;
    readonly expectedDisplayedRev?: bigint;
    readonly expectedArtworkSha256?: Hex;
    readonly forCommit?: boolean;
  },
): Promise<SongArtworkEligibilitySnapshot> {
  const dep = await client.query<{ reconciliation_version: string; freeze_reason: string | null }>(
    `SELECT reconciliation_version::text AS reconciliation_version, freeze_reason
       FROM deployments
      WHERE deployment_id = $1
      ${input.forCommit ? "FOR SHARE" : ""}`,
    [input.deploymentId],
  );
  if (dep.rowCount !== 1 || dep.rows[0]!.freeze_reason !== null) {
    return { eligible: false, reason: "deployment_not_ready" };
  }
  const liveRecVer = BigInt(dep.rows[0]!.reconciliation_version);
  if (
    input.expectedReconciliationVersion !== undefined &&
    liveRecVer !== input.expectedReconciliationVersion
  ) {
    return { eligible: false, reason: "reconciliation_version_mismatch" };
  }

  const comm = await client.query<{
    installation_id: Hex;
    origin_url: string | null;
    origin_revision: string;
    controller_revision: string;
    config_revision: string;
    config_sha256: Hex | null;
  }>(
    `SELECT installation_id, origin_url, origin_revision::text AS origin_revision,
            controller_revision::text AS controller_revision,
            config_revision::text AS config_revision, config_sha256
       FROM communities
      WHERE deployment_id = $1 AND community_id = $2
      ${input.forCommit ? "FOR UPDATE" : ""}`,
    [input.deploymentId, input.communityId],
  );
  if (comm.rowCount !== 1) {
    return { eligible: false, reason: "community_not_ready" };
  }
  const c = comm.rows[0]!;
  if (c.origin_url === null || c.config_sha256 === null) {
    return { eligible: false, reason: "community_not_ready" };
  }
  const canonicalOriginUrl = c.origin_url;
  const configSha256 = c.config_sha256;

  let communityElig: Awaited<ReturnType<typeof assertCommunityEligibleForHttpsInTx>>;
  try {
    communityElig = await assertCommunityEligibleForHttpsInTx(
      client,
      input.deploymentId,
      input.communityId,
      input.nowMs,
      input.forCommit,
    );
  } catch {
    return { eligible: false, reason: "community_not_eligible" };
  }

  const postRes = await client.query<{
    author_id: Hex;
    kind: "song" | "video";
    chain_latest_rev: string;
    displayed_rev: string | null;
    recovery_state: "ok" | "recovered" | "quarantined" | "policy_pending" | "hidden" | "pending";
  }>(
    `SELECT author_id, kind, chain_latest_rev::text AS chain_latest_rev,
            displayed_rev::text AS displayed_rev, recovery_state
       FROM posts
      WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3
      ${input.forCommit ? "FOR UPDATE" : ""}`,
    [input.deploymentId, input.communityId, input.postId],
  );
  if (postRes.rowCount !== 1) {
    return { eligible: false, reason: "artwork_not_approved" };
  }
  const p = postRes.rows[0]!;
  if (p.kind !== "song" || p.displayed_rev === null) {
    return { eligible: false, reason: "artwork_not_approved" };
  }
  const displayedRevStr = p.displayed_rev;
  const displayedRev = BigInt(displayedRevStr);
  if (input.expectedDisplayedRev !== undefined && displayedRev !== input.expectedDisplayedRev) {
    return { eligible: false, reason: "displayed_rev_changed" };
  }

  const revRes = await client.query<{
    manifest_sha256: Hex;
    rating: "general" | "adult" | null;
    quarantined: boolean;
    hydration_state: "pending" | "ok" | "invalid" | "missing" | "hidden" | "suppressed";
  }>(
    `SELECT manifest_sha256, rating, quarantined, hydration_state
       FROM post_revisions
      WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND revision = $4`,
    [input.deploymentId, input.communityId, input.postId, displayedRevStr],
  );
  if (revRes.rowCount !== 1 || revRes.rows[0]!.quarantined) {
    return { eligible: false, reason: "artwork_not_approved" };
  }
  const pr = revRes.rows[0]!;

  const s = await readDiscoveryPollState(client, input.deploymentId, input.communityId, input.forCommit ? "share" : undefined);
  if (!s || BigInt(s.bound_reconciliation_version) !== liveRecVer) {
    return { eligible: false, reason: "discovery_not_ready" };
  }
  const grantDeadline = pictureGrantDeadline(s, input.nowMs);
  if (!(input.nowMs < grantDeadline)) return { eligible: false, reason: "discovery_not_ready" };
  if (input.expectedGeneration !== undefined && s.generation !== input.expectedGeneration) {
    return { eligible: false, reason: "generation_changed" };
  }
  if (
    input.expectedResponseVersion !== undefined &&
    BigInt(s.response_version) !== input.expectedResponseVersion
  ) {
    return { eligible: false, reason: "response_version_changed" };
  }

  const ovRes = await client.query<{
    kind: "song" | "video";
    bound_generation: string;
    chain_revision: string;
    manifest_sha256: Hex;
    visible: boolean;
    withdrawn: boolean;
    lost_files: boolean;
    catalog_state: "waiting" | "published" | "unavailable" | null;
    has_artwork: boolean;
    artwork_sha256: Hex | null;
    approved_for_display: boolean;
    item_expires_at_ms: string | null;
  }>(
    `SELECT kind, bound_generation, chain_revision::text AS chain_revision, manifest_sha256,
            visible, withdrawn, lost_files, catalog_state, has_artwork, artwork_sha256,
            approved_for_display, item_expires_at_ms::text AS item_expires_at_ms
       FROM community_post_overlays
      WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
    [input.deploymentId, input.communityId, input.postId],
  );
  if (ovRes.rowCount !== 1) return { eligible: false, reason: "overlay_missing" };
  const ov = ovRes.rows[0]!;
  if (input.expectedArtworkSha256 !== undefined && ov.artwork_sha256 !== input.expectedArtworkSha256) {
    return { eligible: false, reason: "artwork_sha256_mismatch" };
  }

  const holdRes = await client.query(
    `SELECT 1 FROM adverse_holds
      WHERE deployment_id = $1
        AND cleared_at IS NULL
        AND scope_kind = 'post'
        AND community_id = $2
        AND target_id = $3
      LIMIT 1`,
    [input.deploymentId, input.communityId, input.postId],
  );
  const hasPostHold = (holdRes.rowCount ?? 0) > 0;

  const modRes = await client.query<{ action: "hide" | "suppress_media" }>(
    `SELECT action FROM moderation_overrides
      WHERE deployment_id = $1
        AND community_id = $2
        AND cleared_at IS NULL
        AND (
          (scope_kind = 'community' AND target_id = $2)
          OR (scope_kind = 'post' AND target_id = $3)
          OR (scope_kind = 'author' AND target_id = $4)
        )`,
    [input.deploymentId, input.communityId, input.postId, p.author_id],
  );
  const hasHideOverride = modRes.rows.some((r) => r.action === "hide");
  const hasSuppressMediaOverride = modRes.rows.some((r) => r.action === "suppress_media");

  const decision = evaluatePostVisibility({
    deploymentId: input.deploymentId,
    communityId: input.communityId,
    postId: input.postId,
    community: communityElig,
    liveBinding: {
      configurationRevision: BigInt(c.config_revision),
      configurationSha256: configSha256,
      controllerRevision: BigInt(c.controller_revision),
      originRevision: BigInt(c.origin_revision),
      installationId: c.installation_id,
      canonicalOrigin: canonicalOriginUrl,
    },
    discoveryBinding: {
      configurationRevision: BigInt(s.bound_config_rev),
      configurationSha256: s.bound_config_sha256,
      controllerRevision: BigInt(s.bound_controller_rev),
      originRevision: BigInt(s.bound_origin_rev),
      installationId: s.installation_id,
      canonicalOrigin: s.verified_origin,
    },
    activeGeneration: s.generation,
    overlayGeneration: ov.bound_generation,
    overlayDeploymentId: input.deploymentId,
    overlayCommunityId: input.communityId,
    overlayPostId: input.postId,
    overlayKind: ov.kind,
    overlayChainRev: BigInt(ov.chain_revision),
    overlayManifestSha256: ov.manifest_sha256,
    discoveryGrantExpiresAtMs: grantDeadline,
    features: s.features_json,
    kind: "song",
    rating: pr.rating,
    recoveryState: p.recovery_state,
    hydrationState: pr.hydration_state,
    chainLatestRev: BigInt(p.chain_latest_rev),
    displayedRev,
    displayedManifestSha256: pr.manifest_sha256,
    visible: ov.visible,
    withdrawn: ov.withdrawn,
    lostFiles: ov.lost_files,
    approvedForDisplay: ov.approved_for_display,
    catalogState: ov.catalog_state,
    hasArtwork: ov.has_artwork,
    artworkSha256: ov.artwork_sha256,
    videoUuid: null,
    itemExpiresAtMs: ov.item_expires_at_ms !== null ? Number(ov.item_expires_at_ms) : null,
    hasPostHold,
    hasHideOverride,
    hasSuppressMediaOverride,
    nowMs: input.nowMs,
  });

  if (!decision.artworkAllowed || decision.deadlineMs === null || ov.artwork_sha256 === null) {
    return { eligible: false, reason: "artwork_not_approved" };
  }
  return {
    eligible: true,
    reason: "ok",
    deadlineMs: decision.deadlineMs,
    web2Generation: communityElig.web2Generation,
    displayedRev,
    pictureBinding: s.picture_binding,
    pictureManifest: pr.manifest_sha256,
    expectedArtworkSha256: ov.artwork_sha256,
    expectedGeneration: s.generation,
    expectedResponseVersion: BigInt(s.response_version),
    expectedReconciliationVersion: liveRecVer,
    canonicalOrigin: canonicalOriginUrl,
  };
}

export async function checkSongArtworkEligible(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly communityId: Hex;
    readonly postId: Hex;
    readonly nowMs: number;
  },
): Promise<SongArtworkEligibilitySnapshot> {
  return withTransaction(pool, (client) =>
    evaluateSongArtworkEligibilityInTx(client, {
      ...input,
      forCommit: false,
    }),
  );
}

/**
 * Fenced persistence of verified local song artwork (/api/public/posts/<id>/artwork) bound to
 * the full shared evaluatePostVisibility artwork decision under deployments FOR SHARE ->
 * communities FOR UPDATE -> posts FOR UPDATE -> community_discovery_state FOR SHARE,
 * resampling the post-lock clock and atomically replacing any older artwork ref (Neon #3, PR2-R2 #16).
 */
export async function commitSongArtworkBlob(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly communityId: Hex;
    readonly postId: Hex;
    readonly originalDeadlineMs: number;
    readonly web2Generation: bigint;
    readonly pictureManifest: Hex;
    readonly pictureBinding: string | null;
    readonly displayedRev: bigint;
    readonly expectedReconciliationVersion: bigint;
    readonly expectedGeneration: string;
    readonly expectedResponseVersion: bigint;
    readonly nowMs: number;
    readonly clock: () => number;
    readonly storageKey: string;
    readonly sha256: Hex;
    readonly mediaType: "image/jpeg" | "image/png" | "image/webp";
    readonly byteLength: number;
    readonly storagePath: string;
  },
): Promise<{ readonly applied: boolean }> {
  return withTransaction(pool, async (client) => {
    const dep = await client.query<{ reconciliation_version: string; freeze_reason: string | null }>(
      `SELECT reconciliation_version::text AS reconciliation_version, freeze_reason
         FROM deployments WHERE deployment_id = $1 FOR SHARE`,
      [input.deploymentId],
    );
    if (
      dep.rowCount !== 1 ||
      dep.rows[0]!.freeze_reason !== null ||
      BigInt(dep.rows[0]!.reconciliation_version) !== input.expectedReconciliationVersion
    ) {
      return { applied: false };
    }
    // Acquire communities FOR UPDATE BEFORE sampling post-lock clock so lock wait cannot slip expiry.
    const commLock = await client.query(
      `SELECT 1 FROM communities WHERE deployment_id = $1 AND community_id = $2 FOR UPDATE`,
      [input.deploymentId, input.communityId],
    );
    if (commLock.rowCount !== 1) return { applied: false };

    const lockedNowMs = input.clock();
    if (!(input.nowMs <= lockedNowMs && lockedNowMs < input.originalDeadlineMs)) return { applied: false };
    const snap = await evaluateSongArtworkEligibilityInTx(client, {
      deploymentId: input.deploymentId,
      communityId: input.communityId,
      postId: input.postId,
      nowMs: lockedNowMs,
      expectedReconciliationVersion: input.expectedReconciliationVersion,
      expectedGeneration: input.expectedGeneration,
      expectedResponseVersion: input.expectedResponseVersion,
      expectedDisplayedRev: input.displayedRev,
      expectedArtworkSha256: input.sha256,
      forCommit: true,
    });
    if (!snap.eligible || snap.deadlineMs === undefined || input.web2Generation !== snap.web2Generation ||
        input.pictureBinding !== snap.pictureBinding ||
        input.pictureManifest !== snap.pictureManifest) return { applied: false };

    await client.query(
      `DELETE FROM blob_refs
        WHERE deployment_id = $1 AND community_id = $2 AND owner_kind = 'artwork' AND owner_id = $3`,
      [input.deploymentId, input.communityId, input.postId],
    );
    await upsertVerifiedBlobInTx(client, input.deploymentId, input.communityId, {
      ownerKind: "artwork",
      ownerId: input.postId,
      ownerRev: input.displayedRev,
      storageKey: input.storageKey,
      sha256: input.sha256,
      cid: null,
      mediaType: input.mediaType,
      byteLength: input.byteLength,
      storagePath: input.storagePath,
    });
    if (input.pictureBinding !== null) {
      await client.query(
        `UPDATE blob_refs SET picture_binding=$5, picture_manifest=$6, picture_web2_generation=$8
          WHERE deployment_id=$1 AND community_id=$2 AND owner_kind='artwork' AND owner_id=$3
            AND owner_rev=$4 AND sha256=$7`,
        [input.deploymentId, input.communityId, input.postId, input.displayedRev.toString(),
          input.pictureBinding, snap.pictureManifest, input.sha256, input.web2Generation.toString()],
      );
    }
    const finished = input.clock();
    insist(lockedNowMs <= finished && finished < Math.min(input.originalDeadlineMs, snap.deadlineMs),
      "artwork_commit_fenced");
    return { applied: true };
  }).catch(error => {
    // withTransaction has rolled back the replacement before reporting a lost grant.
    if (error instanceof AggregateError && error.code === "artwork_commit_fenced") return { applied: false };
    throw error;
  });
}

/**
 * Applies a canonical VerificationRolesChanged event rotating web2Verifier and/or
 * namespaceVerifier (recording target_id='both' when both change in one log so
 * rollback replays both proof_authorities deterministically from baselines).
 */
export async function applyVerificationRolesChangedInTx(
  ctx: SafeReductionContext,
  input: {
    readonly blockHash: Hex;
    readonly txHash: Hex;
    readonly logIndex: number;
    readonly blockNumber: bigint;
    readonly web2Verifier: Address;
    readonly namespaceVerifier: Address;
  },
): Promise<{ readonly applied: boolean }> {
  const normWeb2 = requireHexAddress(input.web2Verifier.toLowerCase(), "web2Verifier");
  const normHns = requireHexAddress(input.namespaceVerifier.toLowerCase(), "namespaceVerifier");
  const curAuth = await ctx.client.query<{ proof_type: "web2" | "hns"; verifier: string }>(
    `SELECT proof_type, verifier FROM proof_authorities WHERE deployment_id = $1 FOR UPDATE`,
    [ctx.deploymentId],
  );
  const curMap = new Map(curAuth.rows.map((r) => [r.proof_type, r.verifier.toLowerCase()]));
  const web2Changed = curMap.get("web2") !== normWeb2;
  const hnsChanged = curMap.get("hns") !== normHns;
  if (!web2Changed && !hnsChanged) {
    return { applied: false };
  }
  if (web2Changed && !hnsChanged) {
    return applyProofVerifierRotationInTx(ctx, {
      blockHash: input.blockHash,
      txHash: input.txHash,
      logIndex: input.logIndex,
      blockNumber: input.blockNumber,
      proofType: "web2",
      verifier: normWeb2,
    });
  }
  if (hnsChanged && !web2Changed) {
    return applyProofVerifierRotationInTx(ctx, {
      blockHash: input.blockHash,
      txHash: input.txHash,
      logIndex: input.logIndex,
      blockNumber: input.blockNumber,
      proofType: "hns",
      verifier: normHns,
    });
  }

  // Both verifiers changed in the same log: verify monotonic ordering against ALL prior
  // web2/hns/both authority events, record one scoped 'both' checkpoint, and update both rows.
  const effectJson = { web2Verifier: normWeb2, hnsVerifier: normHns };
  const check = await verifyCanonicalLogAndReplay(ctx, {
    contractAddress: ctx.directoryAddress,
    blockNumber: input.blockNumber,
    blockHash: input.blockHash,
    txHash: input.txHash,
    logIndex: input.logIndex,
    eventKind: "proof_verifier_rotated",
    communityId: null,
    targetId: "both",
    effectJson,
    expectedTopic0: DIRECTORY_EVENT_TOPICS.VerificationRolesChanged,
  });
  if (check.alreadyApplied) {
    return { applied: false };
  }
  const latestAny = await ctx.client.query<{ block_number: string; tx_index: number; log_index: number }>(
    `SELECT block_number, tx_index, log_index
       FROM projection_applied_events
      WHERE deployment_id = $1 AND community_id IS NULL AND target_id IN ('web2', 'hns', 'both')
        AND event_kind IN ('proof_invalidated', 'proof_verifier_rotated')
      ORDER BY block_number DESC, tx_index DESC, log_index DESC
      LIMIT 1`,
    [ctx.deploymentId],
  );
  if (latestAny.rowCount === 1) {
    const prev = latestAny.rows[0]!;
    insist(
      isTupleAfter(
        { block: input.blockNumber, txIndex: check.txIndex, logIndex: input.logIndex },
        { block: BigInt(prev.block_number), txIndex: prev.tx_index, logIndex: prev.log_index },
      ),
      "out_of_order_event_replay",
      "Dual proof verifier rotation precedes or equals an already-applied proof authority event",
      409,
    );
  }
  insist(curMap.has("web2") && curMap.has("hns"), "proof_authority_missing", "Proof authorities must exist before rotation", 409);
  await ctx.client.query(
    `UPDATE proof_authorities SET verifier = $2, block_number = $3 WHERE deployment_id = $1 AND proof_type = 'web2'`,
    [ctx.deploymentId, normWeb2, input.blockNumber.toString()],
  );
  await ctx.client.query(
    `UPDATE proof_authorities SET verifier = $2, block_number = $3 WHERE deployment_id = $1 AND proof_type = 'hns'`,
    [ctx.deploymentId, normHns, input.blockNumber.toString()],
  );
  await ctx.client.query(
    `INSERT INTO projection_applied_events (
       deployment_id, contract_address, block_hash, tx_hash, log_index,
       block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'proof_verifier_rotated',NULL,'both',$8::jsonb,$9)`,
    [
      ctx.deploymentId,
      ctx.directoryAddress,
      input.blockHash,
      input.txHash,
      input.logIndex,
      input.blockNumber.toString(),
      check.txIndex,
      JSON.stringify(effectJson),
      ctx.reconciliationVersion.toString(),
    ],
  );
  return { applied: true };
}
