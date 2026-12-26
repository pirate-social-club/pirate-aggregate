import { edition, livePath, songPath, title, type Song } from "./library.ts";
import type { FeedItem, Live, Video } from "../../../../packages/public-api/contract.ts";

// Store ceilings only. A failed read can tighten a ceiling or clear a field,
// but it can never supply a replacement value to a view or player.
export type Read = {
  at: number;
  sent: number;
  seen: number;
  rejected: boolean;
  cap: (deadline: number) => number;
};

type Stamp = { at: number; seen: number };
export function intersects(read: Read, old: Stamp) {
  return read.rejected || (read.at === old.at && read.sent < old.seen);
}

// A clip and its backing song can arrive from different reads in either
// order. Only a request sent after both can lift a shared restriction.
export function overlaps(read: Read, old: Stamp) {
  return read.rejected || read.sent < old.seen;
}

export function postKey(item: FeedItem) {
  // A replacement Live version can have a different author without
  // changing permission to name the previous author on other posts.
  return item.kind === "live" ? livePath(item) : songPath(item);
}

type ClipGrant = Stamp & { pin: string | null; media: boolean; until: number; changed: number };
const clips = new Map<string, ClipGrant>();

function backingPath(item: Video) {
  return songPath({ communityId: item.communityId, postId: item.backingSongPostId });
}

function backingPin(item: Song | Video) {
  return JSON.stringify(item.kind === "song"
    ? [item.displayedRevision, item.manifestSha256, title(item)]
    : [item.backingSongRev, item.backingSongManifestSha256, item.backingSongTitle]);
}

function clipPin(item: Live | Video) {
  return item.kind === "live" ? item.liveVersion + item.liveUrl :
    JSON.stringify([edition(item), item.videoUrl, backingPath(item), backingPin(item)]);
}

function record(path: string, pin: string, media: boolean, until: number, read: Read) {
  const old = clips.get(path);
  const prior = old && overlaps(read, old) ? old : undefined;
  if (old && read.at < old.at && !prior) return;
  const value = prior && prior.pin !== pin ? null : pin;
  until = Math.min(until, prior?.until ?? Infinity);
  media &&= !prior || prior.media;
  const changed = old && (old.pin !== value || until < old.until || (old.media && !media))
    ? read.seen : old?.changed ?? 0;
  clips.set(path, { pin: value, media, until, changed, at: Math.max(read.at, old?.at ?? 0), seen: read.seen });
}

export function observeClip(item: Live | Video, read: Read) {
  record(postKey(item), clipPin(item), item.kind === "live" || !!item.mediaUrl, read.cap(item.deadlineMs), read);
  // A video's own suppression or shorter deadline says nothing about
  // another video using the same song, or the independent audio player.
  if (item.kind === "video") {
    const path = backingPath(item);
    record(path, backingPin(item), true, Infinity, read);
    // The API only admits video for the current displayed backing edition.
    // This can disprove an audio grant even on a video-only page. Changes
    // to the clip's title, suppression or deadline must not stop that song.
    const song = editions.get(path);
    if (song && (read.at >= song.at || overlaps(read, song)) &&
        song.pin !== path + "/r/" + item.backingSongRev + "/" + item.backingSongManifestSha256) {
      song.pin = null;
    }
  }
}

export function limitClip(item: Live | Video, time: number, until: number) {
  const grant = clips.get(postKey(item));
  if (!grant || grant.pin !== clipPin(item)) return false;
  if (item.kind === "video") {
    const backing = clips.get(backingPath(item));
    if (!backing || backing.pin !== backingPin(item)) return false;
    until = Math.min(until, backing.until);
    if (!grant.media || !backing.media) item.mediaUrl = null;
  }
  item.deadlineMs = Math.min(item.deadlineMs, grant.until, until);
  return time < item.deadlineMs;
}

export function confirmClip(before: FeedItem, after: Live | Video, sent: number) {
  if (before.kind === "song" || postKey(before) !== postKey(after) || clipPin(before) !== clipPin(after)) return false;
  const grant = clips.get(postKey(after));
  if (!grant || grant.pin !== clipPin(after) || sent < grant.changed) return false;
  if (after.kind === "live") return true;
  const backing = clips.get(backingPath(after));
  return !!backing && backing.pin === backingPin(after) && sent >= backing.changed;
}

