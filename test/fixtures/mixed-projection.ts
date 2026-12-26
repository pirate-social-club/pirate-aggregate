import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { canonicalJson, liveVersionOf, sha256Hex, videoPostIdOf } from "../../packages/core/identity.ts";
import { computeIpfsUnixfsUri } from "../../packages/core/manifests.ts";
import { withTransaction, type PgPool } from "../../packages/db/store.ts";
import { pins } from "../../packages/public-api/authority.ts";
import { deploymentId } from "../../packages/public-api/contract.ts";
import { hydratePendingPostRevisions } from "../../packages/worker/hydrator.ts";
import { mediaProjection } from "./media-projection.ts";
import { anchor, author, block, generation, north, post, second, south, start } from "./public-projection.ts";

export const uuid = "b0000000-0000-4000-8000-000000000001";
export const video = videoPostIdOf(north,uuid);
export const live = sha256Hex("live session");
export const empty = sha256Hex("unpublished credit");

// Original, silent test footage. A rising sun and moving wave bands make
// playback and seeking visible even with a reduced frame rate.
async function silentClip(root: string) {
  const width = 288, height = 512, frames = 72;
  const rgb = Buffer.alloc(width*height*3*frames);
  let offset = 0;
  for (let f = 0; f < frames; f++) {
    const phase = 2*Math.PI*f/frames;
    const sun = 184 + Math.cos(phase)*38;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const wave = y - 225 - 13*Math.sin(x/38 + phase);
        const inSun = (x-144)**2 + (y-sun)**2 < 76**2;
        const color = wave > 110 + 26*Math.sin(x/56 - phase) ? 0x152652 :
          wave > 58 + 14*Math.cos(x/48 - phase) ? 0x305bb0 :
          wave > 0 ? 0x56bebb : inSun ? 0xffed94 : 0xff8e68;
        rgb[offset++] = color >> 16;
        rgb[offset++] = color >> 8;
        rgb[offset++] = color;
      }
    }
  }
  const path = root + "/coast.mp4";
  execFileSync("ffmpeg", ["-v","error","-f","rawvideo","-pixel_format","rgb24","-video_size",width+"x"+height,
    "-framerate","12","-i","pipe:0","-an","-c:v","libvpx-vp9","-pix_fmt","yuv420p","-g","12","-threads","2",
    "-deadline","realtime","-cpu-used","6","-movflags","+faststart",path], { input: rgb, timeout: 30000 });
  return readFile(path);
}

// Switch the served song and its discovery approval together. The API
// independently checks the video's backing against the selected edition.
export async function selectBacking(pool: PgPool, revision: 1 | 2) {
  return withTransaction(pool, async client => {
    const args = [revision, deploymentId, north, post];
    const selected = await client.query(`UPDATE posts SET chain_latest_rev=$1, displayed_rev=$1
      WHERE deployment_id=$2 AND community_id=$3 AND post_id=$4 AND kind='song' AND recovery_state='ok'`, args);
    assert.equal(selected.rowCount, 1);
    const overlay = await client.query<{ manifest_sha256: string }>(`UPDATE community_post_overlays o
      SET chain_revision=r.revision, manifest_sha256=r.manifest_sha256
      FROM post_revisions r WHERE r.deployment_id=$2 AND r.community_id=$3 AND r.post_id=$4
        AND r.revision=$1 AND r.hydration_state='ok' AND NOT r.quarantined
        AND o.deployment_id=r.deployment_id AND o.community_id=r.community_id AND o.post_id=r.post_id
      RETURNING o.manifest_sha256`, args);
    assert.equal(overlay.rowCount, 1);
    return overlay.rows[0].manifest_sha256;
  });
}

