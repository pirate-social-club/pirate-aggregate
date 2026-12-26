import type { Credit, FeedItem, Live, Song, Video } from "../../../../packages/public-api/contract.ts";
import { art, button, el, icon, link, playIcon, poster, record } from "./elements.ts";
import {
  artist, authorPath, communityPath, draw, edition, feedPath, itemPath, songPath, title, track,
  type Action, type Community, type LibraryList, type Page, type Track,
} from "./library.ts";
import type { createDetailBar } from "./share.ts";

export interface Controls {
  detailBar: ReturnType<typeof createDetailBar>;
  play: (item: Track) => void;
  watch: (item: Video) => void;
  practice: (song: Song) => void;
  open: (action: Action) => void;
  move: (next: boolean) => void;
  previous: boolean;
  checking: boolean;
  checkingCard?: string;
}

function heading(text: string) {
  const header = el("header", "heading");
  header.append(el("h1", "", text), record());
  return header;
}

function shortId(id: string) {
  return id.slice(0, 8) + "…" + id.slice(-6);
}

function communityName(c: Community) {
  return c.display?.name ?? shortId(c.communityId);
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

function published(ms: number) {
  const date = el("time", "date", shortDate.format(ms));
  date.dateTime = new Date(ms).toISOString();
  return date;
}

function byline(credit: Credit | undefined, time: number, recording?: Track) {
  const current = credit && time < credit.deadlineMs ? credit : null;
  const label = recording ? artist(recording, time) : current?.displayName ?? "Unknown author";
  const line = el("div", "artist");
  const override = recording?.song.artistOverride;
  const separate = override && override !== current?.displayName;
  if (!current || separate) line.append(el("bdi", "clip", label));
  if (current) {
    const profile = link(authorPath(current), "credit", "");
    profile.dataset.testid = "author-detail";
    if (separate) {
      profile.append("Posted by ", el("bdi", "", current.displayName ?? "Unknown author"));
    } else {
      profile.append(el("bdi", "", label));
    }
    line.append(profile);
  }
  return line;
}

// A community or credit may occur on several cards. Restore focus to the same occurrence on renewal.
function keyLinks(row: HTMLElement, item: FeedItem) {
  const key = itemPath(item);
  for (const anchor of row.querySelectorAll("a")) anchor.dataset.key = key + ":" + anchor.getAttribute("href");
}

function songRow(item: Track, c: Community, time: number, controls: Controls) {
  const song = item.song;
  const row = el("li", "song");
  row.dataset.testid = "song";
  const text = el("div", "byline");
  const name = link(edition(song), "name expand", "");
  name.append(el("bdi", "clip", title(song)), icon("arrow"));
  name.dataset.testid = "song-detail";
  name.title = title(song);
  text.append(name, byline(item.credit, time, item));
  row.append(song.mediaUrl ? playable(item, controls) : el("span", "mute", "–"),
    art(song.postId, song.artworkUrl), text, communityLink(c), published(song.sortTsMs));
  keyLinks(row, song);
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
  const testId = ["song", "community", "video", "live", "author"].includes(action) ? "open-" + action : action;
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
  const back = link("#/communities", "back", "← Communities");
  view.append(controls.detailBar(back, c), art(c.communityId, c.display?.cover?.url, "banner"), body);
  if (c.communityUrl) {
    const browse = link(feedPath("all", c.communityId), "primary", "Browse feed");
    browse.dataset.testid = "browse-feed";
    const choices = el("div", "actions");
    choices.append(browse, link(communityPath(c) + "/songs", "action", "Browse songs"));
    body.append(choices);
    const box = destination(c, controls);
    box.append(outbound("community", "Open community", controls));
    view.append(box);
  }
  return view;
}

const practiceLabel = "Lottery · Testnet practice";
const closingDate = new Intl.DateTimeFormat("en", {
  month: "short", day: "numeric", year: "numeric", hour: "numeric",
  minute: "2-digit", second: "2-digit", timeZoneName: "short",
});

function practiceClosing(song: Song, time: number) {
  const offer = draw(song, time);
  if (!offer || offer.cutoffAtMs > 8.64e15) return null;
  const closing = el("time", "", "Closes " + closingDate.format(offer.cutoffAtMs));
  closing.dateTime = new Date(offer.cutoffAtMs).toISOString();
  return closing;
}

function songView(item: Track, c: Community, lyrics: string | null, time: number, controls: Controls) {
  const song = item.song;
  const view = el("article", "song-view");
  const top = el("div", "feature");
  const text = el("div", "intro");
  const name = el("h1", "", title(song));
  name.dir = "auto";
  text.append(communityLink(c), name, byline(item.credit, time, item));
  if (song.recoveryState === "recovered") text.append(el("p", "", "Recovered edition · Revision " + song.displayedRevision));
  if (song.catalogState === "waiting") text.append(el("p", "", "Listen only"));
  if (song.mediaUrl) text.append(playable(item, controls));
  else text.append(el("p", "", "Audio unavailable"));
  top.append(art(song.postId, song.artworkUrl), text);
  view.append(controls.detailBar(link("#/songs", "back", "← Songs"), song), top);

  const box = destination(c, controls);
  const actions = el("div", "actions");
  actions.append(outbound("song", "Open song", controls));
  if (song.karaokeUrl) actions.append(outbound("karaoke", "Karaoke", controls));
  if (song.studyUrl) actions.append(outbound("study", "Study", controls));
  if (song.danceUrl) actions.append(outbound("dance", "Dance", controls));
  box.append(actions);
  const closing = controls.checking ? null : practiceClosing(song, time);
  if (closing) {
    const lottery = outbound("lottery", practiceLabel, controls);
    lottery.classList.add("lottery");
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

function feedHeader(feed: NonNullable<LibraryList["feed"]>, c?: Community) {
  const header = el("div", "feed-header");
  const filters = el("div", "filters");
  filters.role = "group";
  filters.setAttribute("aria-label", "Filter posts");
  for (const [kind, label] of [["all", "All"], ["song", "Songs"], ["video", "Videos"], ["live", "Live"]] as const) {
    const tab = link(feedPath(kind, feed.communityId), "", label);
    tab.dataset.testid = "filter-" + kind;
    if (kind === feed.kind) tab.setAttribute("aria-current", "page");
    filters.append(tab);
  }
  const scope = el("div", "scope");
  if (feed.communityId) {
    const remove = link(feedPath(feed.kind), "remove-scope", "");
    const name = c ? communityName(c) : shortId(feed.communityId);
    remove.setAttribute("aria-label", "Remove community filter for " + name);
    remove.title = "Remove community filter";
    remove.append(el("bdi", "clip", name), icon("close"));
    scope.append(remove);
  }
  const browse = link("#/communities", "browse", "Browse communities");
  browse.append(icon("arrow"));
  scope.append(browse);
  header.append(filters, scope);
  return header;
}

function videoSlot(item: Video, controls: Controls) {
  const slot = el("div", "video-slot");
  slot.dataset.video = edition(item);
  slot.append(poster("video"));
  if (item.mediaUrl) {
    const play = button("play-video", "", () => controls.watch(item), "play-video");
    play.dataset.key = "watch-" + edition(item);
    playIcon(play, false, "video · " + item.backingSongTitle);
    slot.append(play);
  } else {
    slot.append(el("span", "unavailable", "Video unavailable"));
  }
  return slot;
}

function backingSong(item: Video, compact: boolean) {
  const path = songPath({ communityId: item.communityId, postId: item.backingSongPostId });
  const song = link(path + "/r/" + item.backingSongRev + "/" + item.backingSongManifestSha256, "backing", "");
  song.dataset.testid = "backing-song";
  song.append(compact ? "Backing song" : el("bdi", "", item.backingSongTitle), icon("arrow"));
  return song;
}

function liveState(item: Live) {
  const onAir = item.state === "live" && !item.interrupted;
  const status = el("span", onAir ? "on-air" : "");
  status.append(item.state === "live" ? "Live" : "Live ended");
  if (item.interrupted) status.append(" · Interrupted");
  if (item.replayState === "available") status.append(" · Replay available");
  else if (item.replayState === "preparing") status.append(" · Preparing replay");
  else if (item.state === "ended") status.append(" · Replay unavailable");
  return status;
}

function feedCard(page: LibraryList, item: FeedItem, c: Community, time: number, controls: Controls) {
  const card = el("li", "feed-card");
  card.dataset.testid = "feed-" + item.kind;
  const meta = el("div", "post-meta");
  const name = link(itemPath(item), "name expand", "");
  name.dataset.testid = item.kind + "-detail";
  const footer = el("div", "attribution");
  footer.append(communityLink(c));

  let credit: Credit | undefined;
  let recording: Track | undefined;
  let label: string;
  if (item.kind === "song") {
    recording = track(page, item);
    credit = recording.credit;
    label = title(item);
    const sleeve = el("div", "sleeve");
    sleeve.append(art(item.postId, item.artworkUrl));
    if (item.mediaUrl) sleeve.append(playable(recording, controls));
    else sleeve.append(el("span", "unavailable", "Audio unavailable"));
    card.append(sleeve);
    meta.append(item.catalogState === "waiting" ? "Song · Listen only" : "Song");
    const closing = practiceClosing(item, time);
    if (controls.checkingCard === edition(item)) {
      // Keep focus on the same card while the link and cutoff are hidden.
      footer.classList.add("feed-offer");
      const wait = button("action checking", "Checking offer…", () => {}, "checking-offer");
      wait.dataset.key = "practice-" + edition(item);
      wait.setAttribute("aria-disabled", "true");
      footer.append(wait);
    } else if (closing && c.display && c.canonicalOrigin && c.httpsVerified && c.proofs.web2 && c.discoveryFresh) {
      footer.classList.add("feed-offer");
      footer.dataset.testid = "feed-offer";
      const host = new URL(c.canonicalOrigin).host;
      const lottery = button("action lottery", practiceLabel, () => controls.practice(item), "feed-lottery");
      lottery.disabled = controls.checking;
      lottery.dataset.key = "practice-" + edition(item);
      lottery.setAttribute("aria-description", [label, c.display.name, host, closing.textContent].join(" · "));
      lottery.append(icon("away"));
      footer.append(el("bdi", "host", host), lottery, closing);
    }
  } else {
    credit = page.authors.find(a => a.communityId === item.communityId && a.authorId === item.authorId);
    if (item.kind === "video") {
      label = item.backingSongTitle;
      meta.append("Video");
      card.append(videoSlot(item, controls));
      footer.append(backingSong(item, true));
    } else {
      label = item.title;
      meta.append(liveState(item));
      card.append(poster("live"));
      footer.append(el("span", "handoff", "On community site"));
    }
  }
  meta.append(published(item.sortTsMs));
  name.title = label;
  name.append(el("bdi", "", label), icon("arrow"));
  const heading = el("h2");
  heading.append(name);
  card.append(meta, heading, byline(credit, time, recording), footer);
  keyLinks(card, item);
  return card;
}

function postView(item: Video | Live, c: Community, credit: Credit | undefined, time: number, controls: Controls) {
  const view = el("article", "post-view");
  const top = el("div", "feature");
  const text = el("div", "intro");
  const meta = el("div", "post-meta");
  const box = destination(c, controls);
  const name = el("h1", "", item.kind === "video" ? "Video" : item.title);
  name.dir = "auto";
  text.append(communityLink(c), meta, name, byline(credit, time));
  if (item.kind === "video") {
    top.append(videoSlot(item, controls));
    text.append(el("p", "caption", "Backing song"), backingSong(item, false));
    box.append(outbound("video", "Open video", controls));
  } else {
    top.append(poster("live"));
    meta.append(liveState(item));
    const label = item.state === "ended" && item.replayState === "available" ? "Open replay"
      : item.state === "live" && !item.interrupted ? "Open Live" : "Open session";
    text.append(el("p", "description", "Visit the community site for this session."));
    box.append(outbound("live", label, controls));
  }
  meta.append(published(item.sortTsMs));
  top.append(text);
  const back = link(feedPath(), "back", "← For You");
  view.append(item.kind === "video" ? controls.detailBar(back, item) : back, top, box);
  return view;
}

function profileHeader(profile: NonNullable<LibraryList["profile"]>, c: Community, controls: Controls) {
  const header = el("header", "profile");
  const body = el("div", "intro");
  const name = el("h1", "", profile.displayName ?? "Unknown author");
  name.dir = "auto";
  body.append(communityLink(c), name);
  if (profile.bio) {
    const bio = el("p", "description", profile.bio);
    bio.dir = "auto";
    body.append(bio);
  }
  const box = destination(c, controls);
  box.append(outbound("author", "Open profile", controls));
  header.append(body, box);
  return header;
}

export function view(page: Page, time: number, controls: Controls) {
  const section = el("section");
  const list = el("ul");
  let empty: string;
  if ("authors" in page) {
    if (!("items" in page)) {
      const item = page.item;
      const c = page.communities[0];
      if (!c?.canonicalOrigin || !c.proofs.web2 || time >= c.deadlineMs || time >= item.deadlineMs) {
        return el("p", "empty", "This post is no longer available.");
      }
      if (item.kind === "song") return songView(track(page, item), c, item.lyrics, time, controls);
      const credit = page.authors.find(a => a.communityId === item.communityId && a.authorId === item.authorId);
      return postView(item, c, credit, time, controls);
    }

    if (page.profile) {
      const c = page.communities[0];
      if (!c?.canonicalOrigin || !c.proofs.web2 || c.communityId !== page.profile.communityId ||
          time >= c.deadlineMs || time >= page.profile.deadlineMs || page.profile !== page.authors[0]) {
        return el("p", "empty", "This profile is no longer available.");
      }
      section.append(link(feedPath("all", c.communityId), "back", "← Community feed"),
        profileHeader(page.profile, c, controls), el("h2", "posts", "Posts"));
      empty = "No posts from this author right now.";
    } else if (page.feed) {
      section.className = "for-you";
      const c = page.communities.find(c => c.communityId === page.feed?.communityId && time < c.deadlineMs &&
        page.items.some(item => item.communityId === c.communityId && time < item.deadlineMs));
      section.append(heading("For You"), feedHeader(page.feed, c));
      empty = "No posts match these filters right now.";
    } else {
      if (location.hash.endsWith("/songs") && location.hash !== "#/songs") {
        section.append(link(location.hash.slice(0, -6), "back", "← Community"));
      }
      const labels = el("div", "columns");
      labels.append(el("span", "", "Song / Artist"), el("span", "", "Community"), el("span", "", "Published"));
      section.append(heading("Songs"), labels);
      empty = "No songs available right now.";
    }
    list.className = page.feed || page.profile ? "feed" : "songs";
    for (const item of page.items) {
      if (time >= item.deadlineMs) continue;
      const c = page.communities.find(c => c.communityId === item.communityId);
      if (!c || time >= c.deadlineMs) continue;
      if (page.feed || page.profile) list.append(feedCard(page, item, c, time, controls));
      else if (item.kind === "song") list.append(songRow(track(page, item), c, time, controls));
    }
  } else {
    if (!("items" in page)) return communityView(page.item, time, controls);
    section.append(heading("Communities"));
    empty = "No communities available right now.";
    list.className = "directory";
    for (const c of page.items) if (time < c.deadlineMs) list.append(communityRow(c, time));
  }
  section.append(list);
  if (!list.childElementCount) {
    section.append(el("p", "empty", page.hasMore ? "Nothing here right now. Try the next page." : empty));
  }
  const pager = el("div", "pager");
  if (controls.previous) pager.append(button("action", "← Previous", () => controls.move(false)));
  if (page.hasMore) pager.append(button("action", "Next page →", () => controls.move(true)));
  section.append(pager);
  return section;
}
