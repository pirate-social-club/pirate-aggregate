// Public v1 JSON values. Keep the readers usable in the anonymous browser client.
import { encodeAbiParameters, keccak256, sha256, stringToHex, type Hex } from "viem";

export const deploymentId = "megaeth-6343-v1";
const postsAddress = "0x45dba0800412fb78ea5cedf7147e924f14d3c890";
const base = `/v1/${deploymentId}`;
const lifetimeMs = 300_000;

type Reader<T> = (value: unknown) => T;

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid public response");
}

// Rebuild from an exact allowlist. Never spread untrusted input into returned values.
type Fields = Record<string, Reader<unknown>>;
type Parsed<S extends Fields> = { [K in keyof S]: ReturnType<S[K]> };

function object<S extends Fields>(fields: S) {
  const keys = Object.keys(fields);
  return (value: unknown): Parsed<S> => {
    check(typeof value === "object" && value !== null && !Array.isArray(value));
    check(Object.keys(value).length === keys.length);
    const result: Record<string, unknown> = {};
    for (const key of keys) {
      check(Object.hasOwn(value, key));
      result[key] = fields[key]((value as Record<string, unknown>)[key]);
    }
    return result as Parsed<S>;
  };
}

function list<T>(read: Reader<T>, max: number): Reader<T[]> {
  return value => {
    check(Array.isArray(value) && value.length <= max);
    return Array.from(value, read);
  };
}

function nullable<T>(read: Reader<T>): Reader<T | null> {
  return value => value === null ? null : read(value);
}

function oneOf<const T extends string | boolean | number>(...choices: T[]): Reader<T> {
  return value => {
    check(choices.some(choice => choice === value));
    return value as T;
  };
}

const bool = oneOf(true, false);
function integer(min: number, max = Number.MAX_SAFE_INTEGER): Reader<number> {
  return value => {
    check(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max);
    return value;
  };
}

function text(max: number, allowEmpty = false): Reader<string> {
  return value => {
    check(typeof value === "string" && value.length <= max && (allowEmpty || value.trim()));
    check(!/[\0\uD800-\uDFFF]/u.test(value));
    return value;
  };
}

function token(max: number, pattern: RegExp): Reader<string> {
  return value => {
    const s = text(max)(value);
    check(pattern.test(s));
    return s;
  };
}

const time = integer(1);
const count = integer(0, 2_147_483_647);
const url = text(512);
const cursor = token(256, /^[A-Za-z0-9_-]{16,256}$/);
const hash: Reader<Hex> = value => token(66, /^0x[0-9a-f]{64}$/)(value) as Hex;
const digest: Reader<Hex> = value => {
  const h = hash(value);
  check(!/^0x0+$/.test(h));
  return h;
};
const uint64: Reader<string> = value => {
  const s = token(20, /^(0|[1-9][0-9]*)$/)(value);
  check(BigInt(s) <= 18446744073709551615n);
  return s;
};
const revision: Reader<string> = value => {
  const s = uint64(value);
  check(s !== "0");
  return s;
};

const scope = {
  deploymentId: oneOf(deploymentId), chainId: oneOf(6343), isTestnet: oneOf(true),
};
const active = object({ ...scope, enabled: oneOf(true), networkLabel: oneOf("MegaETH Testnet") });
const reserved = object({
  deploymentId: oneOf("megaeth-4326-v1"), chainId: oneOf(4326), isTestnet: oneOf(false),
  enabled: oneOf(false), networkLabel: oneOf("MegaETH Mainnet"),
});

export function parseDeployments(value: unknown) {
  const { deployments } = object({ deployments: list(v => v, 2) })(value);
  check(deployments.length === 2);
  return { deployments: [active(deployments[0]), reserved(deployments[1])] as const };
}
export type Deployments = ReturnType<typeof parseDeployments>;

