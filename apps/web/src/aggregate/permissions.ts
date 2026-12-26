import { edition, nextDeadline, songPath, type Community, type Page, type Song, type Track } from "./library.ts";
import { intersects, limitSong, observeSong, type Read } from "./edition-grants.ts";
import type { Credit } from "../../../../packages/public-api/contract.ts";

// The deployment is fixed by the readers. Retain only enough evidence to
// restrict a second reader. No grant here can authorize display or navigation.
let sequence = 0;
export const checkpoint = () => sequence;

type Grant = { at: number; changed: number; until: number };
type Scope = Grant & {
  seen: number; key: string | null; origin: string | null; text: string | null;
  avatar: string | null; cover: string | null; web2: boolean; hns: boolean;
  count: number | null; countUntil: number; countChanged: number;
  draws?: Set<string>; lastClosure: number;
};
const observed = new WeakMap<Page, number>();
const bindings = new Map<string, Scope>();
const owners = new Map<string, { id: string; at: number }>();
const credits = new Map<string, Grant & { seen: number; name: string | null }>();
const key = (c: Community) => JSON.stringify([c.canonicalOrigin, c.httpsVerified, c.discoveryFresh, c.features]);
const text = (c: Community) => c.display && JSON.stringify([
  c.display.name, c.display.description, c.display.lang, c.display.dir,
]);
const creditKey = (c: Credit) => c.communityId + "/" + c.authorId;

export function communitiesOf(page: Page): Community[] {
  if ("authors" in page) return page.communities;
  return "items" in page ? page.items : [page.item];
}

export function communityReadSince(communityId: string, sent: number) {
  return (bindings.get(communityId)?.seen ?? 0) > sent;
}

export function canConfirm(before: Page, after: Page, sent: number, lottery: boolean) {
  const a = communitiesOf(before)[0];
  const b = communitiesOf(after)[0];
  const scope = bindings.get(a.communityId);
  return !!scope && a.communityId === b.communityId && key(a) === key(b) && text(a) === text(b) &&
    scope.key === key(b) && scope.changed <= sent && (!lottery || scope.lastClosure <= sent);
}

// A count alone cannot identify a closed offer. If the response accounts
// for every draw, even a single post can exclude every other edition.
// Concurrent evidence can only narrow the set. Partial pages cannot add to it.
function drawCeiling(c: Community, songs: Song[], prior?: Set<string>) {
  const offered = new Set(songs.filter(s => s.communityId === c.communityId && s.openDraw).map(edition));
  if (offered.size !== c.openDrawCount) return prior;
  if (prior) for (const pin of offered) if (!prior.has(pin)) offered.delete(pin);
  return offered;
}

function drawExcluded(scope: Scope, song: Song, sent = sequence) {
  return sent < scope.lastClosure || (!!scope.draws && !scope.draws.has(edition(song)));
}

// When concurrent evaluations tie, keep only what both allow. A later read
// started after the conflict can establish a new value for its own screen.
function observeCommunity(c: Community, read: Read, songs: Song[]) {
  const { at } = read;
  const old = bindings.get(c.communityId);
  if (old && at < old.at && !read.rejected) return;
  const overlap = old && intersects(read, old) ? old : undefined;
  const value = key(c);
  const binding = overlap && overlap.key !== value ? null : value;
  const origin = overlap && overlap.origin !== c.canonicalOrigin ? null : c.canonicalOrigin;
  const until = Math.min(read.cap(c.deadlineMs), overlap?.until ?? Infinity);
  const changed = old && (old.key !== binding || until < old.until) ? sequence : old?.changed ?? 0;
  const avatar = c.display?.avatar?.sha256 ?? null;
  const cover = c.display?.cover?.sha256 ?? null;
  const label = text(c);
  const count = overlap && overlap.count !== c.openDrawCount ? null : c.openDrawCount;
  const countUntil = Math.min(read.cap(c.countDeadlineMs ?? 0), overlap?.countUntil ?? Infinity);
  const countChanged = old && (old.count !== count || countUntil < old.countUntil)
    ? sequence : old?.countChanged ?? 0;
  const draws = drawCeiling(c, songs, overlap?.draws);
  const lastClosure = c.openDrawCount === 0 ? sequence : old?.lastClosure ?? 0;
  bindings.set(c.communityId, {
    at: Math.max(at, old?.at ?? 0), seen: sequence, key: binding, origin, changed, until, count, countUntil, countChanged,
    draws, lastClosure,
    avatar: overlap && overlap.avatar !== avatar ? null : avatar,
    cover: overlap && overlap.cover !== cover ? null : cover,
    text: overlap && overlap.text !== label ? null : label,
    hns: c.proofs.hns && (!overlap || overlap.hns),
    web2: c.proofs.web2 && (!overlap || overlap.web2),
  });
}

