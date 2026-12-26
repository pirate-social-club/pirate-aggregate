import { button, el, icon, link } from "./elements.ts";
import {
  edition, nextDeadline, renewAt, route, songPath, target, track, type Action, type Page,
} from "./library.ts";
import { makePlayer } from "./player.ts";
import { view } from "./views.ts";
import { ApiError, now, reportUrl, suspend, type Options } from "./transport.ts";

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
let previous: string[] = [];
let refresh = Infinity;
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

const player = makePlayer(clock, (path, time, detail) => {
  if (!page || (detail && detail.snapshot.evaluatedAtMs < floor)) return;
  if (hash === path) {
    // A concurrent playback check can revoke an intent, but cannot authorize navigation.
    if (detail && pending && unchanged(page, detail, pending, time)) {
      accept(detail, time);
      return;
    }
    request?.abort();
    request = undefined;
    pending = undefined;
    if (detail) accept(detail, time);
    else {
      clearPage();
      status("Couldn’t refresh this song.", true);
    }
  } else if ("items" in page && "authors" in page) {
    const row = page.items.find(s => songPath(s) === path);
    if (!row) return;
    const fresh = detail?.item;
    if (!fresh || fresh.kind !== "song" || edition(row) !== edition(fresh)) {
      page.items = page.items.filter(s => s !== row);
    } else {
      // Apply new restrictions immediately. Only the page reader can extend this row.
      row.deadlineMs = Math.min(row.deadlineMs, fresh.deadlineMs);
      if (!fresh.mediaUrl) row.mediaUrl = null;
      if (!fresh.artworkUrl) row.artworkUrl = null;
      const credit = detail?.authors.find(a => a.communityId === row.communityId && a.authorId === row.authorId);
      if (!credit || fresh.authorId !== row.authorId) row.authorId = null;
      else {
        const prior = page.authors.find(a => a.communityId === row.communityId && a.authorId === row.authorId);
        if (prior) {
          prior.deadlineMs = Math.min(prior.deadlineMs, credit.deadlineMs);
          prior.displayName = credit.displayName;
        }
      }
    }
    paint(time);
    refresh = Math.min(refresh, renewAt(time, expiry));
  }
});
document.getElementById("root")!.replaceChildren(header, notice, main, footer, player.bar);

function status(text: string, retry = false) {
  const box = el("section", "status");
  box.role = "status";
  box.append(el("p", "", text));
  if (retry) box.append(button("primary", "Retry", start, "retry"));
  main.replaceChildren(box);
}

function clearPage() {
  page = undefined;
  expiry = refresh = Infinity;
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

function accept(value: Page, time: number) {
  const playing = player.current();
  if (playing && playing.evaluated <= value.snapshot.evaluatedAtMs) {
    const path = songPath(playing.song);
    if ("authors" in value) {
      const match = "items" in value ? value.items.find(s => songPath(s) === path) :
        value.item.kind === "song" && songPath(value.item) === path ? value.item : null;
      if (match) player.adopt(track(value, match), time, true);
      else if ("items" in value && page && "items" in page && "authors" in page &&
          page.pageCursor === value.pageCursor && page.items.some(s => songPath(s) === path)) {
        player.stop("This recording is no longer available.");
      }
    } else {
      const id = playing.song.communityId;
      const community = "items" in value ? value.items.find(c => c.communityId === id) : value.item;
      if (community?.communityId === id && !community.discoveryFresh) player.stop();
    }
  }
  floor = value.snapshot.evaluatedAtMs;
  page = value;
  paint(time);
  refresh = renewAt(time, expiry);
}

function handoff(url: string) {
  const anchor = link(url, "", "");
  anchor.target = "_top";
  anchor.rel = "noopener noreferrer";
  anchor.referrerPolicy = "no-referrer";
  anchor.click();
}

async function load(action?: Action, cursor?: string) {
  const read = route(hash);
  if (!active || !read || hash !== location.hash) return;
  request?.abort();
  const controller = new AbortController();
  request = controller;
  const before = page;
  const options: Options = { signal: controller.signal };
  const playing = player.current();
  const minimum = playing && hash === songPath(playing.song) ? Math.max(floor, playing.evaluated) : floor;
  if (minimum) options.minEvaluatedAtMs = minimum;
  if (before && "items" in before) {
    options.cursor = cursor ?? before.pageCursor;
    options.snapshotExpiresAtMs = before.snapshotExpiresAtMs;
  }
  pending = action;
  try {
    if (!before || cursor) {
      clearPage();
      status("Loading…");
      main.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    } else if (action) {
      notice.textContent = "";
      paint(now());
    }
    const result = await read(options);
    const time = clock();
    if (controller.signal.aborted || time === null) return;
    if (result.snapshot.evaluatedAtMs < floor || time >= result.snapshot.deadlineMs ||
        ("items" in result && time >= result.snapshotExpiresAtMs) ||
        ("item" in result && time >= result.item.deadlineMs)) throw new Error("Expired page");
    pending = undefined;
    accept(result, time);
    if (action && before) {
      const atClick = clock();
      if (controller.signal.aborted || atClick === null || page !== result) return;
      const url = unchanged(before, result, action, atClick);
      if (url) handoff(url);
      else notice.textContent = "The destination or availability changed. Check the details before continuing.";
    }
  } catch (error) {
    if (controller.signal.aborted || hash !== location.hash) return;
    const code = error instanceof ApiError ? error.status : 0;
    clearPage();
    if (code === 409 && options.cursor) {
      previous = [];
      void load();
      return;
    }
    const playingNow = player.current();
    if (!code || code === 503 || (playingNow && hash === songPath(playingNow.song))) player.stop();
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
  window.clearTimeout(timer);
  suspend();
  request?.abort();
  request = undefined;
  pending = undefined;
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
    clock();
    return null;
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
      if (restart) previous = [];
      clearPage();
      status("Refreshing…");
      if (!request) void load();
    } else {
      paint(time);
    }
  }
  if (page && !request && time >= refresh) void load();
  const wake = Math.min(time + 500, expiry, nextPlayer, request ? Infinity : refresh);
  window.clearTimeout(timer);
  timer = window.setTimeout(clock, Math.max(0, wake - time));
  return time;
}

function navigate() {
  request?.abort();
  request = undefined;
  pending = undefined;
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