const health = object({
  ...scope,
  servedBlock: nullable(uint64), servedBlockHash: nullable(digest),
  reconciledBlock: nullable(uint64), scannedBlock: nullable(uint64),
  blockAgeSeconds: nullable(count), watcherAgeSeconds: nullable(count),
  frozen: bool,
  freezeReason: nullable(oneOf("pins", "history", "reconciliation", "freshness", "other")),
  communityCounts: object({ fresh: count, stale: count, bare: count }),
});
export type Health = ReturnType<typeof health>;
export type FreezeReason = NonNullable<Health["freezeReason"]>;

export function parseHealth(value: unknown, expectedDeploymentId: string): Health {
  const h = health(value);
  check(h.deploymentId === expectedDeploymentId && h.frozen === (h.freezeReason !== null));
  check((h.servedBlock === null) === (h.servedBlockHash === null));
  check((h.servedBlock === null) === (h.blockAgeSeconds === null));
  if (h.servedBlock !== null) {
    check(h.reconciledBlock !== null && BigInt(h.servedBlock) <= BigInt(h.reconciledBlock));
  }
  if (h.reconciledBlock !== null) {
    check(h.scannedBlock !== null && BigInt(h.reconciledBlock) <= BigInt(h.scannedBlock));
  }
  if (h.frozen) check(Object.values(h.communityCounts).every(n => n === 0));
  else check(h.blockAgeSeconds !== null && h.blockAgeSeconds < 600 &&
    h.watcherAgeSeconds !== null && h.watcherAgeSeconds < 30);
  return h;
}

const snapshot = object({
  blockNumber: uint64, blockHash: digest, blockTimestampSec: integer(1, 9_007_199_254_740),
  evaluatedAtMs: time, deadlineMs: time,
});
export type Snapshot = ReturnType<typeof snapshot>;
const envelope = { ...scope, snapshot };
const page = {
  ...envelope, pageCursor: cursor, snapshotExpiresAtMs: time,
  nextCursor: nullable(cursor), hasMore: bool,
};

export interface ReadContext {
  deploymentId: string;
  nowMs: number;
  minEvaluatedAtMs?: number;
}
export interface PageContext extends ReadContext {
  cursor?: string;
  snapshotExpiresAtMs?: number;
  limit?: number;
}
export interface PostContext extends ReadContext {
  communityId: string;
  postId: string;
}

function checkSnapshot(s: Snapshot, request: ReadContext) {
  check(request.deploymentId === deploymentId);
  const now = time(request.nowMs);
  const blockMs = s.blockTimestampSec * 1000;
  check(blockMs <= s.evaluatedAtMs && s.evaluatedAtMs <= now && now < s.deadlineMs);
  check(s.deadlineMs <= Math.min(s.evaluatedAtMs + 30_000, blockMs + 600_000));
  if (request.minEvaluatedAtMs !== undefined) check(s.evaluatedAtMs >= time(request.minEvaluatedAtMs));
}

function checkPage(p: Parsed<typeof page> & { items: unknown[] },
  request: PageContext, directory = false) {
  checkSnapshot(p.snapshot, request);
  const limit = integer(1, directory ? 100 : 50)(request.limit === undefined ? (directory ? 50 : 30) : request.limit);
  check(p.items.length <= limit && p.hasMore === (p.nextCursor !== null) && p.pageCursor !== p.nextCursor);
  if (request.cursor !== undefined) check(request.cursor === p.pageCursor);
  if (request.snapshotExpiresAtMs !== undefined) check(request.snapshotExpiresAtMs === p.snapshotExpiresAtMs);
  check(request.nowMs < p.snapshotExpiresAtMs && p.snapshotExpiresAtMs <= p.snapshot.evaluatedAtMs + lifetimeMs);
}

function deadline(end: number, parent: number, request: ReadContext) {
  check(request.nowMs < end && end <= parent);
}

