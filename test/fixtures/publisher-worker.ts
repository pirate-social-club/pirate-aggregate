import assert from "node:assert/strict";
import type { PgPool } from "../../packages/db/store.ts";
import type { EgressClient } from "../../packages/net/egress.ts";
import { deploymentId } from "../../packages/public-api/contract.ts";
import type { Hex } from "../../packages/replay/types.ts";

export function gateway(files: ReadonlyMap<string, Buffer>, requests: string[]) {
  const root = "https://gateway.invalid";
  const egress: EgressClient = {
    async fetch({ url, policy }) {
      assert.equal(policy.kind, "ipfs_gateway");
      assert.ok(url.startsWith(root + "/ipfs/"));
      const uri = "ipfs://" + url.slice((root + "/ipfs/").length);
      requests.push(uri);
      const bytes = files.get(uri);
      return { status: bytes ? 200 : 404, headers: {}, body: bytes ?? Buffer.alloc(0) };
    },
  };
  return { egress, gatewayOrigins: [root] };
}

export async function publisherState(pool: PgPool, id: Hex) {
  const args = [deploymentId, id];
  const { rows: configs } = await pool.query(`
    SELECT config_revision::text AS revision, publisher, validation_state AS status
    FROM config_revisions WHERE deployment_id=$1 AND community_id=$2 ORDER BY config_revision`, args);
  const { rows: revisions } = await pool.query(`
    SELECT r.revision::text AS revision, r.config_revision::text AS config, c.publisher,
      r.manifest_sha256 AS manifest, EXISTS (
        SELECT FROM publisher_revocations v JOIN deployments d USING (deployment_id)
        WHERE v.deployment_id=r.deployment_id AND v.community_id=r.community_id AND v.posts_address=d.posts_address
          AND v.publisher=c.publisher AND v.from_block<=r.block_number
      ) AS revoked
    FROM post_revisions r JOIN config_revisions c USING (deployment_id,community_id,config_revision)
    WHERE r.deployment_id=$1 AND r.community_id=$2 ORDER BY r.revision`, args);
  const { rows } = await pool.query(`
    SELECT c.policy_state AS policy, p.chain_latest_rev::text AS latest, p.displayed_rev::text AS displayed,
      p.recovery_state AS recovery,
      CASE WHEN o.post_id IS NOT NULL THEN json_build_object(
        'revision', o.chain_revision::text, 'manifest', o.manifest_sha256) END AS overlay
    FROM communities c JOIN posts p USING (deployment_id,community_id)
    LEFT JOIN community_post_overlays o USING (deployment_id,community_id,post_id)
    WHERE c.deployment_id=$1 AND c.community_id=$2`, args);
  assert.equal(rows.length, 1);
  return { configs, revisions, ...rows[0] };
}
