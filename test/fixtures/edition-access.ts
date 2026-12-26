import assert from "node:assert/strict";
import { deploymentId, parseFeed, parsePost, type FeedItem } from "../../packages/public-api/contract.ts";

const base = "/v1/" + deploymentId;
type Link = { communityId: string; postId: string; mediaUrl: string; artworkUrl: string };

function postPath(communityId: string, postId: string) {
  return base + "/posts/" + communityId + "/" + postId;
}

export async function editionAccess(api: string, nowMs: number, links: Link[]) {
  assert.match(api, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
  const context = { deploymentId, nowMs, minEvaluatedAtMs: nowMs };
  const posts = new Map<string, string>();
  for (const { communityId, postId, mediaUrl, artworkUrl } of links) {
    assert.match(communityId, /^0x[0-9a-f]{64}$/);
    assert.match(postId, /^0x[0-9a-f]{64}$/);
    const path = postPath(communityId, postId);
    assert.ok(mediaUrl.startsWith(path + "/r/"));
    assert.match(mediaUrl.slice(path.length), /^\/r\/[1-9]\d{0,19}\/0x[0-9a-f]{64}\/media$/);
    assert.equal(artworkUrl, mediaUrl.replace(/\/media$/, "/artwork"));
    if (posts.has(communityId)) assert.equal(posts.get(communityId), postId);
    posts.set(communityId, postId);
  }

  const response = await fetch(api + base + "/feed", { redirect: "error" });
  assert.equal(response.status, 200);
  const page = parseFeed(await response.json(), context);
  assert.equal(page.hasMore, false);
  const { blockHash: hash, blockNumber } = page.snapshot;

  function card(item: FeedItem) {
    assert.ok(item.kind === "song");
    assert.equal(posts.get(item.communityId), item.postId);
    const path = postPath(item.communityId, item.postId) + "/r/" + item.displayedRevision + "/" + item.manifestSha256;
    assert.ok(links.some(link => link.mediaUrl === path + "/media"));
    return {
      latest: item.chainRevision, displayed: item.displayedRevision, manifest: item.manifestSha256,
      recovery: item.recoveryState, media: item.mediaUrl !== null, artwork: item.artworkUrl !== null,
    };
  }

  const cards = new Map<string, ReturnType<typeof card>>();
  for (const item of page.items) cards.set(item.communityId, card(item));
  const order = page.items.map(item => item.communityId);
  const items = [];
  for (const communityId of [...posts.keys()].sort()) {
    const postId = posts.get(communityId)!;
    const detail = await fetch(api + postPath(communityId, postId), { redirect: "error" });
    let post = null;
    if (detail.ok) {
      assert.equal(detail.status, 200);
      const { item, snapshot } = parsePost(await detail.json(), { ...context, communityId, postId });
      assert.equal(snapshot.blockHash, hash);
      assert.equal(snapshot.blockNumber, blockNumber);
      post = card(item);
    } else {
      await detail.body?.cancel();
    }
    items.push({ communityId, detail: detail.status, feed: cards.get(communityId) ?? null, post });
  }

  async function rangeStatus(path: string) {
    const res = await fetch(api + path, { redirect: "error", headers: { Range: "bytes=0-0" } });
    if (res.ok) {
      assert.equal(res.status, 206);
      assert.equal(res.headers.get("X-Pirate-Snapshot-Block"), blockNumber);
      assert.equal(res.headers.get("X-Pirate-Evaluated-At"), String(nowMs));
      assert.ok(Number(res.headers.get("X-Pirate-Deadline-Ms")) > nowMs);
      assert.match(res.headers.get("Content-Range") ?? "", /^bytes 0-0\/[1-9]\d*$/);
      assert.equal((await res.arrayBuffer()).byteLength, 1);
    } else {
      await res.body?.cancel();
    }
    return res.status;
  }

  // Keep probing earlier editions even when neither surface returns a card.
  const routes = [];
  for (const { mediaUrl, artworkUrl } of links) {
    routes.push({ media: await rangeStatus(mediaUrl), artwork: await rangeStatus(artworkUrl) });
  }
  return { hash, order, items, routes };
}
