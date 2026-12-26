import type { FeedItem, Song } from "../../../../packages/public-api/contract.ts";
import { button, el, icon, link } from "./elements.ts";
import {
  communityPath, edition, isList, listsSong, livePath, nextDeadline, pageDeadline, Renewal, route, samePost, songPath, target, track,
  type Action, type Page,
} from "./library.ts";
import {
  canConfirm, checkpoint, withdrawCredit, communitiesOf, limitSnapshot, readExpired, observe, restrict, type Loss,
} from "./permissions.ts";
import { inlinePlayer } from "./inline.ts";
import { WindowMembership } from "./window-membership.ts";
import { makePlayer } from "./player.ts";
import { practiceClick } from "./practice.ts";
import { createDetailBar } from "./share.ts";
import { view } from "./views.ts";
import { ApiError, ExpiredRead, now, origin, post, reportUrl, suspend, type Options } from "./transport.ts";

// Read the server pin before handling any fragment. A shared page never
// carries preview text into the interactive client or its history entries.
function enterSharedPage(root: HTMLElement) {
  const initial = root.dataset.initialRoute;
  if (initial === undefined) return;
  delete root.dataset.initialRoute;
  for (const tag of document.head.querySelectorAll('meta[property^="og:"], link[rel="canonical"]')) tag.remove();
  const path = "#" + location.pathname;
  const matches = path.includes("/p/") ? initial.startsWith(path + "/r/") : initial === path;
  // Only a matching pin is an entry point. The ordinary hash router then
  // validates every response against that edition, including after reload.
  const valid = location.origin === origin && matches && route(initial);
  history.replaceState(null, "", valid ? "/" + initial : "/#/unavailable");
}

const root = document.getElementById("root")!;
enterSharedPage(root);
const header = el("header", "masthead");
const brand = link("#/feed", "brand", "Pirate");
brand.prepend(icon("flag"));
const nav = el("nav");
const feed = link("#/feed", "", "For You");
const songs = link("#/songs", "", "Songs");
const communities = link("#/communities", "", "Communities");
nav.append(feed, songs, communities);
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
let readFinished = Promise.resolve();
let cardCheck: ReturnType<typeof practiceClick>;
const vetoed = new WeakSet<AbortController>();
let previous: string[] = [];
const renewal = new Renewal();
let deferredWindow: Pick<Options, "cursor" | "snapshotExpiresAtMs"> | undefined;
const membership = new WindowMembership();
let expiry = Infinity;
let floor = 0;
let active = false;
let timer = 0;
let wall = 0;
let mono = 0;

function actionScope(value: Page) {
  if ("item" in value) return value.item.communityId;
  if ("authors" in value) return value.profile?.communityId;
}

function unchanged(before: Page, after: Page, action: Action, time: number) {
  const old = target(before, action, time);
  const fresh = target(after, action, time);
  return old && fresh && old.url === fresh.url && old.key === fresh.key ? fresh.url : null;
}

function cancelRead() {
  cardCheck?.controller.abort();
  cardCheck = undefined;
  request?.abort();
  request = undefined;
  pending = undefined;
}

// A list may contain every community. Its pending answer must not restore
// any missing row. A card check reads just one post, so use the displayed
// offer itself to decide whether the click can survive each update.
function vetoPageRead() {
  if (request && request !== cardCheck?.controller) vetoed.add(request);
}

function unavailable() {
  cancelRead();
  membership.leave();
  player.reset();
  suspend();
  clearPage();
  status("Couldn’t refresh the library. Check your connection and retry.", true);
}

function editionChanged() {
  cancelRead();
  clearPage();
  const isVideo = feed.hasAttribute("aria-current");
  status(isVideo ? "This video has changed. Return to For You to find the current edition." :
    "This edition has changed. Return to Songs to find the latest recording.");
  main.append(isVideo ? link("#/feed", "primary", "Back to For You") : link("#/songs", "primary", "Back to Songs"));
}

