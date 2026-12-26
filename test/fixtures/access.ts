import assert from "node:assert/strict";
import { deploymentId, parseCommunities, parseFeed, parsePost, type Song } from "../../packages/public-api/contract.ts";

const base = "/v1/" + deploymentId;
type Link = { communityId: string; postId: string; mediaUrl: string; artworkUrl: string };

function reader(api: string, nowMs: number) {
  assert.match(api, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
  const context = { deploymentId, nowMs, minEvaluatedAtMs: nowMs };
  async function get(path: string, range = false) {
    assert.ok(path.startsWith(base + "/"));
    const headers = range ? { Range: "bytes=0-0" } : undefined;
    const response = await fetch(api + path, { headers, redirect: "manual" });
    if (response.status !== (range ? 206 : 200)) await response.body?.cancel();
    return response;
  }
  async function feed() {
    const response = await get(base + "/feed");
    const page = response.status === 200 ? parseFeed(await response.json(), context) : null;
    if (page) assert.equal(page.hasMore, false);
    return { feedStatus: response.status, hash: page?.snapshot.blockHash ?? null, cards: page?.items ?? [] };
  }
  async function rangeStatus(path: string) {
    const response = await get(path, true);
    if (response.status === 206) {
      assert.equal(response.headers.get("X-Pirate-Evaluated-At"), String(nowMs));
      assert.match(response.headers.get("Content-Range") ?? "", /^bytes 0-0\/[1-9]\d*$/);
      assert.equal((await response.arrayBuffer()).byteLength, 1);
    }
    return response.status;
  }
  return { context, get, feed, rangeStatus };
}

export async function originalLinks(api: string, nowMs: number): Promise<Link[]> {
  const { feedStatus, cards } = await reader(api, nowMs).feed();
  assert.equal(feedStatus, 200);
  assert.equal(cards.length, 2);
  const links = cards.map(item => {
    assert.ok(item.kind === "song");
    const { communityId, postId, mediaUrl, artworkUrl } = item;
    assert.ok(mediaUrl && artworkUrl);
    return { communityId, postId, mediaUrl, artworkUrl };
  });
  assert.notEqual(links[0].communityId, links[1].communityId);
  return links.sort((a, b) => a.communityId.localeCompare(b.communityId));
}

function checkLinks(song: Song, link: Link) {
  if (song.mediaUrl !== null) assert.equal(song.mediaUrl, link.mediaUrl);
  if (song.artworkUrl !== null) assert.equal(song.artworkUrl, link.artworkUrl);
}

export async function access(api: string, nowMs: number, links: Awaited<ReturnType<typeof originalLinks>>) {
  const { context, get, feed, rangeStatus } = reader(api, nowMs);
  const { feedStatus, hash, cards } = await feed();
  const directory = await get(base + "/communities");
  const page = directory.status === 200 ? parseCommunities(await directory.json(), context) : null;
  if (page) assert.equal(page.hasMore, false);
  const order = cards.map(card => card.communityId);
  const items = [];
  for (const link of links) {
    const { communityId, postId, mediaUrl, artworkUrl } = link;
    const path = base + "/posts/" + communityId + "/" + postId;
    assert.match(communityId, /^0x[0-9a-f]{64}$/);
    assert.match(postId, /^0x[0-9a-f]{64}$/);
    assert.ok(mediaUrl.startsWith(path + "/r/"));
    assert.match(mediaUrl.slice(path.length), /^\/r\/[1-9]\d{0,19}\/0x[0-9a-f]{64}\/media$/);
    assert.equal(artworkUrl, mediaUrl.replace(/\/media$/, "/artwork"));

    const row = page?.items.find(item => item.communityId === communityId);
    const found = cards.find(item => item.communityId === communityId && item.postId === postId);
    const card = found?.kind === "song" ? found : null;
    assert(!found || card);
    if (card) checkLinks(card, link);
    const detail = await get(path);
    let detailMedia = false, detailArtwork = false;
    if (detail.status === 200) {
      const { item } = parsePost(await detail.json(), { ...context, communityId, postId });
      assert.ok(item.kind === "song");
      checkLinks(item, link);
      detailMedia = !!item.mediaUrl;
      detailArtwork = !!item.artworkUrl;
    }
    // Probe the original URLs even after the card or its links disappear.
    items.push({
      communityId, fresh: row?.discoveryFresh ?? null, card: !!card,
      media: !!card?.mediaUrl, artwork: !!card?.artworkUrl, detail: detail.status, detailMedia, detailArtwork,
      oldMedia: await rangeStatus(mediaUrl), oldArtwork: await rangeStatus(artworkUrl),
    });
  }
  return { feedStatus, hash, directoryStatus: directory.status, order, items };
}
