import { randomUUID } from "node:crypto";
import type { Hex } from "viem";
import { communityIdFor } from "../../packages/core/chain-abi.ts";
import { canonicalJson, sha256Hex, songKeyOf } from "../../packages/core/identity.ts";
import { computeIpfsUnixfsUri } from "../../packages/core/manifests.ts";
import { withTransaction, upsertVerifiedBlobInTx, type PgPool } from "../../packages/db/store.ts";
import { pins } from "../../packages/public-api/authority.ts";
import { deploymentId } from "../../packages/public-api/contract.ts";
import { createMemoryBlobStorage } from "../../packages/worker/hydrator.ts";

export const start = 1_800_000_000_000;
export const block = 39000000;
export const anchor = sha256Hex("head");
export const author = sha256Hex("author");
export const post = sha256Hex("song");
export const second = sha256Hex("second");
export const publisher = "0x" + "4".repeat(40);
export const sourceText = "  Line one & two  \r\n \t\n<verse> 🎶\n";
export const lines = [
  { lineId: sha256Hex("line-0"), lineVersion: 1, order: 0, text: "  Line one & two  " },
  { lineId: sha256Hex("line-1"), lineVersion: 1000000, order: 1, text: "<verse> 🎶" },
];
export const generation = randomUUID();
export const keys = ["north","south","east","west"].map(key => sha256Hex(key));
export const [north, south, east, west] = keys.map(key => communityIdFor(6343, key));
export const features = { study: true, karaoke: true, dance: true, rewards: true, live: false, videos: false };
const activities = { study: true, karaoke: true, dance: true };
const config = sha256Hex("{}");

export async function seed(pool: PgPool) {
  await pool.query(`UPDATE deployments SET scanned_block=$1,reconciled_block=$1,served_block=$1,
    scanned_block_hash=$2,reconciled_block_hash=$2,served_block_hash=$2,
    reconciled_block_ts=$3,served_block_ts=$3`, [block, anchor, start / 1000 - 10]);
  await pool.query(`INSERT INTO block_headers VALUES($1,$2,$3,$4,$5,true)`,
    [deploymentId, block, anchor, sha256Hex("parent"), start / 1000 - 10]);
  await pool.query("UPDATE tip_watcher_state SET last_ok_at=to_timestamp($1)", [start / 1000]);
  for (const proof of ["web2","hns"]) {
    await pool.query("INSERT INTO proof_authorities VALUES($1,$2,$3,1,0,$4)", [deploymentId, proof, publisher, block]);
  }
  for (const [index,key] of keys.entries()) {
    const id = communityIdFor(6343, key);
    const origin = `https://section-${index}.example.invalid`;
    const install = sha256Hex("installation-" + index);
    await pool.query(`INSERT INTO communities
      (deployment_id,community_id,community_key,installation_id,controller,publisher,origin_url,origin_sha256,
       origin_revision,controller_revision,config_revision,config_sha256,listed_at_block,policy_state,
       web2_verified_at_block,web2_accepted_gen,web2_observed_at,web2_valid_until,
       web2_bound_origin_rev,web2_bound_controller_rev,hns_verified_at_block,hns_accepted_gen,
       hns_observed_at,hns_valid_until,hns_bound_controller_rev,hns_registry_valid)
      VALUES ($1,$2,$3,$4,$5,$5,$6,$7,1,1,1,$8,true,'ok',$9,1,$10,$11,1,1,true,1,$10,$11,1,true)`,
      [deploymentId,id,key,install,publisher,origin,sha256Hex(origin),config,id !== west,start/1000-20,start/1000+3600]);
    await pool.query(`INSERT INTO config_revisions
      (deployment_id,community_id,config_revision,block_number,block_hash,tx_hash,tx_index,log_index,
       publisher,controller,manifest_uri,manifest_sha256,raw_manifest_bytes,validation_state)
      VALUES ($1,$2,1,$3,$4,$4,0,0,$5,$5,'ipfs://fixture',$6,$7,'ok')`,
      [deploymentId,id,block,anchor,publisher,config,Buffer.from("{}")]);
    const display = { name: "Section " + index, description: "", lang: "en", dir: "ltr",
      avatarUrl: null, coverUrl: null, reportUrl: null };
    await pool.query(`INSERT INTO community_discovery_state
      (deployment_id,community_id,verified_origin,bound_config_rev,bound_config_sha256,bound_controller_rev,
       bound_origin_rev,installation_id,generation,active_seq,highest_head_seq,compaction_floor_seq,
       response_version,issued_at_ms,grant_expires_at_ms,features_json,display_json,last_ok_at)
      VALUES ($1,$2,$3,1,$4,1,1,$5,$6,5,5,0,1,$7,$8,$9,$10,to_timestamp($11))`,
      [deploymentId,id,origin,config,install,generation,start-1000,id === east ? start : start+27000,
        features,display,start/1000]);
    await pool.query(`INSERT INTO community_authors
      (deployment_id,community_id,author_id,bound_generation,display_name,fetched_at,expires_at_ms)
      VALUES ($1,$2,$3,$4,$5,to_timestamp($6),$7)`,
      [deploymentId,id,author,generation,"Credit " + index,start/1000,start+6000]);
  }

  const blobs = createMemoryBlobStorage();
  async function publish(id: Hex, postId: Hex, position: number, revision = 1,
    overrides: Record<string, unknown> = {}, trailingWhitespace = false) {
    const identity = { chainId: 6343, postsContract: pins.posts.address, communityId: id,
      postId, revision };
    const document = canonicalJson({ schema: "pirate.song-lyrics/1", ...identity, language: "en", lines, sourceText,
      sourceSha256: sha256Hex(sourceText), ...overrides });
    const bytes = Buffer.from(document + (trailingWhitespace ? " " : ""));
    const content = await computeIpfsUnixfsUri(bytes);
    const storagePath = await blobs.put(content.sha256, bytes);
    const manifest = Buffer.from(JSON.stringify({ schema: "pirate.community-post/1", ...identity, authorId: author, kind: "song",
      media: [{ role: "lyrics", uri: content.uri, sha256: content.sha256, mediaType: "application/json",
        byteLength: bytes.length }] }));
    const file = await computeIpfsUnixfsUri(manifest);
    const songKey = songKeyOf({ chainId: 6343, posts: pins.posts.address, communityId: id, postId });
    await withTransaction(pool, async client => {
      await client.query(`INSERT INTO posts VALUES ($1,$2,$3,$4,$5,'song',$6,$6,'ok',$7,1,$8,$9)
        ON CONFLICT (deployment_id,community_id,post_id) DO UPDATE SET
          chain_latest_rev=$6,displayed_rev=$6,recovery_state='ok'`,
        [deploymentId,id,postId,songKey,author,revision,block,position,start/1000-10]);
      await client.query(`INSERT INTO post_revisions
        (deployment_id,community_id,post_id,revision,config_revision,block_number,block_hash,tx_hash,
         tx_index,log_index,manifest_uri,manifest_sha256,rating,language,original_title,hydration_state,
         raw_manifest_bytes,parsed_manifest_json)
        VALUES ($1,$2,$3,$4,1,$5,$6,$6,1,$7,$8,$9,'general','en','Track','ok',$10,$11)`,
        [deploymentId,id,postId,revision,block,anchor,position,file.uri,file.sha256,manifest,manifest.toString()]);
      await client.query(`INSERT INTO community_post_overlays
        (deployment_id,community_id,post_id,kind,bound_generation,chain_revision,manifest_sha256,
         visible,withdrawn,catalog_state,approved_for_display,activities_json)
        VALUES ($1,$2,$3,'song',$4,$5,$6,true,false,'published',true,$7)
        ON CONFLICT (deployment_id,community_id,post_id) DO UPDATE SET
          chain_revision=$5,manifest_sha256=$6`, [deploymentId,id,postId,generation,revision,file.sha256,activities]);
      await client.query(`INSERT INTO community_open_draws VALUES
        ($1,$2,$3,$4,$5,'karaoke','quicknet-6343',true,$6,$7,$8) ON CONFLICT DO NOTHING`,
        [deploymentId,id,postId,songKey,generation,start-1000,start+(postId === second ? 3000 : 9000),start+20000]);
      await upsertVerifiedBlobInTx(client, deploymentId, id, { ownerKind: "lyrics", ownerId: postId,
        ownerRev: BigInt(revision), storageKey: content.sha256, sha256: content.sha256, cid: content.cid,
        mediaType: "application/json", byteLength: bytes.length, storagePath });
    });
    return content.sha256;
  }
  const digest = await publish(north, post, 4);
  await publish(north, second, 3);
  await publish(south, post, 2);
  await publish(east, post, 1);
  return { blobs, publish, digest };
}

