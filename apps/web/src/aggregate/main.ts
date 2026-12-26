import { button, el, icon, link } from "./elements.ts";
import {
  communityPath, edition, listsSong, nextDeadline, Renewal, route, samePost, songPath, target, track,
  type Action, type Page,
} from "./library.ts";
import { canConfirm, checkpoint, communitiesOf, observe, restrict } from "./permissions.ts";
import { makePlayer } from "./player.ts";
import { view } from "./views.ts";
import { ApiError, ExpiredRead, now, reportUrl, suspend, type Options } from "./transport.ts";

const header = el("header", "masthead");
const brand = link("#/songs", "brand", "Pirate");
brand.prepend(icon("flag"));
const nav = el("nav");
const songs = link("#/songs", "", "Songs");
const communities = link("#/communities", "", "Communities");
nav.append(songs, communities);
header.append(brand, nav);
const main = el("main");
main.tabIndex = -1;
const notice = el("div", "notice");
notice.role = "status";
const footer = el("footer");
footer.append(el("span", "", "Pirate · MegaETH Testnet"));
if (reportUrl) {
  const report = link(reportUrl, "", "Report content");
  report.rel = "noopener noreferrer";
  report.referrerPolicy = "no-referrer";
  footer.append(report);
}

let hash = "";
let page: Page | undefined;
let request: AbortController | undefined;
let pending: Action | undefined;
const vetoed = new WeakSet<AbortController>();
let previous: string[] = [];
const renewal = new Renewal();
let deferredWindow: Pick<Options, "cursor" | "snapshotExpiresAtMs"> | undefined;
let membership: { cursor: string; paths: Set<string> } | undefined;
let expiry = Infinity;
let floor = 0;
let active = false;
let timer = 0;
let wall = 0;
let mono = 0;

function unchanged(before: Page, after: Page, action: Action, time: number) {
  const old = target(before, action, time);
  const fresh = target(after, action, time);
  return old && fresh && old.url === fresh.url && old.key === fresh.key ? fresh.url : null;
}

function cancelRead() {
  request?.abort();
  request = undefined;
  pending = undefined;
}

function unavailable() {
  cancelRead();
  membership = undefined;
  player.stop();
  suspend();
  clearPage();
  status("Couldn’t refresh the library. Check your connection and retry.", true);
}

function editionChanged() {
  cancelRead();
  clearPage();
  status("This edition has changed. Return to Songs to find the latest recording.");
  main.append(link("#/songs", "primary", "Back to Songs"));
}

