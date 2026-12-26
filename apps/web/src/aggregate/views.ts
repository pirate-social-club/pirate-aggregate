import { art, button, el, icon, link, playIcon, record } from "./elements.ts";
import {
  artist, communityPath, draw, edition, songPath, title, track,
  type Action, type Community, type Page, type Track,
} from "./library.ts";

export interface Controls {
  play: (item: Track) => void;
  open: (action: Action) => void;
  move: (next: boolean) => void;
  previous: boolean;
  checking: boolean;
}

function heading(text: string) {
  const header = el("header", "heading");
  header.append(el("h1", "", text), record());
  return header;
}

function communityName(c: Community) {
  return c.display?.name ?? c.communityId.slice(0, 8) + "…" + c.communityId.slice(-6);
}

function communityLink(c: Community) {
  const node = link(communityPath(c), "source", "");
  node.append(art(c.communityId, c.display?.avatar?.url, "avatar"), el("bdi", "clip", communityName(c)));
  node.title = communityName(c);
  return node;
}

function proofs(c: Community, time: number) {
  const row = el("div", "proofs");
  if (c.proofs.web2) row.append(el("span", "", "Web2"));
  if (c.proofs.hns) row.append(el("span", "", "HNS"));
  if (c.openDrawCount && c.countDeadlineMs && time < c.countDeadlineMs) {
    row.append(el("small", "", c.openDrawCount + (c.openDrawCount === 1 ? " open draw" : " open draws")));
  }
  return row;
}

function description(c: Community) {
  const text = el("p", "description", c.display?.description || (c.display ? "" : "Community details are unavailable."));
  if (c.display) {
    text.lang = c.display.lang;
    text.dir = c.display.dir;
  }
  return text;
}

function communityRow(c: Community, time: number) {
  const row = el("li", "community");
  row.dataset.testid = "community";
  const name = link(communityPath(c), "name expand", "");
  name.dataset.testid = "community-detail";
  name.append(el("bdi", "clip", communityName(c)), icon("arrow"));
  const body = el("div", "card-body");
  body.append(art(c.communityId, c.display?.avatar?.url, "avatar"), name, proofs(c, time), description(c));
  row.append(art(c.communityId + "cover", c.display?.cover?.url, "banner"), body);
  return row;
}

function playable(item: Track, controls: Controls) {
  const node = button("play", "", () => controls.play(item), "play");
  node.dataset.edition = edition(item.song);
  node.dataset.key = node.dataset.edition;
  playIcon(node, false, title(item.song));
  return node;
}

const shortDate = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric" });

function songRow(item: Track, c: Community, time: number, controls: Controls) {
  const song = item.song;
  const row = el("li", "song");
  row.dataset.testid = "song";
  const text = el("div", "byline");
  const name = link(songPath(song), "name expand", "");
  name.append(el("bdi", "clip", title(song)), icon("arrow"));
  name.dataset.testid = "song-detail";
  name.title = title(song);
  text.append(name, el("bdi", "clip artist", artist(item, time)));
  const date = el("time", "date", shortDate.format(song.sortTsMs));
  date.dateTime = new Date(song.sortTsMs).toISOString();
  row.append(song.mediaUrl ? playable(item, controls) : el("span", "mute", "–"),
    art(song.postId, song.artworkUrl), text, communityLink(c), date);
  return row;
}

function destination(c: Community, controls: Controls) {
  const box = el("section", "destination");
  const heading = el("h2", "", "Continue on ");
  heading.append(el("bdi", "", communityName(c)));
  box.append(heading, el("bdi", "host", new URL(c.canonicalOrigin!).host));
  if (controls.checking) box.append(el("p", "checking", "Checking destination…"));
  return box;
}

function outbound(action: Action, label: string, controls: Controls) {
  const testId = action === "song" || action === "community" ? "open-" + action : action;
  const node = button("action", label, () => controls.open(action), testId);
  node.dataset.key = action;
  node.disabled = controls.checking;
  node.append(icon("away"));
  return node;
}

