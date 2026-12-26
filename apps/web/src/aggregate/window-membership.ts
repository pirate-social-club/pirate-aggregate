import { communityPath, edition, itemPath, type Page, type Track } from "./library.ts";

type List = Extract<Page, { items: unknown[] }>;

function keys(list: List) {
  return new Set("authors" in list ? list.items.map(itemPath) : list.items.map(communityPath));
}

// Only the same ordinal window can prove removal by omission. Remember
// identifiers for that comparison, never rows, grants or playback URLs.
export class WindowMembership {
  private readonly seen = new Map<string, { expires: number; paths: Set<string> }>();

  remember(value: Page, time: number) {
    for (const [cursor, entry] of this.seen) {
      if (time >= entry.expires) this.seen.delete(cursor);
    }
    if ("items" in value) {
      this.seen.set(value.pageCursor, { expires: value.snapshotExpiresAtMs, paths: keys(value) });
    }
  }

  // A route change discards the list. A window reused while listening can
  // still withdraw the playing edition or its community.
  leave(playing?: Track) {
    if (!playing) return this.seen.clear();
    const paths = [edition(playing.song), communityPath(playing.song)];
    for (const [cursor, entry] of this.seen) {
      entry.paths = new Set(paths.filter(path => entry.paths.has(path)));
      if (!entry.paths.size) this.seen.delete(cursor);
    }
  }

  removeMissing(evidence: Page, view?: Page, playing?: Track) {
    if (!("items" in evidence)) return false;
    const prior = this.seen.get(evidence.pageCursor);
    if (!prior || prior.expires !== evidence.snapshotExpiresAtMs) return false;
    const current = keys(evidence);
    const missing = (path: string) => prior.paths.has(path) && !current.has(path);
    if (view && "items" in view && view.pageCursor === evidence.pageCursor &&
        view.snapshotExpiresAtMs === prior.expires) {
      if ("authors" in view) view.items = view.items.filter(item => !missing(itemPath(item)));
      else view.items = view.items.filter(c => !missing(communityPath(c)));
    }
    // Only an omitted song edition or directory entry can withdraw audio.
    // A credit, a dependent video or a Live item is never a playback key.
    return !!playing && (missing(edition(playing.song)) || missing(communityPath(playing.song)));
  }
}