function applyLoss({ evidence, upper, sent, detached }: Loss, time: number) {
  // An expired or detached response can only remove or shorten accepted data.
  // Never install its content or adopt its track.
  upper = Math.max(time, upper);
  cardCheck?.observe(evidence, time, upper);
  observe(evidence, sent, { time, upper, detached });
  const deadline = time + (evidence.snapshot.deadlineMs - upper);
  const missing = membership.removeMissing(evidence, page, player.current());
  if (missing || time >= deadline) player.stop();
  else player.limit(time, deadline);
  if (!page) return;
  page.snapshot.deadlineMs = Math.min(page.snapshot.deadlineMs, deadline);
  if (time >= page.snapshot.deadlineMs || (!restrict(page, time) && !!actionScope(page))) {
    clearForRenewal(time);
  } else {
    paint(time);
    renewal.schedule(time, expiry, true);
  }
}

const player = makePlayer(clock, (previousTrack, time, result) => {
  if (result === 503 || result === 0) return unavailable();
  const song = previousTrack.song;
  if (typeof result !== "number" && "evidence" in result) {
    const global = result.evidence.snapshot.deadlineMs <= Math.max(time, result.upper);
    const affected = global || samePost(hash, song) || listsSong(hash, song) ||
      (page && communitiesOf(page).some(c => c.communityId === song.communityId));
    if (affected && (!result.detached || pending)) vetoPageRead();
    const refresh = affected && page && !request;
    applyLoss(result, time);
    if (refresh && (!result.detached || !page) && !request && route(hash)) renewal.defer(true);
    return;
  }
  const detail = typeof result === "number" ? undefined : result;
  const fresh = detail?.item.kind === "song" ? detail.item : undefined;
  if (fresh && samePost(hash, song) && hash !== songPath(song) && hash !== edition(fresh)) {
    // Both editions read the same post URL. The route may already have
    // observed a replacement or withdrawal that this player check predates.
    if (request) {
      vetoed.add(request);
      clearPage();
      status("Checking song availability…");
      return;
    }
    return editionChanged();
  }
  // A post can shorten a shared grant or remove a scoped credit on another
  // screen. Leave a pending read alive so a 404 or 503 still takes effect.
  if (detail && page && communitiesOf(page).some(c => c.communityId === song.communityId)) {
    const valid = restrict(page, time);
    if (!valid) {
      vetoPageRead();
      if (!actionScope(page)) paint(time);
      // A profile can lose its display grant while its page window
      // remains valid. Keep the cursor and Previous history together.
      else clearForRenewal(time);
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
    if (detail.snapshot.evaluatedAtMs < floor && !revoked) return;
    if (revoked && (!page || replaced || detail.snapshot.evaluatedAtMs < floor)) {
      if (request) vetoed.add(request);
      clearPage();
      floor = Math.max(floor, detail.snapshot.evaluatedAtMs);
      if (request) status("Checking song availability…");
      else void load();
      return;
    }
    // A successful player read must not cancel a detail read that could reveal
    // a withdrawal. It can veto an action, but can never authorize one.
    if (!page) {
      floor = Math.max(floor, detail.snapshot.evaluatedAtMs);
      return;
    }
    if (!restrict(detail, time)) return;
    if (request && pending && (revoked || !unchanged(page, detail, pending, time))) vetoed.add(request);
    accept(detail, time);
    return;
  }

  // A withdrawn backing post also withdraws the clip. A concurrent
  // response that started before the loss cannot reinstate it.
  if (!detail && result === 404) {
    const backed = (item: FeedItem) =>
      item.kind === "video" && item.communityId === song.communityId && item.backingSongPostId === song.postId;
    // An unrelated song or video still needs the normal click recheck.
    // Its own API result can confirm the community after this 404.
    if (request && hash.startsWith(communityPath(song) + "/p/") &&
        (!page || ("authors" in page && "item" in page && backed(page.item)))) vetoed.add(request);
    if (page && "authors" in page) {
      if ("items" in page) page.items = page.items.filter(item => !backed(item));
      else if (backed(page.item)) {
        clearPage();
        status("This video is no longer available.", true);
        return;
      }
    }
  }
  if (!listsSong(hash, song)) return;
  // The first page or a successor can still be in flight with no installed rows.
  // On withdrawal, invalidate that read even if the row isn't on screen.
  const restricted = revoked || (!!fresh && (fresh.deadlineMs < song.deadlineMs ||
    (!!song.artworkUrl && !fresh.artworkUrl)));
  if (restricted) vetoPageRead();
  if (page && "items" in page && "authors" in page) {
    const row = page.items.find(s => s.kind === "song" && songPath(s) === songPath(song));
    if (row?.kind === "song" && (!fresh || edition(row) !== edition(fresh) || (revoked && detail && detail.snapshot.evaluatedAtMs < floor))) {
      page.items = page.items.filter(s => s !== row);
    }
    if (row || page.communities.some(c => c.communityId === song.communityId)) {
      paint(time);
      renewal.schedule(time, expiry, true);
    }
  }
  if (restricted) floor = Math.max(floor, detail?.snapshot.evaluatedAtMs ?? previousTrack.evaluated);
}, (value, time, upper) => cardCheck?.observe(value, time, upper));
const detailBar = createDetailBar(main, clock);
const clips = inlinePlayer(main, clock, () => player.pause());
player.bar.addEventListener("play", () => clips.pause(), true);
root.replaceChildren(header, notice, main, footer, player.bar);

function status(text: string, retry = false, onRetry: () => void = start) {
  const box = el("section", "status");
  box.role = "status";
  box.append(el("p", "", text));
  if (retry) box.append(button("primary", "Retry", onRetry, "retry"));
  clips.stop();
  main.replaceChildren(box);
}

function clearPage() {
  cardCheck?.interrupt();
  clips.stop();
  page = undefined;
  expiry = Infinity;
  renewal.reset();
  deferredWindow = undefined;
  notice.textContent = "";
  main.replaceChildren();
}

function clearForRenewal(time: number) {
  const list = page && "items" in page ? page : undefined;
  clearPage();
  if (list) {
    if (time >= list.snapshotExpiresAtMs) {
      previous = [];
      membership.leave(player.current());
    } else if (!request || request === cardCheck?.controller) {
      deferredWindow = { cursor: list.pageCursor, snapshotExpiresAtMs: list.snapshotExpiresAtMs };
    }
  }
  status("Refreshing…");
}

function paint(time: number) {
  if (!page) return;
  cardCheck?.observe(page, time);
  if (time >= pageDeadline(page)) {
    clearForRenewal(time);
    // A request can still be settling after its last deadline check.
    // The clock waits for it, and accepting a replacement cancels this retry.
    renewal.defer();
    return;
  }
  const source = page;
  const focus = document.activeElement;
  const key = focus instanceof HTMLElement && main.contains(focus)
    ? focus.dataset.key ?? focus.getAttribute("href") : null;
  const content = view(page, time, {
    detailBar,
    play: item => {
      if (clock() !== null && page === source) player.play(item, source.snapshot.deadlineMs);
    },
    watch: item => {
      const t = clock();
      if (t === null || page !== source || t >= item.deadlineMs || !item.mediaUrl) return;
      clips.stop();
      paint(t);
      if (page === source) clips.watch(item, t);
    },
    practice: song => {
      const t = clock();
      if (t !== null && page === source) void practice(source, song, t);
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
    checking: !!pending || !!cardCheck,
    checkingCard: cardCheck?.pin,
  });
  clips.paint(content, page, time);
  player.syncButtons();
  if (focus instanceof HTMLInputElement && main.contains(focus)) {
    focus.focus({ preventScroll: true });
  } else if (key) {
    const options = main.querySelectorAll<HTMLElement>("a, button");
    Array.from(options).find(node => (node.dataset.key ?? node.getAttribute("href")) === key)
      ?.focus({ preventScroll: true });
  }
  expiry = nextDeadline(page, time);
}

function reconcilePlayer(value: Page, time: number) {
  const playing = player.current();
  if (!playing) return;
  if (!("authors" in value) || playing.evaluated > value.snapshot.evaluatedAtMs) return;
  const path = songPath(playing.song);
  const match = "items" in value ? value.items.find(s => s.kind === "song" && songPath(s) === path) :
    value.item.kind === "song" && songPath(value.item) === path ? value.item : null;
  if (match?.kind === "song") player.adopt(track(value, match), time, "items" in value ? "list" : "post");
}

function accept(value: Page, time: number) {
  if ("item" in value && value.item.kind === "live") {
    const pin = livePath(value.item);
    if (hash === pin.slice(0, pin.lastIndexOf("/"))) {
      history.replaceState(null, "", pin);
      hash = pin;
    } else if (hash !== pin) {
      clearPage();
      status("This Live session changed. Return to For You to see the current listing.");
      main.append(link("#/feed", "primary", "Back to For You"));
      return;
    }
  }
  if ("item" in value && (value.item.kind === "video" || value.item.kind === "song")) {
    if (value.item.kind === "video") selectTab(feed);
    const pin = edition(value.item);
    if (hash === songPath(value.item)) {
      history.replaceState(null, "", pin);
      hash = pin;
    } else if (hash !== pin) {
      return editionChanged();
    }
  }
  membership.remember(value, time);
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

// A card click retains the exact window and the offer the visitor saw.
// A list or player answer can veto it. Only a fresh post can authorize it.
async function practice(source: Page, song: Song, time: number) {
  if (pending || cardCheck) return;
  const intent = practiceClick(source, song, time);
  if (!intent) return;
  const { controller, key, url } = intent;
  const { signal } = controller;
  const scope = song.communityId;
  let sent = checkpoint();
  let refresh = false;
  let leaving = false;
  let busy = false;
  cardCheck = intent;
  notice.textContent = "";
  paint(time);
  try {
    // Do not cancel a renewal that may already have observed a withdrawal.
    while (request && !signal.aborted && !intent.interrupted) await readFinished;
    if (signal.aborted || request || intent.interrupted) return;
    request = controller;
    pending = "lottery";
    for (let attempt = 0; attempt < 2; attempt++) {
      const checks = player.pendingChecks(scope);
      if (checks.length) await Promise.all(checks);
      const at = clock();
      if (signal.aborted || at === null) return;
      if (!intent.eligible(page, at)) {
        // A host change can remove this community from the current window.
        // Restore the list under its new binding, never the interrupted click.
        refresh = !!page && "authors" in page && "items" in page &&
          !page.items.some(row => row.kind === "song" && edition(row) === intent.pin);
        return;
      }
      const completed = player.completedChecks(scope);
      const playing = player.current();
      const minimum = playing && songPath(playing.song) === songPath(song) ? Math.max(floor, playing.evaluated) : floor;
      sent = checkpoint();
      const result = await post(scope, song.postId, { signal, minEvaluatedAtMs: minimum });
      const now = clock();
      if (signal.aborted || now === null) return;
      // The view can expire while waiting. Its answer still limits playback,
      // including a media withdrawal after the profile credit expired.
      if (!page || readExpired(result, now, sent)) {
        applyLoss({ evidence: result, upper: now, sent, detached: !page }, now);
        refresh = true;
        return;
      }
      intent.observe(result, now);
      observe(result, sent);
      player.limit(now, result.snapshot.deadlineMs);
      const valid = restrict(result, now, sent);
      const visible = restrict(page, now);
      if (!visible && actionScope(page)) {
        clearForRenewal(now);
        refresh = true;
        return;
      }
      if (valid) reconcilePlayer(result, now);
      paint(now);
      renewal.schedule(now, expiry, true);
      const click = clock();
      if (signal.aborted || click === null || !page) return;
      if (!valid || !intent.eligible(page, click) ||
          target(result, "lottery", click)?.key !== key ||
          !canConfirm(page, result, sent, true)) {
        refresh = true;
        return;
      }
      if (player.pendingChecks(scope).length || completed !== player.completedChecks(scope)) continue;
      leaving = true;
      handoff(url);
      return;
    }
  } catch (error) {
    if (signal.aborted) return;
    const at = clock();
    if (signal.aborted || at === null) return;
    if (error instanceof ExpiredRead) {
      applyLoss({ evidence: error.evidence, upper: error.upper, sent }, at);
    } else if (error instanceof ApiError && error.status === 404) {
      const playing = player.current();
      if (playing && songPath(playing.song) === songPath(song)) player.stop();
      if (page && "items" in page && "authors" in page) {
        page.items = page.items.filter(row => row.communityId !== scope || row.kind === "live" ||
          (row.kind === "song" ? row.postId : row.backingSongPostId) !== song.postId);
      }
    } else if (error instanceof ApiError && error.status === 429) {
      busy = true;
      return;
    } else if (!(error instanceof ApiError) || !error.status || error.status === 503) {
      return unavailable();
    }
    refresh = true;
  } finally {
    if (controller === cardCheck?.controller) {
      cardCheck = undefined;
      if (request === controller) {
        request = undefined;
        pending = undefined;
      }
      const at = clock();
      // The visitor can cancel a slow top-level navigation in the browser.
      // The offer check has finished, so restore the current controls.
      if (at !== null && leaving && !signal.aborted) paint(at);
      if (at !== null && !leaving && !signal.aborted) {
        const reason = busy ? "The library is busy. Try again shortly." :
          "Practice didn’t open. Check the current offer and community before trying again.";
        notice.replaceChildren(el("span", "practice-message", reason),
          button("", "Dismiss", () => notice.replaceChildren()));
        paint(at);
        if ((refresh || !page) && !request) void load();
      }
    }
  }
}

function deferRead(action: boolean, options?: Options) {
  pending = undefined;
  if (!page) {
    if (options?.cursor) {
      deferredWindow = { cursor: options.cursor, snapshotExpiresAtMs: options.snapshotExpiresAtMs };
    }
    status("Refreshing…", true, () => void load());
  }
  if (action) notice.textContent = "The check expired. Review the details and try again.";
  renewal.defer(true);
}

type Retry = { conflict?: boolean; invalidated?: boolean; rechecked?: boolean };

function refreshConflict(retry: Retry, time: number, options: Options) {
  // Resolve the active route without carrying the click through a binding change.
  const interrupted = pending;
  pending = undefined;
  if (retry.conflict) clearPage();
  else if (page) {
    if (restrict(page, time) || !actionScope(page)) paint(time);
    else clearPage();
  }
  if (interrupted) notice.textContent = "The destination or availability changed. Check the details before continuing.";
  // Next and Previous have already moved the history. Replay only the requested
  // window, even when there isn't an installed page to supply its cursor.
  if (options.cursor) {
    deferredWindow = { cursor: options.cursor, snapshotExpiresAtMs: options.snapshotExpiresAtMs };
  }
  if (retry.conflict) status("Community details changed. Try again.", true, () => void load());
  else void load(undefined, undefined, { ...retry, conflict: true });
}

async function load(action?: Action, cursor?: string, retry: Retry = {}): Promise<void> {
  const read = route(hash);
  if (!active || !read || hash !== location.hash) return;
  if (cursor) cancelRead();
  else request?.abort();
  let finishRead!: () => void;
  readFinished = new Promise<void>(resolve => { finishRead = resolve; });
  const controller = new AbortController();
  request = controller;
  const sent = checkpoint();
  const before = page;
  const scope = action && before && actionScope(before);
  const completed = scope ? player.completedChecks(scope) : undefined;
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
  function lost(time: number, { evidence, upper }: Omit<Loss, "sent">) {
    pending = undefined;
    applyLoss({ evidence, upper, sent }, time);
    deferRead(!!action, options);
  }
  try {
    if (!before || cursor) {
      if (cursor) clearPage();
      status("Loading…");
      main.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    } else if (action) {
      notice.textContent = "";
      // Aborting a renewal can cross a deadline after the input check.
      const check = clock();
      if (controller.signal.aborted || check === null) return;
      if (page !== before || !target(before, action, check)) vetoed.add(controller);
      paint(check);
    }
    const result = await read(options);
    let time = clock();
    if (controller.signal.aborted || time === null) return;
    cardCheck?.observe(result, time);
    if ("items" in result && time >= result.snapshotExpiresAtMs) {
      applyLoss({ evidence: result, upper: time, sent }, time);
      throw new ApiError(409);
    }
    if (readExpired(result, time, sent)) return lost(time, { evidence: result, upper: time });
    // A valid removal takes effect before a conflicting positive response
    // is retried. A retry can be slow or never finish.
    if (membership.removeMissing(result, page, player.current())) player.stop();
    observe(result, sent);
    player.limit(time, result.snapshot.deadlineMs);
    const conflict = (at: number) => (vetoed.has(controller) && ("items" in result || result.item.kind === "video")) ||
      !restrict(result, at, sent);
    if (conflict(time)) {
      return refreshConflict(retry, time, options);
    }
    reconcilePlayer(result, time);
    // Audio may already have stopped on this response. Its outstanding
    // permission check can still withdraw the whole song.
    const overlap = action && before && scope &&
      unchanged(before, result, action, time) && canConfirm(before, result, sent, action === "lottery")
      ? player.pendingChecks(scope) : [];
    if (overlap.length) {
      // Apply shorter deadlines and lost credits while waiting for the other read.
      if (page) {
        if (!restrict(page, time)) return refreshConflict(retry, time, options);
        paint(time);
      }
      // A shorter page or playback grant must wake the clock even when the
      // audio is paused and no other event arrives before the deadline.
      if (clock() === null || controller.signal.aborted) return;
      await Promise.all(overlap);
      time = clock();
      if (controller.signal.aborted || time === null) return;
      if (readExpired(result, time, sent)) return lost(time, { evidence: result, upper: time });
      // A player 404 while waiting can remove rows from the installed
      // profile without changing grants on the answer we are holding.
      if (conflict(time)) return refreshConflict(retry, time, options);
      if (!page) {
        status("This page needs a fresh check.", true);
        return;
      }
    }
    if (result.snapshot.evaluatedAtMs < floor) {
      // An overlapping post check advanced the detail while we were waiting.
      if ("item" in result && result.item.kind === "song" && hash !== songPath(result.item) &&
          hash !== edition(result.item)) return editionChanged();
      pending = undefined;
      if (page) {
        paint(time);
        if (action) notice.textContent = "The song was refreshed. Check the details and try again.";
      } else {
        // A newer player result advanced the minimum while the route was
        // loading. Retry the route with that minimum, never the action.
        deferRead(!!action, options);
      }
      return;
    }
    pending = undefined;
    accept(result, time);
    if (action && before) {
      const atClick = clock();
      if (controller.signal.aborted || atClick === null || page !== result) return;
      if (readExpired(result, atClick, sent)) return lost(atClick, { evidence: result, upper: atClick });
      const url = unchanged(before, result, action, atClick);
      if (url && scope && !player.pendingChecks(scope).length &&
          !vetoed.has(controller) && canConfirm(before, result, sent, action === "lottery")) {
        if (!overlap.length && completed === player.completedChecks(scope)) return handoff(url);
        // The target could have been withdrawn while another check finished.
        // Fetch it once more. A second wait requires a new deliberate click.
        if (!retry.rechecked) return void load(action, undefined, { rechecked: true });
      }
      notice.textContent = "The destination or availability changed. Check the details before continuing.";
    }
  } catch (error) {
    if (controller.signal.aborted || hash !== location.hash) return;
    if (error instanceof ExpiredRead) {
      const time = clock();
      if (controller.signal.aborted || time === null) return;
      if (error.status !== 409) return lost(time, error);
      applyLoss({ evidence: error.evidence, upper: error.upper, sent }, time);
    }
    const code = error instanceof ApiError ? error.status : 0;
    if (!code || code === 503) return unavailable();
    // A card waiting for a failed list read must leave its error and
    // pagination recovery to the list, without initiating another read.
    cardCheck?.controller.abort();
    cardCheck = undefined;
    clearPage();
    if (code === 409 && !retry.invalidated && isList(hash)) {
      previous = [];
      membership.leave(player.current());
      void load(undefined, undefined, { ...retry, invalidated: true });
      return;
    }
    const playingNow = player.current();
    if (playingNow) {
      const community = communityPath(playingNow.song);
      if (code === 404 && hash.startsWith(community + "/a/")) {
        withdrawCredit(playingNow.song.communityId, hash.slice(hash.lastIndexOf("/") + 1));
        player.limit(clock() ?? Infinity);
      }
      if (samePost(hash, playingNow.song) || (code === 404 &&
          (hash === community || hash === community + "/songs" || hash.startsWith(community + "/feed")))) {
        player.stop();
      }
    }
    status(code === 404 ? "This page is no longer available." : code === 429 ?
      "The library is busy. Try again shortly." : "Couldn’t load this page. Check your connection and retry.", true);
  } finally {
    finishRead();
    if (controller === request) {
      request = undefined;
      pending = undefined;
    }
    // A conflict retry or cursor restart replaces the request immediately.
    // Its predecessor may still have shortened the visible or playing grant.
    clock();
  }
}

function pause() {
  active = false;
  membership.leave();
  window.clearTimeout(timer);
  suspend();
  cancelRead();
  player.reset();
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
  if (page && limitSnapshot(page) < expiry) {
    expiry = page.snapshot.deadlineMs;
    renewal.schedule(time, expiry, true);
  }
  if (page && (time >= expiry || time >= pageDeadline(page))) {
    paint(time);
    if (page && !request) renewal.defer();
  }
  if (!request && renewal.due(time, expiry)) void load();
  const wake = Math.min(time + 500, expiry, nextPlayer, request ? Infinity : renewal.wake(time));
  window.clearTimeout(timer);
  timer = window.setTimeout(clock, Math.max(0, wake - time));
  return time;
}

function selectTab(selected: HTMLAnchorElement) {
  for (const tab of [feed, songs, communities]) tab.removeAttribute("aria-current");
  selected.setAttribute("aria-current", "page");
  document.title = "Pirate · " + selected.textContent;
}

function navigate() {
  cancelRead();
  membership.leave(player.current());
  previous = [];
  if (!location.hash) history.replaceState(null, "", "#/feed");
  if (hash !== location.hash) floor = 0;
  hash = location.hash;
  clearPage();
  for (const tab of [feed, songs, communities]) tab.removeAttribute("aria-current");
  const read = route(hash);
  if (!read) {
    document.title = "Pirate · Page unavailable";
    status("Page not found. Choose For You, Songs or Communities.");
    return;
  }
  const directory = hash === "#/communities" || /\/c\/0x[0-9a-f]{64}$/.test(hash);
  selectTab(directory ? communities : hash.endsWith("/songs") || hash.includes("/p/") ? songs : feed);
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
