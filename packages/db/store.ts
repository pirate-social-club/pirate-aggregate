import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { Hex } from "viem";
import {
  MAX_PRODUCTION_LOCAL_GRANT_SECONDS,
  MAX_PRODUCTION_SAFE_AGE_SECONDS,
  MAX_PRODUCTION_WATCHER_STALE_SECONDS,
  type AdmittedDeploymentConfig,
} from "../core/deployments.ts";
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
import { AggregateError, insist } from "../core/identity.ts";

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

export async function applyInitialSchema(pool: PgPool): Promise<void> {
  const sqlUrl = new URL("../../sql/0001_initial_schema.sql", import.meta.url);
  const ddl = await readFile(sqlUrl, "utf8");
  await withTransaction(pool, async (client) => {
    await client.query(ddl);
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
  readonly features_json: DiscoveryFeatures;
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
            issued_at_ms, features_json
       FROM community_discovery_state
      WHERE deployment_id = $1 AND community_id = $2`,
    [deploymentId, communityId],
  );
  return res.rowCount === 1 ? res.rows[0]! : null;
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

async function isRetiredGeneration(
  client: PgClient,
  deploymentId: string,
  communityId: Hex,
  generation: string,
): Promise<boolean> {
  const res = await client.query(
    `SELECT 1 FROM discovery_snapshot_attempts
      WHERE deployment_id = $1 AND community_id = $2 AND generation = $3 AND retired = TRUE
      LIMIT 1`,
    [deploymentId, communityId, generation],
  );
  return res.rowCount === 1;
}

async function revokeCommunityDiscoveryUnderLock(
  client: PgClient,
  deploymentId: string,
  communityId: Hex,
  reason: string,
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
    `UPDATE community_discovery_state
        SET grant_expires_at_ms = 0,
            last_error = $3
      WHERE deployment_id = $1 AND community_id = $2`,
    [deploymentId, communityId, reason],
  );
}

/**
 * Explicitly invalidates a community's active discovery state (e.g., on 409 resync
 * or confirmed binding drift), retiring open delta chains while protecting newer state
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

    await revokeCommunityDiscoveryUnderLock(client, input.deploymentId, input.communityId, input.reason);
    if (input.expectedGeneration !== undefined) {
      await client.query(
        `DELETE FROM staged_delta_events
          WHERE chain_id IN (
            SELECT chain_id FROM discovery_delta_chains
             WHERE deployment_id = $1 AND community_id = $2 AND generation = $3 AND retired = FALSE
          )`,
        [input.deploymentId, input.communityId, input.expectedGeneration],
      );
      await client.query(
        `UPDATE discovery_delta_chains
            SET retired = TRUE
          WHERE deployment_id = $1 AND community_id = $2 AND generation = $3 AND retired = FALSE`,
        [input.deploymentId, input.communityId, input.expectedGeneration],
      );
    } else {
      await client.query(
        `DELETE FROM staged_delta_events
          WHERE chain_id IN (
            SELECT chain_id FROM discovery_delta_chains
             WHERE deployment_id = $1 AND community_id = $2 AND retired = FALSE
          )`,
        [input.deploymentId, input.communityId],
      );
      await client.query(
        `UPDATE discovery_delta_chains
            SET retired = TRUE
          WHERE deployment_id = $1 AND community_id = $2 AND retired = FALSE`,
        [input.deploymentId, input.communityId],
      );
    }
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

async function applyImmediateNegativePostSuppression(
  client: PgClient,
  deploymentId: string,
  communityId: Hex,
  post: StagedPostPayload,
): Promise<void> {
  if (isNegativePost(post)) {
    await client.query(
      `UPDATE community_post_overlays
          SET visible = FALSE,
              withdrawn = $4,
              lost_files = $5,
              approved_for_display = FALSE,
              catalog_state = COALESCE($6, catalog_state),
              updated_at = now()
        WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
      [deploymentId, communityId, post.postId, post.withdrawn, post.lostFiles, post.catalogState],
    );
    await client.query(
      `DELETE FROM community_open_draws WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
      [deploymentId, communityId, post.postId],
    );
  } else if (post.kind === "song" && (post.catalogState !== "published" || !post.activities?.karaoke)) {
    await client.query(
      `DELETE FROM community_open_draws WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
      [deploymentId, communityId, post.postId],
    );
  }
}

/**
 * Stages one validated snapshot page under a tracked attempt row without extending
 * any existing discovery grant. Enforces immutable totalCount, contiguous offsets,
 * cross-page order, unique postIds across kinds, 60-second snapshot window, live binding,
 * and single terminal page.
 */
