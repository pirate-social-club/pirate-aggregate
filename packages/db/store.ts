import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { Hex } from "viem";
import type { AdmittedDeploymentConfig } from "../core/deployments.ts";
import type {
  DiscoveryCommunityDisplay,
  DiscoveryFeatures,
  DiscoveryLivePost,
  DiscoveryOpenDraw,
  DiscoveryPostRecord,
  ExpectedDiscoveryBinding,
  ValidatedDeltaResponse,
  ValidatedSnapshotResponse,
} from "../core/discovery.ts";
import { AggregateError, insist } from "../core/identity.ts";

export type PgPool = pg.Pool;
export type PgClient = pg.PoolClient;

export function createPool(connectionString: string): PgPool {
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

export async function admitDeployment(
  pool: PgPool,
  config: AdmittedDeploymentConfig,
): Promise<void> {
  await withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO deployments (
         deployment_id, chain_id, genesis_hash, directory_address, posts_address,
         directory_start_block, posts_start_block, directory_runtime_hash,
         directory_abi_sha256, posts_runtime_hash, enabled, is_testnet,
         max_safe_age_seconds, max_watcher_stale_seconds, max_local_grant_seconds
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (deployment_id) DO NOTHING`,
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
  });
}

/** Stages one validated snapshot page privately without extending any existing discovery grant. */
export async function stageDiscoverySnapshotPage(
  pool: PgPool,
  deploymentId: string,
  communityId: Hex,
  page: ValidatedSnapshotResponse,
): Promise<void> {
  await withTransaction(pool, async (client) => {
    for (const post of page.posts) {
      await client.query(
        `INSERT INTO staged_local_overlays (
           deployment_id, community_id, generation, snapshot_id, base_seq, kind, post_id, payload_json
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
        [
          deploymentId,
          communityId,
          page.generation,
          page.snapshotId,
          page.baseSeq.toString(),
          post.kind,
          post.postId,
          JSON.stringify(serializePostForStage(post)),
        ],
      );
    }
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

/**
 * Atomically promotes a completely staged snapshot plus its mandatory caught-up
 * delta starting from since === baseSeq. Replaces overlays, Live cards, and open
 * draws, deletes omitted rows, and clears stale authors from older generations.
 */
export async function commitStagedSnapshotWithCatchup(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly binding: ExpectedDiscoveryBinding;
    readonly terminalSnapshot: ValidatedSnapshotResponse;
    readonly catchupDelta: ValidatedDeltaResponse;
  },
): Promise<void> {
  const { deploymentId, binding, terminalSnapshot, catchupDelta } = input;
  insist(terminalSnapshot.complete, "snapshot_not_terminal");
  insist(!catchupDelta.hasMore, "catchup_delta_not_caught_up");
  insist(catchupDelta.generation === terminalSnapshot.generation, "catchup_generation_mismatch");
  insist(catchupDelta.since === terminalSnapshot.baseSeq, "catchup_since_mismatch");
  insist(catchupDelta.responseVersion > terminalSnapshot.responseVersion, "catchup_response_version_stale");
  insist(catchupDelta.features !== null && catchupDelta.communityDisplay !== null, "catchup_meta_missing");

  await withTransaction(pool, async (client) => {
    const stagedRes = await client.query<{ post_id: Hex; payload_json: StagedPostPayload }>(
      `SELECT post_id, payload_json
         FROM staged_local_overlays
        WHERE deployment_id = $1
          AND community_id = $2
          AND generation = $3
          AND snapshot_id = $4
          AND base_seq = $5
        ORDER BY kind ASC, post_id ASC`,
      [
        deploymentId,
        binding.communityId,
        terminalSnapshot.generation,
        terminalSnapshot.snapshotId,
        terminalSnapshot.baseSeq.toString(),
      ],
    );

    insist(
      stagedRes.rowCount === terminalSnapshot.totalCount,
      "staged_snapshot_count_mismatch",
      `Expected ${terminalSnapshot.totalCount} staged items, found ${stagedRes.rowCount}`,
    );

    const effectivePosts = new Map<Hex, StagedPostPayload>();
    for (const row of stagedRes.rows) {
      effectivePosts.set(row.post_id, row.payload_json);
    }

    let features: DiscoveryFeatures = catchupDelta.features!;
    let display: DiscoveryCommunityDisplay = catchupDelta.communityDisplay!;

    for (const evt of catchupDelta.events) {
      if (evt.type === "post_removed") {
        effectivePosts.delete(evt.postId);
      } else if (evt.type === "post_upsert") {
        effectivePosts.set(evt.postId, serializePostForStage(evt));
      } else if (evt.type === "meta_replaced") {
        features = evt.features;
        display = evt.communityDisplay;
      }
    }
    // Caught-up tail metadata is authoritative for the terminal watermark.
    features = catchupDelta.features!;
    display = catchupDelta.communityDisplay!;

    // Clear existing generation-scoped dynamic sets and overlays cleanly.
    await client.query(
      `DELETE FROM community_open_draws WHERE deployment_id = $1 AND community_id = $2`,
      [deploymentId, binding.communityId],
    );
    await client.query(
      `DELETE FROM community_live_cards WHERE deployment_id = $1 AND community_id = $2`,
      [deploymentId, binding.communityId],
    );
    await client.query(
      `DELETE FROM community_post_overlays WHERE deployment_id = $1 AND community_id = $2`,
      [deploymentId, binding.communityId],
    );
    await client.query(
      `DELETE FROM community_authors
        WHERE deployment_id = $1 AND community_id = $2 AND bound_generation <> $3`,
      [deploymentId, binding.communityId, catchupDelta.generation],
    );

    for (const post of effectivePosts.values()) {
      await upsertOverlayRow(client, deploymentId, binding.communityId, catchupDelta.generation, post);
    }

    if (catchupDelta.livePostsComplete && features.live) {
      await replaceLiveCards(
        client,
        deploymentId,
        binding.communityId,
        catchupDelta.generation,
        catchupDelta.effectiveGrantExpiresAtMs,
        catchupDelta.livePosts,
      );
    }

    if (catchupDelta.openDrawsComplete && features.rewards && features.karaoke) {
      await replaceOpenDraws(
        client,
        deploymentId,
        binding.communityId,
        catchupDelta.generation,
        catchupDelta.effectiveGrantExpiresAtMs,
        effectivePosts,
        catchupDelta.openDraws,
      );
    }

    await client.query(
      `INSERT INTO community_discovery_state (
         deployment_id, community_id, verified_origin, bound_config_rev, bound_config_sha256,
         bound_controller_rev, bound_origin_rev, installation_id, generation, active_seq,
         compaction_floor_seq, response_version, issued_at_ms, grant_expires_at_ms,
         features_json, display_json, last_ok_at, last_error
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,now(),NULL)
       ON CONFLICT (deployment_id, community_id) DO UPDATE SET
         verified_origin = EXCLUDED.verified_origin,
         bound_config_rev = EXCLUDED.bound_config_rev,
         bound_config_sha256 = EXCLUDED.bound_config_sha256,
         bound_controller_rev = EXCLUDED.bound_controller_rev,
         bound_origin_rev = EXCLUDED.bound_origin_rev,
         installation_id = EXCLUDED.installation_id,
         generation = EXCLUDED.generation,
         active_seq = EXCLUDED.active_seq,
         compaction_floor_seq = EXCLUDED.compaction_floor_seq,
         response_version = EXCLUDED.response_version,
         issued_at_ms = EXCLUDED.issued_at_ms,
         grant_expires_at_ms = EXCLUDED.grant_expires_at_ms,
         features_json = EXCLUDED.features_json,
         display_json = EXCLUDED.display_json,
         last_ok_at = now(),
         last_error = NULL`,
      [
        deploymentId,
        binding.communityId,
        binding.canonicalOrigin,
        binding.configurationRevision.toString(),
        binding.configurationSha256,
        binding.controllerRevision.toString(),
        binding.originRevision.toString(),
        binding.installationId,
        catchupDelta.generation,
        catchupDelta.seq.toString(),
        catchupDelta.compactionFloorSeq.toString(),
        catchupDelta.responseVersion.toString(),
        catchupDelta.issuedAtMs,
        catchupDelta.effectiveGrantExpiresAtMs,
        JSON.stringify(features),
        JSON.stringify(display),
      ],
    );

    await client.query(
      `DELETE FROM staged_local_overlays
        WHERE deployment_id = $1 AND community_id = $2`,
      [deploymentId, binding.communityId],
    );
  });
}

/** Applies a steady-state caught-up delta against an active community_discovery_state row. */
export async function applyCaughtUpDiscoveryDelta(
  pool: PgPool,
  deploymentId: string,
  binding: ExpectedDiscoveryBinding,
  delta: ValidatedDeltaResponse,
): Promise<void> {
  insist(!delta.hasMore, "delta_not_caught_up");
  insist(delta.features !== null && delta.communityDisplay !== null, "delta_meta_missing");

  await withTransaction(pool, async (client) => {
    const stateRes = await client.query<{
      generation: string;
      active_seq: string;
      response_version: string;
    }>(
      `SELECT generation, active_seq, response_version
         FROM community_discovery_state
        WHERE deployment_id = $1 AND community_id = $2
        FOR UPDATE`,
      [deploymentId, binding.communityId],
    );
    insist(stateRes.rowCount === 1, "discovery_state_missing", "Must complete snapshot before delta", 409);
    const cur = stateRes.rows[0]!;
    insist(cur.generation === delta.generation, "generation_mismatch", "Generation changed", 409);
    insist(BigInt(cur.active_seq) === delta.since, "delta_since_mismatch", "Sequence mismatch", 409);
    insist(delta.responseVersion > BigInt(cur.response_version), "stale_response_version", "Non-monotonic responseVersion", 409);

    for (const evt of delta.events) {
      if (evt.type === "post_removed") {
        await client.query(
          `DELETE FROM community_post_overlays
            WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
          [deploymentId, binding.communityId, evt.postId],
        );
      } else if (evt.type === "post_upsert") {
        await upsertOverlayRow(
          client,
          deploymentId,
          binding.communityId,
          delta.generation,
          serializePostForStage(evt),
        );
      }
    }

    const features = delta.features!;
    const display = delta.communityDisplay!;

    // Always delete and replace Live and open draws (empty or incomplete clears all immediately).
    await client.query(
      `DELETE FROM community_live_cards WHERE deployment_id = $1 AND community_id = $2`,
      [deploymentId, binding.communityId],
    );
    if (delta.livePostsComplete && features.live) {
      await replaceLiveCards(
        client,
        deploymentId,
        binding.communityId,
        delta.generation,
        delta.effectiveGrantExpiresAtMs,
        delta.livePosts,
      );
    }

    await client.query(
      `DELETE FROM community_open_draws WHERE deployment_id = $1 AND community_id = $2`,
      [deploymentId, binding.communityId],
    );
    if (delta.openDrawsComplete && features.rewards && features.karaoke && delta.openDraws.length > 0) {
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
      }>(
        `SELECT post_id, kind, visible, withdrawn, lost_files, catalog_state,
                approved_for_display, activities_json, chain_revision, manifest_sha256
           FROM community_post_overlays
          WHERE deployment_id = $1 AND community_id = $2 AND bound_generation = $3`,
        [deploymentId, binding.communityId, delta.generation],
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
          expiresAtMs: null,
        });
      }
      await replaceOpenDraws(
        client,
        deploymentId,
        binding.communityId,
        delta.generation,
        delta.effectiveGrantExpiresAtMs,
        map,
        delta.openDraws,
      );
    }

    await client.query(
      `UPDATE community_discovery_state
          SET active_seq = $3,
              compaction_floor_seq = $4,
              response_version = $5,
              issued_at_ms = $6,
              grant_expires_at_ms = $7,
              features_json = $8::jsonb,
              display_json = $9::jsonb,
              last_ok_at = now(),
              last_error = NULL
        WHERE deployment_id = $1 AND community_id = $2`,
      [
        deploymentId,
        binding.communityId,
        delta.seq.toString(),
        delta.compactionFloorSeq.toString(),
        delta.responseVersion.toString(),
        delta.issuedAtMs,
        delta.effectiveGrantExpiresAtMs,
        JSON.stringify(features),
        JSON.stringify(display),
      ],
    );
  });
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
): Promise<void> {
  for (const card of livePosts) {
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
        grantExpiresAtMs,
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
    const cappedGrant = Math.min(grantExpiresAtMs, draw.cutoffAtMs);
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
): Promise<string> {
  const holdId = randomUUID();
  await pool.query(
    `INSERT INTO adverse_holds (
       hold_id, deployment_id, scope_kind, community_id, target_id, proof_type,
       reason_code, observed_block_number, observed_block_hash, log_identity
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      holdId,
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
  return holdId;
}

export async function clearAdverseHoldsCoveredBySafeBlock(
  pool: PgPool,
  deploymentId: string,
  safeBlockNumber: bigint,
  reason: "applied" | "orphaned",
): Promise<number> {
  const res = await pool.query(
    `UPDATE adverse_holds
        SET cleared_at = now(),
            cleared_by_block = $2,
            cleared_reason = $3
      WHERE deployment_id = $1
        AND cleared_at IS NULL
        AND observed_block_number <= $2`,
    [deploymentId, safeBlockNumber.toString(), reason],
  );
  return res.rowCount ?? 0;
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
 * Atomic deployment-wide reorg rollback: preserves raw orphan evidence and
 * moderation_overrides, marks orphaned headers/logs/ranges non-canonical, rewinds
 * served/reconciled/scanned pointers to the verified ancestor block, invalidates
 * feed_snapshots, and increments reconciliation_version to fence stale workers.
 */
export async function rollbackDeploymentToAncestor(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly ancestorBlockNumber: bigint;
    readonly ancestorBlockHash: Hex;
    readonly ancestorBlockTs: number;
    readonly freezeReason: string;
  },
): Promise<{ readonly reconciliationVersion: bigint }> {
  return withTransaction(pool, async (client) => {
    const ancestorHeader = await client.query(
      `SELECT 1 FROM block_headers
        WHERE deployment_id = $1 AND block_number = $2 AND block_hash = $3 AND canonical = TRUE`,
      [input.deploymentId, input.ancestorBlockNumber.toString(), input.ancestorBlockHash],
    );
    insist(ancestorHeader.rowCount === 1, "ancestor_header_missing", "Verified canonical ancestor header required", 409);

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
      `DELETE FROM feed_snapshots WHERE deployment_id = $1`,
      [input.deploymentId],
    );

    const updated = await client.query<{ reconciliation_version: string }>(
      `UPDATE deployments
          SET scanned_block = $2,
              scanned_block_hash = $3,
              reconciled_block = $2,
              reconciled_block_hash = $3,
              reconciled_block_ts = $4,
              served_block = $2,
              served_block_hash = $3,
              served_block_ts = $4,
              reconciliation_version = reconciliation_version + 1,
              projection_version = projection_version + 1,
              freeze_reason = $5
        WHERE deployment_id = $1
        RETURNING reconciliation_version`,
      [
        input.deploymentId,
        input.ancestorBlockNumber.toString(),
        input.ancestorBlockHash,
        input.ancestorBlockTs,
        input.freezeReason,
      ],
    );
    if (updated.rowCount !== 1) {
      throw new AggregateError("deployment_not_found", "Deployment missing during rollback", 404);
    }
    return { reconciliationVersion: BigInt(updated.rows[0]!.reconciliation_version) };
  });
}

/**
 * Fenced worker write guard: commits a post revision hydration result only if
 * the deployment's reconciliation_version and block_hash still match.
 */
export async function commitFencedHydration(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly expectedReconciliationVersion: bigint;
    readonly expectedBlockHash: Hex;
    readonly communityId: Hex;
    readonly postId: Hex;
    readonly revision: bigint;
    readonly hydrationState: "ok" | "invalid" | "missing" | "hidden" | "suppressed";
    readonly hydrationReason: string | null;
  },
): Promise<{ readonly applied: boolean }> {
  return withTransaction(pool, async (client) => {
    const dep = await client.query<{ reconciliation_version: string }>(
      `SELECT reconciliation_version FROM deployments WHERE deployment_id = $1 FOR SHARE`,
      [input.deploymentId],
    );
    if (dep.rowCount !== 1 || BigInt(dep.rows[0]!.reconciliation_version) !== input.expectedReconciliationVersion) {
      return { applied: false };
    }
    const res = await client.query(
      `UPDATE post_revisions
          SET hydration_state = $6,
              hydration_reason = $7
        WHERE deployment_id = $1
          AND community_id = $2
          AND post_id = $3
          AND revision = $4
          AND block_hash = $5`,
      [
        input.deploymentId,
        input.communityId,
        input.postId,
        input.revision.toString(),
        input.expectedBlockHash,
        input.hydrationState,
        input.hydrationReason,
      ],
    );
    return { applied: (res.rowCount ?? 0) === 1 };
  });
}
