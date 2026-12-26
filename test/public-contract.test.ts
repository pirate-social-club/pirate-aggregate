import assert from "node:assert/strict";
import test from "node:test";
import { songKeyOf, videoPostIdOf } from "../packages/core/identity.ts";
import {
  deploymentId, parseAuthor, parseCommunities, parseCommunity, parseDeployments,
  parseFeed, parseHealth, parseLive, parsePost, parseSongs,
} from "../packages/public-api/contract.ts";
import { publicApiFixtures } from "./public-api-fixtures.ts";

const nowMs = 1_800_000_000_321;
const request = { deploymentId, nowMs };
const f = publicApiFixtures(nowMs);
const { communityId, authorId } = f.author.author;
const origin = "https://signal-coop.example";
const [song, waiting] = f.songs.items;
const video = f.videoDetail.item;
const live = f.liveDetail.item;
const profile = { ...request, communityId, authorId };
const post = { ...request, communityId, postId: song.postId };
const other = f.communities.items[1].communityId;

test("the only runtime is the exact testnet deployment", () => {
  assert.deepEqual(parseDeployments(f.deployments), f.deployments);
  const [active, disabled] = f.deployments.deployments;
  assert.throws(() => parseDeployments({ deployments: [active, { ...disabled, enabled: true }] }));
  assert.throws(() => parseDeployments({ deployments: [{ ...active, rpcUrl: null }, disabled] }));
  assert.throws(() => parseFeed({ ...f.feed, chainId: 4326 }, request));
  assert.throws(() => parseFeed({ ...f.feed, isTestnet: false }, request));
  assert.throws(() => parseFeed(f.feed, { ...request, deploymentId: disabled.deploymentId }));
  assert.throws(() => parseCommunity(f.communityDetail, { ...request, communityId: other }));
});

test("health stays bounded through bootstrap and freeze", () => {
  assert.deepEqual(parseHealth(f.health, deploymentId), f.health);
  const frozen = {
    ...f.health, servedBlock: null, servedBlockHash: null, blockAgeSeconds: null,
    reconciledBlock: null, scannedBlock: null, watcherAgeSeconds: null,
    frozen: true, freezeReason: "other", communityCounts: { fresh: 0, stale: 0, bare: 0 },
  };
  assert.deepEqual(parseHealth(frozen, deploymentId), frozen);
  for (const freezeReason of [null, "recovery_resume:dual_source_log_mismatch", ""]) {
    assert.throws(() => parseHealth({ ...frozen, freezeReason }, deploymentId));
  }
  for (const bad of [
    { servedBlockHash: null }, { scannedBlock: "1" }, { servedBlock: "00" },
    { watcherAgeSeconds: 30 }, { blockAgeSeconds: -1 }, { freezeReason: "pins" },
    { communityCounts: { fresh: 2 ** 31, stale: 0, bare: 0 } }, { lastError: "internal" },
  ]) assert.throws(() => parseHealth({ ...f.health, ...bad }, deploymentId));
});

test("directory keeps proof badges and strips unavailable data, actions and pictures", () => {
  const { items } = parseCommunities(f.communities, request);
  assert.deepEqual(items, f.communities.items);
  const [fresh, bare, pending, stale] = items;
  const read = (item: unknown) => parseCommunity({ ...f.communityDetail, item }, { ...request, communityId });
  assert.equal(read(fresh).item.communityUrl, origin + "/#/");
  const avatar = fresh.display!.avatar!;
  assert.equal(avatar.url, `/v1/megaeth-6343-v1/communities/${communityId}/avatar/${avatar.sha256}.jpg`);
  for (const item of [bare, pending, stale]) {
    const minimal = { ...item, communityId };
    assert.equal(read(minimal).item.display, null);
    for (const leak of [
      { display: fresh.display }, { openDrawCount: 0 }, { features: fresh.features },
      { canonicalOrigin: origin }, { communityUrl: origin + "/#/" }, { discoveryFresh: true },
    ]) assert.throws(() => read({ ...minimal, ...leak }));
  }
  for (const bad of [
    { proofs: { web2: false, hns: false } }, { policyState: "invalid" }, { httpsVerified: false },
    { display: { ...fresh.display, reportUrl: origin } }, { countDeadlineMs: nowMs },
    { display: { ...fresh.display, avatar: { ...avatar, sha256: communityId } } },
    { display: { ...fresh.display, cover: avatar } }, { features: { ...fresh.features, rewards: false } },
  ]) assert.throws(() => read({ ...fresh, ...bad }));
  for (const canonicalOrigin of [
    "http://signal-coop.example", origin + "/", origin + ":443", origin + "?x",
    "https://127.0.0.1", "https://operator@signal-coop.example", "https://SIGNAL-coop.example",
  ]) assert.throws(() => read({ ...fresh, canonicalOrigin, communityUrl: canonicalOrigin + "/#/" }));
  assert.throws(() => parseCommunities({ ...f.communities, items: [stale, bare] }, request));
});