export async function stageDiscoverySnapshotPage(
  pool: PgPool,
  page: ValidatedSnapshotResponse,
): Promise<{ readonly attemptId: string }> {
  const { verifiedBinding } = page;

  const outcome = await withTransaction(
    pool,
    async (client): Promise<{ readonly ok: true; readonly attemptId: string } | { readonly ok: false; readonly error: AggregateError }> => {
    const { matches, live } = await lockAndCheckLiveBinding(client, verifiedBinding);
    const active = await fetchActiveDiscovery(client, verifiedBinding.deploymentId, verifiedBinding.communityId);

    if (!matches) {
      if (active !== null && !activeMatchesLive(active, live)) {
        await revokeCommunityDiscoveryUnderLock(
          client,
          verifiedBinding.deploymentId,
          verifiedBinding.communityId,
          "binding_changed",
        );
      }
      return { ok: false, error: new AggregateError("binding_changed", "Live community binding changed before staging", 409) };
    }

    if (
      active !== null &&
      active.generation !== page.generation &&
      (await isRetiredGeneration(client, verifiedBinding.deploymentId, verifiedBinding.communityId, page.generation))
    ) {
      throw new AggregateError("stale_generation", "Cannot stage snapshot for previously retired generation", 409);
    }

    const existingAttempt = await client.query<{
      attempt_id: string;
      binding_digest: string;
      reconciliation_version: string;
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
      `SELECT attempt_id, binding_digest, reconciliation_version, base_seq, highest_head_seq,
              compaction_floor_seq, total_count, next_offset, last_order_key,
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
           reconciliation_version, base_seq, highest_head_seq, compaction_floor_seq,
           total_count, next_offset, last_order_key, last_response_version, last_issued_at_ms,
           started_at_ms, expires_at_ms, terminal_received, retired
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,FALSE)`,
        [
          attemptIdOut,
          verifiedBinding.deploymentId,
          verifiedBinding.communityId,
          page.generation,
          page.snapshotId,
          page.bindingDigest,
          verifiedBinding.reconciliationVersion.toString(),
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
        ],
      );
    } else {
      const a = existingAttempt.rows[0]!;
      if (a.retired) {
        await client.query(`DELETE FROM staged_local_overlays WHERE attempt_id = $1`, [a.attempt_id]);
        return { ok: false, error: new AggregateError("snapshot_attempt_retired", "Snapshot attempt already retired", 409) };
      }
      if (page.receivedAtMs > Number(a.expires_at_ms)) {
        await client.query(`UPDATE discovery_snapshot_attempts SET retired = TRUE WHERE attempt_id = $1`, [a.attempt_id]);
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
                terminal_received = $8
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

    const canApplyImmediateNegatives =
      active !== null && active.generation === page.generation && activeMatchesLive(active, live);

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
      if (!page.complete && canApplyImmediateNegatives) {
        await applyImmediateNegativePostSuppression(
          client,
          verifiedBinding.deploymentId,
          verifiedBinding.communityId,
          serialized,
        );
      }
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
}

/**
 * Stages one validated delta page (supporting both steady-state multi-page deltas
 * and snapshot catch-up chains).
 * - Non-terminal pages (hasMore=true) immediately apply negative evidence (removals,
 *   suppressed posts, disabled features, incomplete/empty Live or openDraws) without
 *   advancing active_seq, extending grant_expires_at_ms, or publishing positives.
 * - Caught-up tail (hasMore=false) atomically commits all staged events (and snapshot
 *   promotion if attemptId is set), retires superseded attempts/chains, and cleans up
 *   only its own staged rows.
 */
export async function stageDiscoveryDeltaPage(
  pool: PgPool,
  input: {
    readonly page: ValidatedDeltaResponse;
    readonly chainId?: string;
    readonly attemptId?: string;
    readonly nowMs: number;
  },
): Promise<{ readonly chainId: string; readonly committed: boolean }> {
  const { page, nowMs } = input;
  const binding = page.verifiedBinding;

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

    const retireChainOwnRows = async (cid: string | undefined): Promise<void> => {
      if (!cid) return;
      await client.query(`UPDATE discovery_delta_chains SET retired = TRUE WHERE chain_id = $1`, [cid]);
      await client.query(`DELETE FROM staged_delta_events WHERE chain_id = $1`, [cid]);
    };

    const retireAttemptOwnRows = async (aid: string | undefined): Promise<void> => {
      if (!aid) return;
      await client.query(`UPDATE discovery_snapshot_attempts SET retired = TRUE WHERE attempt_id = $1`, [aid]);
      await client.query(`DELETE FROM staged_local_overlays WHERE attempt_id = $1`, [aid]);
    };

    if (!matches) {
      if (active !== null && !activeMatchesLive(active, live)) {
        await revokeCommunityDiscoveryUnderLock(client, binding.deploymentId, binding.communityId, "binding_changed");
      }
      await retireChainOwnRows(input.chainId);
      await retireAttemptOwnRows(input.attemptId);
      return { ok: false, error: new AggregateError("binding_changed", "Live community binding drifted before delta step", 409) };
    }

    let expectedNextSince: bigint;
    let minResp: bigint;
    let minIssued: number;
    let minHead: bigint;
    let minFloor: bigint;
    let attemptRow: SnapshotAttemptRow | null = null;

    if (input.attemptId !== undefined) {
      const attRes = await client.query<SnapshotAttemptRow>(
        `SELECT attempt_id, deployment_id, community_id, generation, binding_digest,
                reconciliation_version, base_seq, highest_head_seq, compaction_floor_seq,
                total_count, next_offset, last_response_version, last_issued_at_ms,
                started_at_ms, expires_at_ms, terminal_received, retired
           FROM discovery_snapshot_attempts
          WHERE attempt_id = $1
          FOR UPDATE`,
        [input.attemptId],
      );
      insist(attRes.rowCount === 1, "snapshot_attempt_not_found", "Unknown snapshot attempt", 409);
      attemptRow = attRes.rows[0]!;
      insist(
        attemptRow.deployment_id === binding.deploymentId && attemptRow.community_id === binding.communityId,
        "attempt_binding_mismatch",
        "Cross-deployment or cross-community snapshot attempt mismatch",
        409,
      );
      if (attemptRow.retired) {
        await retireChainOwnRows(input.chainId);
        await client.query(`DELETE FROM staged_local_overlays WHERE attempt_id = $1`, [attemptRow.attempt_id]);
        return { ok: false, error: new AggregateError("snapshot_attempt_retired", "Snapshot attempt already retired", 409) };
      }
      if (nowMs > Number(attemptRow.expires_at_ms)) {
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

      expectedNextSince = BigInt(attemptRow.base_seq);
      minResp = BigInt(attemptRow.last_response_version);
      minIssued = Number(attemptRow.last_issued_at_ms);
      minHead = BigInt(attemptRow.highest_head_seq);
      minFloor = BigInt(attemptRow.compaction_floor_seq);

      if (active !== null) {
        if (active.generation !== attemptRow.generation) {
          if (await isRetiredGeneration(client, binding.deploymentId, binding.communityId, attemptRow.generation)) {
            await retireChainOwnRows(input.chainId);
            await retireAttemptOwnRows(attemptRow.attempt_id);
            return { ok: false, error: new AggregateError("stale_generation", "Cannot promote previously retired generation", 409) };
          }
          // Even across a valid generation rotation, wall-clock issue time cannot regress.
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
      if (!activeMatchesLive(active, live)) {
        await revokeCommunityDiscoveryUnderLock(client, binding.deploymentId, binding.communityId, "discovery_resync_required");
        await retireChainOwnRows(input.chainId);
        return { ok: false, error: new AggregateError("discovery_resync_required", "Active discovery state no longer matches live binding", 409) };
      }
      if (active.generation !== page.generation) {
        const retired = await isRetiredGeneration(client, binding.deploymentId, binding.communityId, page.generation);
        if (retired || page.issuedAtMs < Number(active.issued_at_ms)) {
          // Late error/delta from an older generation: protect newer active state.
          await retireChainOwnRows(input.chainId);
          return { ok: false, error: new AggregateError("stale_generation", "Ignoring stale delta from superseded generation", 409) };
        }
        await revokeCommunityDiscoveryUnderLock(client, binding.deploymentId, binding.communityId, "discovery_resync_required");
        await retireChainOwnRows(input.chainId);
        return { ok: false, error: new AggregateError("discovery_resync_required", "Generation mismatch requires snapshot resync", 409) };
      }
      expectedNextSince = BigInt(active.active_seq);
      minResp = BigInt(active.response_version);
      minIssued = Number(active.issued_at_ms);
      minHead = BigInt(active.highest_head_seq);
      minFloor = BigInt(active.compaction_floor_seq);
    }

    if (input.chainId !== undefined) {
      const chainRes = await client.query<{
        chain_id: string;
        deployment_id: string;
        community_id: Hex;
        attempt_id: string | null;
        generation: string;
        binding_digest: Hex;
        reconciliation_version: string;
        next_since: string;
        highest_head_seq: string;
        compaction_floor_seq: string;
        last_response_version: string;
        last_issued_at_ms: string;
        retired: boolean;
      }>(
        `SELECT chain_id, deployment_id, community_id, attempt_id, generation, binding_digest,
                reconciliation_version, next_since, highest_head_seq, compaction_floor_seq,
                last_response_version, last_issued_at_ms, retired
           FROM discovery_delta_chains
          WHERE chain_id = $1
          FOR UPDATE`,
        [input.chainId],
      );
      insist(chainRes.rowCount === 1, "delta_chain_not_found", "Unknown delta chain", 409);
      const ch = chainRes.rows[0]!;
      if (ch.retired) {
        await client.query(`DELETE FROM staged_delta_events WHERE chain_id = $1`, [ch.chain_id]);
        return { ok: false, error: new AggregateError("delta_chain_retired", "Delta chain already retired", 409) };
      }
      insist(
        ch.deployment_id === binding.deploymentId &&
          ch.community_id === binding.communityId &&
          (ch.attempt_id ?? undefined) === input.attemptId &&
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

      if (page.compactionFloorSeq > expectedNextSince) {
        if (active !== null && active.generation === page.generation && activeMatchesLive(active, live)) {
          await revokeCommunityDiscoveryUnderLock(client, binding.deploymentId, binding.communityId, "compaction_mid_run");
        }
        await retireChainOwnRows(ch.chain_id);
        await retireAttemptOwnRows(input.attemptId);
        return { ok: false, error: new AggregateError("discovery_resync_required", "History compacted past delta continuation", 409) };
      }
    }

    if (page.compactionFloorSeq > expectedNextSince) {
      if (active !== null && active.generation === page.generation && activeMatchesLive(active, live)) {
        await revokeCommunityDiscoveryUnderLock(client, binding.deploymentId, binding.communityId, "compaction_mid_run");
      }
      await retireAttemptOwnRows(input.attemptId);
      return { ok: false, error: new AggregateError("discovery_resync_required", "History compacted past expected sequence", 409) };
    }

    insist(page.since === expectedNextSince, "delta_chain_gap", "Non-contiguous delta since sequence", 409);
    insist(page.responseVersion > minResp, "stale_response_version", "Non-monotonic delta responseVersion", 409);
    insist(page.issuedAtMs >= minIssued, "discovery_clock_regressed", "Delta issuedAtMs regressed", 409);
    insist(page.headSeq >= minHead, "delta_head_regressed", "Delta headSeq regressed", 409);
    insist(page.compactionFloorSeq >= minFloor, "compaction_floor_regressed", "Delta compactionFloorSeq regressed", 409);

    const serializedEvents = page.events.map(serializeDeltaEventForStage);

    if (page.hasMore) {
      insist(page.events.length > 0 && page.seq > page.since, "empty_nonterminal_delta_page", "Non-terminal delta page must make progress", 409);

      let activeChainId: string;
      if (input.chainId === undefined) {
        activeChainId = randomUUID();
        await client.query(
          `INSERT INTO discovery_delta_chains (
             chain_id, deployment_id, community_id, attempt_id, generation, binding_digest,
             reconciliation_version, start_since, next_since, highest_head_seq,
             compaction_floor_seq, last_response_version, last_issued_at_ms, retired
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,FALSE)`,
          [
            activeChainId,
            binding.deploymentId,
            binding.communityId,
            input.attemptId ?? null,
            page.generation,
            page.bindingDigest,
            binding.reconciliationVersion.toString(),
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
      if (active !== null && active.generation === page.generation && activeMatchesLive(active, live)) {
        let curFeatures: DiscoveryFeatures = { ...active.features_json };
        let featuresRestricted = false;
        for (const evt of serializedEvents) {
          if (evt.type === "post_removed") {
            await client.query(
              `DELETE FROM community_post_overlays
                WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
              [binding.deploymentId, binding.communityId, evt.postId],
            );
          } else if (evt.type === "post_upsert") {
            await applyImmediateNegativePostSuppression(client, binding.deploymentId, binding.communityId, evt.post);
          } else if (evt.type === "meta_replaced") {
            const nextFeatures: DiscoveryFeatures = {
              study: curFeatures.study && evt.features.study,
              karaoke: curFeatures.karaoke && evt.features.karaoke,
              dance: curFeatures.dance && evt.features.dance,
              rewards: curFeatures.rewards && evt.features.rewards,
              live: curFeatures.live && evt.features.live,
              videos: curFeatures.videos && evt.features.videos,
            };
            curFeatures = nextFeatures;
            featuresRestricted = true;
          }
        }
        if (featuresRestricted) {
          await client.query(
            `UPDATE community_discovery_state
                SET features_json = $3::jsonb
              WHERE deployment_id = $1 AND community_id = $2`,
            [binding.deploymentId, binding.communityId, JSON.stringify(curFeatures)],
          );
        }
        if (!page.livePostsComplete || page.livePosts.length === 0 || !curFeatures.live) {
          await client.query(
            `DELETE FROM community_live_cards WHERE deployment_id = $1 AND community_id = $2`,
            [binding.deploymentId, binding.communityId],
          );
        }
        if (!page.openDrawsComplete || page.openDraws.length === 0 || !curFeatures.rewards || !curFeatures.karaoke) {
          await client.query(
            `DELETE FROM community_open_draws WHERE deployment_id = $1 AND community_id = $2`,
            [binding.deploymentId, binding.communityId],
          );
        }
      }

      return { ok: true, chainId: activeChainId, committed: false };
    }

    // Caught-up tail (hasMore === false): verify highest observed head, fresh grant, and full metadata.
    const highestHeadSeq = page.headSeq > minHead ? page.headSeq : minHead;
    insist(page.seq >= highestHeadSeq, "delta_did_not_reach_highest_head", "Catch-up must reach highest observed headSeq", 409);
    insist(page.effectiveGrantExpiresAtMs > nowMs, "discovery_already_expired", "Delta grant already expired", 409);
    insist(page.features !== null && page.communityDisplay !== null, "delta_meta_missing", "Caught-up delta requires full metadata", 400);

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

    if (attemptRow !== null) {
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
      for (const evt of allEvents) {
        if (evt.type === "post_removed") {
          effectivePosts.delete(evt.postId);
        } else if (evt.type === "post_upsert") {
          effectivePosts.set(evt.post.postId, evt.post);
        }
      }

      await client.query(`DELETE FROM community_open_draws WHERE deployment_id = $1 AND community_id = $2`, [binding.deploymentId, binding.communityId]);
      await client.query(`DELETE FROM community_live_cards WHERE deployment_id = $1 AND community_id = $2`, [binding.deploymentId, binding.communityId]);
      await client.query(`DELETE FROM community_post_overlays WHERE deployment_id = $1 AND community_id = $2`, [binding.deploymentId, binding.communityId]);
      await client.query(
        `DELETE FROM community_authors WHERE deployment_id = $1 AND community_id = $2 AND bound_generation <> $3`,
        [binding.deploymentId, binding.communityId, page.generation],
      );

      for (const post of effectivePosts.values()) {
        await upsertOverlayRow(client, binding.deploymentId, binding.communityId, page.generation, post);
      }
      if (page.livePostsComplete && features.live) {
        await replaceLiveCards(client, binding.deploymentId, binding.communityId, page.generation, page.effectiveGrantExpiresAtMs, page.livePosts, nowMs);
      }
      if (page.openDrawsComplete && features.rewards && features.karaoke) {
        await replaceOpenDraws(client, binding.deploymentId, binding.communityId, page.generation, page.effectiveGrantExpiresAtMs, effectivePosts, page.openDraws, nowMs);
      }

      await client.query(
        `INSERT INTO community_discovery_state (
           deployment_id, community_id, verified_origin, bound_config_rev, bound_config_sha256,
           bound_controller_rev, bound_origin_rev, installation_id, bound_reconciliation_version,
           generation, active_seq, highest_head_seq, compaction_floor_seq, response_version,
           issued_at_ms, grant_expires_at_ms, features_json, display_json, last_ok_at, last_error
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18::jsonb,now(),NULL)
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
          JSON.stringify(features),
          JSON.stringify(display),
        ],
      );

      // Retire this attempt, superseded same-generation attempts, and older-generation attempts;
      // clean up ONLY this attempt's staged rows (other retired attempts clean their own rows on rejection).
      await client.query(
        `UPDATE discovery_snapshot_attempts
            SET retired = TRUE
          WHERE deployment_id = $1 AND community_id = $2
            AND (
              attempt_id = $3
              OR (generation = $4 AND last_response_version <= $5)
              OR (generation <> $4 AND last_issued_at_ms <= $6)
            )`,
        [
          binding.deploymentId,
          binding.communityId,
          attemptRow.attempt_id,
          page.generation,
          page.responseVersion.toString(),
          page.issuedAtMs,
        ],
      );
      await client.query(`DELETE FROM staged_local_overlays WHERE attempt_id = $1`, [attemptRow.attempt_id]);
    } else {
      for (const evt of allEvents) {
        if (evt.type === "post_removed") {
          await client.query(
            `DELETE FROM community_post_overlays
              WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
            [binding.deploymentId, binding.communityId, evt.postId],
          );
        } else if (evt.type === "post_upsert") {
          await upsertOverlayRow(client, binding.deploymentId, binding.communityId, page.generation, evt.post);
        }
      }

      await client.query(`DELETE FROM community_live_cards WHERE deployment_id = $1 AND community_id = $2`, [binding.deploymentId, binding.communityId]);
      if (page.livePostsComplete && features.live) {
        await replaceLiveCards(client, binding.deploymentId, binding.communityId, page.generation, page.effectiveGrantExpiresAtMs, page.livePosts, nowMs);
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
        await replaceOpenDraws(client, binding.deploymentId, binding.communityId, page.generation, page.effectiveGrantExpiresAtMs, map, page.openDraws, nowMs);
      }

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

    // Retire superseded delta chains and delete ONLY this chain's staged events.
    if (input.chainId !== undefined) {
      await client.query(`DELETE FROM staged_delta_events WHERE chain_id = $1`, [input.chainId]);
    }
    await client.query(
      `UPDATE discovery_delta_chains
          SET retired = TRUE
        WHERE deployment_id = $1 AND community_id = $2
          AND (
            ($3::uuid IS NOT NULL AND chain_id = $3::uuid)
            OR (generation = $4 AND last_response_version <= $5)
            OR (generation <> $4 AND last_issued_at_ms <= $6)
          )`,
      [
        binding.deploymentId,
        binding.communityId,
        input.chainId ?? null,
        page.generation,
        page.responseVersion.toString(),
        page.issuedAtMs,
      ],
    );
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
  },
): Promise<{ readonly holdId: string; readonly created: boolean }> {
  const newId = randomUUID();
  return withTransaction(pool, async (client) => {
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
  /** Required when outcome === 'applied' to verify exact canonical raw_logs membership. */
  readonly contractAddress?: string;
  readonly txHash?: Hex;
  readonly logIndex?: number;
}

/**
 * Atomically publishes a new safe reconciled/served block (deriving its timestamp
 * from canonical block_headers) AND resolves each named adverse hold individually
 * against verified canonical header/log evidence. Unlisted holds remain active.
 */
export async function publishSafeStateAndResolveHolds(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly safeBlockNumber: bigint;
    readonly safeBlockHash: Hex;
    readonly resolutions: readonly HoldResolutionInput[];
  },
): Promise<{ readonly resolvedCount: number }> {
  return withTransaction(pool, async (client) => {
    const depRes = await client.query<{
      directory_address: string;
      posts_address: string;
      freeze_reason: string | null;
    }>(
      `SELECT directory_address, posts_address, freeze_reason
         FROM deployments
        WHERE deployment_id = $1
        FOR UPDATE`,
      [input.deploymentId],
    );
    insist(depRes.rowCount === 1, "deployment_not_found", "Unknown deployment", 404);
    const dep = depRes.rows[0]!;
    insist(dep.freeze_reason === null, "deployment_frozen", `Deployment frozen: ${dep.freeze_reason}`, 503);

    const headerRes = await client.query<{ block_timestamp: string }>(
      `SELECT block_timestamp FROM block_headers
        WHERE deployment_id = $1 AND block_number = $2 AND block_hash = $3 AND canonical = TRUE`,
      [input.deploymentId, input.safeBlockNumber.toString(), input.safeBlockHash],
    );
    insist(headerRes.rowCount === 1, "safe_header_not_canonical", "Safe block header must be canonical", 409);
    const safeBlockTs = Number(headerRes.rows[0]!.block_timestamp);

    await client.query(
      `UPDATE deployments
          SET reconciled_block = $2,
              reconciled_block_hash = $3,
              reconciled_block_ts = $4,
              reconciled_at = now(),
              served_block = $2,
              served_block_hash = $3,
              served_block_ts = $4,
              projection_version = projection_version + 1
        WHERE deployment_id = $1`,
      [input.deploymentId, input.safeBlockNumber.toString(), input.safeBlockHash, safeBlockTs],
    );

    let resolvedCount = 0;
    for (const r of input.resolutions) {
      const holdRes = await client.query<{
        observed_block_number: string;
        observed_block_hash: string;
        log_identity: string;
      }>(
        `SELECT observed_block_number, observed_block_hash, log_identity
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

    return { resolvedCount };
  });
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
 * Atomic deployment-wide reorg rollback:
 * - Locks deployment row first.
 * - Derives timestamps exclusively from canonical block_headers.
 * - Marks orphaned block_headers, raw_logs, and crossing scan_ranges non-canonical.
 * - Computes proven contiguous coverage across contracts and preserves NULL or lagging pointers
 *   (never advancing served_block or reconciled_block forward).
 * - Resets tip_watcher_state freshness and clears derived state above the rewound cutoff
 *   (posts, post_revisions, config_revisions, publisher_revocations, proof_authorities,
 *   local discovery joins, and feed snapshots) while preserving raw orphan evidence,
 *   adverse_holds, and moderation_overrides.
 * - Increments reconciliation_version and projection_version to fence stale workers.
 */
export async function rollbackDeploymentToAncestor(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly ancestorBlockNumber: bigint;
    readonly ancestorBlockHash: Hex;
    readonly freezeReason: string;
  },
): Promise<{
  readonly reconciliationVersion: bigint;
  readonly scannedBlock: bigint | null;
  readonly reconciledBlock: bigint | null;
  readonly servedBlock: bigint | null;
}> {
  return withTransaction(pool, async (client) => {
    const depRes = await client.query<{
      directory_address: string;
      posts_address: string;
      directory_start_block: string;
      posts_start_block: string;
      scanned_block: string | null;
      reconciled_block: string | null;
      served_block: string | null;
    }>(
      `SELECT directory_address, posts_address, directory_start_block, posts_start_block,
              scanned_block, reconciled_block, served_block
         FROM deployments
        WHERE deployment_id = $1
        FOR UPDATE`,
      [input.deploymentId],
    );
    insist(depRes.rowCount === 1, "deployment_not_found", "Deployment missing during rollback", 404);
    const dep = depRes.rows[0]!;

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

    // 2. Compute highest contiguous canonical range coverage <= ancestorBlockNumber across
    //    each contract whose deployment start block <= ancestorBlockNumber.
    const maxContiguousForContract = async (contractAddr: string, startBlock: bigint): Promise<bigint | null> => {
      const ranges = await client.query<{ from_block: string; to_block: string }>(
        `SELECT from_block, to_block FROM scan_ranges
          WHERE deployment_id = $1 AND contract_address = $2 AND canonical = TRUE
          ORDER BY from_block ASC, to_block ASC`,
        [input.deploymentId, contractAddr],
      );
      if (ranges.rowCount === 0) return null;
      let covered: bigint | null = null;
      for (const r of ranges.rows) {
        const from = BigInt(r.from_block);
        const to = BigInt(r.to_block);
        if (covered === null) {
          if (from > startBlock) return null;
          if (to < startBlock) continue;
          covered = to;
        } else if (from <= covered + 1n) {
          if (to > covered) covered = to;
        } else {
          break;
        }
      }
      return covered;
    };

    const dirStart = BigInt(dep.directory_start_block);
    const postsStart = BigInt(dep.posts_start_block);
    const haveRanges =
      (await client.query(`SELECT 1 FROM scan_ranges WHERE deployment_id = $1 LIMIT 1`, [input.deploymentId])).rowCount === 1;

    let provenCap: bigint | null = input.ancestorBlockNumber;
    if (haveRanges) {
      const dirCov =
        dirStart > input.ancestorBlockNumber
          ? input.ancestorBlockNumber
          : await maxContiguousForContract(dep.directory_address, dirStart);
      const postsCov =
        postsStart > input.ancestorBlockNumber
          ? input.ancestorBlockNumber
          : await maxContiguousForContract(dep.posts_address, postsStart);

      if (dirCov === null) {
        provenCap = null;
      } else if (postsCov === null) {
        // Posts lost coverage at/after postsStart; only blocks strictly before postsStart can stay covered.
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

    // 3. Clear tip watcher freshness, feed snapshots, and local discovery joins across the frozen deployment.
    await client.query(
      `UPDATE tip_watcher_state
          SET observed_tip_block = NULL,
              observed_tip_hash = NULL,
              covered_from_block = NULL,
              last_ok_at = NULL,
              last_error = $2
        WHERE deployment_id = $1`,
      [input.deploymentId, input.freezeReason],
    );
    await client.query(`DELETE FROM feed_snapshots WHERE deployment_id = $1`, [input.deploymentId]);
    await client.query(`DELETE FROM community_open_draws WHERE deployment_id = $1`, [input.deploymentId]);
    await client.query(`DELETE FROM community_live_cards WHERE deployment_id = $1`, [input.deploymentId]);
    await client.query(`DELETE FROM community_post_overlays WHERE deployment_id = $1`, [input.deploymentId]);
    await client.query(`DELETE FROM community_authors WHERE deployment_id = $1`, [input.deploymentId]);
    await client.query(
      `UPDATE community_discovery_state
          SET grant_expires_at_ms = 0,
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

    // 4. Clean derived on-chain state strictly above derivedCutoff (or all if nextScanned is null).
    const cutoffStr = nextScanned === null ? "-1" : nextScanned.toString();

    const orphanedPostIds = await client.query<{ community_id: Hex; post_id: Hex }>(
      `SELECT DISTINCT community_id, post_id FROM post_revisions
        WHERE deployment_id = $1 AND block_number > $2`,
      [input.deploymentId, cutoffStr],
    );
    for (const row of orphanedPostIds.rows) {
      await client.query(
        `DELETE FROM blob_refs
          WHERE deployment_id = $1 AND community_id = $2 AND owner_id = $3
            AND owner_kind IN ('post_manifest', 'audio', 'lyrics', 'video', 'artwork')
            AND owner_rev IN (
              SELECT revision FROM post_revisions
               WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND block_number > $4
            )`,
        [input.deploymentId, row.community_id, row.post_id, cutoffStr],
      );
      const surviving = await client.query<{ max_rev: string | null }>(
        `SELECT MAX(revision) AS max_rev FROM post_revisions
          WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND block_number <= $4`,
        [input.deploymentId, row.community_id, row.post_id, cutoffStr],
      );
      const maxRev = surviving.rows[0]?.max_rev;
      if (maxRev === null || maxRev === undefined) {
        await client.query(
          `DELETE FROM post_revisions WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
          [input.deploymentId, row.community_id, row.post_id],
        );
        await client.query(
          `DELETE FROM posts WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
          [input.deploymentId, row.community_id, row.post_id],
        );
      } else {
        await client.query(
          `UPDATE posts
              SET chain_latest_rev = $4,
                  displayed_rev = CASE WHEN displayed_rev IS NOT NULL AND displayed_rev > $4 THEN NULL ELSE displayed_rev END,
                  recovery_state = 'pending'
            WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
          [input.deploymentId, row.community_id, row.post_id, maxRev],
        );
        await client.query(
          `DELETE FROM post_revisions
            WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND block_number > $4`,
          [input.deploymentId, row.community_id, row.post_id, cutoffStr],
        );
      }
    }

    const affectedConfigComms = await client.query<{ community_id: Hex }>(
      `SELECT DISTINCT community_id FROM config_revisions
        WHERE deployment_id = $1 AND block_number > $2`,
      [input.deploymentId, cutoffStr],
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
    for (const row of affectedConfigComms.rows) {
      await client.query(
        `UPDATE communities
            SET config_revision = COALESCE(
                  (SELECT MAX(config_revision) FROM config_revisions
                    WHERE deployment_id = $1 AND community_id = $2),
                  0
                ),
                policy_state = 'pending'
          WHERE deployment_id = $1 AND community_id = $2`,
        [input.deploymentId, row.community_id],
      );
    }

    await client.query(
      `DELETE FROM proof_authorities WHERE deployment_id = $1 AND block_number > $2`,
      [input.deploymentId, cutoffStr],
    );

    const updated = await client.query<{ reconciliation_version: string }>(
      `UPDATE deployments
          SET scanned_block = $2,
              scanned_block_hash = $3,
              reconciled_block = $4,
              reconciled_block_hash = $5,
              reconciled_block_ts = $6,
              served_block = $7,
              served_block_hash = $8,
              served_block_ts = $9,
              reconciliation_version = reconciliation_version + 1,
              projection_version = projection_version + 1,
              freeze_reason = $10
        WHERE deployment_id = $1
        RETURNING reconciliation_version`,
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
      ],
    );
    return {
      reconciliationVersion: BigInt(updated.rows[0]!.reconciliation_version),
      scannedBlock: nextScanned,
      reconciledBlock: nextReconciled,
      servedBlock: nextServed,
    };
  });
}

/**
 * Fenced worker write guard: commits a post revision hydration result only if
 * reconciliation_version matches AND the target block header AND raw log are
 * still marked canonical = TRUE at matching block height.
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
  },
): Promise<{ readonly applied: boolean }> {
  return withTransaction(pool, async (client) => {
    const dep = await client.query<{ reconciliation_version: string; posts_address: string }>(
      `SELECT reconciliation_version, posts_address FROM deployments WHERE deployment_id = $1 FOR SHARE`,
      [input.deploymentId],
    );
    if (dep.rowCount !== 1 || BigInt(dep.rows[0]!.reconciliation_version) !== input.expectedReconciliationVersion) {
      return { applied: false };
    }
    const postsAddr = dep.rows[0]!.posts_address;

    const canonicalHeader = await client.query<{ block_number: string }>(
      `SELECT block_number FROM block_headers
        WHERE deployment_id = $1 AND block_hash = $2 AND canonical = TRUE`,
      [input.deploymentId, input.expectedBlockHash],
    );
    if (canonicalHeader.rowCount !== 1) return { applied: false };
    const blockNumber = canonicalHeader.rows[0]!.block_number;

    const canonicalLog = await client.query(
      `SELECT 1 FROM raw_logs
        WHERE deployment_id = $1 AND contract_address = $2 AND block_hash = $3
          AND block_number = $4 AND tx_hash = $5 AND log_index = $6 AND canonical = TRUE`,
      [input.deploymentId, postsAddr, input.expectedBlockHash, blockNumber, input.expectedTxHash, input.expectedLogIndex],
    );
    if (canonicalLog.rowCount !== 1) return { applied: false };

    const res = await client.query(
      `UPDATE post_revisions
          SET hydration_state = $8,
              hydration_reason = $9
        WHERE deployment_id = $1
          AND community_id = $2
          AND post_id = $3
          AND revision = $4
          AND block_number = $10
          AND block_hash = $5
          AND tx_hash = $6
          AND log_index = $7`,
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
      ],
    );
    return { applied: (res.rowCount ?? 0) === 1 };
  });
}
