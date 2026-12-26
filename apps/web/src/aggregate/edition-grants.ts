import { edition, songPath, type Song } from "./library.ts";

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