test("renewal uses the same page after a safe advance and drops the withdrawn video", () => {
  const p = parseFeed(f.feed, request);
  assert.deepEqual(p.items.map(i => i.kind), ["live", "video", "song"]);
  const renewal = {
    ...request, nowMs: nowMs + 1_000, minEvaluatedAtMs: nowMs,
    cursor: p.pageCursor, snapshotExpiresAtMs: p.snapshotExpiresAtMs,
  };
  const updated = parseFeed(f.refreshed, renewal);
  assert.notEqual(updated.snapshot.blockHash, p.snapshot.blockHash);
  assert.deepEqual(updated.items.map(i => i.kind), ["live", "song"]);
  const next = { ...renewal, minEvaluatedAtMs: updated.snapshot.evaluatedAtMs };
  const empty = parseFeed(f.empty, { ...next, cursor: updated.nextCursor! });
  assert.deepEqual(empty.items, []);
  const last = parseFeed(f.last, { ...next, cursor: empty.nextCursor! });
  assert.equal(last.hasMore, false);
  assert.deepEqual(last.items, [waiting]);
  assert.throws(() => parseFeed(f.empty, renewal));
  assert.throws(() => parseFeed(f.refreshed, { ...renewal, snapshotExpiresAtMs: nowMs + 299_999 }));
  for (const bad of [
    { pageCursor: "" }, { nextCursor: p.pageCursor }, { hasMore: false }, { nextCursor: null },
    { snapshotExpiresAtMs: nowMs }, { snapshotExpiresAtMs: nowMs + 300_001 },
    { items: [song, song] }, { items: [song, live] }, { items: [] },
  ]) assert.throws(() => parseFeed({ ...p, ...bad }, request));
  assert.throws(() => parseFeed(p, { ...request, limit: 2 }));
  assert.throws(() => parseFeed(p, { ...request, kind: "song" }));
  assert.throws(() => parseSongs(f.songs, { ...request, communityId: other }));
  assert.throws(() => parseSongs(p, request));
});

