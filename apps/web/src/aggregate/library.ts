import {
  deploymentId, type Song, type Video, type Live, type FeedItem, type FeedPage, type AuthorPage,
  type Community, type Credit, type CommunityPage, type CommunityDetail, type PostDetail, type LiveDetail,
} from "../../../../packages/public-api/contract.ts";
import { author, communities, community, feed, live, post, songs, type Options } from "./transport.ts";

export type { Community, Credit, FeedItem, Live, Song, Video };
export type Kind = "all" | FeedItem["kind"];
export type LibraryList = FeedPage & {
  feed?: { kind: Kind; communityId?: string };
  profile?: AuthorPage["author"];
};
export type Page = LibraryList | CommunityPage | CommunityDetail | PostDetail | LiveDetail;
export type Track = { song: Song; credit?: Credit; countDeadlineMs?: number | null; evaluated: number };
export type Action = "community" | "author" | "video" | "live" | "song" | "karaoke" | "study" | "dance" | "lottery";

const prefix = "#/d/" + deploymentId + "/c/";
const id = /^0x[0-9a-f]{64}$/;
const digest = (value: string) => id.test(value) && !/^0x0+$/.test(value);
export const communityPath = (c: { communityId: string }) => prefix + c.communityId;
export const songPath = (s: { communityId: string; postId: string }) => communityPath(s) + "/p/" + s.postId;
export const edition = (s: Song | Video) => songPath(s) + "/r/" + s.displayedRevision + "/" + s.manifestSha256;
export const authorPath = (a: Credit) => communityPath(a) + "/a/" + a.authorId;
export const livePath = (item: Live) => communityPath(item) + "/live/" + item.postId + "/" + item.liveVersion;
export const itemPath = (item: FeedItem) => item.kind === "live" ? livePath(item) : edition(item);

export function feedPath(kind: Kind = "all", communityId?: string) {
  const root = communityId === undefined ? "#" : communityPath({ communityId });
  return root + "/feed" + (kind === "all" ? "" : "/" + kind);
}

type Read = (options: Options) => Promise<Page>;
type Match = { read: Read; scope?: string; list?: Kind | "communities"; postId?: string };

function match(hash: string): Match | null {
  if (hash === "") hash = feedPath();
  if (hash === "#/communities") return { read: communities, list: "communities" };
  if (!hash.startsWith("#/")) return null;
  const scoped = hash.startsWith(prefix);
  const parts = hash.slice(scoped ? prefix.length : 2).split("/");
  const scope = scoped ? parts.shift() : undefined;
  if (scoped && (!scope || !id.test(scope))) return null;
  const [kind, item, tag, revision, manifest] = parts;
  if (kind === "songs" && parts.length === 1) {
    return { scope, list: "song", read: options => songs(scope, options) };
  }
  if (kind === "feed") {
    let filter: Kind = "all";
    if (parts.length !== 1) {
      if (parts.length !== 2 || (item !== "song" && item !== "video" && item !== "live")) return null;
      filter = item;
    }
    return { scope, list: filter, read: options => feed(filter, scope, options) };
  }
  if (!scope) return null;
  if (parts.length === 0) return { read: options => community(scope, options) };
  if (!id.test(item)) return null;
  if (kind === "a" && parts.length === 2) {
    return { scope, list: "all", read: options => author(scope, item, options) };
  }
  if (kind === "live" && (parts.length === 2 || (parts.length === 3 && digest(tag)))) {
    return { read: options => live(scope, item, options) };
  }
  if (kind === "p" && (parts.length === 2 || (parts.length === 5 && tag === "r" &&
      /^[1-9][0-9]{0,19}$/.test(revision) && BigInt(revision) <= 18446744073709551615n && digest(manifest)))) {
    return { scope, postId: item, read: options => post(scope, item, options) };
  }
  return null;
}

export function route(hash: string): Read | null {
  return match(hash)?.read ?? null;
}

export function isList(hash: string): boolean {
  return match(hash)?.list !== undefined;
}

// Match a withdrawal even when the route pins a different edition of this post.
export function samePost(hash: string, song: Song) {
  const result = match(hash);
  return !!result && result.scope === song.communityId && result.postId === song.postId;
}

// Any author in this community may have posted a video backed by the song.
export function listsSong(hash: string, song: Song) {
  const result = match(hash);
  return !!result && (!result.scope || result.scope === song.communityId) &&
    (result.list === "song" || result.list === "video" || result.list === "all");
}

export function track(page: LibraryList | PostDetail | LiveDetail, song: Song): Track {
  const credit = page.authors.find(a => a.communityId === song.communityId && a.authorId === song.authorId);
  const countDeadlineMs = page.communities.find(c => c.communityId === song.communityId)?.countDeadlineMs;
  return { song, credit, countDeadlineMs, evaluated: page.snapshot.evaluatedAtMs };
}