const features = object({
  study: bool, karaoke: bool, dance: bool, rewards: bool, live: bool, videos: bool,
});
const picture = object({ sha256: digest, url });
const display = object({
  name: text(120), description: text(500, true),
  lang: token(64, /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/), dir: oneOf("ltr", "rtl"),
  avatar: nullable(picture), cover: nullable(picture),
});
const community = object({
  kind: oneOf("community"), communityId: hash, policyState: oneOf("ok", "pending"),
  proofs: object({ web2: bool, hns: bool }), httpsVerified: bool, discoveryFresh: bool,
  canonicalOrigin: nullable(url), communityUrl: nullable(url),
  display: nullable(display), features: nullable(features),
  openDrawCount: nullable(integer(0, 200)), countDeadlineMs: nullable(time), deadlineMs: time,
});
export type Community = ReturnType<typeof community>;
type FreshCommunity = Community & {
  canonicalOrigin: string;
  features: ReturnType<typeof features>;
};

function checkCommunity(c: Community, s: Snapshot, request: ReadContext) {
  deadline(c.deadlineMs, s.deadlineMs, request);
  check(c.proofs.hns || c.proofs.web2);
  check(c.httpsVerified === (c.proofs.web2 && c.policyState === "ok"));
  if (!c.discoveryFresh) {
    check(c.canonicalOrigin === null && c.communityUrl === null && c.display === null &&
      c.features === null && c.openDrawCount === null && c.countDeadlineMs === null);
    return;
  }
  check(c.httpsVerified && c.canonicalOrigin !== null && c.features && c.display);
  const origin = c.canonicalOrigin;
  check(origin.length <= 256 && /^https:\/\/[a-z0-9.-]+$/.test(origin));
  const host = new URL(origin).hostname;
  const labels = host.split(".");
  check(origin === `https://${host}` && labels.length >= 2 && /^[a-z]/.test(labels.at(-1)!));
  check(labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)));
  check(c.communityUrl === `${origin}/#/`);
  for (const role of ["avatar", "cover"] as const) {
    const image = c.display[role];
    if (image) check(image.url === `${base}/communities/${c.communityId}/${role}/${image.sha256}.jpg`);
  }
  check(c.openDrawCount !== null && c.countDeadlineMs !== null);
  deadline(c.countDeadlineMs, c.deadlineMs, request);
  if (c.openDrawCount > 0) check(c.features.rewards && c.features.karaoke);
}

export function parseCommunities(value: unknown, request: PageContext) {
  const p = object({ ...page, items: list(community, 100) })(value);
  checkPage(p, request, true);
  let previous = "";
  for (const c of p.items) {
    check(c.communityId > previous);
    checkCommunity(c, p.snapshot, request);
    previous = c.communityId;
  }
  return p;
}

export function parseCommunity(value: unknown, request: ReadContext & { communityId: string }) {
  const detail = object({ ...envelope, item: community })(value);
  checkSnapshot(detail.snapshot, request);
  check(detail.item.communityId === request.communityId);
  checkCommunity(detail.item, detail.snapshot, request);
  return detail;
}

function profileText(max: number): Reader<string> {
  return value => {
    const s = text(max * 2)(value);
    check([...s].length <= max && s.trim() === s && !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(s));
    return s;
  };
}

const creditFields = {
  communityId: hash, authorId: hash, displayName: nullable(profileText(80)),
  authorUrl: url, deadlineMs: time,
};
const credit = object(creditFields);
export type Credit = ReturnType<typeof credit>;

