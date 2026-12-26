import assert from "node:assert/strict";
import pg from "pg";
import { sha256Hex, songKeyOf } from "../../packages/core/identity.ts";
import { pictureGrantDeadline, readDiscoveryPollState, type PgPool } from "../../packages/db/store.ts";
import type { EgressClient } from "../../packages/net/egress.ts";
import type { AdmittedDeploymentConfig } from "../../packages/core/deployments.ts";
import { deploymentId } from "../../packages/public-api/contract.ts";
import { createDiscoveryPoller, pollCommunityAuthors, pollSongArtwork } from "../../packages/worker/discovery-poller.ts";
import type { BlobStorageAdapter } from "../../packages/worker/hydrator.ts";
import type { Publication } from "./journey-inputs.ts";

export async function atReceipt<T>(schema: string, ms: number, run: (pool: PgPool) => Promise<T>) {
  assert.match(schema, /^test_run_[0-9a-f]{32}$/);
  assert.ok(Number.isSafeInteger(ms));
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    options: `-c search_path=${schema},pg_catalog -c journey.ms=${ms}`,
  });
  try {
    return await run(pool);
  } finally {
    await pool.end();
  }
}

export async function discover(setup: PgPool, schema: string, blobStore: BlobStorageAdapter, pins: AdmittedDeploymentConfig,
  publications: Publication[], clock: () => number,
  capture?: (response: { origin: string; atMs: number; body: string }) => void, firstGrantMs = 26_000): Promise<() => Promise<number>> {
  assert.equal(publications.length, 2);
  const start = clock();
  const songExpiry = start + 18_000;

  // The poller takes an injected clock but its SQL stamps receipts and credits
  // with now(). Give only the disposable discovery connections the same clock.
  // All migrations, scanner writes and restricted HTTP sessions keep their
  // usual search path, with pg_catalog first. Never patch a stored timestamp.
  assert.match(schema, /^test_run_[0-9a-f]{32}$/);
  await setup.query(`
    CREATE FUNCTION ${schema}.now() RETURNS timestamptz LANGUAGE sql STABLE AS $$
      SELECT pg_catalog.to_timestamp(pg_catalog.current_setting('journey.ms')::double precision / 1000)
    $$;
    REVOKE ALL ON FUNCTION ${schema}.now() FROM PUBLIC
  `);

  async function poll(publication: Publication, removing: boolean) {
    return atReceipt(schema, clock(), pool => promote(pool, publication, removing));
  }

  async function promote(pool: PgPool, publication: Publication, removing: boolean) {
    const { communityId, installationId, origin, name, generation, postId, authorId, artwork } = publication;
    const first = publication === publications[0];
    const expiresAtMs = start + (first ? firstGrantMs : 26_000);
    const songKey = songKeyOf({ chainId: 6343, posts: pins.posts.address, communityId, postId });
    const activities = { study: false, karaoke: true, dance: false };
    const seq = removing ? "2" : "1";
    const page = {
      schema: "pirate.community-discovery/1", generation, headSeq: seq, compactionFloorSeq: "0",
      binding: {
        chainId: 6343, directoryAddress: pins.directory.address, postsAddress: pins.posts.address,
        communityId, installationId, canonicalOrigin: origin, configurationSha256: publication.configSha256,
        configurationRevision: "1", controllerRevision: "1", originRevision: "1",
      },
      issuedAtMs: clock(), expiresAtMs,
      features: { ...activities, rewards: first, live: false, videos: false },
      communityDisplay: { name, description: "", lang: "en", dir: "ltr", avatarUrl: null, coverUrl: null, reportUrl: null },
      livePostsComplete: true, livePosts: [], openDrawsComplete: true,
      openDraws: first && !removing ? [{
        postId, songKey, activity: "karaoke", mode: "quicknet-6343", practiceOnly: true,
        opensAtMs: start - 1_000, cutoffAtMs: start + 10_000,
      }] : [],
    };

    const api = `${origin}/api/public`;
    const egress: EgressClient = {
      async fetch({ url, policy }) {
        assert.deepEqual(policy, { kind: "community", verifiedOrigin: origin });
        const json = (value: object) => {
          const body = JSON.stringify(value);
          if (url.startsWith(api + "/discovery/")) capture?.({ origin, atMs: clock(), body });
          return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(body) };
        };
        if (url === `${api}/discovery/v1?mode=delta&generation=${generation}&since=1&limit=200`) {
          return json({
            ...page, mode: "delta", responseVersion: removing ? "3" : "2", since: "1", seq, hasMore: false,
            events: removing ? [{ type: "post_removed", seq, kind: "song", postId, reasonCode: "withdrawn" }] : [],
          });
        }
        assert.ok(!removing, "Withdrawal requires a steady delta");
        if (url === `${api}/discovery/v1?mode=snapshot&limit=100`) {
          return json({
            ...page, mode: "snapshot", responseVersion: "1", snapshotId: generation, baseSeq: "1",
            offset: 0, totalCount: 1, complete: true, nextCursor: null,
            posts: [{
              kind: "song", postId, songKey, chainRevision: "1", manifestSha256: publication.manifestSha256,
              visible: true, withdrawn: false, lostFiles: false, approvedForDisplay: true, catalogState: "published",
              titleOverride: null, artistOverride: null, hasArtwork: true, artworkSha256: sha256Hex(artwork),
              activities, expiresAtMs: songExpiry,
            }],
          });
        }
        if (url === `${api}/authors?ids=${authorId}`) {
          return json({ schema: "pirate.community-profile-list/1", communityId, profiles: [{
            schema: "pirate.community-profile/1", communityId, authorId, revision: 1,
            displayName: first ? "Artist A" : "Artist B", bio: null, avatarRef: null, coverRef: null,
          }] });
        }
        assert.equal(url, `${api}/posts/${postId}/artwork`);
        return { status: 200, headers: { "content-type": "image/jpeg" }, body: artwork };
      },
    };

    const poller = createDiscoveryPoller({ egress, clock });
    const result = await poller.pollCommunity({ pool, deploymentId, communityId });
    const accepted = performance.now();
    assert.deepEqual(result, { status: "ok", mode: removing ? "delta" : "snapshot", generation, seq: BigInt(seq) });
    const state = await readDiscoveryPollState(pool, deploymentId, communityId);
    assert.ok(state);
    assert.equal(state.generation, generation);
    assert.equal(Number(state.grant_expires_at_ms), expiresAtMs);
    assert.equal(Number(state.receipt_ms), clock());
    assert.equal(pictureGrantDeadline(state, clock()), expiresAtMs);
    if (removing) return accepted;

    const input = { deploymentId, communityId, egress, clock };
    assert.deepEqual(await pollSongArtwork(pool, { ...input, postId, blobStore }), { updated: true });
    assert.deepEqual(await pollCommunityAuthors(pool, { ...input, authorIds: [authorId] }), { updated: 1, deleted: 0 });
    return accepted;
  }

  for (const publication of publications) await poll(publication, false);
  return async function withdraw() {
    assert.equal(clock(), start + 1_000);
    return poll(publications[0], true);
  };
}
