import {
  deploymentId, type Song, type Community, type Credit, type SongPage, type CommunityPage,
  type CommunityDetail, type PostDetail,
} from "../../../../packages/public-api/contract.ts";
import { communities, community, post, songs, type Options } from "./transport.ts";

export type { Community, Song };
export type Page = SongPage | CommunityPage | CommunityDetail | PostDetail;
export type Track = { song: Song; credit?: Credit; countDeadlineMs?: number | null; evaluated: number };
export type Action = "community" | "song" | "karaoke" | "study" | "dance" | "lottery";

const prefix = "#/d/" + deploymentId + "/c/";
const id = /^0x[0-9a-f]{64}$/;
export const communityPath = (c: Community | Song) => prefix + c.communityId;
export const songPath = (s: Song) => prefix + s.communityId + "/p/" + s.postId;
export const edition = (s: Song) => songPath(s) + "/r/" + s.displayedRevision + "/" + s.manifestSha256;

// Match withdrawals by post even when the route pins a different edition.
export function samePost(hash: string, song: Song) {
  const path = songPath(song);
  return hash === path || hash.startsWith(path + "/r/");
}

export function listsSong(hash: string, song: Song) {
  return hash === "#/songs" || hash === communityPath(song) + "/songs";
}

export function route(hash: string): ((options: Options) => Promise<Page>) | null {
  if (!hash || hash === "#/songs") return options => songs(undefined, options);
  if (hash === "#/communities") return communities;
  if (!hash.startsWith(prefix)) return null;
  const parts = hash.slice(prefix.length).split("/");
  const [scope, kind, item] = parts;
  if (!id.test(scope)) return null;
  if (parts.length === 1) return options => community(scope, options);
  if (parts.length === 2 && kind === "songs") return options => songs(scope, options);
  if (kind !== "p" || !id.test(item)) return null;
  if (parts.length === 3) return options => post(scope, item, options);
  const [, , , tag, revision, digest] = parts;
  if (parts.length === 6 && tag === "r" && /^[1-9][0-9]{0,19}$/.test(revision) &&
      BigInt(revision) <= 18446744073709551615n && id.test(digest) && !/^0x0+$/.test(digest)) {
    return options => post(scope, item, options);
  }
  return null;
}

export function track(page: SongPage | PostDetail, song: Song): Track {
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

// Readers have already checked each URL against the scoped community, features and activities.
// Bind intent to the exact displayed edition and, for practice, the same draw interval.
export function target(page: Page, action: Action, time: number) {
  if (!("item" in page) || time >= page.snapshot.deadlineMs || time >= page.item.deadlineMs) return null;
  const item = page.item;
  if (item.kind === "community") {
    if (action !== "community" || !item.communityUrl) return null;
    return { url: item.communityUrl, key: communityPath(item) };
  }
  if (item.kind !== "song") return null;
  const key = edition(item);
  if (action === "song") return { url: item.songUrl, key };
  if (action === "community" || item.catalogState !== "published") return null;
  if (action === "lottery") {
    const offer = draw(item, time);
    if (!offer) return null;
    return { url: offer.rewardPillUrl, key: [key, offer.opensAtMs, offer.cutoffAtMs].join("/") };
  }
  const url = item[({ karaoke: "karaokeUrl", study: "studyUrl", dance: "danceUrl" } as const)[action]];
  return url ? { url, key } : null;
}

// Repaint at each independent expiry, including while a renewal is in flight.
export function nextDeadline(page: Page, time: number) {
  let end = page.snapshot.deadlineMs;
  function include(ms?: number | null) {
    if (ms && ms > time) end = Math.min(end, ms);
  }
  function itemDeadline(item: Community | Song) {
    include(item.deadlineMs);
    if (item.kind === "community") include(item.countDeadlineMs);
    else include(item.openDraw?.deadlineMs);
  }
  if ("items" in page) {
    include(page.snapshotExpiresAtMs);
    for (const item of page.items) itemDeadline(item);
  } else if (page.item.kind !== "video") {
    itemDeadline(page.item);
  }
  if ("authors" in page) {
    for (const author of page.authors) include(author.deadlineMs);
    for (const community of page.communities) include(community.countDeadlineMs);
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

// Each reader gets one early check per fixed deadline. Retries use the monotonic
// clock because the first response can expire before server time is established.
export class Renewal {
  private checked = 0;
  private early = Infinity;
  private retryAt = Infinity;
  private delay = 750;

  reset() {
    this.checked = 0;
    this.early = this.retryAt = Infinity;
    this.delay = 750;
  }

  schedule(time: number, deadline: number, keepEarlier = false) {
    if (keepEarlier && this.retryAt !== Infinity) return;
    if (!keepEarlier) {
      this.retryAt = Infinity;
      this.delay = 750;
    }
    if (deadline === this.checked) {
      this.early = Infinity;
      return;
    }
    const next = deadline - Math.min(5000, (deadline - time) / 2);
    this.early = keepEarlier ? Math.min(this.early, next) : next;
  }

  defer(expiredRead = false) {
    this.early = Infinity;
    this.retryAt = Math.min(this.retryAt, performance.now() + (expiredRead ? this.delay : 500));
    if (expiredRead) this.delay = Math.min(this.delay * 2, 3000);
  }

  due(time: number, deadline: number) {
    if (performance.now() >= this.retryAt) {
      this.retryAt = this.early = Infinity;
      return true;
    }
    if (time < this.early || time >= deadline) return false;
    this.checked = deadline;
    this.early = Infinity;
    return true;
  }

  wake(time: number) {
    return Math.min(this.early, time + Math.max(0, this.retryAt - performance.now()));
  }
}