test("snapshots, scoped grants and independent author and draw deadlines never extend", () => {
  const s = f.feed.snapshot;
  for (const bad of [
    { blockNumber: "18446744073709551616" }, { blockNumber: 39000000 },
    { blockTimestampSec: s.blockTimestampSec - 590 }, { evaluatedAtMs: nowMs + 1 },
    { deadlineMs: nowMs }, { deadlineMs: nowMs + 30_001 }, { deadlineMs: nowMs + 1.5 },
  ]) assert.throws(() => parseFeed({ ...f.feed, snapshot: { ...s, ...bad } }, request));
  assert.throws(() => parseFeed(f.feed, { ...request, minEvaluatedAtMs: nowMs + 1 }));
  assert.throws(() => parseFeed(f.feed, { ...request, nowMs: song.openDraw!.cutoffAtMs }));
  const c = f.communityDetail.item;
  const credit = f.feed.authors[0];
  for (const bad of [
    { communities: [] }, { communities: [c, c] }, { communities: [f.communities.items[3]] },
    { communities: [{ ...c, deadlineMs: s.deadlineMs + 1 }] }, { authors: [] },
    { authors: [credit, credit] }, { authors: [{ ...credit, communityId: other }] },
    { authors: [{ ...credit, deadlineMs: nowMs }] }, { authors: [{ ...credit, deadlineMs: c.deadlineMs + 1 }] },
    { authors: [{ ...credit, avatarUrl: origin }] }, { authors: [{ ...credit, authorUrl: origin + "/#/" }] },
    { authors: [{ ...credit, displayName: "x".repeat(81) }] },
  ]) assert.throws(() => parseFeed({ ...f.feed, ...bad }, request));
  const a = parseAuthor(f.author, profile);
  assert.equal(a.author.authorUrl, `${origin}/#profile-${authorId}`);
  assert.deepEqual(parseAuthor({ ...a, items: [] }, profile).items, []);
  assert.throws(() => parseAuthor(a, { ...profile, authorId: other }));
  assert.throws(() => parseAuthor({ ...a, items: [{ ...song, authorId: null }] }, profile));
  assert.throws(() => parseAuthor({ ...a, author: { ...a.author, deadlineMs: nowMs } }, profile));
  const anonymous = { ...f.songs, authors: [], items: [{ ...waiting, authorId: null }] };
  assert.equal(parseSongs(anonymous, request).items[0].authorId, null);
});

test("song detail pins the displayed edition, plain lyrics and practice destinations", () => {
  assert.deepEqual(parseSongs(f.songs, request), f.songs);
  const { item } = parsePost(f.songDetail, post);
  assert(item.kind === "song");
  assert.equal(item.lyrics, "Static & light\n<echo>");
  const edition = `/v1/megaeth-6343-v1/posts/${communityId}/${song.postId}/r/2/${song.manifestSha256}`;
  assert.equal(item.mediaUrl, edition + "/media");
  assert.equal(item.artworkUrl, edition + "/artwork");
  assert.equal(item.songUrl, `${origin}/#song-${song.postId}`);
  assert.equal(item.studyUrl, `${origin}/?study=${song.postId}`);
  assert.equal(item.karaokeUrl, `${origin}/?sing=${song.postId}`);
  assert.equal(item.openDraw!.rewardPillUrl, item.karaokeUrl);
  const songKey = songKeyOf({
    chainId: 6343, posts: "0x45dba0800412fb78ea5cedf7147e924f14d3c890", communityId, postId: song.postId,
  });
  assert.equal(item.danceUrl, `${origin}/dance/${communityId}/songs/${songKey}`);
  assert.throws(() => parsePost(f.songDetail, { ...post, postId: waiting.postId }));
  const read = (change: object) => parsePost({ ...f.songDetail, item: { ...item, ...change } }, post);
  assert.equal(read({ mediaUrl: null, artworkUrl: null }).item.mediaUrl, null);
  for (const bad of [
    { mediaUrl: null }, { artworkUrl: item.mediaUrl }, { mediaUrl: origin + item.mediaUrl },
    { mediaUrl: edition.replace("/r/2/", "/r/3/") + "/media" }, { mediaUrl: edition + "/media?x" },
    { chainRevision: "1" }, { displayedRevision: "02" }, { recoveryState: "ok" },
    { songKey: other, danceUrl: `${origin}/dance/${communityId}/songs/${other}`, openDraw: null },
    { songUrl: item.songUrl + "?x" }, { studyUrl: item.karaokeUrl }, { catalogState: "waiting" },
    { rating: "unknown" }, { lyrics: ["text"] }, { lyrics: "x".repeat(32_769) }, { deadlineMs: nowMs + 23_000 },
    { titleOverride: "\u0000" }, { originalTitle: "\ud800" },
  ]) assert.throws(() => read(bad));
  for (const bad of [
    { mode: "mainnet" }, { practiceOnly: false }, { ticketCount: 5 }, { postId: other }, { songKey: other },
    { opensAtMs: nowMs + 1 }, { cutoffAtMs: nowMs }, { deadlineMs: nowMs + 5_001 }, { rewardPillUrl: origin },
  ]) assert.throws(() => read({ openDraw: { ...item.openDraw, ...bad } }));
  assert.throws(() => parseSongs({ ...f.songs, items: [item] }, request));
});

