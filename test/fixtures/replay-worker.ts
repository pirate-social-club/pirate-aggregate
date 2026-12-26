import assert from "node:assert/strict";
import { keccak256 } from "viem";
import { MAX_WEB2_PROOF_AGE_SEC } from "../../packages/core/eligibility.ts";
import { withTransaction, type PgPool } from "../../packages/db/store.ts";
import { deploymentId, parseCommunities, parseFeed, parseHealth } from "../../packages/public-api/contract.ts";
import type { Card, Local } from "../../packages/replay/types.ts";
import { directoryCode, postsCode } from "./journey-chain.ts";

type Revision = {
  communityId: string; postId: string; revision: string; manifestSha256: string;
  recovery: string; eligible: boolean;
};
type Discovery = {
  communityId: string; postId: string; generation: string; seq: string; removed: boolean; grantMs: string;
};

async function projection(pool: PgPool, nowMs: number) {
  return withTransaction(pool, async client => {
    await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    const anchor = await client.query<{ block: string; hash: string; watcher: string }>(`
      SELECT d.served_block::text AS block, d.served_block_hash AS hash,
        floor(extract(epoch FROM w.last_ok_at)*1000)::text AS watcher
      FROM deployments d JOIN block_headers h USING (deployment_id)
      JOIN tip_watcher_state w USING (deployment_id)
      WHERE d.deployment_id=$1 AND d.enabled AND d.chain_id=6343 AND d.is_testnet AND d.freeze_reason IS NULL
        AND d.directory_start_block=98 AND d.posts_start_block=99
        AND d.directory_runtime_hash=$2 AND d.posts_runtime_hash=$3
        AND h.canonical AND h.block_number=d.served_block AND h.block_hash=d.served_block_hash
        AND NOT EXISTS (SELECT FROM adverse_holds WHERE deployment_id=$1 AND cleared_at IS NULL)
        AND NOT EXISTS (SELECT FROM moderation_overrides WHERE deployment_id=$1 AND cleared_at IS NULL)`,
      [deploymentId, keccak256(directoryCode), keccak256(postsCode)]);
    assert.equal(anchor.rowCount, 1, "Expected a canonical synthetic testnet head without holds or overrides");
    const { block, hash } = anchor.rows[0];

    // Keep rejected revisions in the comparison. Discovery cannot affect this decision.
    const { rows: revisions } = await client.query<Revision>(`
      SELECT r.community_id AS "communityId", r.post_id AS "postId", r.revision::text AS revision,
        r.manifest_sha256 AS "manifestSha256", p.recovery_state AS recovery,
        (p.displayed_rev=r.revision AND p.recovery_state IN ('ok','recovered')
          AND r.hydration_state='ok' AND NOT r.quarantined AND r.rating='general'
          AND cfg.validation_state='ok' AND cfg.block_number<=r.block_number
          AND r.config_revision<=c.config_revision AND c.policy_state='ok' AND c.listed_at_block
          AND c.web2_verified_at_block AND c.web2_accepted_gen=a.generation
          AND c.web2_bound_controller_rev=c.controller_revision AND c.web2_bound_origin_rev=c.origin_revision
          AND c.web2_observed_at BETWEEN 1 AND $3 AND c.web2_valid_until>$3
          AND c.web2_valid_until-c.web2_observed_at<=$4
          AND (a.generation=1 OR c.web2_observed_at>a.invalidated_at)
          AND NOT EXISTS (SELECT FROM publisher_revocations v WHERE v.deployment_id=r.deployment_id
            AND v.community_id=r.community_id AND v.publisher=cfg.publisher AND v.posts_address=d.posts_address
            AND v.authorized_config_rev<=c.config_revision AND v.from_block<=r.block_number)
        ) IS TRUE AS eligible
      FROM post_revisions r JOIN posts p USING (deployment_id,community_id,post_id)
      JOIN communities c USING (deployment_id,community_id)
      JOIN deployments d USING (deployment_id)
      JOIN config_revisions cfg ON cfg.deployment_id=r.deployment_id AND cfg.community_id=r.community_id
        AND cfg.config_revision=r.config_revision
      JOIN block_headers h ON h.deployment_id=r.deployment_id AND h.block_hash=r.block_hash
        AND h.block_number=r.block_number AND h.canonical
      LEFT JOIN proof_authorities a ON a.deployment_id=r.deployment_id AND a.proof_type='web2'
      WHERE r.deployment_id=$1 AND r.block_number<=$2
      ORDER BY r.community_id COLLATE "C", r.post_id COLLATE "C", r.revision`,
      [deploymentId, block, Math.floor(nowMs / 1000), MAX_WEB2_PROOF_AGE_SEC]);

    // The journey has one song per community. A withdrawal can delete its overlay.
    const { rows: discovery } = await client.query<Discovery>(`
      SELECT s.community_id AS "communityId", p.post_id AS "postId", s.generation,
        s.active_seq::text AS seq, s.grant_expires_at_ms::text AS "grantMs",
        EXISTS (SELECT FROM discovery_post_tombstones t
          WHERE t.deployment_id=s.deployment_id AND t.community_id=s.community_id
            AND t.generation=s.generation AND t.post_id=p.post_id
            AND (t.restored_at_seq IS NULL OR t.restored_at_seq<=t.removed_at_seq
              OR t.restored_at_seq>s.active_seq)) AS removed
      FROM community_discovery_state s JOIN posts p USING (deployment_id,community_id)
      WHERE s.deployment_id=$1 AND p.kind='song'
      ORDER BY s.community_id COLLATE "C", p.post_id COLLATE "C"`, [deploymentId]);
    return { block, hash, revisions, discovery, watcherAtMs: Number(anchor.rows[0].watcher) };
  });
}

