import { isDeepStrictEqual } from "node:util";
import type { Local, Page, Pins, Verified } from "./types.ts";

function requirePage(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid or unsupported discovery replay");
}

function record(value: unknown): Record<string, unknown> {
  requirePage(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function time(value: unknown): number {
  requirePage(typeof value === "number" && Number.isSafeInteger(value) && value > 0);
  return value;
}

function decode({ body }: Page) {
  requirePage(typeof body === "string" && Buffer.byteLength(body) <= 1_048_576);
  const page = record(JSON.parse(body));
  // The journey emits compact JSON.stringify bytes. Round-trip to reject duplicate keys.
  requirePage(JSON.stringify(page) === body);
  return page;
}

function song(raw: unknown, edition: Verified) {
  requirePage(Array.isArray(raw) && raw.length === 1);
  const post = record(raw[0]);
  const { hasArtwork, artworkSha256 } = post;
  requirePage(typeof hasArtwork === "boolean");
  requirePage(hasArtwork ? typeof artworkSha256 === "string" && /^0x[0-9a-f]{64}$/.test(artworkSha256)
    : artworkSha256 === null);
  const { karaoke } = record(post.activities);
  requirePage(typeof karaoke === "boolean");
  const expiresAtMs = time(post.expiresAtMs);
  requirePage(isDeepStrictEqual(post, {
    kind: "song", postId: edition.postId, songKey: edition.songKey, chainRevision: edition.revision,
    manifestSha256: edition.manifestSha256, visible: true, withdrawn: false, lostFiles: false,
    approvedForDisplay: true, catalogState: "published", titleOverride: null, artistOverride: null,
    activities: { study: false, karaoke, dance: false }, hasArtwork, artworkSha256, expiresAtMs,
  }));
  return { karaoke, hasArtwork, expiresAtMs };
}

function drawCutoff(raw: unknown, edition: Verified, atMs: number, enabled: boolean) {
  requirePage(Array.isArray(raw) && raw.length <= 1);
  if (!raw.length) return null;
  const draw = record(raw[0]);
  const opensAtMs = time(draw.opensAtMs), cutoffAtMs = time(draw.cutoffAtMs);
  requirePage(enabled && opensAtMs <= atMs && atMs < cutoffAtMs);
  requirePage(isDeepStrictEqual(draw, {
    postId: edition.postId, songKey: edition.songKey, activity: "karaoke",
    mode: "quicknet-6343", practiceOnly: true, opensAtMs, cutoffAtMs,
  }));
  return cutoffAtMs;
}

// One complete song snapshot, an empty catch-up, then optionally one withdrawal.
export function reduceLocal(pins: Pins, edition: Verified, pages: Page[], nowMs: number, config = "1"): Local {
  const { communityId, installationId, origin, postId, songKey, manifestSha256, revision } = edition;
  requirePage(pins.chainId === 6343 && revision === "1" && origin.startsWith("https://")
    && new URL(origin).origin === origin);
  const history = pages.filter(page => page.origin === origin);
  requirePage(history.length === 2 || history.length === 3);
  const snapshot = decode(history[0]);
  const { generation } = snapshot;
  requirePage(typeof generation === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(generation));
  const binding = {
    chainId: pins.chainId, directoryAddress: pins.directory.address, postsAddress: pins.posts.address,
    communityId, installationId, canonicalOrigin: origin, configurationSha256: edition.configSha256,
    configurationRevision: config, controllerRevision: "1", originRevision: "1",
  };
  const { name } = record(snapshot.communityDisplay);
  requirePage(typeof name === "string" && name.trim().length > 0 && name.length <= 120);
  const communityDisplay = { name, description: "", lang: "en", dir: "ltr",
    avatarUrl: null, coverUrl: null, reportUrl: null };
  const { rewards, karaoke } = record(snapshot.features);
  requirePage(typeof rewards === "boolean" && typeof karaoke === "boolean");
  const features = { study: false, karaoke, dance: false, rewards, live: false, videos: false };
  const item = song(snapshot.posts, edition);
  const canSing = karaoke && item.karaoke;

  let received = 0, issued = 0, expiresAtMs = 0;
  let cutoff: number | null = null;
  const budget = Math.min(30_000, time(pins.maxLocalGrantAgeSeconds) * 1000);
  for (const [index, response] of history.entries()) {
    const page = index === 0 ? snapshot : decode(response);
    const atMs = time(response.atMs), issuedAtMs = time(page.issuedAtMs), expiry = time(page.expiresAtMs);
    requirePage(received <= atMs && atMs <= time(nowMs) && issued <= issuedAtMs &&
      issuedAtMs <= atMs && atMs - issuedAtMs <= 5000 && atMs < expiry && expiry - issuedAtMs <= 30_000);
    if (index === 1) requirePage(atMs < expiresAtMs);
    received = atMs;
    issued = issuedAtMs;
    expiresAtMs = Math.min(expiry, issued + budget, received + budget);
    requirePage(received < expiresAtMs);

    const withdrawal = index === 2;
    const seq = withdrawal ? "2" : "1";
    const specific = index === 0 ? {
      mode: "snapshot", snapshotId: generation, baseSeq: "1", offset: 0, totalCount: 1,
      complete: true, nextCursor: null, posts: snapshot.posts,
    } : {
      mode: "delta", since: "1", seq, hasMore: false,
      events: withdrawal ? [{ type: "post_removed", seq, kind: "song", postId, reasonCode: "withdrawn" }] : [],
    };
    // A caught-up response replaces the entire draw set even with no events.
    cutoff = drawCutoff(page.openDraws, edition, atMs, rewards && canSing && !withdrawal);
    requirePage(isDeepStrictEqual(page, {
      schema: "pirate.community-discovery/1", binding, generation, responseVersion: String(index + 1),
      headSeq: seq, compactionFloorSeq: "0", issuedAtMs, expiresAtMs: expiry, features, communityDisplay,
      livePostsComplete: true, livePosts: [], openDrawsComplete: true, openDraws: page.openDraws, ...specific,
    }));
  }

  const removed = history.length === 3;
  const local: Local = { communityId, generation, seq: removed ? "2" : "1", removed, expiresAtMs, card: null };
  const deadlineMs = Math.min(expiresAtMs, item.expiresAtMs, time(edition.proofUntilMs));
  if (removed || nowMs >= deadlineMs) return local;
  const karaokeUrl = canSing ? origin + "/?sing=" + postId : null;
  local.card = {
    communityId, postId, displayedRevision: revision, manifestSha256, songKey, originalTitle: edition.title,
    deadlineMs, songUrl: origin + "/#song-" + postId, karaokeUrl, media: true, artwork: item.hasArtwork,
    draw: karaokeUrl && cutoff !== null && nowMs < cutoff
      ? { url: karaokeUrl, deadlineMs: Math.min(deadlineMs, cutoff) } : null,
  };
  return local;
}
