import { edition, nextDeadline, type Community, type Page, type Song, type Track } from "./library.ts";
import {
  confirmClip, limitClip, limitSong, observeClip, observeSong, overlaps, postKey, type Read,
} from "./edition-grants.ts";
import type { Credit, FeedItem } from "../../../../packages/public-api/contract.ts";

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
const credited = new WeakSet<Page>();
const bindings = new Map<string, Scope>();
const owners = new Map<string, { id: string | null; known: string | null; at: number; seen: number }>();
const credits = new Map<string, Grant & { seen: number; name: string | null }>();
const key = (c: Community) => JSON.stringify([c.canonicalOrigin, c.httpsVerified, c.discoveryFresh, c.features]);
const text = (c: Community) => c.display && JSON.stringify([
  c.display.name, c.display.description, c.display.lang, c.display.dir,
]);
const creditKey = (c: Credit | FeedItem) => c.communityId + "/" + c.authorId;

// A missing profile withdraws the scoped credit, including from playback
// and from checks already in flight. It need not withdraw the audio.
export function withdrawCredit(communityId: string, authorId: string) {
  const id = communityId + "/" + authorId;
  const seen = ++sequence;
  credits.set(id, { at: credits.get(id)?.at ?? 0, seen, changed: seen, until: 0, name: null });
}

export function communitiesOf(page: Page): Community[] {
  if ("authors" in page) return page.communities;
  return "items" in page ? page.items : [page.item];
}

export function canConfirm(before: Page, after: Page, sent: number, lottery: boolean) {
  const b = communitiesOf(after)[0];
  const a = communitiesOf(before).find(c => c.communityId === b?.communityId);
  if (!a || !b) return false;
  if ("authors" in after && "items" in after && after.profile) {
    if (!("authors" in before && "items" in before && before.profile) ||
        !sameCredit(before.profile, after.profile, sent) || before.profile.bio !== after.profile.bio) return false;
  }
  if ("authors" in after && "item" in after && after.item.kind !== "song") {
    // Restriction can remove the credit from both objects while a check
    // is pending. That is not the same as two uncredited responses.
    if (!("authors" in before && "item" in before) || !confirmClip(before.item, after.item, sent) ||
        before.item.authorId !== after.item.authorId ||
        (!after.item.authorId && (credited.has(before) || credited.has(after))) ||
        (after.item.authorId && !sameCredit(before.authors[0], after.authors[0], sent))) return false;
  }
  const scope = bindings.get(a.communityId);
  return !!scope && a.communityId === b.communityId && key(a) === key(b) && text(a) === text(b) &&
    scope.key === key(b) && scope.text === text(b) && scope.changed <= sent && (!lottery || scope.lastClosure <= sent);
}

