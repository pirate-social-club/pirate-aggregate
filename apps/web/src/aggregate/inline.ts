import type { Video } from "../../../../packages/public-api/contract.ts";
import { el } from "./elements.ts";
import { edition, type Page } from "./library.ts";
import { origin } from "./transport.ts";

function clipOn(page: Page, pin: string) {
  if (!("authors" in page)) return;
  const items = "items" in page ? page.items : [page.item];
  return items.find((item): item is Video => item.kind === "video" && edition(item) === pin);
}

export function inlinePlayer(main: HTMLElement, clock: () => number | null, pauseAudio: () => void) {
  let active: { node: HTMLVideoElement; pin: string; path: string; until: number } | undefined;

  function stop() {
    const node = active?.node;
    active = undefined;
    if (!node) return;
    node.onplay = node.onerror = node.ontimeupdate = node.onseeking = null;
    node.pause();
    node.removeAttribute("src");
    node.load();
    node.remove();
  }

  function slot(root: HTMLElement, pin: string) {
    return Array.from(root.querySelectorAll<HTMLElement>("[data-video]")).find(node => node.dataset.video === pin);
  }

  function label(node: HTMLVideoElement, item: Video) {
    node.setAttribute("aria-label", "Video · " + item.backingSongTitle);
  }

  // Replace the surrounding controls on a renewal, keeping the actual decoder
  // and its position only while the exact edition and URL remain available.
  function paint(content: HTMLElement, page: Page, time: number) {
    const running = active;
    const item = running && clipOn(page, running.pin);
    const host = running && slot(content, running.pin);
    if (!running || !host || !item || running.path !== item.mediaUrl ||
        time >= Math.min(running.until, item.deadlineMs)) {
      stop();
      main.replaceChildren(content);
      return;
    }
    running.until = item.deadlineMs;
    host.replaceChildren();
    main.append(content);
    const { node } = running;
    label(node, item);
    if (typeof host.moveBefore === "function") {
      host.moveBefore(node, null);
    } else {
      const resume = !node.paused;
      host.append(node);
      if (resume) void node.play().catch(() => {});
    }
    for (const child of Array.from(main.children)) if (child !== content) child.remove();
  }

  function watch(item: Video, time: number) {
    const pin = edition(item);
    const host = slot(main, pin);
    if (!host || !item.mediaUrl || time >= item.deadlineMs) return;
    stop();
    const node = el("video");
    node.controls = node.playsInline = true;
    node.crossOrigin = "anonymous";
    label(node, item);
    node.disablePictureInPicture = true;
    node.disableRemotePlayback = true;
    active = { node, pin, path: item.mediaUrl, until: item.deadlineMs };
    const check = () => {
      const now = clock();
      if (active?.node !== node) return false;
      if (now === null || now >= active.until) {
        stop();
        return false;
      }
      return true;
    };
    node.onplay = () => { if (check()) pauseAudio(); };
    node.ontimeupdate = node.onseeking = check;
    node.onerror = () => {
      if (active?.node !== node) return;
      const parent = node.parentElement;
      stop();
      parent?.append(el("span", "unavailable", "Video unavailable"));
    };
    host.replaceChildren(node);
    node.src = origin + item.mediaUrl;
    node.focus({ preventScroll: true });
    void node.play().catch(() => {});
  }

  return { watch, paint, stop, pause: () => active?.node.pause() };
}
