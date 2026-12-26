import assert from "node:assert/strict";
import { deploymentId, parseCommunity, parseFeed, parseHealth, parsePost } from "../../packages/public-api/contract.ts";
import type { Publication } from "./journey-inputs.ts";
import { bh } from "./synthetic-chain.ts";

const base = "/v1/" + deploymentId;
const range = { Range: "bytes=383-769" };

function reader(api: string) {
  assert.match(api, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
  return async (path: string, status = 200, headers?: Record<string, string>) => {
    assert.match(path, /^\/(v1|d)\//);
    const res = await fetch(api + path, { headers, redirect: "error" });
    assert.equal(res.status, status, path);
    return res;
  };
}

// Use exactly the same ingested rows and roles with the checked-in registry.
export async function rejectWrongPins(api: string) {
  const get = reader(api);
  const health = parseHealth(await (await get(base + "/health")).json(), deploymentId);
  assert.equal(health.freezeReason, "pins");
  await get(base + "/feed", 503);
}

export async function checkPublished(api: string, web: string, publications: Publication[], clock: () => number) {
  const get = reader(api);
  const json = async (path: string) => (await get(base + path)).json();
  const request = () => ({ deploymentId, nowMs: clock() });
  const health = parseHealth(await json("/health"), deploymentId);
  assert.equal(health.frozen, false);
  assert.equal(health.servedBlock, "100");
  assert.equal(health.servedBlockHash, bh(100));
  assert.equal(health.communityCounts.fresh, 2);
  const page = parseFeed(await json("/feed"), request());
  assert.deepEqual(page.items.map(item => item.postId).sort(), publications.map(p => p.postId).sort());
  const { pageCursor: cursor, snapshotExpiresAtMs } = page;

  async function renew(expected: Publication[]) {
    const renewed = parseFeed(await json("/feed?cursor=" + cursor), { ...request(), cursor, snapshotExpiresAtMs });
    assert.equal(renewed.snapshot.blockHash, health.servedBlockHash);
    assert.equal(renewed.snapshot.evaluatedAtMs, clock());
    assert.deepEqual(renewed.items.map(item => item.postId), expected.map(p => p.postId));
  }

  async function verify(p: Publication) {
    const { communityId, postId } = p;
    const detail = "/posts/" + communityId + "/" + postId;
    const path = "/d/" + deploymentId + "/c/" + communityId + "/p/" + postId;
    const { item, snapshot } = parsePost(await json(detail), { ...request(), communityId, postId });
    assert.equal(snapshot.blockHash, bh(100));
    assert.ok(item.kind === "song" && item.mediaUrl && item.artworkUrl);
    assert.equal(item.chainRevision, "1");
    assert.equal(item.displayedRevision, "1");
    assert.equal(item.manifestSha256, p.manifestSha256);
    assert.equal(item.authorId, p.authorId);
    assert.equal(item.lyrics, p.lyric);
    assert.equal(item.deadlineMs, clock() + 18_000);
    if (p === publications[0]) assert.equal(item.openDraw?.rewardPillUrl, p.origin + "/?sing=" + postId);
    else assert.equal(item.openDraw, null);
    const { mediaUrl, artworkUrl } = item;
    const html = await (await get(path)).text();
    for (const tag of [
      '<link rel="canonical" href="' + web + path + '">',
      'property="og:url" content="' + web + path + '"',
      'property="og:image" content="' + web + artworkUrl + '"',
      'data-initial-route="#' + path + '/r/1/' + p.manifestSha256 + '"',
    ]) assert.ok(html.includes(tag), tag);
    assert.deepEqual(Buffer.from(await (await get(artworkUrl)).arrayBuffer()), p.artwork);

    async function playable() {
      const res = await get(mediaUrl, 206, range);
      assert.equal(res.headers.get("content-range"), "bytes 383-769/" + p.audio.length);
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), p.audio.subarray(383, 770));
      const etag = res.headers.get("etag");
      assert.ok(etag);
      return etag;
    }
    const etag = await playable();
    async function denied() {
      await get(mediaUrl, 404, range);
      await get(mediaUrl, 404, { ...range, "If-Range": etag });
      await get(artworkUrl, 404);
      await get(base + detail, 404);
      const hidden = await get(path, 404);
      assert.match(hidden.headers.get("content-type") ?? "", /^text\/html/);
      assert.match(hidden.headers.get("cache-control") ?? "", /no-store/);
      const body = await hidden.text();
      for (const value of [postId, communityId, p.title, p.manifestSha256, "data-initial-route", "og:image"]) {
        assert.ok(!body.includes(value));
      }
      // Prove the specific song disappeared while the origin and deployment still qualify.
      const community = parseCommunity(await json("/communities/" + communityId), { ...request(), communityId });
      assert.equal(community.item.discoveryFresh, true);
      assert.equal(community.item.canonicalOrigin, p.origin);
      assert.equal(community.item.openDrawCount, 0);
    }
    return { playable, denied, deadline: item.deadlineMs };
  }

  const first = await verify(publications[0]), second = await verify(publications[1]);
  console.log("JOURNEY served", health.servedBlock, health.servedBlockHash, "two revision 1 songs");
  return {
    async checkWithdrawal() {
      await first.denied();
      await renew([publications[1]]);
      await second.playable();
    },
    async checkExpiry(advance: (offsetMs: number) => void, start: number) {
      advance(second.deadline - start - 1);
      await second.playable();
      advance(second.deadline - start);
      await second.denied();
      await renew([]);
    },
  };
}
