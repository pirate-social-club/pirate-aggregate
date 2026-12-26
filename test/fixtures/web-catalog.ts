import assert from "node:assert/strict";
import type { Browser, Page } from "playwright";
import { canonicalJson, sha256Hex } from "../../packages/core/identity.ts";
import { withTransaction, type PgPool } from "../../packages/db/store.ts";
import { pins } from "../../packages/public-api/authority.ts";
import { deploymentId } from "../../packages/public-api/contract.ts";
import { pollCommunityImages, pollSongArtwork } from "../../packages/worker/discovery-poller.ts";
import type { BlobStorageAdapter } from "../../packages/worker/hydrator.ts";
import { mediaProjection } from "./media-projection.ts";
import { empty, live, mixedProjection, video } from "./mixed-projection.ts";
import { author, east, north, post, second, south, start, west } from "./public-projection.ts";

export const title = "Light Through Water";
export const artist = "Low Tide Ensemble";
export const community = "Sounding Cove";
export const host = "cove.invalid";
export const newHost = "inlet.invalid";
export const sourceText = [
  "Between the piers the sky folds twice",
  "A silver seam of borrowed light",
  "",
  "We turn the tide with paper oars",
  "And leave the morning on the shore",
].join("\n");

function lyricDocument() {
  const lines = sourceText.split("\n").filter(Boolean).map((text, order) => ({
    lineId: sha256Hex("line-" + order), lineVersion: 1, order, text,
  }));
  return Buffer.from(canonicalJson({
    schema: "pirate.song-lyrics/1", chainId: 6343, postsContract: pins.posts.address,
    communityId: north, postId: post, revision: 2, language: "en", lines,
    sourceText, sourceSha256: sha256Hex(sourceText),
  }));
}

// Draw original prints in an offline blank document. The worker must validate
// and store these JPEGs before the application can request them.
export async function print(page: Page, index: number, wide = false) {
  const data = await page.evaluate(({ index, wide }) => {
    const canvas = document.createElement("canvas");
    const w = canvas.width = wide ? 960 : 384;
    const h = canvas.height = 384;
    const ctx = canvas.getContext("2d")!;
    const [sky, sun, sea, ink] = [
      ["#ff805b", "#ffefaf", "#b52544", "#2c183e"],
      ["#28255f", "#f9d6e7", "#b993ef", "#563eca"],
      ["#fac657", "#fd593f", "#fff2d0", "#3b2832"],
      ["#147783", "#ffcf6b", "#93dbbb", "#102842"],
      ["#f48ea9", "#faeede", "#e34325", "#662248"],
      ["#498ae4", "#eaff8c", "#d5daff", "#202454"],
    ][index % 6];
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, h);
    const x = w * (0.32 + (index % 4) * 0.12);
    if (index % 3 === 0) {
      ctx.fillStyle = sun;
      ctx.beginPath();
      ctx.arc(x, 164, 112, 0, Math.PI * 2);
      ctx.fill();
      for (let i = 0; i < 9; i++) {
        ctx.fillStyle = i % 2 ? sea : ink;
        ctx.beginPath();
        ctx.moveTo(0, h);
        for (let j = 0; j <= w; j++) ctx.lineTo(j, 195 + i * 26 + 36 * Math.sin(j / 87 + i * 0.7));
        ctx.lineTo(w, h);
        ctx.fill();
      }
    } else if (index % 3 === 1) {
      for (let i = 15; i > 0; i--) {
        ctx.fillStyle = [sun, ink, sea, sky][i % 4];
        ctx.beginPath();
        ctx.ellipse(x + 50 * Math.sin(i / 4), 192, i * 25, i * 12, -0.8, 0, Math.PI * 2);
        ctx.fill();
      }
    } else {
      ctx.translate(w / 2, h / 2);
      for (let i = 0; i < 24; i++) {
        ctx.rotate(Math.PI / 12);
        ctx.fillStyle = [sun, ink, sea][i % 3];
        ctx.fillRect(36, 0, w, 28);
      }
    }
    return canvas.toDataURL("image/jpeg", 0.9).split(",")[1];
  }, { index, wide });
  return Buffer.from(data, "base64");
}

export async function bindHost(pool: PgPool, communityId: typeof north, hostname: string) {
  const origin = "https://" + hostname;
  await withTransaction(pool, async client => {
    await client.query("UPDATE communities SET origin_url=$1,origin_sha256=$2 WHERE community_id=$3",
      [origin,sha256Hex(origin),communityId]);
    await client.query("UPDATE community_discovery_state SET verified_origin=$1 WHERE community_id=$2",
      [origin,communityId]);
  });
}

const cove = [north, host, community, "Salt air, field recordings and slow electronic music."] as const;
const district = [south, "loops.invalid", "Loop District", "Leftfield beats from the late shift."] as const;