function sameCredit(a: Credit | undefined, b: Credit | undefined, sent: number) {
  if (!a || !b || creditKey(a) !== creditKey(b) || a.displayName !== b.displayName || a.authorUrl !== b.authorUrl) return false;
  const grant = credits.get(creditKey(b));
  return !!grant && !!grant.until && grant.name === b.displayName && grant.changed <= sent;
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

// When reads overlap, keep only what both allow. A later read
// started after the conflict can establish a new value for its own screen.
function observeCommunity(c: Community, read: Read, songs: Song[]) {
  const { at } = read;
  const old = bindings.get(c.communityId);
  const overlap = old && overlaps(read, old) ? old : undefined;
  if (old && at < old.at && !overlap) return;
  const value = key(c);
  const binding = overlap && overlap.key !== value ? null : value;
  const origin = overlap && overlap.origin !== c.canonicalOrigin ? null : c.canonicalOrigin;
  const until = Math.min(read.cap(c.deadlineMs), overlap?.until ?? Infinity);
  const avatar = c.display?.avatar?.sha256 ?? null;
  const cover = c.display?.cover?.sha256 ?? null;
  const label = text(c);
  const changed = old && (old.key !== binding || old.text !== label || until < old.until) ? sequence : old?.changed ?? 0;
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

function observeAuthor(item: FeedItem, read: Read) {
  const path = postKey(item);
  const previous = owners.get(path);
  const overlap = previous && overlaps(read, previous);
  const older = previous && read.at < previous.at;
  function remove(authorId: string) {
    const id = item.communityId + "/" + authorId;
    const prior = credits.get(id);
    if (!prior || read.at >= prior.at || overlaps(read, prior)) {
      credits.set(id, { at: Math.max(read.at, prior?.at ?? 0), seen: sequence, changed: sequence, until: 0, name: null });
    }
  }
  // Remember an anonymous first answer as well. A late positive result
  // can identify the credit that answer removed from sibling cards.
  if (previous?.known && item.authorId !== previous.known && (!older || overlap)) remove(previous.known);
  const conflict = previous && item.authorId !== previous.id && (older || overlap);
  if (conflict && item.authorId) remove(item.authorId);
  if (older && !overlap) return;
  owners.set(path, {
    id: conflict ? null : item.authorId, known: item.authorId ?? previous?.known ?? null,
    at: Math.max(read.at, previous?.at ?? 0), seen: sequence,
  });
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
  if (overlaps(read, deployment) || at >= deployment.at) {
    const prior = overlaps(read, deployment) ? deployment.until : Infinity;
    deployment = { at: Math.max(at, deployment.at), seen: sequence,
      until: Math.min(read.cap(page.snapshot.deadlineMs), prior) };
  }
  if (loss && loss.upper >= page.snapshot.deadlineMs) deploymentDenied = sequence;
  const items: FeedItem[] = !("authors" in page) ? [] : "items" in page ? page.items : [page.item];
  const songs = items.filter(item => item.kind === "song");
  for (const c of communitiesOf(page)) {
    // A still-valid answer for a replaced track can tighten grants, but a
    // song change alone must not reject the next song's simultaneous check.
    if (loss && !loss.detached && sent >= (denied.get(c.communityId) ?? 0)) denied.set(c.communityId, sequence);
    observeCommunity(c, read, songs);
  }
  if ("authors" in page) {
    if ("item" in page && page.item.authorId) credited.add(page);
    for (const item of items) {
      observeAuthor(item, read);
      if (item.kind === "song") observeSong(item, read);
      else observeClip(item, read);
    }
    for (const credit of page.authors) {
      const id = creditKey(credit);
      const old = credits.get(id);
      const overlap = old && overlaps(read, old) ? old : undefined;
      if (old && at < old.at && !overlap) continue;
      const until = Math.min(read.cap(credit.deadlineMs), overlap?.until ?? Infinity);
      const name = overlap && overlap.name !== credit.displayName ? null : credit.displayName;
      const changed = old && (old.name !== name || until < old.until) ? sequence : old?.changed ?? 0;
      credits.set(id, { at: Math.max(at, old?.at ?? 0), seen: sequence, changed, until, name });
    }
  }
}

function limitCredit(credit: Credit, time: number) {
  const grant = credits.get(creditKey(credit));
  if (!grant) return false;
  if (credit.displayName !== grant.name) credit.displayName = null;
  credit.deadlineMs = Math.min(credit.deadlineMs, grant.until, bindings.get(credit.communityId)?.until ?? 0, deployment.until);
  return time < credit.deadlineMs;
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
    page.authors = page.authors.filter(a => !lost.has(a.communityId) && limitCredit(a, time));
    const allowed = (item: FeedItem) => {
      const local = page.communities.find(c => c.communityId === item.communityId);
      const scope = bindings.get(item.communityId);
      if (!local || !scope || lost.has(item.communityId)) return false;
      if (item.authorId && (owners.get(postKey(item))?.id !== item.authorId ||
          !page.authors.some(a => creditKey(a) === creditKey(item)))) item.authorId = null;
      return item.kind === "song" ? limitSong(item, time, local.deadlineMs, drawExcluded(scope, item, sent)) :
        limitClip(item, time, local.deadlineMs);
    };
    if ("items" in page) {
      page.items = page.items.filter(allowed);
      if (page.profile && !page.authors.includes(page.profile)) {
        // Lists can survive a missing community. A profile is itself a
        // detail, even when every post still has an independent grant.
        page.profile.deadlineMs = 0;
        page.profile.displayName = page.profile.bio = null;
        return false;
      }
    } else if (!allowed(page.item)) return false;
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
  if (item.credit && (creditKey(item.credit) !== creditKey(item.song) || !limitCredit(item.credit, time))) {
    item.credit = undefined;
  }
  return !!item.song.mediaUrl;
}