// Add new songs above the first frozen ordinal, all in its community, with
// no offers. The existing post and its off-page draw must still be rechecked.
export async function addCatalogRows(pool: PgPool, count: number) {
  const ids = Array.from({ length: count }, (_, i) => sha256Hex("bulk-" + i));
  const songKeys = ids.map(postId => songKeyOf({
    chainId: 6343, posts: pins.posts.address, communityId: north, postId,
  }));
  await withTransaction(pool, async client => {
    await client.query(`INSERT INTO posts
      SELECT $1,$2,post_id,song_key,$3,'song',1,1,'ok',$4,99,n::int,$5
      FROM unnest($6::text[],$7::text[]) WITH ORDINALITY AS batch(post_id,song_key,n)`,
      [deploymentId,north,author,block,start/1000-10,ids,songKeys]);
    await client.query(`INSERT INTO post_revisions
      (deployment_id,community_id,post_id,revision,config_revision,block_number,block_hash,tx_hash,
       tx_index,log_index,manifest_uri,manifest_sha256,rating,language,original_title,hydration_state)
      SELECT deployment_id,community_id,post_id,1,1,first_block_number,$1,$1,99,first_log_index,
        'ipfs://fixture',post_id,'general','en','Additional song','ok' FROM posts WHERE first_tx_index=99`,
      [anchor]);
    await client.query(`INSERT INTO community_post_overlays
      (deployment_id,community_id,post_id,kind,bound_generation,chain_revision,manifest_sha256,
       visible,withdrawn,catalog_state,approved_for_display,activities_json)
      SELECT deployment_id,community_id,post_id,'song',$1,1,post_id,true,false,'published',true,$2
      FROM posts WHERE first_tx_index=99`, [generation,activities]);
  });
  return async () => withTransaction(pool, async client => {
    await client.query("DELETE FROM community_post_overlays WHERE post_id=ANY($1::text[])", [ids]);
    await client.query("DELETE FROM post_revisions WHERE tx_index=99");
    await client.query("DELETE FROM posts WHERE first_tx_index=99");
  });
}