async function seedCommunities(pool: PgPool, printPage: Page, blobStore: BlobStorageAdapter,
  groups: [typeof north, string, string, string, string][]) {
  for (const [i, [communityId, hostname, name, description, credit]] of groups.entries()) {
    await bindHost(pool, communityId, hostname);
    await pool.query(`UPDATE community_discovery_state SET display_json=display_json || $1::jsonb WHERE community_id=$2`,
      [{ name, description },communityId]);
    await pool.query("UPDATE community_authors SET display_name=$1,expires_at_ms=$2 WHERE community_id=$3 AND author_id=$4",
      [credit,start + 26000,communityId,author]);
    const avatar = await print(printPage, i + 4);
    const cover = await print(printPage, i + 6, true);
    const pictures = await pollCommunityImages(pool, { deploymentId, blobStore, clock: () => start, communityId,
      egress: { async fetch({ url }) {
        const body = url.endsWith("/avatar.jpg") ? avatar : cover;
        return { status: 200, headers: { "content-type": "image/jpeg" }, body };
      } },
    });
    assert.deepEqual(pictures, { avatarUpdated: true, coverUpdated: true });
  }
}

async function seedArtwork(pool: PgPool, blobStore: BlobStorageAdapter, communityId: typeof north,
  postId: typeof post, artwork: Buffer) {
  const result = await pollSongArtwork(pool, { deploymentId, blobStore, clock: () => start, communityId, postId,
    egress: { async fetch() {
      return { status: 200, headers: { "content-type": "image/jpeg" }, body: artwork };
    } },
  });
  assert.equal(result.updated, true, result.reason);
}

export async function seedWebCatalog(pool: PgPool, root: string, browser: Browser) {
  const data = await mediaProjection(pool, root, { frames: 1250, communities: [north, south, east] });
  await data.addSong(south, second, 0);
  await data.addSong(east, second, 0);
  await pool.query("UPDATE communities SET listed_at_block=false WHERE community_id=$1", [west]);
  await pool.query("UPDATE community_discovery_state SET grant_expires_at_ms=$1", [start + 27000]);
  await pool.query("UPDATE community_open_draws SET cutoff_at_ms=$1,grant_expires_at_ms=$2 WHERE community_id=$3 AND post_id=$4",
    [start + 24000,start + 26000,north,post]);
  await pool.query("UPDATE community_open_draws SET cutoff_at_ms=$1 WHERE community_id<>$2 OR post_id<>$3",
    [start,north,post]);
  const printPage = await browser.newPage({ offline: true });
  try {
    await seedCommunities(pool, printPage, data.blobStore, [
      [...cove, "Harbor Tapes"],
      [...district, "Platform Signals"],
      [east, "dunes.invalid", "Dune Radio", "Open skies and long instrumental takes.", "Sand Circuit"],
    ]);

    const songs = [
      [north, post, "Tidal Study"], [north, second, "Night Ferry"],
      [south, post, "Static in Bloom"], [east, post, "Parallel Roads"],
      [south, second, "After the Last Train"], [east, second, "Blue Hour Relay"],
    ] as const;
    for (const [i, [communityId, postId, original]] of songs.entries()) {
      const artwork = await print(printPage, i);
      await data.publish(i === 0 ? 2 : 1, undefined, {
        communityId, postId, logIndex: 10 + i, title: original, artwork,
        lyrics: i === 0 ? lyricDocument() : undefined,
      });
      await seedArtwork(pool, data.blobStore, communityId, postId, artwork);
    }
    await pool.query(`UPDATE community_post_overlays SET title_override=$1,artist_override=$2
      WHERE community_id=$3 AND post_id=$4`, [title,artist,north,post]);
  } finally {
    await printPage.close();
  }
}

export async function seedFeedCatalog(pool: PgPool, root: string, browser: Browser) {
  const { blobStore } = await mixedProjection(pool, root, { backingEdit: true });
  const deadline = start + 26000;
  await pool.query("UPDATE communities SET listed_at_block=false WHERE community_id IN ($1,$2)", [east,west]);
  await pool.query("UPDATE community_authors SET expires_at_ms=$1 WHERE community_id=$2 AND author_id=$3",
    [deadline,north,empty]);
  await pool.query("UPDATE community_live_cards SET grant_expires_at_ms=$1 WHERE community_id=$2 AND post_id=$3",
    [deadline,north,live]);
  await pool.query("UPDATE community_post_overlays SET item_expires_at_ms=$1 WHERE community_id=$2 AND post_id=$3",
    [deadline,north,video]);
  await pool.query(`UPDATE community_open_draws SET grant_expires_at_ms=$1,
    cutoff_at_ms=CASE WHEN community_id=$2 AND post_id=$3 THEN $4::bigint ELSE $5::bigint END`,
    [deadline,north,post,start + 25000,start]);

  const printPage = await browser.newPage({ offline: true });
  try {
    await seedCommunities(pool, printPage, blobStore, [[...cove, artist], [...district, "Harbor Tapes"]]);
    // Keep the verified backing manifest and audio pinned by the video.
    // Only the local display overrides and artwork digest change.
    const songs = [
      [north, post, "Backing track"], [north, second, "Night Ferry"], [south, post, "Static in Bloom"],
    ] as const;
    for (const [i, [communityId, postId, title]] of songs.entries()) {
      const artwork = await print(printPage, i);
      await pool.query(`UPDATE community_post_overlays SET title_override=$1,artwork_sha256=$2,item_expires_at_ms=$3
        WHERE community_id=$4 AND post_id=$5 AND kind='song'`, [title,sha256Hex(artwork),deadline,communityId,postId]);
      await seedArtwork(pool, blobStore, communityId, postId, artwork);
    }
  } finally {
    await printPage.close();
  }
}