const player = makePlayer(clock, (previousTrack, time, result) => {
  if (result === 503 || result === 0) return unavailable();
  const song = previousTrack.song;
  if (result instanceof ExpiredRead) {
    if (pending && request && page && "item" in page && page.item.communityId === song.communityId) {
      vetoed.add(request);
    }
    return;
  }
  const detail = typeof result === "number" ? undefined : result;
  const fresh = detail?.item.kind === "song" ? detail.item : undefined;
  // A post can shorten a shared grant or remove a scoped credit on another
  // screen. Leave a pending read alive so a 404 or 503 still takes effect.
  if (detail && page && communitiesOf(page).some(c => c.communityId === song.communityId)) {
    const valid = restrict(page, time);
    if (!valid) {
      if (request) vetoed.add(request);
      if ("items" in page) paint(time);
      else {
        clearPage();
        status("Checking updated community details…");
      }
      if (!request) void load();
      return;
    }
    if (!samePost(hash, song) && !listsSong(hash, song)) {
      // Rebuild from the view's own remaining grants, including pictures and counts.
      paint(time);
      renewal.schedule(time, expiry, true);
    }
  }
  const replaced = !!fresh && edition(fresh) !== edition(song);
  const revoked = !fresh?.mediaUrl || replaced;
  if (samePost(hash, song) && route(hash)) {
    if (!detail || !fresh) {
      cancelRead();
      clearPage();
      status("This song is no longer available.", true);
      return;
    }
    if (hash !== songPath(song) && hash !== edition(fresh)) return editionChanged();
    if (detail.snapshot.evaluatedAtMs < floor && !revoked) return;
    if (revoked && (!page || replaced || detail.snapshot.evaluatedAtMs < floor)) {
      cancelRead();
      clearPage();
      floor = Math.max(floor, detail.snapshot.evaluatedAtMs);
      void load();
      return;
    }
    // A successful player read must not cancel a detail read that could reveal
    // a withdrawal. It can veto an action, but can never authorize one.
    if (!page) {
      floor = Math.max(floor, detail.snapshot.evaluatedAtMs);
      return;
    }
    if (!restrict(detail, time)) return;
    if (revoked) cancelRead();
    else if (request && pending && !unchanged(page, detail, pending, time)) vetoed.add(request);
    accept(detail, time);
    return;
  }

  if (!listsSong(hash, song)) return;
  // The first page or a successor can still be in flight with no installed rows.
  // On withdrawal, invalidate that read even if the row isn't on screen.
  const restricted = revoked || (!!fresh && (fresh.deadlineMs < song.deadlineMs ||
    (!!song.artworkUrl && !fresh.artworkUrl)));
  if (restricted && request) vetoed.add(request);
  if (page && "items" in page && "authors" in page) {
    const row = page.items.find(s => songPath(s) === songPath(song));
    if (row && (!fresh || edition(row) !== edition(fresh) || (revoked && detail && detail.snapshot.evaluatedAtMs < floor))) {
      page.items = page.items.filter(s => s !== row);
    } else if (row && fresh && detail && detail.snapshot.evaluatedAtMs >= floor) {
      // Only the page reader can extend this row.
      row.deadlineMs = Math.min(row.deadlineMs, fresh.deadlineMs);
      if (!fresh.mediaUrl) row.mediaUrl = null;
      if (!fresh.artworkUrl) row.artworkUrl = null;
      const credit = detail.authors.find(a => a.communityId === row.communityId && a.authorId === row.authorId);
      if (!credit || fresh.authorId !== row.authorId) row.authorId = null;
      else {
        const prior = page.authors.find(a => a.communityId === row.communityId && a.authorId === row.authorId);
        if (prior) {
          prior.deadlineMs = Math.min(prior.deadlineMs, credit.deadlineMs);
          prior.displayName = credit.displayName;
        }
      }
    }
    if (row || (detail && page.communities.some(c => c.communityId === song.communityId))) {
      paint(time);
      renewal.schedule(time, expiry, true);
    }
  }
  if (restricted) floor = Math.max(floor, detail?.snapshot.evaluatedAtMs ?? previousTrack.evaluated);
});
document.getElementById("root")!.replaceChildren(header, notice, main, footer, player.bar);

function status(text: string, retry = false, onRetry: () => void = start) {
  const box = el("section", "status");
  box.role = "status";
  box.append(el("p", "", text));
  if (retry) box.append(button("primary", "Retry", onRetry, "retry"));
  main.replaceChildren(box);
}

function clearPage() {
  page = undefined;
  expiry = Infinity;
  renewal.reset();
  deferredWindow = undefined;
  notice.textContent = "";
  main.replaceChildren();
}

function paint(time: number) {
  if (!page) return;
  const source = page;
  const focus = document.activeElement;
  const key = focus instanceof HTMLElement && main.contains(focus)
    ? focus.dataset.key ?? focus.getAttribute("href") : null;
  const content = view(page, time, {
    play: item => {
      if (clock() !== null && page === source) player.play(item);
    },
    open: action => {
      const t = clock();
      if (t !== null && page === source && !pending && target(source, action, t)) void load(action);
    },
    previous: previous.length > 0,
    move: next => {
      if (clock() === null || page !== source || !("items" in source)) return;
      const cursor = next ? source.nextCursor : previous.pop();
      if (!cursor) return;
      if (next) previous.push(source.pageCursor);
      void load(undefined, cursor);
    },
    checking: !!pending,
  });
  main.replaceChildren(content);
  player.syncButtons();
  if (key) {
    const options = main.querySelectorAll<HTMLElement>("a, button");
    Array.from(options).find(node => (node.dataset.key ?? node.getAttribute("href")) === key)
      ?.focus({ preventScroll: true });
  }
  expiry = nextDeadline(page, time);
}

