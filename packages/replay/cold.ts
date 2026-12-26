import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { verifyFiles } from "./files.ts";
import { reduceHistory } from "./history.ts";
import { reduceLocal } from "./local.ts";
import type { Hex, History, Page, Pins } from "./types.ts";

export interface Evidence {
  pins: Pins;
  histories: History[];
  watcherAtMs: number;
  policy: Hex;
  holds: unknown[];
  overrides: unknown[];
  pages: Page[];
  files: ReadonlyMap<string, Buffer>;
  pictures: ReadonlyMap<string, Buffer>;
}

export const digest = (bytes: Buffer | string): Hex => `0x${createHash("sha256").update(bytes).digest("hex")}`;

// This reader only admits the initial, unrevoked, owner-curated song policy.
// An unsupported state cannot become agreement by omitting a community.
export async function replay(input: Evidence, nowMs: number) {
  const { pins, histories, watcherAtMs, policy, pages, files, pictures } = input;
  assert.deepEqual(input.holds, []);
  assert.deepEqual(input.overrides, []);
  assert.equal(policy, "0xf5031f548749edfd332eec686923681ded1247a69703788a4f0fb0b25d8532d8");
  assert.equal(pins.maxWatcherStaleSeconds, 30);
  assert.equal(pins.maxLocalGrantAgeSeconds, 30);
  assert.equal(pins.maxSafeBlockAgeSeconds, 600);
  assert(Number.isSafeInteger(watcherAtMs) && watcherAtMs <= nowMs);
  assert(nowMs < watcherAtMs + pins.maxWatcherStaleSeconds * 1000, "Watcher expired");
  const editions = reduceHistory(pins, histories, nowMs);
  const { safe, blocks } = histories[0];
  const anchor = blocks.find(b => b.number === safe)!;
  assert(watcherAtMs >= blocks.at(-1)!.timestampSec * 1000);
  const limit = Math.min(watcherAtMs + 30_000, (anchor.timestampSec + 600) * 1000);
  const songs = await Promise.all(editions.map(e => verifyFiles(pins, e, files, policy)));
  songs.sort((a, b) => a.communityId < b.communityId ? -1 : 1);
  assert.equal(new Set(songs.map(s => s.origin)).size, songs.length);
  assert(pages.every(p => p.atMs >= watcherAtMs && songs.some(s => s.origin === p.origin)));
  const revisions = songs.map(({ communityId, postId, revision, manifestSha256 }) =>
    ({ communityId, postId, revision, manifestSha256, recovery: "ok", eligible: true }));
  const locals = songs.map(song => {
    const local = reduceLocal(pins, song, pages, nowMs);
    const snapshot = JSON.parse(pages.find(p => p.origin === song.origin)!.body);
    const bytes = pictures.get(song.origin);
    assert(bytes && digest(bytes) === snapshot.posts[0].artworkSha256, "Artwork binding");
    // Reject inputs outside the supported timeline rather than extending a grant.
    assert(local.expiresAtMs <= Math.min(limit, song.proofUntilMs));
    return local;
  });
  const directory = songs.map(({ communityId, origin, proofUntilMs }, i) => {
    const local = locals[i];
    const discoveryFresh = nowMs < local.expiresAtMs;
    return {
      communityId, policyState: "ok", proofs: { web2: true, hns: false }, httpsVerified: true, discoveryFresh,
      canonicalOrigin: discoveryFresh ? origin : null, communityUrl: discoveryFresh ? origin + "/#/" : null,
      deadlineMs: discoveryFresh ? local.expiresAtMs : Math.min(limit, proofUntilMs),
      openDrawCount: discoveryFresh ? Number(Boolean(local.card?.draw)) : null,
    };
  });
  const feed = songs.map((song, i) => ({ song, card: locals[i].card }))
    .sort(({ song: a }, { song: b }) => b.publishedAt - a.publishedAt || b.txIndex - a.txIndex || b.logIndex - a.logIndex)
    .flatMap(({ card }) => card ? [card] : []);
  return { blockHash: anchor.hash, block: String(safe), evaluatedAtMs: nowMs, watcherAtMs,
    revisions, locals, directory, feed };
}
