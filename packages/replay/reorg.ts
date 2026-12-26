import assert from "node:assert/strict";
import { digest, replay, type Evidence } from "./cold.ts";
import { verifyFiles } from "./files.ts";
import { replacement } from "./history.ts";
import { reduceLocal } from "./local.ts";
import type { History, Page } from "./types.ts";

// The protocol events below are scheduled by the fixture. No scanner result,
// projection row or HTTP decision is an input to the expected sequence.
export async function recover(input: Evidence, branch: History[], pages: Page[], atMs: number) {
  const before = await replay(input, input.watcherAtMs);
  assert.equal(before.feed.length, 2);
  assert(atMs > input.watcherAtMs && atMs < input.watcherAtMs + 10_000);
  const { ancestor, editions } = replacement(input.pins, input.histories, branch, atMs);
  assert.equal(editions.length, 1);
  const survivor = await verifyFiles(input.pins, editions[0], input.files, input.policy);
  const live = reduceLocal(input.pins, survivor, pages, atMs);
  assert(pages.length === 2 && pages.every(p => p.atMs === atMs));
  assert(live.card?.media && live.card.artwork);
  const original = before.locals.find(v => v.communityId === survivor.communityId)!;
  assert.notEqual(original.generation, live.generation);
  const artwork = input.pictures.get(survivor.origin)!;
  assert.equal(digest(artwork), JSON.parse(pages[0].body).posts[0].artworkSha256);
  const old = input.histories[0].blocks, next = branch[0].blocks;
  const ids = before.locals.map(l => l.communityId);
  const kept = [survivor.communityId];
  const posts = before.revisions.map(r => ({ communityId: r.communityId, postId: r.postId,
    hash: before.blockHash, manifest: r.manifestSha256 }));
  const originalState = { logs: posts.length, orphanLogs: 0, orphanJobs: 0,
    scanned: before.block, served: before.block, hash: before.blockHash,
    canonical: before.blockHash, posts, overlays: ids, grants: ids, artwork: ids };
  const height = String(ancestor.number);
  const rollback = { logs: 0, orphanLogs: posts.length, orphanJobs: posts.length,
    scanned: height, served: height, hash: ancestor.hash, canonical: null,
    posts: [], overlays: [], grants: [], artwork: [] };
  const replaced = { ...rollback, logs: editions.length, scanned: String(next[3].number), served: String(next[3].number),
    hash: next[3].hash, canonical: next[3].hash, posts: [{ communityId: survivor.communityId,
      postId: survivor.postId, hash: next[3].hash, manifest: survivor.manifestSha256 }] };

  function visibility(hash: string | null, current: string[], pictures: string[]) {
    const blocked = hash === null;
    const items = ids.map(communityId => {
      const card = !blocked && current.includes(communityId);
      const artwork = card && pictures.includes(communityId);
      return { communityId, fresh: blocked ? null : current.includes(communityId), card, media: card, artwork,
        detail: blocked ? 503 : card ? 200 : 404, detailMedia: card, detailArtwork: artwork,
        oldMedia: blocked ? 503 : card ? 206 : 404, oldArtwork: blocked ? 503 : artwork ? 206 : 404 };
    });
    const status = blocked ? 503 : 200;
    return { hash, feedStatus: status, directoryStatus: status, items,
      order: before.feed.map(c => c.communityId).filter(id => !blocked && current.includes(id)) };
  }
  const blocked = visibility(null, [], []);
  const restored = { ...replaced, watcher: next[4].hash, freeze: null };
  const permitted = { ...restored, grants: kept, overlays: kept };
  const audio = visibility(next[3].hash, kept, []);
  return {
    published: { state: { ...originalState, freeze: null, watcher: old[4].hash },
      access: visibility(before.blockHash, ids, ids) },
    walking: { state: { ...originalState, freeze: "chain_reorg_pending", watcher: null }, access: blocked },
    rollback: { state: { ...rollback, freeze: "chain_reorg_detected", watcher: null }, access: blocked },
    unwatched: { state: { ...replaced, freeze: null, watcher: null }, access: blocked },
    watched: { state: restored, access: visibility(next[3].hash, [], []) },
    permitted: { state: permitted, access: audio },
    fenced: { state: permitted, access: audio, staleWatcher: "frozen", staleArtwork: "artwork_commit_fenced" },
    recovered: { state: { ...permitted, artwork: kept }, access: visibility(next[3].hash, kept, kept) },
  };
}