// Omission is evidence of withdrawal only in a renewal of the same window.
// Keep just scoped paths across expiry until the next window is validated.
function reconcilePlayer(value: Page, time: number) {
  const playing = player.current();
  if (!playing) return;
  const song = playing.song;
  const prior = "items" in value && membership?.cursor === value.pageCursor ? membership.paths : undefined;
  if ("authors" in value) {
    const match = "items" in value ? value.items.find(s => songPath(s) === songPath(song)) :
      value.item.kind === "song" && songPath(value.item) === songPath(song) ? value.item : null;
    if (match) {
      if (edition(match) !== edition(song) || !match.mediaUrl) player.stop();
      else if (playing.evaluated <= value.snapshot.evaluatedAtMs) {
        player.adopt(track(value, match), time, "items" in value ? "list" : "post");
      }
    } else if (prior?.has(songPath(song))) {
      player.stop("This recording is no longer available.");
    }
  } else {
    if (prior?.has(communityPath(song)) && !communitiesOf(value).some(c => c.communityId === song.communityId)) {
      player.stop();
    }
  }
}

function accept(value: Page, time: number) {
  if ("item" in value && value.item.kind === "song") {
    const pin = edition(value.item);
    if (hash === songPath(value.item)) {
      history.replaceState(null, "", pin);
      hash = pin;
    } else if (hash !== pin) {
      return editionChanged();
    }
  }
  if ("items" in value) {
    const paths = "authors" in value ? value.items.map(songPath) : value.items.map(communityPath);
    membership = { cursor: value.pageCursor, paths: new Set(paths) };
  }
  floor = value.snapshot.evaluatedAtMs;
  page = value;
  paint(time);
  renewal.schedule(time, expiry);
}

function handoff(url: string) {
  const anchor = link(url, "", "");
  anchor.target = "_top";
  anchor.rel = "noopener noreferrer";
  anchor.referrerPolicy = "no-referrer";
  anchor.click();
}

function deferRead(time: number, action: boolean, options?: Options) {
  pending = undefined;
  if (page) paint(time);
  else {
    if (options?.cursor) {
      deferredWindow = { cursor: options.cursor, snapshotExpiresAtMs: options.snapshotExpiresAtMs };
    }
    status("Refreshing…", true);
  }
  if (action) notice.textContent = "The check expired. Review the details and try again.";
  renewal.defer(true);
}

type Retry = { conflict?: boolean; invalidated?: boolean };

function refreshConflict(retry: Retry, time: number, options: Options) {
  // Resolve the active route without carrying the click through a binding change.
  pending = undefined;
  if (retry.conflict) clearPage();
  else if (page) {
    if (restrict(page, time) || "items" in page) paint(time);
    else clearPage();
  }
  // Next and Previous have already moved the history. Replay only the requested
  // window, even when there isn't an installed page to supply its cursor.
  if (options.cursor) {
    deferredWindow = { cursor: options.cursor, snapshotExpiresAtMs: options.snapshotExpiresAtMs };
  }
  if (retry.conflict) status("Community details changed. Try again.", true, () => void load());
  else void load(undefined, undefined, { ...retry, conflict: true });
}