const common = {
  communityId: hash, postId: hash, authorId: nullable(hash), sortTsMs: time, deadlineMs: time,
};
const chain = {
  ...common, chainRevision: revision, displayedRevision: revision,
  recoveryState: oneOf("ok", "recovered"), manifestSha256: digest, mediaUrl: nullable(url),
};
const draw = object({
  postId: hash, songKey: hash, activity: oneOf("karaoke"), mode: oneOf("quicknet-6343"),
  practiceOnly: oneOf(true), opensAtMs: time, cutoffAtMs: time, deadlineMs: time, rewardPillUrl: url,
});
const songFields = {
  ...chain, kind: oneOf("song"), songKey: hash, rating: oneOf("general"),
  originalTitle: text(200), titleOverride: nullable(text(200)), artistOverride: nullable(text(200)),
  language: token(35, /^(und|[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)$/),
  catalogState: oneOf("published", "waiting"),
  activities: object({ karaoke: bool, study: bool, dance: bool }),
  artworkUrl: nullable(url), openDraw: nullable(draw),
  songUrl: url, karaokeUrl: nullable(url), studyUrl: nullable(url), danceUrl: nullable(url),
};
const song = object(songFields);
const songDetail = object({ ...songFields, lyrics: nullable(text(32_768, true)) });
const video = object({
  ...chain, kind: oneOf("video"), backingSongPostId: hash, backingSongRev: revision,
  backingSongManifestSha256: digest, backingSongTitle: text(200),
  videoUuid: token(36, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  videoUrl: url,
});
const live = object({
  ...common, kind: oneOf("live"), slug: token(81, /^[a-z0-9][a-z0-9-]{1,80}$/), title: text(200),
  state: oneOf("live", "ended"), postPath: text(89), interrupted: bool, startedAtMs: time,
  endedAtMs: nullable(time), replayUntilMs: nullable(time), replayLostAtMs: nullable(time),
  replayState: nullable(oneOf("preparing", "available")), liveVersion: digest, liveUrl: url,
});
export type Song = ReturnType<typeof song>;
export type Video = ReturnType<typeof video>;
export type Live = ReturnType<typeof live>;
export type FeedItem = Song | Video | Live;

function kindOf(value: unknown) {
  check(value !== null && typeof value === "object" && "kind" in value);
  return value.kind;
}

function feedItem(value: unknown): FeedItem {
  switch (kindOf(value)) {
    case "song": return song(value);
    case "video": return video(value);
    default: return live(value);
  }
}

function checkSong(item: Song, c: FreshCommunity, s: Snapshot, request: ReadContext) {
  const { communityId, postId, songKey, openDraw, activities } = item;
  const { features: f, canonicalOrigin: origin } = c;
  check(songKey === keccak256(encodeAbiParameters(
    [{ type: "uint256" }, { type: "address" }, { type: "bytes32" }, { type: "bytes32" }],
    [6343n, postsAddress, communityId, postId],
  )));
  const displayed = BigInt(item.displayedRevision);
  const latest = BigInt(item.chainRevision);
  check(item.recoveryState === "ok" ? displayed === latest : displayed < latest);
  check(item.songUrl === `${origin}/#song-${postId}`);
  if (item.catalogState === "waiting") check(!activities.karaoke && !activities.study && !activities.dance);
  check(item.karaokeUrl === (f.karaoke && activities.karaoke ? `${origin}/?sing=${postId}` : null));
  check(item.studyUrl === (f.study && activities.study ? `${origin}/?study=${postId}` : null));
  check(item.danceUrl === (f.dance && activities.dance ? `${origin}/dance/${communityId}/songs/${songKey}` : null));
  if (openDraw) {
    check(f.rewards && openDraw.rewardPillUrl === item.karaokeUrl);
    check(openDraw.postId === postId && openDraw.songKey === songKey);
    check(openDraw.opensAtMs <= s.evaluatedAtMs && openDraw.deadlineMs <= openDraw.cutoffAtMs);
    deadline(openDraw.deadlineMs, item.deadlineMs, request);
    check(c.countDeadlineMs !== null && c.countDeadlineMs <= openDraw.deadlineMs);
  }
}

function checkItem(item: FeedItem, c: FreshCommunity, s: Snapshot, request: ReadContext) {
  deadline(item.deadlineMs, c.deadlineMs, request);
  check(item.communityId === c.communityId && item.sortTsMs <= s.evaluatedAtMs);
  if (item.kind === "live") {
    check(c.features.live && item.sortTsMs === item.startedAtMs);
    check(item.postPath === `/posts/${item.slug}/` && item.liveUrl === c.canonicalOrigin + item.postPath);
    if (item.state === "ended") {
      check(item.endedAtMs !== null && item.startedAtMs <= item.endedAtMs && item.endedAtMs <= s.evaluatedAtMs);
      check(item.replayUntilMs !== null || item.replayLostAtMs !== null);
    } else check(item.endedAtMs === null);
    if (item.replayUntilMs !== null) check(item.deadlineMs <= item.replayUntilMs);
    if (item.replayLostAtMs !== null) check(item.deadlineMs <= item.replayLostAtMs);
    return;
  }
  check(item.sortTsMs % 1000 === 0 && item.sortTsMs <= s.blockTimestampSec * 1000);
  const path = `${base}/posts/${item.communityId}/${item.postId}/r/${item.displayedRevision}/${item.manifestSha256}`;
  if (item.mediaUrl !== null) check(item.mediaUrl === path + "/media");
  if (item.kind === "song") {
    if (item.artworkUrl !== null) check(item.mediaUrl !== null && item.artworkUrl === path + "/artwork");
    checkSong(item, c, s, request);
    return;
  }
  check(c.features.videos && item.chainRevision === "1" && item.displayedRevision === "1" && item.recoveryState === "ok");
  check(item.postId !== item.backingSongPostId);
  const canonical = JSON.stringify({ communityId: c.communityId, mediaId: item.videoUuid, schema: "pirate.video-id/1" });
  check(item.postId === sha256(stringToHex(canonical)));
  check(item.videoUrl === `${c.canonicalOrigin}/#video-${item.videoUuid}`);
}

const references = { communities: list(community, 50), authors: list(credit, 50) };
type References = { communities: Community[]; authors: Credit[] };
type Filters = { communityId?: string; kind?: FeedItem["kind"] | "all" };

function scoped(communityId: string, id: string) {
  return `${communityId}/${id}`;
}

// Also check empty author pages, where no item can carry the profile's scope.
function checkItems(items: FeedItem[], refs: References, s: Snapshot, request: ReadContext,
  filters: Filters, profile?: Credit) {
  if (filters.communityId !== undefined) hash(filters.communityId);
  if (filters.kind !== undefined) oneOf("song", "video", "live", "all")(filters.kind);
  const communities = new Map<string, FreshCommunity>();
  const authors = new Set<string>();
  for (const c of refs.communities) {
    checkCommunity(c, s, request);
    check(c.discoveryFresh && c.canonicalOrigin && c.features && !communities.has(c.communityId));
    if (filters.communityId !== undefined) check(c.communityId === filters.communityId);
    communities.set(c.communityId, { ...c, canonicalOrigin: c.canonicalOrigin, features: c.features });
  }
  for (const a of refs.authors) {
    const c = communities.get(a.communityId);
    const key = scoped(a.communityId, a.authorId);
    check(c && !authors.has(key) && a.authorUrl === `${c.canonicalOrigin}/#profile-${a.authorId}`);
    deadline(a.deadlineMs, c.deadlineMs, request);
    authors.add(key);
  }

  const usedCommunities = new Set<string>();
  const usedAuthors = new Set<string>();
  if (profile) {
    usedCommunities.add(profile.communityId);
    usedAuthors.add(scoped(profile.communityId, profile.authorId));
  }
  const seen = new Set<string>();
  const slugs = new Set<string>();
  const draws = new Map<string, number>();
  const songs = new Map<string, Song>();
  let previous: FeedItem | undefined;
  for (const item of items) {
    const c = communities.get(item.communityId);
    check(c && (!profile || (profile.communityId === item.communityId && profile.authorId === item.authorId)));
    check(filters.kind === undefined || filters.kind === "all" || filters.kind === item.kind);
    checkItem(item, c, s, request);
    usedCommunities.add(item.communityId);
    if (item.authorId !== null) {
      const key = scoped(item.communityId, item.authorId);
      check(authors.has(key));
      usedAuthors.add(key);
    }
    const key = scoped(item.communityId, item.postId);
    const identity = item.kind === "live" ? "live/" + key : key;
    check(!seen.has(identity));
    seen.add(identity);
    if (previous) {
      check(previous.sortTsMs >= item.sortTsMs);
      if (previous.sortTsMs === item.sortTsMs && previous.kind === "live") {
        check(item.kind === "live" && scoped(previous.communityId, previous.postId) < key);
      }
    }
    previous = item;
    if (item.kind === "live") {
      const slug = scoped(item.communityId, item.slug);
      check(!slugs.has(slug));
      slugs.add(slug);
    } else if (item.kind === "song") {
      songs.set(key, item);
      if (item.openDraw) {
        const n = (draws.get(item.communityId) ?? 0) + 1;
        check(c.openDrawCount !== null && n <= c.openDrawCount);
        draws.set(item.communityId, n);
      }
    }
  }
  check(usedCommunities.size === communities.size && usedAuthors.size === authors.size);
  const offPage = new Map<string, Video>();
  for (const item of items) {
    if (item.kind !== "video") continue;
    const key = scoped(item.communityId, item.backingSongPostId);
    if (!seen.has(key)) {
      const first = offPage.get(key);
      if (first) {
        check(first.backingSongRev === item.backingSongRev &&
          first.backingSongManifestSha256 === item.backingSongManifestSha256 &&
          first.backingSongTitle === item.backingSongTitle);
      } else offPage.set(key, item);
      continue;
    }
    const backing = songs.get(key);
    check(backing && backing.displayedRevision === item.backingSongRev &&
      backing.manifestSha256 === item.backingSongManifestSha256 &&
      (backing.titleOverride ?? backing.originalTitle) === item.backingSongTitle &&
      item.deadlineMs <= backing.deadlineMs);
  }
}

export function parseFeed(value: unknown, request: PageContext & Filters) {
  const p = object({ ...page, ...references, items: list(feedItem, 50) })(value);
  checkPage(p, request);
  checkItems(p.items, p, p.snapshot, request, request);
  return p;
}

export function parseSongs(value: unknown, request: PageContext & { communityId?: string }) {
  const p = object({ ...page, ...references, items: list(song, 50) })(value);
  checkPage(p, request);
  checkItems(p.items, p, p.snapshot, request, { communityId: request.communityId });
  return p;
}

export function parseAuthor(value: unknown, request: PageContext & { communityId: string; authorId: string }) {
  const p = object({
    ...page, community, author: object({ ...creditFields, bio: nullable(profileText(2000)) }),
    items: list(feedItem, 50),
  })(value);
  checkPage(p, request);
  check(p.author.communityId === request.communityId && p.author.authorId === request.authorId);
  checkItems(p.items, { communities: [p.community], authors: [p.author] }, p.snapshot, request,
    { communityId: request.communityId }, p.author);
  return p;
}

function detail<T extends FeedItem>(value: unknown, request: PostContext, read: Reader<T>) {
  const d = object({ ...envelope, ...references, item: read })(value);
  checkSnapshot(d.snapshot, request);
  check(d.item.postId === request.postId && d.item.communityId === request.communityId);
  checkItems([d.item], d, d.snapshot, request, { communityId: request.communityId });
  return d;
}

export function parsePost(value: unknown, request: PostContext) {
  return detail(value, request, v => kindOf(v) === "song" ? songDetail(v) : video(v));
}

export function parseLive(value: unknown, request: PostContext) {
  return detail(value, request, live);
}

export type CommunityPage = ReturnType<typeof parseCommunities>;
export type CommunityDetail = ReturnType<typeof parseCommunity>;
export type FeedPage = ReturnType<typeof parseFeed>;
export type SongPage = ReturnType<typeof parseSongs>;
export type AuthorPage = ReturnType<typeof parseAuthor>;
export type PostDetail = ReturnType<typeof parsePost>;
export type LiveDetail = ReturnType<typeof parseLive>;
