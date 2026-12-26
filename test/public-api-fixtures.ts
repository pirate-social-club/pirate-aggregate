// Synthetic review data only. Keep this module outside production bundles.
import { encodeAbiParameters, keccak256, type Hex } from "viem";
import {
  deploymentId, type Deployments, type Health, type Community, type CommunityDetail,
  type CommunityPage, type Song, type Video, type Live, type Credit, type FeedPage,
  type SongPage, type AuthorPage, type PostDetail, type LiveDetail,
} from "../packages/public-api/contract.ts";

function id(digit: string): Hex {
  return `0x${digit.repeat(64)}`;
}

export function publicApiFixtures(nowMs: number) {
  const scope = { deploymentId, chainId: 6343, isTestnet: true } as const;
  const deployments: Deployments = { deployments: [
    { ...scope, enabled: true, networkLabel: "MegaETH Testnet" },
    { deploymentId: "megaeth-4326-v1", chainId: 4326, isTestnet: false, enabled: false, networkLabel: "MegaETH Mainnet" },
  ] };
  const blockTimestampSec = Math.floor(nowMs / 1000) - 10;
  const snapshot = {
    blockNumber: "39000000", blockHash: id("7"), blockTimestampSec,
    evaluatedAtMs: nowMs, deadlineMs: nowMs + 25_000,
  };
  const health: Health = {
    ...scope, servedBlock: snapshot.blockNumber, servedBlockHash: snapshot.blockHash,
    reconciledBlock: "39000001", scannedBlock: "39000002", blockAgeSeconds: 10, watcherAgeSeconds: 5,
    frozen: false, freezeReason: null, communityCounts: { fresh: 1, stale: 1, bare: 2 },
  };
  const envelope = { ...scope, snapshot };
  const page = {
    ...envelope, snapshotExpiresAtMs: nowMs + 300_000, hasMore: false, nextCursor: null,
  };
  const communityId = id("1");
  const authorId = id("5");
  const origin = "https://signal-coop.example";
  const root = `/v1/${deploymentId}`;
  const picture = (role: "cover" | "avatar", sha256: Hex) => ({
    sha256, url: `${root}/communities/${communityId}/${role}/${sha256}.jpg`,
  });
  const cutoffAtMs = nowMs + 5_000;
  const community: Community = {
    kind: "community", communityId, policyState: "ok", proofs: { web2: true, hns: true },
    httpsVerified: true, discoveryFresh: true, canonicalOrigin: origin, communityUrl: origin + "/#/",
    display: {
      name: "Signal Cooperative", description: "Synthetic community for listening sessions.",
      lang: "en", dir: "ltr", avatar: picture("avatar", id("c")), cover: picture("cover", id("d")),
    },
    features: { study: true, karaoke: true, dance: true, rewards: true, videos: true, live: true },
    openDrawCount: 1, countDeadlineMs: cutoffAtMs, deadlineMs: nowMs + 22_000,
  };
  const bare: Community = {
    kind: "community", communityId: id("2"), policyState: "ok", proofs: { web2: false, hns: true },
    httpsVerified: false, discoveryFresh: false, canonicalOrigin: null, communityUrl: null,
    display: null, features: null, openDrawCount: null, countDeadlineMs: null, deadlineMs: nowMs + 20_000,
  };
  const pending: Community = {
    ...bare, communityId: id("3"), policyState: "pending", proofs: { web2: true, hns: false },
  };
  const stale: Community = {
    ...bare, communityId: id("4"), proofs: { web2: true, hns: false }, httpsVerified: true,
  };
  const communities: CommunityPage = {
    ...page, pageCursor: "synthetic_directory_1", items: [community, bare, pending, stale],
  };
  const communityDetail: CommunityDetail = { ...envelope, item: community };
  const credit: Credit = {
    communityId, authorId, displayName: "Relay Collective",
    authorUrl: `${origin}/#profile-${authorId}`, deadlineMs: nowMs + 12_000,
  };
  const refs = { communities: [community], authors: [credit] };
  const edition = (post: Hex, rev: string, digest: Hex) =>
    `${root}/posts/${communityId}/${post}/r/${rev}/${digest}`;
  const keyFor = (post: Hex) => keccak256(encodeAbiParameters(
    [{ type: "uint256" }, { type: "address" }, { type: "bytes32" }, { type: "bytes32" }],
    [6343n, "0x45dba0800412fb78ea5cedf7147e924f14d3c890", communityId, post],
  ));
  const postId = id("a");
  const songKey = keyFor(postId);
  const karaokeUrl = `${origin}/?sing=${postId}`;
  const song: Song = {
    kind: "song", communityId, authorId, postId, songKey, chainRevision: "3", displayedRevision: "2",
    recoveryState: "recovered", manifestSha256: id("b"), rating: "general",
    originalTitle: "Shortwave", titleOverride: "Shortwave (Night Mix)", artistOverride: null,
    language: "en", catalogState: "published", activities: { study: true, dance: true, karaoke: true },
    mediaUrl: edition(postId, "2", id("b")) + "/media",
    artworkUrl: edition(postId, "2", id("b")) + "/artwork",
    songUrl: `${origin}/#song-${postId}`, karaokeUrl, studyUrl: `${origin}/?study=${postId}`,
    danceUrl: `${origin}/dance/${communityId}/songs/${songKey}`,
    openDraw: {
      postId, songKey, activity: "karaoke", mode: "quicknet-6343", practiceOnly: true,
      opensAtMs: nowMs - 60_000, cutoffAtMs, deadlineMs: cutoffAtMs, rewardPillUrl: karaokeUrl,
    },
    sortTsMs: (blockTimestampSec - 120) * 1000, deadlineMs: nowMs + 20_000,
  };
  const waiting: Song = {
    ...song, postId: id("9"), songKey: keyFor(id("9")), recoveryState: "ok",
    chainRevision: "1", displayedRevision: "1", manifestSha256: id("8"),
    originalTitle: "Low Tide", titleOverride: null, artistOverride: "Relay Collective",
    catalogState: "waiting", activities: { study: false, dance: false, karaoke: false },
    mediaUrl: edition(id("9"), "1", id("8")) + "/media", artworkUrl: null,
    songUrl: `${origin}/#song-${id("9")}`, karaokeUrl: null, studyUrl: null, danceUrl: null,
    openDraw: null, sortTsMs: song.sortTsMs - 60_000,
  };
  const videoUuid = "550e8400-e29b-41d4-a716-446655440000";
  const videoId = "0x2824ade8cbafc2e2e724d9b707c75867bad891855c2d7a6c282ff37310cfd31b";
  const video: Video = {
    kind: "video", communityId, authorId, postId: videoId, chainRevision: "1", displayedRevision: "1",
    recoveryState: "ok", manifestSha256: id("f"), backingSongPostId: postId,
    backingSongRev: song.displayedRevision, backingSongManifestSha256: song.manifestSha256,
    backingSongTitle: song.titleOverride ?? song.originalTitle, videoUuid,
    mediaUrl: edition(videoId, "1", id("f")) + "/media", videoUrl: `${origin}/#video-${videoUuid}`,
    sortTsMs: (blockTimestampSec - 60) * 1000, deadlineMs: nowMs + 18_000,
  };
  const live: Live = {
    kind: "live", communityId, authorId, postId: id("6"), liveVersion: id("e"),
    title: "Night Broadcast", slug: "night-broadcast", postPath: "/posts/night-broadcast/",
    liveUrl: origin + "/posts/night-broadcast/", state: "live", interrupted: false,
    startedAtMs: nowMs - 8_000, endedAtMs: null, replayState: null,
    replayUntilMs: null, replayLostAtMs: null, sortTsMs: nowMs - 8_000, deadlineMs: nowMs + 15_000,
  };

  const songs: SongPage = { ...page, ...refs, pageCursor: "synthetic_catalog_1", items: [song, waiting] };
  const feed: FeedPage = {
    ...page, ...refs, pageCursor: "synthetic_stream_1", items: [live, video, song],
    hasMore: true, nextCursor: "synthetic_stream_2",
  };
  const refreshed: FeedPage = {
    ...feed, items: [live, song],
    snapshot: {
      ...snapshot, evaluatedAtMs: nowMs + 1_000, blockNumber: "39000001", blockHash: id("8"),
      blockTimestampSec: blockTimestampSec + 1,
    },
  };
  const empty: FeedPage = {
    ...page, snapshot: refreshed.snapshot, items: [], communities: [], authors: [], pageCursor: "synthetic_stream_2",
    hasMore: true, nextCursor: "synthetic_stream_3",
  };
  const last: FeedPage = { ...page, snapshot: refreshed.snapshot, ...refs, items: [waiting], pageCursor: "synthetic_stream_3" };
  const songDetail: PostDetail = { ...envelope, ...refs, item: { ...song, lyrics: "Static & light\n<echo>" } };
  const videoDetail: PostDetail = { ...envelope, ...refs, item: video };
  const liveDetail: LiveDetail = { ...envelope, ...refs, item: live };
  const author: AuthorPage = {
    ...page, pageCursor: "synthetic_profile_1", community, author: { ...credit, bio: "A radio arts collective." },
    items: [live, video, song, waiting],
  };
  return {
    deployments, health, communities, communityDetail, songs, feed, refreshed, empty, last,
    songDetail, videoDetail, liveDetail, author,
  };
}
