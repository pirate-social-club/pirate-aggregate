import { art, button, el, icon, link, playIcon } from "./elements.ts";
import { artist, edition, Renewal, title, track, trackDeadline, type Community, type Track } from "./library.ts";
import { checkpoint, limitCredit, observe, restrict } from "./permissions.ts";
import { ApiError, ExpiredRead, origin, post } from "./transport.ts";
import type { PostDetail } from "../../../../packages/public-api/contract.ts";

function timestamp(seconds: number) {
  return Math.floor(seconds / 60) + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");
}

export function makePlayer(clock: () => number | null, changed: (previous: Track, time: number, result: PostDetail | number | ExpiredRead) => void) {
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
  let inFlight: Promise<void> | undefined;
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

  function stop(reason = "") {
    request?.abort();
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

  function limit(c: Community, time: number) {
    if (!current || current.song.communityId !== c.communityId) return;
    if (!c.httpsVerified || !c.discoveryFresh || c.canonicalOrigin !== new URL(current.song.songUrl).origin ||
        time >= c.deadlineMs) return stop();
    if (current.song.deadlineMs > c.deadlineMs) {
      current.song = { ...current.song, deadlineMs: c.deadlineMs };
      capped = request;
    }
    if (current.credit && !limitCredit(current.credit)) current.credit = undefined;
    performer.textContent = artist(current, time);
    expiry = trackDeadline(current, time);
    renewal.schedule(time, expiry, true);
  }

  function adopt(item: Track, time: number, source: "player" | "list" | "post" = "player") {
    const fromPage = source !== "player";
    // Only a post check started after a shorter grant can lift its cap.
    if (current && fromPage && item.song.deadlineMs < current.song.deadlineMs) capped = request;
    if (current && (source === "list" || (!fromPage && request && request === capped))) {
      item.song = { ...item.song, deadlineMs: Math.min(item.song.deadlineMs, current.song.deadlineMs) };
    }
    const s = item.song;
    if (!s.mediaUrl || time >= s.deadlineMs || (current && edition(current.song) !== edition(s))) {
      stop("This recording is no longer available.");
      return;
    }
    if (current?.song.artworkUrl !== s.artworkUrl) {
      label.replaceChildren(art(s.postId, s.artworkUrl), info);
    }
    current = { ...item };
    name.textContent = title(s);
    performer.textContent = artist(item, time);
    label.href = edition(s);
    expiry = trackDeadline(item, time);
    renewal.schedule(time, expiry, fromPage);
    syncButtons();
  }

  function play(item: Track) {
    const time = clock();
    if (time === null || !item.song.mediaUrl || time >= item.song.deadlineMs) return;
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
    if (current && !request) inFlight = renew(current);
  }

  async function renew(previous: Track) {
    const controller = new AbortController();
    request = controller;
    const { communityId, postId } = previous.song;
    const sent = checkpoint();
    try {
      const detail = await post(communityId, postId, {
        signal: controller.signal, minEvaluatedAtMs: previous.evaluated,
      });
      if (controller.signal.aborted) return;
      const time = clock();
      if (time === null) return;
      if (detail.item.kind !== "song") throw new ApiError(404);
      if (time >= detail.item.deadlineMs) {
        if (current && !controller.signal.aborted) renewal.defer(true);
        return;
      }
      observe(detail, sent);
      if (!restrict(detail, time, sent, true)) return stop();
      const revoked = !detail.item.mediaUrl || edition(previous.song) !== edition(detail.item) ||
        previous.song.songUrl !== detail.item.songUrl;
      if (revoked) stop("This recording is no longer available.");
      else {
        if (!current || controller.signal.aborted) return;
        if (detail.snapshot.evaluatedAtMs < current.evaluated) {
          limit(detail.communities[0], time);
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
      if (time !== null) {
        if (error instanceof ExpiredRead) {
          if (current && !controller.signal.aborted) renewal.defer(true);
          changed(previous, time, error);
          return;
        }
        stop("Playback stopped. Try the song again.");
        changed(previous, time, error instanceof ApiError ? error.status : 0);
      }
    } finally {
      if (request === controller) request = undefined;
      clock();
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
    if (!request && renewal.due(time, expiry)) inFlight = renew(current);
    return Math.min(expiry, request ? Infinity : renewal.wake(time));
  }

  return { bar, play, stop, tick, syncButtons, adopt, limit, current: () => current,
    checking: () => request ? inFlight : undefined };
}