export async function mixedProjection(pool: PgPool, root: string, options?: { backingEdit: boolean }) {
  const data = await mediaProjection(pool,root,{ frames: 300, communities: [north,south] });
  await data.publish(1,undefined,{ communityId: south, postId: post, logIndex: 2, title: "Other track", artwork: data.cover });
  await data.publish(1,undefined,{ communityId: north, postId: second, logIndex: 3, title: "Second track", artwork: data.avatar });
  if (options?.backingEdit) {
    // Hydrating a new song rechecks dependent videos. Prepare both editions
    // before staging the clip so the worker verifies it against revision 1.
    await data.publish(2,undefined,{ communityId: north, postId: post, logIndex: 6, title: "Audio", artwork: data.avatar });
    assert.equal(await selectBacking(pool, 1), data.digest);
  }
  // Match the backing track's first publication to the log created by mediaProjection.
  await pool.query("UPDATE posts SET first_log_index=1 WHERE community_id=$1 AND post_id=$2",[north,post]);
  await pool.query(`UPDATE community_discovery_state SET features_json=features_json || '{"live":true,"videos":true}'
    WHERE community_id=$1`,[north]);
  await pool.query(`UPDATE community_post_overlays SET title_override='Backing track',item_expires_at_ms=$3
    WHERE community_id=$1 AND post_id=$2`,[north,post,start+12000]);
  await pool.query("UPDATE community_authors SET bio='Local releases' WHERE community_id=$1",[north]);
  await pool.query(`INSERT INTO community_authors
    (deployment_id,community_id,author_id,bound_generation,display_name,fetched_at,expires_at_ms)
    VALUES ($1,$2,$3,$4,'Unpublished',to_timestamp($5),$6)`,[deploymentId,north,empty,generation,start/1000,start+20000]);

  const objects = new Map<string,Buffer>();
  async function offer(bytes: Buffer) {
    const ref = await computeIpfsUnixfsUri(bytes);
    objects.set("/ipfs/"+ref.cid,bytes);
    return { uri: ref.uri, sha256: ref.sha256, byteLength: bytes.length };
  }
  const frame = await silentClip(root);
  const clip = await offer(frame);
  async function stage(revision: 1 | 2) {
    const identity = { schema: "pirate.community-video/1", chainId: 6343, postsContract: pins.posts.address,
      communityId: north, postId: video, authorId: author, kind: 1, revision, configurationRevision: 1 };
    const manifest = revision === 2 ? { ...identity, visibility: "hidden" } : {
      ...identity, visibility: "public", video: { ...clip, mediaType: "video/mp4" },
      song: { postId: post, manifestSha256: data.digest, revision: 1, audioSha256: data.content.sha256,
        startSample: 0, durationSamples: 288000, sampleRate: 48000 },
      clip: "song", referenceId: null,
    };
    const file = await offer(Buffer.from(canonicalJson(manifest)));
    const position = 3+revision;
    await withTransaction(pool,async client => {
      await client.query(`INSERT INTO raw_logs
        (deployment_id,contract_address,block_hash,tx_hash,log_index,block_number,parent_hash,tx_index,topic0,topics_json,data_hex)
        VALUES ($1,$2,$3,$3,$4,$5,$6,1,$3,'[]','0x')`,
        [deploymentId,pins.posts.address,anchor,position,block,sha256Hex("parent")]);
      await client.query(`INSERT INTO projection_applied_events
        (deployment_id,contract_address,block_hash,tx_hash,log_index,block_number,tx_index,event_kind,community_id,
         target_id,effect_json,reconciliation_version)
        VALUES ($1,$2,$3,$3,$4,$5,1,'post_revision_applied',$6,$7,$8,0)`,
        [deploymentId,pins.posts.address,anchor,position,block,north,video,{ revision }]);
      await client.query(`INSERT INTO posts VALUES ($1,$2,$3,NULL,$4,'video',$5,NULL,'pending',$6,1,$7,$8)
        ON CONFLICT (deployment_id,community_id,post_id) DO UPDATE SET
          chain_latest_rev=excluded.chain_latest_rev,displayed_rev=NULL,recovery_state='pending'`,
        [deploymentId,north,video,author,revision,block,position,start/1000-10]);
      await client.query(`INSERT INTO post_revisions (deployment_id,community_id,post_id,revision,config_revision,
        block_number,block_hash,tx_hash,tx_index,log_index,manifest_uri,manifest_sha256,hydration_state)
        VALUES ($1,$2,$3,$4,1,$5,$6,$6,1,$7,$8,$9,'pending')`,
        [deploymentId,north,video,revision,block,anchor,position,file.uri,file.sha256]);
    });
    return file.sha256;
  }

  const hydrate = () => hydratePendingPostRevisions(pool,{ deploymentId, blobStore: data.blobStore, clock: () => start,
    egress: { async fetch({ url }) {
      const body = objects.get(new URL(url).pathname);
      return { status: body ? 200 : 404, headers: {}, body: body ?? Buffer.alloc(0) };
    } },
  });
  const digest = await stage(1);
  assert.equal((await hydrate()).hydrated,1);
  assert.equal((await pool.query(`SELECT 1 FROM posts WHERE community_id=$1 AND post_id=$2
    AND displayed_rev=1 AND recovery_state='ok'`,[north,video])).rowCount,1);
  await pool.query(`INSERT INTO community_post_overlays
    (deployment_id,community_id,post_id,kind,bound_generation,chain_revision,manifest_sha256,visible,
     withdrawn,approved_for_display,video_uuid,item_expires_at_ms)
    VALUES ($1,$2,$3,'video',$4,1,$5,true,false,true,$6,$7)`,[deploymentId,north,video,generation,digest,uuid,start+18000]);

  async function session(ended: boolean, lostAt: number | null = null) {
    const card = { generation, communityId: north, postId: live, slug: "open-stage", title: "Open stage",
      authorId: author, postPath: "/posts/open-stage/", interrupted: false, startedAtMs: start-10000,
      state: ended ? "ended" : "live", endedAtMs: ended ? start-1000 : null,
      replayUntilMs: ended ? start+16000 : null, replayLostAtMs: lostAt, replayState: ended ? "available" : null } as const;
    const version = liveVersionOf(card);
    await pool.query(`INSERT INTO community_live_cards
      (deployment_id,community_id,post_id,slug,bound_generation,live_version,title,author_id,state,post_path,
       started_at_ms,ended_at_ms,replay_until_ms,replay_lost_at_ms,replay_state,grant_expires_at_ms)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
      ON CONFLICT (deployment_id,community_id,post_id) DO UPDATE SET live_version=excluded.live_version,
        state=excluded.state,ended_at_ms=excluded.ended_at_ms,replay_until_ms=excluded.replay_until_ms,
        replay_lost_at_ms=excluded.replay_lost_at_ms,replay_state=excluded.replay_state`,
      [deploymentId,north,live,card.slug,generation,version,card.title,author,card.state,card.postPath,
        card.startedAtMs,card.endedAtMs,card.replayUntilMs,card.replayLostAtMs,card.replayState,start+21000]);
    return version;
  }
  return { frame, pictures: data.pictures, artwork: data.artwork, audio: data.audio, blobStore: data.blobStore, videoHash: clip.sha256, audioHash: data.content.sha256,
    digest, backing: data.digest, session, version: await session(false),
    stageHide: () => stage(2), hydrate };
}