export async function readWorker(pool: PgPool, api: string, nowMs: number) {
  assert.match(api, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
  const base = "/v1/" + deploymentId;
  async function get(path: string, range = false) {
    assert.ok(path.startsWith(base + "/"));
    const headers = range ? { Range: "bytes=0-0" } : undefined;
    const res = await fetch(api + path, { redirect: "error", headers });
    assert.equal(res.status, range ? 206 : 200, path);
    return res;
  }

  const { block, hash, revisions, discovery, watcherAtMs } = await projection(pool, nowMs);
  const health = parseHealth(await (await get(base + "/health")).json(), deploymentId);
  assert.equal(health.frozen, false);
  assert.equal(health.servedBlock, block);
  assert.equal(health.servedBlockHash, hash);
  const page = parseFeed(await (await get(base + "/feed")).json(), { deploymentId, nowMs });
  const { blockNumber, blockHash, evaluatedAtMs } = page.snapshot;
  assert.equal(blockNumber, block);
  assert.equal(blockHash, hash);
  assert.equal(evaluatedAtMs, nowMs);
  assert.equal(page.hasMore, false);

  async function available(path: string | null) {
    if (path === null) return false;
    const res = await get(path, true);
    assert.equal(res.headers.get("X-Pirate-Snapshot-Block"), block);
    assert.equal(res.headers.get("X-Pirate-Evaluated-At"), String(evaluatedAtMs));
    assert.equal((await res.arrayBuffer()).byteLength, 1);
    return true;
  }
  const feed: Card[] = [];
  for (const item of page.items) {
    assert.ok(item.kind === "song");
    const { communityId, postId, displayedRevision, manifestSha256, songKey, originalTitle,
      deadlineMs, songUrl, karaokeUrl, openDraw } = item;
    feed.push({
      communityId, postId, displayedRevision, manifestSha256, songKey, originalTitle, deadlineMs, songUrl, karaokeUrl,
      media: await available(item.mediaUrl), artwork: await available(item.artworkUrl),
      draw: openDraw && { url: openDraw.rewardPillUrl, deadlineMs: openDraw.deadlineMs },
    });
  }
  const communities = parseCommunities(await (await get(base + "/communities")).json(), { deploymentId, nowMs });
  assert.equal(communities.hasMore, false);
  assert.deepEqual(communities.snapshot, page.snapshot);
  const directory = communities.items.map(({ communityId, canonicalOrigin, communityUrl, policyState, proofs, httpsVerified,
    discoveryFresh, deadlineMs, openDrawCount }) => ({
    communityId, canonicalOrigin, communityUrl, policyState, proofs, httpsVerified, discoveryFresh, deadlineMs, openDrawCount,
  }));
  const locals: Local[] = discovery.map(({ communityId, postId, generation, seq, removed, grantMs }) => ({
    communityId, generation, seq, removed, expiresAtMs: Number(grantMs),
    card: feed.find(card => card.communityId === communityId && card.postId === postId) ?? null,
  }));
  return { blockHash, block, evaluatedAtMs, watcherAtMs, revisions, locals, directory, feed };
}