function communityView(c: Community, time: number, controls: Controls) {
  const view = el("article", "community-view");
  const body = el("div", "intro");
  const name = el("h1", "", communityName(c));
  name.dir = "auto";
  body.append(art(c.communityId, c.display?.avatar?.url, "avatar"), proofs(c, time), name, description(c));
  view.append(link("#/communities", "back", "← Communities"), art(c.communityId, c.display?.cover?.url, "banner"), body);
  if (c.communityUrl) {
    body.append(link(communityPath(c) + "/songs", "primary", "Browse songs"));
    const box = destination(c, controls);
    box.append(outbound("community", "Open community", controls));
    view.append(box);
  }
  return view;
}

function songView(item: Track, c: Community, lyrics: string | null, time: number, controls: Controls) {
  const song = item.song;
  const view = el("article", "song-view");
  const top = el("div", "feature");
  const text = el("div", "intro");
  const name = el("h1", "", title(song));
  name.dir = "auto";
  text.append(communityLink(c), name, el("bdi", "artist", artist(item, time)));
  if (song.recoveryState === "recovered") text.append(el("p", "", "Recovered edition · Revision " + song.displayedRevision));
  if (song.catalogState === "waiting") text.append(el("p", "", "Listen only"));
  if (song.mediaUrl) text.append(playable(item, controls));
  else text.append(el("p", "", "Audio unavailable"));
  top.append(art(song.postId, song.artworkUrl), text);
  view.append(link("#/songs", "back", "← Songs"), top);

  const box = destination(c, controls);
  const actions = el("div", "actions");
  actions.append(outbound("song", "Open song", controls));
  if (song.karaokeUrl) actions.append(outbound("karaoke", "Karaoke", controls));
  if (song.studyUrl) actions.append(outbound("study", "Study", controls));
  if (song.danceUrl) actions.append(outbound("dance", "Dance", controls));
  box.append(actions);
  const offer = draw(song, time);
  if (offer && offer.cutoffAtMs <= 8.64e15 && !controls.checking) {
    const lottery = outbound("lottery", "Lottery · Testnet practice", controls);
    lottery.classList.add("lottery");
    const close = new Date(offer.cutoffAtMs);
    const closing = el("time", "", "Closes " + close.toLocaleString("en", {
      month: "short", day: "numeric", year: "numeric", hour: "numeric",
      minute: "2-digit", second: "2-digit", timeZoneName: "short",
    }));
    closing.dateTime = close.toISOString();
    box.append(lottery, closing);
  }
  view.append(box);
  if (lyrics !== null && lyrics !== "") {
    const words = el("p", "words", lyrics);
    words.dir = "auto";
    words.lang = song.language;
    words.dataset.testid = "lyrics";
    view.append(el("h2", "lyrics-heading", "Lyrics"), words);
  } else {
    view.append(el("p", "description", "Lyrics are unavailable for this recording."));
  }
  return view;
}

export function view(page: Page, time: number, controls: Controls) {
  if ("item" in page) {
    if (page.item.kind === "community") return communityView(page.item, time, controls);
    if ("authors" in page && page.item.kind === "song") {
      return songView(track(page, page.item), page.communities[0], page.item.lyrics, time, controls);
    }
    throw new Error("Unsupported detail");
  }

  const section = el("section");
  const music = "authors" in page;
  const list = el("ul", music ? "songs" : "directory");
  if (music && location.hash.endsWith("/songs") && location.hash !== "#/songs") {
    section.append(link(location.hash.slice(0, -6), "back", "← Community"));
  }
  section.append(heading(music ? "Songs" : "Communities"));
  if (music) {
    const labels = el("div", "columns");
    labels.append(el("span", "", "Song / Artist"), el("span", "", "Community"), el("span", "", "Published"));
    section.append(labels);
    for (const song of page.items) {
      if (time >= song.deadlineMs) continue;
      const c = page.communities.find(c => c.communityId === song.communityId)!;
      list.append(songRow(track(page, song), c, time, controls));
    }
  } else {
    for (const c of page.items) if (time < c.deadlineMs) list.append(communityRow(c, time));
  }
  section.append(list);
  if (!list.childElementCount) {
    section.append(el("p", "empty", page.hasMore ? "Nothing here right now. Try the next page."
      : music ? "No songs available right now." : "No communities available right now."));
  }
  const pager = el("div", "pager");
  if (controls.previous) pager.append(button("action", "← Previous", () => controls.move(false)));
  if (page.hasMore) pager.append(button("action", "Next page →", () => controls.move(true)));
  section.append(pager);
  return section;
}
