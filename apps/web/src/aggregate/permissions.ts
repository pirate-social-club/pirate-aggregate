import { songPath, type Community, type Page, type Song } from "./library.ts";
import type { Credit } from "../../../../packages/public-api/contract.ts";

// The deployment is fixed by the readers. Retain only enough evidence to
// restrict a second reader. No grant here can authorize display or navigation.
let sequence = 0;
export const checkpoint = () => sequence;

type Grant = { at: number; changed: number; until: number };
const bindings = new Map<string, Grant & { key: string }>();
const owners = new Map<string, { id: string; at: number }>();
const credits = new Map<string, Grant>();
const key = (c: Community) => JSON.stringify([c.canonicalOrigin, c.httpsVerified, c.discoveryFresh, c.features]);
const creditKey = (c: Credit) => c.communityId + "/" + c.authorId;

export function communitiesOf(page: Page): Community[] {
  if ("authors" in page) return page.communities;
  return "items" in page ? page.items : [page.item];
}

export function canConfirm(before: Page, after: Page, sent: number) {
  const a = communitiesOf(before)[0];
  const b = communitiesOf(after)[0];
  return a && b && a.communityId === b.communityId && key(a) === key(b) &&
    (bindings.get(a.communityId)?.changed ?? 0) <= sent;
}

function observeAuthor(song: Song, at: number) {
  const path = songPath(song);
  const previous = owners.get(path);
  if (previous && at < previous.at) return;
  if (previous && song.authorId !== previous.id) {
    const id = song.communityId + "/" + previous.id;
    const prior = credits.get(id);
    if (!prior || at >= prior.at) credits.set(id, { at, changed: sequence, until: 0 });
  }
  if (song.authorId) owners.set(path, { id: song.authorId, at });
  else if (previous) previous.at = at;
}

// Evaluation time orders responses. Also fence reads already in flight at
// revocation, including two evaluations in the same millisecond.
export function observe(page: Page, sent: number) {
  sequence++;
  const at = page.snapshot.evaluatedAtMs;
  for (const c of communitiesOf(page)) {
    const old = bindings.get(c.communityId);
    if (old && (at < old.at || (at === old.at && sent < old.changed))) continue;
    const binding = key(c);
    const changed = old && (old.key !== binding || c.deadlineMs < old.until) ? sequence : old?.changed ?? 0;
    bindings.set(c.communityId, { at, key: binding, changed, until: c.deadlineMs });
  }
  if ("authors" in page) {
    if ("items" in page) {
      for (const song of page.items) observeAuthor(song, at);
    } else if (page.item.kind === "song") observeAuthor(page.item, at);
    for (const credit of page.authors) {
      const id = creditKey(credit);
      const old = credits.get(id);
      if (old && (sent < old.changed || at < old.at)) continue;
      credits.set(id, { at, changed: old?.changed ?? 0, until: credit.deadlineMs });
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
export function restrict(page: Page, time: number, sent = sequence) {
  const lost = new Set<string>();
  for (const c of communitiesOf(page)) {
    const grant = bindings.get(c.communityId);
    if (!grant) continue;
    if (grant.key !== key(c) || (time >= grant.until && time < c.deadlineMs)) {
      lost.add(c.communityId);
    }
    c.deadlineMs = Math.min(c.deadlineMs, grant.until);
  }
  if ("authors" in page) {
    page.authors = page.authors.filter(a => limitCredit(a, sent));
    const cap = (song: Song) => {
      const grant = bindings.get(song.communityId);
      if (grant) song.deadlineMs = Math.min(song.deadlineMs, grant.until);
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
