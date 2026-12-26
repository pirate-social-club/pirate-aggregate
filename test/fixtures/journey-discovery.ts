import assert from "node:assert/strict";
import { sha256Hex, songKeyOf } from "../../packages/core/identity.ts";
import { pictureGrantDeadline, readDiscoveryPollState, type PgPool } from "../../packages/db/store.ts";
import type { EgressClient } from "../../packages/net/egress.ts";
import type { AdmittedDeploymentConfig } from "../../packages/core/deployments.ts";
import { deploymentId } from "../../packages/public-api/contract.ts";
import { createDiscoveryPoller, pollCommunityAuthors, pollSongArtwork } from "../../packages/worker/discovery-poller.ts";
import type { BlobStorageAdapter } from "../../packages/worker/hydrator.ts";
import type { Publication } from "./journey-inputs.ts";

export async function discover(pool: PgPool, blobStore: BlobStorageAdapter, pins: AdmittedDeploymentConfig,
  publications: Publication[], clock: () => number): Promise<() => Promise<void>> {
  assert.equal(publications.length, 2);
  const start = clock();
  const expiresAtMs = start + 26_000;
  const songExpiry = start + 18_000;

  async function poll(publication: Publication, removing: boolean) {
    const { communityId, installationId, origin, name, generation, postId, authorId, artwork } = publication;
    const first = publication === publications[0];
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
        const json = (value: object) => ({
          status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(value)),
        });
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
    assert.deepEqual(result, { status: "ok", mode: removing ? "delta" : "snapshot", generation, seq: BigInt(seq) });
    const state = await readDiscoveryPollState(pool, deploymentId, communityId);
    assert.ok(state);
    assert.equal(state.generation, generation);
    assert.equal(Number(state.grant_expires_at_ms), expiresAtMs);
    // Promotion uses database time. Its receipt cap must cover the entire song grant.
    assert.ok(pictureGrantDeadline(state, clock()) >= songExpiry);
    if (removing) return;

    const input = { deploymentId, communityId, egress, clock };
    assert.deepEqual(await pollSongArtwork(pool, { ...input, postId, blobStore }), { updated: true });
    assert.deepEqual(await pollCommunityAuthors(pool, { ...input, authorIds: [authorId] }), { updated: 1, deleted: 0 });
  }

  for (const publication of publications) await poll(publication, false);
  return async function withdraw() {
    assert.equal(clock(), start + 1_000);
    await poll(publications[0], true);
  };
}