function observeAuthor(song: Song, { at, rejected }: Read) {
  const path = songPath(song);
  const previous = owners.get(path);
  if (previous && at < previous.at && !rejected) return;
  if (previous && song.authorId !== previous.id) {
    const id = song.communityId + "/" + previous.id;
    const prior = credits.get(id);
    if (rejected || !prior || at >= prior.at) {
      credits.set(id, { at: Math.max(at, prior?.at ?? 0), seen: sequence, changed: sequence, until: 0, name: null });
    }
  }
  if (rejected) return;
  if (song.authorId) owners.set(path, { id: song.authorId, at });
  else if (previous) previous.at = at;
}

// A page and a player can both have outstanding reads. A response rejected
// for elapsed time fences older requests, including equally timed results.
const denied = new Map<string, number>();
let deploymentDenied = 0;
let deployment = { at: 0, seen: 0, until: Infinity };
export type Loss = { evidence: Page; upper: number; sent: number; detached?: boolean };

// The watcher and safe head limit every community. Tighten an installed
// snapshot in place, even when a player check concerned another community.
export function limitSnapshot(page: Page) {
  page.snapshot.deadlineMs = Math.min(page.snapshot.deadlineMs, deployment.until);
  return page.snapshot.deadlineMs;
}

export function readExpired(page: Page, time: number, sent: number) {
  const at = page.snapshot.evaluatedAtMs;
  const older = at < deployment.at || (at === deployment.at && sent < deployment.seen);
  return time >= nextDeadline(page, 0) || sent < deploymentDenied ||
    (older && time >= deployment.until) ||
    communitiesOf(page).some(c => sent < (denied.get(c.communityId) ?? 0));
}

export function observe(page: Page, sent: number, loss?: { time: number; upper: number; detached?: boolean }) {
  observed.set(page, ++sequence);
  const at = page.snapshot.evaluatedAtMs;
  const read: Read = {
    at, sent, rejected: !!loss, seen: sequence,
    cap: deadline => !loss ? deadline : deadline <= loss.upper ? 0 :
      Math.min(deadline, loss.time + (deadline - loss.upper)),
  };
  if (loss || at >= deployment.at) {
    const prior = intersects(read, deployment) ? deployment.until : Infinity;
    deployment = { at: Math.max(at, deployment.at), seen: sequence,
      until: Math.min(read.cap(page.snapshot.deadlineMs), prior) };
  }
  if (loss && loss.upper >= page.snapshot.deadlineMs) deploymentDenied = sequence;
  const songs = !("authors" in page) ? [] :
    "items" in page ? page.items : page.item.kind === "song" ? [page.item] : [];
  for (const c of communitiesOf(page)) {
    // A still-valid answer for a replaced track can tighten grants, but a
    // song change alone must not reject the next song's simultaneous check.
    if (loss && !loss.detached && sent >= (denied.get(c.communityId) ?? 0)) denied.set(c.communityId, sequence);
    observeCommunity(c, read, songs);
  }
  if ("authors" in page) {
    for (const song of songs) {
      observeAuthor(song, read);
      observeSong(song, read);
    }
    for (const credit of page.authors) {
      const id = creditKey(credit);
      const old = credits.get(id);
      if (!loss && old && (sent < old.changed || at < old.at)) continue;
      const overlap = old && intersects(read, old) ? old : undefined;
      const until = Math.min(read.cap(credit.deadlineMs), overlap?.until ?? Infinity);
      const name = overlap && overlap.name !== credit.displayName ? null : credit.displayName;
      credits.set(id, { at: Math.max(at, old?.at ?? 0), seen: sequence, changed: old?.changed ?? 0, until, name });
    }
  }
}