async function load(action?: Action, cursor?: string, retry: Retry = {}) {
  const read = route(hash);
  if (!active || !read || hash !== location.hash) return;
  request?.abort();
  const controller = new AbortController();
  request = controller;
  const sent = checkpoint();
  const before = page;
  const options: Options = { ...deferredWindow, signal: controller.signal };
  deferredWindow = undefined;
  const playing = player.current();
  const minimum = playing && samePost(hash, playing.song) ? Math.max(floor, playing.evaluated) : floor;
  if (minimum) options.minEvaluatedAtMs = minimum;
  if (before && "items" in before && !options.cursor) {
    options.cursor = cursor ?? before.pageCursor;
    options.snapshotExpiresAtMs = before.snapshotExpiresAtMs;
  }
  pending = action;
  try {
    if (!before || cursor) {
      if (cursor) clearPage();
      status("Loading…");
      main.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    } else if (action) {
      notice.textContent = "";
      paint(now());
    }
    const result = await read(options);
    let time = clock();
    if (controller.signal.aborted || time === null) return;
    if ("items" in result && time >= result.snapshotExpiresAtMs) throw new ApiError(409);
    if (time >= result.snapshot.deadlineMs || ("item" in result && time >= result.item.deadlineMs)) {
      return deferRead(time, !!action, options);
    }
    observe(result, sent);
    // Even a page that needs a fresh read can restrict an independent player.
    for (const c of communitiesOf(result)) player.limit(c, time);
    if (("items" in result && vetoed.has(controller)) || !restrict(result, time, sent)) {
      return refreshConflict(retry, time, options);
    }
    reconcilePlayer(result, time);
    // A concurrent player check may return a withdrawal after this click read.
    // Wait for that one check, without chaining more requests or retrying an action.
    const current = player.current();
    const overlap = action && before && "item" in before && current &&
      before.item.communityId === current.song.communityId &&
      unchanged(before, result, action, time) && canConfirm(before, result, sent, action === "lottery") && player.checking();
    if (overlap) {
      // Apply shorter deadlines and lost credits while waiting for the other read.
      if (page) {
        if (!restrict(page, time)) return refreshConflict(retry, time, options);
        paint(time);
      }
      await overlap;
      time = clock();
      if (controller.signal.aborted || time === null) return;
      if (!restrict(result, time, sent)) return refreshConflict(retry, time, options);
      if (!page) {
        status("This page needs a fresh check.", true);
        return;
      }
    }
    if (time >= result.snapshot.deadlineMs || ("item" in result && time >= result.item.deadlineMs)) {
      return deferRead(time, !!action, options);
    }
    if (result.snapshot.evaluatedAtMs < floor) {
      // An overlapping post check advanced the detail while we were waiting.
      if ("item" in result && result.item.kind === "song" && hash !== songPath(result.item) &&
          hash !== edition(result.item)) return editionChanged();
      pending = undefined;
      if (page) {
        paint(time);
        if (action) notice.textContent = "The song was refreshed. Check the details and try again.";
      } else status("Couldn’t refresh this page.", true);
      return;
    }
    pending = undefined;
    accept(result, time);
    if (action && before) {
      const atClick = clock();
      if (controller.signal.aborted || atClick === null || page !== result) return;
      const url = unchanged(before, result, action, atClick);
      if (url && !vetoed.has(controller) && canConfirm(before, result, sent, action === "lottery")) handoff(url);
      else notice.textContent = "The destination or availability changed. Check the details before continuing.";
    }
  } catch (error) {
    if (controller.signal.aborted || hash !== location.hash) return;
    if (error instanceof ExpiredRead) {
      const time = clock();
      if (!controller.signal.aborted && time !== null) deferRead(time, !!action, options);
      return;
    }
    const code = error instanceof ApiError ? error.status : 0;
    if (!code || code === 503) return unavailable();
    clearPage();
    if (code === 409 && !retry.invalidated && (hash === "#/communities" || hash.endsWith("/songs"))) {
      previous = [];
      membership = undefined;
      void load(undefined, undefined, { ...retry, invalidated: true });
      return;
    }
    const playingNow = player.current();
    if (playingNow) {
      const community = communityPath(playingNow.song);
      if (samePost(hash, playingNow.song) || (code === 404 && (hash === community || hash === community + "/songs"))) {
        player.stop();
      }
    }
    status(code === 404 ? "This page is no longer available." : code === 429 ?
      "The library is busy. Try again shortly." : "Couldn’t load this page. Check your connection and retry.", true);
  } finally {
    if (controller === request) {
      request = undefined;
      pending = undefined;
      clock();
    }
  }
}

