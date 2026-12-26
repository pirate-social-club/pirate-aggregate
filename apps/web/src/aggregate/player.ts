import { art, button, el, icon, link, playIcon } from "./elements.ts";
import { artist, edition, renewAt, songPath, title, track, type Track } from "./library.ts";
import { origin, post } from "./transport.ts";
import type { PostDetail } from "../../../../packages/public-api/contract.ts";

function timestamp(seconds: number) {
  return Math.floor(seconds / 60) + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");
}

export function makePlayer(clock: () => number | null, changed: (path: string, time: number, detail?: PostDetail) => void) {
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
  let refresh = Infinity;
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
    refresh = Infinity;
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

  function adopt(item: Track, time: number, fromPage = false) {
    const s = item.song;
    if (!s.mediaUrl || time >= s.deadlineMs || (current && edition(current.song) !== edition(s))) {
      stop("This recording is no longer available.");
      return;
    }
    if (current?.song.artworkUrl !== s.artworkUrl) {
      label.replaceChildren(art(s.postId, s.artworkUrl), info);
    }
    current = item;
    name.textContent = title(s);
    performer.textContent = artist(item, time);
    label.href = songPath(s);
    const next = renewAt(time, Math.min(s.deadlineMs, item.credit?.deadlineMs ?? Infinity));
    refresh = fromPage ? Math.min(next, refresh) : next;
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
    if (current && !request) void renew(current);
  }

  async function renew(previous: Track) {
    const controller = new AbortController();
    request = controller;
    const { communityId, postId } = previous.song;
    try {
      const detail = await post(communityId, postId, {
        signal: controller.signal, minEvaluatedAtMs: previous.evaluated,
      });
      const time = clock();
      if (controller.signal.aborted || time === null || !current) return;
      if (detail.snapshot.evaluatedAtMs < current.evaluated) return;
      if (detail.item.kind !== "song" || time >= detail.item.deadlineMs) throw new Error("Unavailable song");
      adopt(track(detail, detail.item), time);
      changed(songPath(previous.song), time, detail);
    } catch {
      const time = clock();
      if (!controller.signal.aborted && time !== null) {
        stop("Playback stopped. Try the song again.");
        changed(songPath(previous.song), time);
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
    if (!request && time >= refresh) void renew(current);
    return Math.min(current.song.deadlineMs, current.credit?.deadlineMs ?? Infinity, request ? Infinity : refresh);
  }

  return { bar, play, stop, tick, syncButtons, adopt, current: () => current };
}