function limitCredit(credit: Credit, sent = sequence) {
  const grant = credits.get(creditKey(credit));
  if (!grant) return true;
  if (!grant.until || sent < grant.changed) return false;
  if (credit.displayName !== grant.name) credit.displayName = null;
  credit.deadlineMs = Math.min(credit.deadlineMs, grant.until);
  return true;
}

// Never transplant counts, actions or other post data between responses.
// Remove just the conflicting scope from a list until a fresh read arrives.
export function restrict(page: Page, time: number, sent = sequence, playback = false) {
  const deadline = limitSnapshot(page);
  if (time >= deadline) return false;
  const lost = new Set<string>();
  for (const c of communitiesOf(page)) {
    const grant = bindings.get(c.communityId);
    if (!grant) continue;
    if (grant.origin !== c.canonicalOrigin || (time >= grant.until && time < c.deadlineMs) ||
        (!playback && (grant.key !== key(c) || grant.text !== text(c)))) {
      lost.add(c.communityId);
    }
    c.deadlineMs = Math.min(c.deadlineMs, grant.until, deadline);
    c.proofs.web2 &&= grant.web2;
    c.proofs.hns &&= grant.hns;
    if (!c.proofs.web2 && (c.discoveryFresh || !c.proofs.hns)) lost.add(c.communityId);
    if (c.display) {
      if (c.display.avatar?.sha256 !== grant.avatar) c.display.avatar = null;
      if (c.display.cover?.sha256 !== grant.cover) c.display.cover = null;
    }
    if (c.countDeadlineMs !== null) {
      c.countDeadlineMs = Math.min(c.countDeadlineMs, grant.countUntil, c.deadlineMs);
      const superseded = sent < grant.countChanged && observed.get(page) !== grant.countChanged;
      if (superseded || time >= c.countDeadlineMs || c.openDrawCount !== grant.count) c.openDrawCount = null;
    }
  }
  if ("authors" in page) {
    page.authors = page.authors.filter(a => limitCredit(a, sent));
    const allowed = (song: Song) => {
      const local = page.communities.find(c => c.communityId === song.communityId);
      if (!local || lost.has(song.communityId)) return false;
      const scope = bindings.get(song.communityId);
      return !!scope && limitSong(song, time, local.deadlineMs, drawExcluded(scope, song, sent));
    };
    if ("items" in page) page.items = page.items.filter(allowed);
    else if (page.item.kind === "song" && !allowed(page.item)) return false;
  } else if ("items" in page) {
    page.items = page.items.filter(c => !lost.has(c.communityId) && time < c.deadlineMs);
  } else if (time >= page.item.deadlineMs) return false;
  return lost.size === 0;
}

export function limitTrack(item: Track, time: number, until = Infinity) {
  const scope = bindings.get(item.song.communityId);
  if (!scope?.web2 || scope.origin !== new URL(item.song.songUrl).origin) return false;
  const bound = Math.min(until, scope.until, deployment.until);
  if (!limitSong(item.song, time, bound, drawExcluded(scope, item.song))) return false;
  if (item.credit && (item.credit.authorId !== item.song.authorId || !limitCredit(item.credit))) {
    item.credit = undefined;
  }
  return !!item.song.mediaUrl;
}
