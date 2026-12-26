import { edition, songPath, type Community, type Page, type Song } from "./library.ts";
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
};
const observed = new WeakMap<Page, number>();
const bindings = new Map<string, Scope>();
const offers = new Map<string, { at: number; seen: number; interval: string | null; until: number }>();
const owners = new Map<string, { id: string; at: number }>();
const credits = new Map<string, Grant & { seen: number }>();
const key = (c: Community) => JSON.stringify([c.canonicalOrigin, c.httpsVerified, c.discoveryFresh, c.features]);
const text = (c: Community) => c.display && JSON.stringify([
  c.display.name, c.display.description, c.display.lang, c.display.dir,
]);
const interval = (song: Song) => song.openDraw && song.openDraw.opensAtMs + "/" + song.openDraw.cutoffAtMs;
const creditKey = (c: Credit) => c.communityId + "/" + c.authorId;

export function communitiesOf(page: Page): Community[] {
  if ("authors" in page) return page.communities;
  return "items" in page ? page.items : [page.item];
}

export function canConfirm(before: Page, after: Page, sent: number, lottery: boolean) {
  const a = communitiesOf(before)[0];
  const b = communitiesOf(after)[0];
  const scope = bindings.get(a.communityId);
  return !!scope && a.communityId === b.communityId && key(a) === key(b) && text(a) === text(b) &&
    scope.key === key(b) && scope.changed <= sent && (!lottery || scope.countChanged <= sent);
}

// When concurrent evaluations tie, keep only what both allow. A later read
// started after the conflict can establish a new value for its own screen.
function observeCommunity(c: Community, at: number, sent: number) {
  const old = bindings.get(c.communityId);
  if (old && at < old.at) return;
  const overlap = old && at === old.at && sent < old.seen ? old : undefined;
  const value = key(c);
  const binding = overlap && overlap.key !== value ? null : value;
  const origin = c.canonicalOrigin;
  const until = Math.min(c.deadlineMs, overlap?.until ?? Infinity);
  const changed = old && (old.key !== binding || until < old.until) ? sequence : old?.changed ?? 0;
  const avatar = c.display?.avatar?.sha256 ?? null;
  const cover = c.display?.cover?.sha256 ?? null;
  const label = text(c);
  const count = overlap && overlap.count !== c.openDrawCount ? null : c.openDrawCount;
  const countUntil = Math.min(c.countDeadlineMs ?? 0, overlap?.countUntil ?? Infinity);
  const countChanged = old && (old.count !== count || countUntil < old.countUntil)
    ? sequence : old?.countChanged ?? 0;
  bindings.set(c.communityId, {
    at, seen: sequence, key: binding, origin, changed, until, count, countUntil, countChanged,
    avatar: overlap && overlap.avatar !== avatar ? null : avatar,
    cover: overlap && overlap.cover !== cover ? null : cover,
    text: overlap && overlap.text !== label ? null : label,
    hns: c.proofs.hns && (!overlap || overlap.hns),
    web2: c.proofs.web2 && (!overlap || overlap.web2),
  });
}

function observeOffer(song: Song, at: number, sent: number) {
  const path = edition(song);
  const old = offers.get(path);
  if (old && at < old.at) return;
  const overlap = old && at === old.at && sent < old.seen ? old : undefined;
  const value = interval(song);
  offers.set(path, {
    at, seen: sequence, interval: overlap && overlap.interval !== value ? null : value,
    until: Math.min(song.openDraw?.deadlineMs ?? 0, overlap?.until ?? Infinity),
  });
}

function observeAuthor(song: Song, at: number) {
  const path = songPath(song);
  const previous = owners.get(path);
  if (previous && at < previous.at) return;
  if (previous && song.authorId !== previous.id) {
    const id = song.communityId + "/" + previous.id;
    const prior = credits.get(id);
    if (!prior || at >= prior.at) credits.set(id, { at, seen: sequence, changed: sequence, until: 0 });
  }
  if (song.authorId) owners.set(path, { id: song.authorId, at });
  else if (previous) previous.at = at;
}

// Evaluation time orders responses. Also fence reads already in flight at
// revocation, including two evaluations in the same millisecond.
export function observe(page: Page, sent: number) {
  observed.set(page, ++sequence);
  const at = page.snapshot.evaluatedAtMs;
  for (const c of communitiesOf(page)) observeCommunity(c, at, sent);
  if ("authors" in page) {
    const songs = "items" in page ? page.items : page.item.kind === "song" ? [page.item] : [];
    for (const song of songs) {
      observeAuthor(song, at);
      observeOffer(song, at, sent);
    }
    for (const credit of page.authors) {
      const id = creditKey(credit);
      const old = credits.get(id);
      if (old && (sent < old.changed || at < old.at)) continue;
      const until = old && at === old.at && sent < old.seen ?
        Math.min(old.until, credit.deadlineMs) : credit.deadlineMs;
      credits.set(id, { at, seen: sequence, changed: old?.changed ?? 0, until });
    }
  }
}

export function limitCredit(credit: Credit, sent = sequence) {
  const grant = credits.get(creditKey(credit));
  if (!grant) return true;
  if (!grant.until || sent < grant.changed) return false;
  credit.deadlineMs = Math.min(credit.deadlineMs, grant.until);
  return true;
}

// Never transplant counts, actions or other post data between responses.
// Remove just the conflicting scope from a list until a fresh read arrives.
export function restrict(page: Page, time: number, sent = sequence, playback = false) {
  const lost = new Set<string>();
  for (const c of communitiesOf(page)) {
    const grant = bindings.get(c.communityId);
    if (!grant) continue;
    if (grant.origin !== c.canonicalOrigin || (time >= grant.until && time < c.deadlineMs) ||
        (!playback && (grant.key !== key(c) || grant.text !== text(c)))) {
      lost.add(c.communityId);
    }
    c.deadlineMs = Math.min(c.deadlineMs, grant.until);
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
    const cap = (song: Song) => {
      const grant = bindings.get(song.communityId);
      if (!grant) return;
      song.deadlineMs = Math.min(song.deadlineMs, grant.until);
      if (!song.openDraw) return;
      const offer = offers.get(edition(song));
      const local = page.communities.find(c => c.communityId === song.communityId);
      if (!offer || !local?.openDrawCount || !local.countDeadlineMs || offer.interval !== interval(song)) {
        song.openDraw = null;
        return;
      }
      const end = Math.min(song.openDraw.deadlineMs, offer.until, local.countDeadlineMs, song.deadlineMs);
      if (time >= end) song.openDraw = null;
      else song.openDraw.deadlineMs = end;
    };
    if ("items" in page) {
      page.items = page.items.filter(s => !lost.has(s.communityId));
      for (const song of page.items) cap(song);
    } else if (page.item.kind === "song") cap(page.item);
  } else if ("items" in page) {
    page.items = page.items.filter(c => !lost.has(c.communityId));
  }
  return lost.size === 0;
}