test("videos bind to their UUID and exact visible backing song", () => {
  const context = { ...request, communityId, postId: video.postId };
  const { item } = parsePost(f.videoDetail, context);
  assert(item.kind === "video");
  assert.equal(videoPostIdOf(communityId, item.videoUuid), item.postId);
  assert.equal(item.videoUrl, `${origin}/#video-${item.videoUuid}`);
  assert.equal(item.mediaUrl, `/v1/megaeth-6343-v1/posts/${communityId}/${item.postId}/r/1/${item.manifestSha256}/media`);
  const uuid = "550e8400-e29b-41d4-a716-446655440001";
  for (const bad of [
    { videoUuid: uuid, videoUrl: `${origin}/#video-${uuid}` }, { videoUrl: item.videoUrl + "/" },
    { chainRevision: "2" }, { backingSongRev: "1" }, { backingSongManifestSha256: other },
    { backingSongTitle: "Other" }, { artworkUrl: null }, { deadlineMs: song.deadlineMs + 1 },
  ]) assert.throws(() => parseFeed({ ...f.feed, items: [{ ...item, ...bad }, song] }, request));
  const c = f.communityDetail.item;
  for (const feature of ["videos", "live", "study", "dance", "karaoke", "rewards"]) {
    const disabled = { ...c, features: { ...c.features, [feature]: false } };
    assert.throws(() => parseFeed({ ...f.feed, communities: [disabled] }, request));
  }
});

test("a video-only page requires one edition and title per scoped backing song", () => {
  assert(video.kind === "video");
  const videoUuid = "550e8400-e29b-41d4-a716-446655440001";
  const second = {
    ...video, videoUuid, postId: videoPostIdOf(communityId, videoUuid),
    videoUrl: `${origin}/#video-${videoUuid}`, mediaUrl: null, deadlineMs: video.deadlineMs - 1_000,
  };
  const read = (change: object) => parseFeed(
    { ...f.feed, items: [video, { ...second, ...change }] }, { ...request, kind: "video" },
  );
  assert.deepEqual(read({}).items, [video, second]);
  assert.throws(() => read({ backingSongRev: "1" }));
  assert.throws(() => read({ backingSongManifestSha256: other }));
  assert.throws(() => read({ backingSongTitle: "Other" }));
  assert.equal(read({
    backingSongPostId: waiting.postId, backingSongRev: waiting.displayedRevision,
    backingSongManifestSha256: waiting.manifestSha256, backingSongTitle: waiting.originalTitle,
  }).items.length, 2);
});

test("Live paths are exact and retention is an independent upper bound", () => {
  const context = { ...request, communityId, postId: live.postId };
  const read = (change: object) => parseLive({ ...f.liveDetail, item: { ...live, ...change } }, context);
  assert.equal(read({}).item.liveUrl, origin + "/posts/night-broadcast/");
  const ended = { state: "ended", endedAtMs: nowMs, replayUntilMs: live.deadlineMs, replayState: "available" };
  assert.equal(read(ended).item.state, "ended");
  for (const bad of [
    { liveUrl: live.liveUrl.slice(0, -1) }, { postPath: "/posts/other/" }, { slug: "../" },
    { ...ended, replayUntilMs: null }, { ...ended, replayLostAtMs: nowMs + 1 },
    { ...ended, replayState: "lost" }, { ...ended, replayState: "expired" },
    { ...ended, endedAtMs: nowMs + 1 }, { liveVersion: "1" }, { mediaUrl: null },
  ]) assert.throws(() => read(bad));
  assert.throws(() => parseLive(f.liveDetail, { ...context, communityId: other }));
  assert.throws(() => parsePost(f.liveDetail, context));
});