export const title = (s: Song) => s.titleOverride ?? s.originalTitle;
export function artist({ song, credit }: Track, time: number) {
  return song.artistOverride ?? (credit && time < credit.deadlineMs ? credit.displayName : null) ?? "Unknown artist";
}

export function draw(song: Song, time: number) {
  const d = song.openDraw;
  return d && time < d.deadlineMs && time < d.cutoffAtMs ? d : null;
}

// Readers checked the URLs. Compare the visible identity and destination
// across click-time reads without binding the action to a renewable deadline.
export function target(page: Page, action: Action, time: number, pin?: string) {
  if (time >= pageDeadline(page)) return null;
  function destination(c: Community, url: string | null, ...identity: unknown[]) {
    if (!url || time >= c.deadlineMs || !c.httpsVerified || !c.discoveryFresh || !c.canonicalOrigin) return null;
    return { url, key: JSON.stringify([action, communityPath(c), c.canonicalOrigin, c.display?.name, url, ...identity]) };
  }
  if (!("authors" in page)) {
    if ("items" in page || action !== "community") return null;
    return destination(page.item, page.item.communityUrl);
  }
  if ("items" in page && !pin) {
    const a = page.profile;
    if (action !== "author" || !a) return null;
    const c = page.communities.find(c => c.communityId === a.communityId);
    return c ? destination(c, a.authorUrl, authorPath(a), a.displayName, a.bio) : null;
  }
  const item = "items" in page ? page.items.find(row =>
    action === "lottery" && row.kind === "song" && edition(row) === pin) : page.item;
  if (!item || time >= item.deadlineMs) return null;
  const c = page.communities.find(c => c.communityId === item.communityId);
  if (!c) return null;
  const credit = page.authors.find(a => a.communityId === item.communityId && a.authorId === item.authorId &&
    time < a.deadlineMs);
  // A card can outlive its credit. Capture only the identity still visible
  // when clicked. Its stored key still detects a loss during the check.
  const authorId = "items" in page ? credit?.authorId ?? null : item.authorId;
  const key = [itemPath(item), authorId, credit && [authorPath(credit), credit.displayName]];
  if (item.kind === "live") {
    if (action !== "live" || !c.features?.live) return null;
    return destination(c, item.liveUrl, key, item.title, item.state, item.replayState);
  }
  if (item.kind === "video") {
    if (action !== "video" || !c.features?.videos) return null;
    return destination(c, item.videoUrl, key, item.videoUuid, item.backingSongPostId,
      item.backingSongRev, item.backingSongManifestSha256, item.backingSongTitle);
  }
  const song = [key, title(item), item.artistOverride];
  if (action === "song") return destination(c, item.songUrl, song);
  if (item.catalogState !== "published") return null;
  if (action === "lottery") {
    const offer = draw(item, time);
    return offer ? destination(c, offer.rewardPillUrl, song, offer.opensAtMs, offer.cutoffAtMs) : null;
  }
  if (action !== "karaoke" && action !== "study" && action !== "dance") return null;
  const url = item[({ karaoke: "karaokeUrl", study: "studyUrl", dance: "danceUrl" } as const)[action]];
  return destination(c, url, song);
}

// These deadlines end the entire view. Keep them even when a redraw
// starts at the instant the view expires.
export function pageDeadline(page: Page) {
  const end = Math.min(page.snapshot.deadlineMs, "items" in page ? page.snapshotExpiresAtMs : page.item.deadlineMs);
  if ("authors" in page && "items" in page && page.profile) {
    if (page.authors[0] !== page.profile || page.communities[0]?.communityId !== page.profile.communityId) return 0;
    return Math.min(end, page.profile.deadlineMs, page.communities[0].deadlineMs);
  }
  return end;
}

// Repaint at each independent expiry, including while a renewal is in flight.
export function nextDeadline(page: Page, time: number) {
  let end = pageDeadline(page);
  function include(ms?: number | null) {
    if (ms && ms > time) end = Math.min(end, ms);
  }
  function itemDeadline(item: Community | FeedItem) {
    include(item.deadlineMs);
    if (item.kind === "community") include(item.countDeadlineMs);
    if (item.kind === "song") include(item.openDraw?.deadlineMs);
  }
  if ("items" in page) {
    for (const item of page.items) itemDeadline(item);
  } else {
    itemDeadline(page.item);
  }
  if ("authors" in page) {
    for (const author of page.authors) include(author.deadlineMs);
    for (const community of page.communities) itemDeadline(community);
  }
  return end;
}

export function trackDeadline(item: Track, time: number) {
  let end = item.song.deadlineMs;
  for (const expiry of [item.credit?.deadlineMs, item.song.openDraw?.deadlineMs, item.countDeadlineMs]) {
    if (expiry && expiry > time) end = Math.min(end, expiry);
  }
  return end;
}

export { Renewal } from "./renewal.ts";
