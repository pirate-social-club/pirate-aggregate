import { button, el } from "./elements.ts";
import { communityPath, edition, songPath, type Community, type Song, type Video } from "./library.ts";
import { origin } from "./transport.ts";

export function createDetailBar(main: HTMLElement, clock: () => number | null) {
  return (back: HTMLAnchorElement, item: Community | Song | Video) => {
    if (!origin.startsWith("https://")) return back;
    const pin = item.kind === "community" ? communityPath(item) : edition(item);
    // Preserve the field and any pending clipboard prompt on a matching
    // renewal. Navigation, suspension and loss of permission clear main.
    const current = main.querySelector<HTMLElement>(".share-bar");
    if (current?.dataset.pin === pin) return current;
    const path = item.kind === "community" ? pin : songPath(item);
    return makeBar(back, path, pin, clock);
  };
}

function makeBar(back: HTMLAnchorElement, path: string, pin: string, clock: () => number | null) {
  const url = origin + path.slice(1);
  const bar = el("div", "share-bar");
  bar.dataset.pin = pin;
  const status = el("span", "share-status");
  status.role = "status";
  const copy = button("action", "Copy link", copyLink, "copy-link");
  copy.dataset.key = "copy-" + path;
  bar.append(back, status, copy);
  let timer = 0;

  function current() {
    // Checking the clock can itself replace the view.
    return copy.isConnected && clock() !== null && copy.isConnected;
  }

  async function copyLink() {
    if (copy.hasAttribute("aria-disabled") || !current()) return;
    copy.setAttribute("aria-disabled", "true");
    window.clearTimeout(timer);
    status.textContent = "";
    bar.querySelector("input")?.remove();
    const focus = document.activeElement;
    let copied = false;
    try {
      await navigator.clipboard.writeText(url);
      copied = true;
    } catch {
      // Clipboard access can be absent or denied.
    }
    if (!current()) return;
    copy.removeAttribute("aria-disabled");
    if (copied) {
      status.textContent = "Link copied";
      timer = window.setTimeout(() => {
        if (status.isConnected) status.textContent = "";
      }, 3000);
      return;
    }

    status.textContent = "Copy this link manually.";
    const input = el("input");
    input.readOnly = true;
    input.value = url;
    input.dataset.testid = "share-link";
    input.setAttribute("aria-label", "Link to copy");
    input.onclick = () => { if (input.isConnected && current()) input.select(); };
    bar.append(input);
    if (document.activeElement === focus && (focus === copy || focus === document.body)) {
      input.focus();
      if (document.activeElement === input && current()) input.select();
    }
  }

  return bar;
}