type Edition = Stamp & {
  pin: string | null;
  confirmedAt: number;
  until: number;
  media: boolean;
  artwork: boolean;
  title: string | null;
  artist: string | null;
  author: string | null;
  published: boolean;
  karaoke: boolean;
  study: boolean;
  dance: boolean;
  draw: string | null;
  drawUntil: number;
  lyrics: boolean;
};

const editions = new Map<string, Edition>();
const interval = (s: Song) => s.openDraw && s.openDraw.opensAtMs + "/" + s.openDraw.cutoffAtMs;

// A stopped player's positive answer can be older than the recording
// already confirmed for this post. Only a strictly newer playable result
// supersedes it. An ambiguous pin or a tied evaluation still restricts it.
export function supersededPlayback(song: Song, at: number) {
  const current = editions.get(songPath(song));
  return !!song.mediaUrl && !!current?.pin && current.media && current.confirmedAt > at;
}

export function observeSong(song: Song, read: Read) {
  const path = songPath(song);
  record(path, backingPin(song), !!song.mediaUrl, read.cap(song.deadlineMs), read);
  const old = editions.get(path);
  if (old && read.at < old.at && !read.rejected) return;
  const prior = old && intersects(read, old) ? old : undefined;
  const pin = edition(song);
  const offer = interval(song);
  const lyrics = "lyrics" in song ? song.lyrics !== null : old?.pin !== pin || old?.lyrics !== false;
  editions.set(path, {
    at: Math.max(old?.at ?? 0, read.at), seen: read.seen,
    pin: prior && prior.pin !== pin ? null : pin,
    confirmedAt: !read.rejected && song.mediaUrl ? read.at : old?.confirmedAt ?? 0,
    until: Math.min(read.cap(song.deadlineMs), prior?.until ?? Infinity),
    media: !!song.mediaUrl && (!prior || prior.media),
    artwork: !!song.artworkUrl && (!prior || prior.artwork),
    title: prior && prior.title !== song.titleOverride ? null : song.titleOverride,
    artist: prior && prior.artist !== song.artistOverride ? null : song.artistOverride,
    author: prior && prior.author !== song.authorId ? null : song.authorId,
    published: song.catalogState === "published" && (!prior || prior.published),
    karaoke: !!song.karaokeUrl && (!prior || prior.karaoke),
    study: !!song.studyUrl && (!prior || prior.study),
    dance: !!song.danceUrl && (!prior || prior.dance),
    draw: prior && prior.draw !== offer ? null : offer,
    drawUntil: Math.min(read.cap(song.openDraw?.deadlineMs ?? 0), prior?.drawUntil ?? Infinity),
    lyrics: lyrics && (!prior || prior.lyrics),
  });
}

export function limitSong(song: Song, time: number, until: number, noDraws: boolean) {
  const grant = editions.get(songPath(song));
  if (!grant || grant.pin !== edition(song)) return false;
  song.deadlineMs = Math.min(song.deadlineMs, grant.until, until);
  if (time >= song.deadlineMs) return false;
  if (!grant.media) song.mediaUrl = null;
  if (!grant.artwork || !song.mediaUrl) song.artworkUrl = null;
  if (grant.title !== song.titleOverride) song.titleOverride = null;
  if (grant.artist !== song.artistOverride) song.artistOverride = null;
  if (grant.author !== song.authorId) song.authorId = null;
  if (!grant.lyrics && "lyrics" in song) song.lyrics = null;
  if (!grant.published) song.catalogState = "waiting";
  for (const action of ["karaoke", "study", "dance"] as const) {
    if (!grant[action] || song.catalogState === "waiting") {
      song.activities[action] = false;
      const url = `${action}Url` as const;
      song[url] = null;
    }
  }
  if (song.openDraw) {
    const end = Math.min(song.openDraw.deadlineMs, grant.drawUntil, song.deadlineMs);
    if (noDraws || time >= end || !song.karaokeUrl || grant.draw !== interval(song)) song.openDraw = null;
    else song.openDraw.deadlineMs = end;
  }
  return true;
}
