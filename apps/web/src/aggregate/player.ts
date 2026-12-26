import { art, button, el, icon, link, playIcon } from "./elements.ts";
import { supersededPlayback } from "./edition-grants.ts";
import { artist, edition, Renewal, title, track, trackDeadline, type Page, type Track } from "./library.ts";
import { checkpoint, readExpired, limitTrack, observe, restrict, type Loss } from "./permissions.ts";
import { ApiError, ExpiredRead, origin, post } from "./transport.ts";
import type { PostDetail } from "../../../../packages/public-api/contract.ts";

function timestamp(seconds: number) {
  return Math.floor(seconds / 60) + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");
}

export function makePlayer(clock: () => number | null,
  changed: (previous: Track, time: number, result: PostDetail | number | Loss) => void,
  checkIntent: (value: Page, time: number, upper?: number) => void) {
  const bar = el("aside", "player");
  bar.hidden = true;
  bar.dataset.testid = "player";
  bar.setAttribute("aria-label", "Music player");
  const body = el("div", "deck");
  const label = link("#/songs", "playing", "");
  const info = el("div", "byline");
  const name = el("bdi", "name clip");
  const performer = el("bdi", "artist clip");
  const message = el("span", "player-message");
  message.role = "status";
  info.append(name, performer, message);
  const toggle = button("toggle", "", toggleAudio, "toggle");
  const seek = el("input");
  seek.type = "range";
  seek.dataset.testid = "seek";
  seek.setAttribute("aria-label", "Seek");
  seek.min = "0";
  seek.step = "0.1";
  const elapsed = el("span", "elapsed");
  const duration = el("span", "duration");
  const timeline = el("div", "timeline");
  timeline.append(elapsed, seek, duration);
  const close = button("close", "", () => stop());
  close.setAttribute("aria-label", "Close player");
  close.append(icon("close"));
  body.append(label, toggle, timeline, close);
  bar.append(body);

  let current: Track | undefined;
  let audio: HTMLAudioElement | undefined;
  let request: AbortController | undefined;
  let capped: AbortController | undefined;
  const checks = new Map<AbortController, { communityId: string; done: Promise<void> }>();
  const completed = new Map<string, number>();
  const completedChecks = (communityId: string) => completed.get(communityId) ?? 0;
  const renewal = new Renewal();
  let expiry = Infinity;
  let attempt = 0;

  function syncButtons() {
    const playing = current && audio && !audio.paused ? edition(current.song) : null;
    if (current) playIcon(toggle, !!playing, title(current.song));
    document.querySelectorAll<HTMLButtonElement>("button[data-edition]").forEach(node => {
      const active = node.dataset.edition === playing;
      const row = node.closest(".song");
      row?.classList.toggle("active", active);
      if (current && node.dataset.edition === edition(current.song)) playIcon(node, active, title(current.song));
    });
  }

  function position() {
    if (!audio) return;
    const length = Number.isFinite(audio.duration) ? audio.duration : 0;
    elapsed.textContent = timestamp(audio.currentTime);
    duration.textContent = length ? timestamp(length) : "–:––";
    seek.disabled = length <= 0;
    seek.max = String(length);
    seek.value = String(audio.currentTime);
    seek.setAttribute("aria-valuetext", elapsed.textContent + " of " + duration.textContent);
  }

  seek.oninput = () => {
    const seconds = seek.valueAsNumber;
    if (clock() !== null && audio && Number.isFinite(seconds)) {
      audio.currentTime = seconds;
      position();
    }
  };

  async function toggleAudio() {
    if (clock() === null || !audio) return;
    const id = ++attempt;
    message.textContent = "";
    if (!audio.paused) {
      audio.pause();
    } else {
      try {
        await audio.play();
      } catch {
        if (id !== attempt) return;
        message.textContent = "Playback blocked. Press play to retry.";
      }
    }
    syncButtons();
  }

  // Stopping audio does not cancel a permission check. It may still report a
  // withdrawal to the visible page or veto a click in the same community.
  function stop(reason = "") {
    request = undefined;
    capped = undefined;
    renewal.reset();
    expiry = Infinity;
    attempt++;
    if (audio) {
      const old = audio;
      audio = undefined;
      old.pause();
      old.removeAttribute("src");
      old.load();
      old.remove();
    }
    syncButtons();
    current = undefined;
    label.replaceChildren();
    label.removeAttribute("href");
    name.textContent = performer.textContent = message.textContent = "";
    seek.value = seek.max = "0";
    seek.removeAttribute("aria-valuetext");
    elapsed.textContent = duration.textContent = "";
    toggle.removeAttribute("aria-label");
    toggle.replaceChildren();
    bar.hidden = !reason;
    bar.classList.toggle("stopped", !!reason);
    message.textContent = reason;
    if (reason) label.append(message);
  }

  function reset() {
    for (const controller of checks.keys()) controller.abort();
    checks.clear();
    completed.clear();
    stop();
  }

  function pendingChecks(communityId: string) {
    return Array.from(checks.values()).filter(check => check.communityId === communityId).map(check => check.done);
  }

  function limit(time: number, until = Infinity) {
    if (!current) return;
    // Keep the old artwork and labels separate until adopt can update the DOM.
    const item = structuredClone(current);
    if (!limitTrack(item, time, until)) return stop();
    adopt(item, time, "limit");
  }

  function adopt(item: Track, time: number, source: "player" | "list" | "post" | "limit" = "player") {
    const fromPage = source !== "player";
    // Only a post check started after a shorter grant can lift its cap.
    if (current && fromPage && item.song.deadlineMs < current.song.deadlineMs) capped = request;
    if (current && (source === "list" || source === "limit" || (!fromPage && request && request === capped))) {
      item.song = { ...item.song, deadlineMs: Math.min(item.song.deadlineMs, current.song.deadlineMs) };
    }
    const s = item.song;
    if (!s.mediaUrl || time >= s.deadlineMs || (current && edition(current.song) !== edition(s))) {
      stop("This recording is no longer available.");
      return;
    }
    // The artwork URL pins the recording, but the approved picture may
    // change within that edition. Drop old pixels on each new grant and
    // load the no-store picture again without touching the audio element.
    if (source !== "limit" || current?.song.artworkUrl !== s.artworkUrl) {
      label.replaceChildren(art(s.postId, s.artworkUrl), info);
    }
    current = structuredClone(item);
    name.textContent = title(s);
    performer.textContent = artist(item, time);
    label.href = edition(s);
    expiry = trackDeadline(item, time);
    renewal.schedule(time, expiry, fromPage);
    syncButtons();
  }

  function play(source: Track, until: number) {
    const time = clock();
    const item = structuredClone(source);
    if (time === null || !limitTrack(item, time, until) || !item.song.mediaUrl) return;
    if (current && edition(current.song) === edition(item.song)) {
      void toggleAudio();
      return;
    }
    stop();
    info.append(message);
    bar.hidden = false;
    const media = el("audio");
    audio = media;
    media.crossOrigin = "anonymous";
    media.preload = "metadata";
    for (const event of ["play", "pause", "ended"]) media.addEventListener(event, syncButtons);
    for (const event of ["timeupdate", "durationchange", "loadedmetadata"]) {
      media.addEventListener(event, () => {
        if (audio === media && clock() !== null) position();
      });
    }
    media.onerror = () => {
      if (audio === media) stop("Audio unavailable. Try the song again.");
    };
    bar.append(media);
    adopt(item, time);
    position();
    media.src = origin + item.song.mediaUrl;
    void toggleAudio();
    if (current && !request) check(current);
  }

  function check(item: Track) {
    const controller = new AbortController();
    request = controller;
    checks.set(controller, { communityId: item.song.communityId, done: renew(item, controller) });
  }

  async function renew(previous: Track, controller: AbortController) {
    const { communityId, postId } = previous.song;
    const sent = checkpoint();
    function lost(time: number, { evidence, upper, detached }: Omit<Loss, "sent">) {
      // Do not intersect a previous recording with a later confirmation.
      // Withdrawals and errors still reach the page, even after a switch.
      if (request !== controller && "item" in evidence && evidence.item.kind === "song" &&
          supersededPlayback(evidence.item, evidence.snapshot.evaluatedAtMs)) return;
      changed(previous, time, { evidence, upper, sent, detached });
      if (current && request === controller) renewal.defer(true);
    }
    try {
      const detail = await post(communityId, postId, {
        signal: controller.signal, minEvaluatedAtMs: previous.evaluated,
      });
      if (controller.signal.aborted) return;
      const time = clock();
      if (time === null || controller.signal.aborted) return;
      // An older answer may interrupt a pending click even when a newer
      // list has already confirmed playback and restored the same offer.
      checkIntent(detail, time);
      if (detail.item.kind !== "song") throw new ApiError(404);
      // A result for a stopped or replaced player can only restrict data.
      const expired = readExpired(detail, time, sent);
      if (request !== controller || expired) {
        return lost(time, { evidence: detail, upper: time, detached: !expired });
      }
      observe(detail, sent);
      if (!restrict(detail, time, sent, true)) return lost(time, { evidence: detail, upper: time });
      const revoked = !detail.item.mediaUrl || edition(previous.song) !== edition(detail.item) ||
        previous.song.songUrl !== detail.item.songUrl;
      if (revoked) stop("This recording is no longer available.");
      else {
        if (!current || controller.signal.aborted) return;
        if (detail.snapshot.evaluatedAtMs < current.evaluated) {
          limit(time, detail.communities[0].deadlineMs);
          // A list may advance the evaluation but cannot extend playback.
          // This out-of-order response used up the early check, so read again.
          if (current) renewal.defer();
          return;
        }
        adopt(track(detail, detail.item), time);
      }
      changed(previous, time, detail);
    } catch (error) {
      if (controller.signal.aborted) return;
      const time = clock();
      if (time !== null && !controller.signal.aborted) {
        if (error instanceof ExpiredRead) {
          checkIntent(error.evidence, time, Math.max(time, error.upper));
          return lost(time, error);
        }
        if (request === controller || (current?.song.communityId === communityId && current.song.postId === postId)) {
          stop("Playback stopped. Try the song again.");
        }
        changed(previous, time, error instanceof ApiError ? error.status : 0);
      }
    } finally {
      // A missing post might also mean a delisted community. Count every
      // outcome, including those with no grants to record, so an overlapping
      // action must confirm its own target after this check settles.
      if (!controller.signal.aborted) completed.set(communityId, completedChecks(communityId) + 1);
      checks.delete(controller);
      if (request === controller) request = undefined;
      if (!controller.signal.aborted) clock();
    }
  }

  function tick(time: number) {
    if (!current) return Infinity;
    if (time >= current.song.deadlineMs) {
      stop("Playback expired. Choose the song again.");
      return Infinity;
    }
    if (current.credit && time >= current.credit.deadlineMs) {
      current.credit = undefined;
      performer.textContent = artist(current, time);
    }
    if (time >= expiry) {
      expiry = trackDeadline(current, time);
      if (!request) renewal.defer();
    }
    if (!request && renewal.due(time, expiry)) check(current);
    return Math.min(expiry, request ? Infinity : renewal.wake(time));
  }

  function pause() {
    // Starting video can interrupt an outstanding play promise.
    attempt++;
    audio?.pause();
  }

  return { bar, play, stop, pause, reset, tick, syncButtons, adopt, limit, pendingChecks, completedChecks, current: () => current };
}
