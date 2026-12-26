import assert from "node:assert/strict";
import { withTransaction, type PgPool } from "../../packages/db/store.ts";
import { deploymentId } from "../../packages/public-api/contract.ts";

type Head = {
  version: string;
  logs: number;
  orphanLogs: number;
  orphanJobs: number;
  freeze: string | null;
  scanned: string | null;
  served: string | null;
  hash: string | null;
  watcher: string | null;
  canonical: string | null;
};
type Post = { communityId: string; postId: string; hash: string; manifest: string };
type LocalRows = { overlays: string[]; grants: string[]; artwork: string[] };

export async function forkObservation(pool: PgPool) {
  return withTransaction(pool, async client => {
    await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    const { rows: heads } = await client.query<Head>(`
      SELECT d.reconciliation_version::text AS version,
        (SELECT count(*)::int FROM raw_logs WHERE deployment_id=$1 AND block_number=100 AND canonical) AS logs,
        (SELECT count(*)::int FROM raw_logs WHERE deployment_id=$1 AND block_number=100 AND NOT canonical) AS "orphanLogs",
        (SELECT count(*)::int FROM worker_pending_jobs
          WHERE deployment_id=$1 AND block_number=100 AND job_kind='post_hydrate' AND status='orphaned') AS "orphanJobs",
        d.freeze_reason AS freeze, d.scanned_block::text AS scanned, d.served_block::text AS served,
        d.served_block_hash AS hash, w.observed_tip_hash AS watcher, h.block_hash AS canonical
      FROM deployments d
      LEFT JOIN tip_watcher_state w USING (deployment_id)
      LEFT JOIN block_headers h ON h.deployment_id=d.deployment_id AND h.block_number=100 AND h.canonical
      WHERE d.deployment_id=$1 AND d.enabled AND d.chain_id=6343 AND d.is_testnet`, [deploymentId]);
    assert.equal(heads.length, 1);

    // Read each table independently so a missing parent projection cannot hide stale rows.
    const { rows: posts } = await client.query<Post>(`
      SELECT community_id AS "communityId", post_id AS "postId", block_hash AS hash, manifest_sha256 AS manifest
      FROM post_revisions WHERE deployment_id=$1
      ORDER BY community_id COLLATE "C", post_id COLLATE "C", revision`, [deploymentId]);
    const { rows: [local] } = await client.query<LocalRows>(`
      SELECT ARRAY(
        SELECT community_id::text FROM community_post_overlays
        WHERE deployment_id=$1 AND kind='song' AND visible AND approved_for_display AND NOT withdrawn AND NOT lost_files
        ORDER BY community_id COLLATE "C"
      ) AS overlays, ARRAY(
        SELECT community_id::text FROM community_discovery_state
        WHERE deployment_id=$1 AND NOT resync_required AND grant_expires_at_ms>0
        ORDER BY community_id COLLATE "C"
      ) AS grants, ARRAY(
        SELECT community_id::text FROM blob_refs WHERE deployment_id=$1 AND owner_kind='artwork'
        ORDER BY community_id COLLATE "C"
      ) AS artwork`, [deploymentId]);
    return { ...heads[0], posts, ...local };
  });
}