function pause() {
  active = false;
  membership = undefined;
  window.clearTimeout(timer);
  suspend();
  cancelRead();
  player.stop();
  clearPage();
  status(navigator.onLine ? "Listening paused." : "You’re offline.", true);
}

// Recheck both clocks on input, response, media and timer events. Never allow a
// pre-sleep request to restore data, even if the monotonic clock stopped ticking.
function clock(): number | null {
  if (!active) return null;
  const w = Date.now();
  const m = performance.now();
  if (document.hidden || !navigator.onLine || !Number.isFinite(w + m) ||
      m < mono || w < wall || m - mono > 3000 || Math.abs((w - wall) - (m - mono)) > 500) {
    pause();
    if (!document.hidden && navigator.onLine && Number.isFinite(w + m)) start();
    return null;
  }
  wall = w;
  mono = m;
  if (location.hash !== hash) {
    navigate();
    return clock();
  }
  let time: number;
  try {
    time = now();
  } catch {
    pause();
    return null;
  }
  const nextPlayer = player.tick(time);
  if (page && time >= expiry) {
    const invalid = time >= page.snapshot.deadlineMs || ("item" in page && time >= page.item.deadlineMs);
    const restart = "items" in page && time >= page.snapshotExpiresAtMs;
    if (invalid || restart) {
      const retained = !restart && "items" in page ? {
        cursor: page.pageCursor, snapshotExpiresAtMs: page.snapshotExpiresAtMs,
      } : undefined;
      if (restart) {
        previous = [];
        membership = undefined;
      }
      clearPage();
      if (!request) deferredWindow = retained;
      status("Refreshing…");
    } else {
      paint(time);
    }
    if (!request) renewal.defer();
  }
  if (!request && renewal.due(time, expiry)) void load();
  const wake = Math.min(time + 500, expiry, nextPlayer, request ? Infinity : renewal.wake(time));
  window.clearTimeout(timer);
  timer = window.setTimeout(clock, Math.max(0, wake - time));
  return time;
}

function navigate() {
  cancelRead();
  membership = undefined;
  previous = [];
  if (!location.hash) history.replaceState(null, "", "#/songs");
  if (hash !== location.hash) floor = 0;
  hash = location.hash;
  clearPage();
  for (const tab of [songs, communities]) tab.removeAttribute("aria-current");
  const read = route(hash);
  if (!read) {
    document.title = "Pirate · Page unavailable";
    status("Page not found. Choose Songs or Communities.");
    return;
  }
  const directory = hash === "#/communities" || (!!hash && !hash.endsWith("/songs") && !hash.includes("/p/"));
  document.title = directory ? "Pirate · Communities" : "Pirate · Songs";
  (directory ? communities : songs).setAttribute("aria-current", "page");
  void load();
}

function start() {
  if (document.hidden || !navigator.onLine) return pause();
  wall = Date.now();
  mono = performance.now();
  if (!Number.isFinite(wall + mono)) return pause();
  active = true;
  navigate();
  clock();
}

function resume() {
  if (!active) start();
  else clock();
}

window.addEventListener("hashchange", resume);
window.addEventListener("popstate", resume);
window.addEventListener("pagehide", pause);
window.addEventListener("pageshow", resume);
window.addEventListener("offline", pause);
window.addEventListener("online", resume);
document.addEventListener("freeze", pause);
document.addEventListener("resume", resume);
document.addEventListener("visibilitychange", () => document.hidden ? pause() : resume());
start();
