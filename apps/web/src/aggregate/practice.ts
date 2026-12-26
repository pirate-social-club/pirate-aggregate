import { edition, pageDeadline, target, type Page, type Song } from "./library.ts";

// One deliberate click. A later response may restore a card but can never
// undo an interruption or lengthen the lifetime of this click.
export function practiceClick(source: Page, song: Song, time: number) {
  if (!("items" in source) || !("authors" in source) || !song.openDraw) return;
  const pin = edition(song);
  const shown = target(source, "lottery", time, pin);
  if (!shown) return;
  const { key, url } = shown;
  const { pageCursor, snapshotExpiresAtMs } = source;
  const { communityId, postId } = song;
  const label = source.communities.find(c => c.communityId === communityId)?.display?.name;
  let end = Math.min(pageDeadline(source), song.deadlineMs, song.openDraw.deadlineMs, song.openDraw.cutoffAtMs);
  let interrupted = false;
  const interrupt = () => { interrupted = true; };

  // Inspect each answer before playback or display can discard it as old.
  // Upper may include transit time which a rejected read cannot add to the clock.
  function observe(value: Page, at: number, upper = at) {
    if (interrupted) return;
    function cap(...deadlines: number[]) {
      end = Math.min(end, Math.min(...deadlines) - Math.max(0, upper - at));
      if (at >= end) interrupt();
    }
    cap(value.snapshot.deadlineMs);
    if (!("authors" in value)) return;
    if ("items" in value) {
      if (value.pageCursor !== pageCursor || value.snapshotExpiresAtMs !== snapshotExpiresAtMs) return interrupt();
      const row = value.items.find(item => item.kind === "song" && edition(item) === pin);
      if (row?.kind !== "song" || !row.openDraw || target(value, "lottery", upper, pin)?.key !== key) return interrupt();
      cap(pageDeadline(value), row.deadlineMs, row.openDraw.deadlineMs);
      return;
    }
    const item = value.item;
    if (item.communityId !== communityId) return;
    const c = value.communities[0];
    cap(c.deadlineMs);
    if (item.postId === postId) {
      if (item.kind !== "song" || !item.openDraw || target(value, "lottery", upper)?.key !== key) return interrupt();
      cap(item.deadlineMs, item.openDraw.deadlineMs);
    } else {
      // Another song can disprove the binding or account for every open
      // offer. Its individual cutoff never limits this song.
      if (c.display?.name !== label || !c.httpsVerified || !c.discoveryFresh || c.canonicalOrigin !== new URL(url).origin ||
          !c.features?.karaoke || !c.features.rewards || c.openDrawCount === 0 ||
          (c.openDrawCount === 1 && item.kind === "song" && item.openDraw)) interrupt();
    }
  }

  function eligible(page: Page | undefined, at: number) {
    if (!page || !("items" in page) || !("authors" in page)) return false;
    observe(page, at);
    return !interrupted;
  }

  return { controller: new AbortController(), pin, key, url, observe, eligible, interrupt,
    get interrupted() { return interrupted; } };
}
