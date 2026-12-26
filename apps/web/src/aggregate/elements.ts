import { origin } from "./transport.ts";

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, classes = "", text?: string) {
  const node = document.createElement(tag);
  node.className = classes;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function link(href: string, classes: string, text: string) {
  const node = el("a", classes, text);
  node.href = href;
  return node;
}

export function button(classes: string, label: string, click: () => void, test?: string) {
  const node = el("button", classes, label);
  node.type = "button";
  if (test) node.dataset.testid = test;
  node.onclick = click;
  return node;
}

const paths = {
  play: "M7 4v16l13-8Z",
  pause: "M5 4h5v16H5ZM14 4h5v16h-5Z",
  arrow: "M4 11h12.2l-5.4-5.4L12.4 4l8 8-8 8-1.6-1.6 5.4-5.4H4Z",
  away: "M6 4h14v14h-2.4V8.1L5.7 20 4 18.3 15.9 6.4H6Z",
  close: "M4 5.6 5.6 4 12 10.4 18.4 4 20 5.6 13.6 12 20 18.4 18.4 20 12 13.6 5.6 20 4 18.4 10.4 12Z",
  flag: "M3 2h2v1C10-1 14 7 22 3l-4 6 4 5c-7 5-11-3-17 1v7H3Z",
};
const ns = "http://www.w3.org/2000/svg";

function svg(viewBox: string, classes: string) {
  const node = document.createElementNS(ns, "svg");
  node.setAttribute("viewBox", viewBox);
  node.setAttribute("class", classes);
  node.setAttribute("aria-hidden", "true");
  return node;
}

function shape(d: string, fill: string) {
  const node = document.createElementNS(ns, "path");
  node.setAttribute("d", d);
  node.setAttribute("fill", fill);
  return node;
}

export function icon(name: keyof typeof paths) {
  const node = svg("0 0 24 24", "icon");
  node.append(shape(paths[name], "currentColor"));
  return node;
}

export function playIcon(node: HTMLButtonElement, playing: boolean, name: string) {
  node.setAttribute("aria-label", (playing ? "Pause " : "Play ") + name);
  node.replaceChildren(icon(playing ? "pause" : "play"));
}

// A sleeve with a record peeking out behind it.
export function record() {
  const node = svg("0 0 242 120", "record");
  node.append(shape("M180 4a56 56 0 1 0 .1 0", "currentColor"));
  for (let r = 50; r > 24; r -= 6) {
    const groove = document.createElementNS(ns, "circle");
    groove.setAttribute("cx", "180");
    groove.setAttribute("cy", "60");
    groove.setAttribute("r", String(r));
    node.append(groove);
  }
  node.append(shape("M180 40a20 20 0 1 0 .1 0", "var(--accent)"),
    shape("M180 57a3 3 0 1 0 .1 0", "var(--paper)"),
    shape("M46 4h112v112H46Z", "var(--accent)"));
  const heights = [12, 24, 16, 37, 25, 47, 36, 17, 30, 15, 8];
  for (const [i, height] of heights.entries()) {
    const stripe = shape("M-3 -1H3V1H-3Z", i < 3 ? "currentColor" : "var(--paper)");
    stripe.setAttribute("transform", "translate(" + (i * 13 + 10) + " 60) skewX(-14) scale(1 " + height + ")");
    node.append(stripe);
  }
  return node;
}

// Two screen prints with the same proportions as a sleeve and exposed disc.
export function poster(kind: "video" | "live") {
  const node = svg("0 0 360 240", "poster");
  if (kind === "live") {
    node.append(shape("M0 0H360V240H0Z", "#103f39"));
    // A radio signal spreading out through the frequency bars.
    for (let i = 0; i < 6; i++) {
      const radius = 28 + i * 20;
      const ring = shape("M180 " + (120 - radius) + "a" + radius + " " + radius + " 0 1 0 .1 0", "none");
      ring.setAttribute("stroke", "#429281");
      ring.setAttribute("stroke-width", "1.5");
      node.append(ring);
    }
    const heights = [8, 14, 30, 18, 40, 67, 41, 24, 63, 92, 48, 32, 51, 76, 33, 19, 36, 20, 9];
    for (const [i, height] of heights.entries()) {
      const bar = shape("M-6 -1H6V1H-6Z", i % 3 === 0 ? "#ff754e" : "#ffda86");
      bar.setAttribute("transform", "translate(" + (18 + i * 18) + " 120) scale(1 " + height + ")");
      node.append(bar);
    }
  } else {
    node.append(shape("M0 0H360V240H0Z", "#302944"));
    // Offset arcs meet at the play control like frames winding between reels.
    for (const [i, color] of ["#ff6846", "#ffb764", "#ffe2bc", "#ada4f5"].entries()) {
      const band = shape("M-90 162Q0 -70 180 120T450 78", "none");
      band.setAttribute("stroke", color);
      band.setAttribute("stroke-width", "27");
      band.setAttribute("transform", "translate(0 " + (i * 28 - 42) + ")");
      node.append(band);
    }
  }
  return node;
}

const palettes = [
  ["#ff6846", "#311f30", "#ffcc80"], ["#236460", "#c1eea9", "#ffb65e"],
  ["#ada4f5", "#272552", "#ffe7bd"], ["#f4a7ba", "#b2212e", "#ffe4a7"],
  ["#f4c648", "#343635", "#fff6de"], ["#174eb2", "#eff6ef", "#f78949"],
];
const motifs = [
  "M0 0h100A100 100 0 0 1 0 100Z",
  "M0 0h50v50h50v50H50V50H0Z",
  "M0 50a50 50 0 1 1 100 0a50 50 0 1 1-100 0",
  "M0 100 50 0v100L100 0v100Z",
];

function sleeve(seed: string) {
  let hash = 0;
  for (const ch of seed) hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) >>> 0;
  hash = (hash ^ (hash >>> 16)) >>> 0;
  const [base, ink, highlight] = palettes[hash % palettes.length];
  const node = svg("0 0 100 100", "pattern");
  node.append(shape("M0 0h100v100H0Z", base));
  const mark = shape(motifs[(hash >>> 7) % motifs.length], ink);
  mark.setAttribute("transform", "rotate(" + ((hash >>> 10) % 4 * 90) + " 50 50)");
  node.append(mark);
  const offset = 18 + (hash >>> 14) % 58;
  node.append(shape("M" + offset + " 30a20 20 0 1 0 .1 0", highlight));
  return node;
}

export function art(seed: string, path?: string | null, classes = "") {
  const node = el("span", "art " + classes);
  node.append(sleeve(seed));
  if (path) {
    const image = el("img");
    image.alt = "";
    image.crossOrigin = "anonymous";
    image.referrerPolicy = "no-referrer";
    image.loading = "lazy";
    image.onerror = () => image.remove();
    image.src = origin + path;
    node.append(image);
  }
  return node;
}
