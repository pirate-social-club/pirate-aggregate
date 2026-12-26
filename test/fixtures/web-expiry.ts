import assert from "node:assert/strict";
import type { Page } from "playwright";
import { deploymentId, parsePost, parseSongs } from "../../packages/public-api/contract.ts";
import { author, north, post, second, south, start } from "./public-projection.ts";
import { artist, title } from "./web-catalog.ts";
import { browserJson, type Site } from "./web-site.ts";

type Scenario = (name: string, run: (page: Page) => Promise<void>) => Promise<void>;
const base = "/v1/" + deploymentId;
const context = { deploymentId, nowMs: start };
const track = "Night Ferry";
const row = (page: Page, name: string) => page.getByTestId("song").filter({ hasText: name });

async function catalog(page: Page, { web, api }: Site) {
  const [response] = await Promise.all([
    page.waitForResponse(api + base + "/songs?limit=30"), page.goto(web + "/#/songs"),
  ]);
  const list = parseSongs(await browserJson(page, response), context);
  await row(page, track).waitFor();
  return list;
}

// Each slot admits one real post read. Keep all other fetches pending until
// cancellation or context teardown so retries cannot repair a failed check.
async function checks(page: Page, site: Site, posts: [string, string][]) {
  const urls = posts.map(([group, id]) => site.api + base + "/posts/" + group + "/" + id);
  const slots = await page.evaluateHandle(urls => {
    const send = window.fetch.bind(window);
    const reads = urls.map(url => ({ url, ready: false, deliver: Promise.withResolvers<void>() }));
    let next = 0;
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const read = reads[next];
      if (!read || url !== read.url) {
        return new Promise<Response>((_, reject) => {
          const signal = init?.signal;
          if (signal) {
            signal.throwIfAborted();
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }
        });
      }
      next++;
      window.observedJson.delete(url);
      const response = await send(input, init);
      await window.observedJson.get(url);
      read.ready = true;
      await read.deliver.promise;
      return response;
    };
    return reads;
  }, urls);

  async function read(index: number, trigger?: () => Promise<void>) {
    const [response] = await Promise.all([page.waitForResponse(urls[index]), trigger?.()]);
    await page.waitForFunction(({ slots, index }) => slots[index].ready, { slots, index });
    const [communityId, postId] = posts[index];
    const result = parsePost(await browserJson(page, response), { ...context, communityId, postId });
    assert.equal(result.snapshot.evaluatedAtMs, start);
    return result;
  }

  async function release(index: number) {
    await slots.evaluate(async (reads, i) => {
      reads[i].deliver.resolve();
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }, index);
  }
  return { read, release };
}

async function playing(page: Page) {
  await page.waitForFunction(() => window.playedMedia && !window.playedMedia.paused &&
    window.playedMedia.currentTime > 0);
  return page.evaluateHandle(() => window.playedMedia!);
}

function itemDeadline(site: Site, value: number | null) {
  return site.pool.query(`UPDATE community_post_overlays SET item_expires_at_ms=$1
    WHERE community_id=$2 AND post_id=$3`, [value, north, second]);
}

async function expiredInFlight(page: Page, site: Site) {
  const list = await catalog(page, site);
  const grant = list.items.find(s => s.communityId === north && s.postId === second);
  assert.ok(grant?.mediaUrl && grant.deadlineMs > start + 20000);
  const { read, release } = await checks(page, site, [[north, second]]);
  try {
    await itemDeadline(site, start + 250);
    const shorter = await read(0, () => row(page, track).getByTestId("play").click());
    assert.equal(shorter.item.deadlineMs, start + 250);
    assert.equal(shorter.item.mediaUrl, grant.mediaUrl);
    const audio = await playing(page);
    // Even a clock starting when the body arrived must now reach expiry.
    const interval = shorter.item.deadlineMs - shorter.snapshot.evaluatedAtMs;
    const boundary = await page.evaluate(ms => performance.now() + ms, interval);
    await page.waitForFunction(end => performance.now() >= end, boundary);
    assert.ok(await audio.evaluate(a => !a.paused));
    assert.ok(await row(page, track).getByTestId("play").isVisible());
    await release(0);
    // Inspect the first render directly, without waiting for an eventual retry.
    assert.ok(await audio.evaluate(a => a.paused && !a.ended));
    assert.equal(await row(page, track).count(), 0);
    assert.equal(await page.getByTestId("player").getByText(track, { exact: true }).count(), 0);
  } finally {
    await itemDeadline(site, null);
  }
}

async function overlappingDeadlines(page: Page, site: Site) {
  const credit = (at: number) => site.pool.query(`UPDATE community_authors SET expires_at_ms=$1
    WHERE community_id=$2 AND author_id=$3`, [at, north, author]);
  await catalog(page, site);
  const { read, release } = await checks(page, site, [[north, second], [north, second], [north, second]]);
  const main = page.getByRole("main");
  try {
    // Schedule an early detail renewal without shortening the song itself.
    await credit(start + 5000);
    const initial = await read(0, () => row(page, track).getByTestId("song-detail").click());
    const originalCredit = initial.authors[0];
    assert.equal(originalCredit.deadlineMs, start + 5000);
    await credit(start + 26000);
    const deadline = start + 6500;
    const boundary = await page.evaluate(ms => performance.now() + ms, deadline - start);
    await release(0);
    const older = await read(1);
    assert.ok(older.item.deadlineMs > deadline && older.authors[0].deadlineMs > deadline);
    await itemDeadline(site, deadline);
    const newer = await read(2, () => main.getByTestId("play").click());
    assert.equal(newer.item.deadlineMs, deadline);
    assert.equal(newer.snapshot.evaluatedAtMs, older.snapshot.evaluatedAtMs);
    assert.equal(newer.communities[0].deadlineMs, older.communities[0].deadlineMs);
    assert.ok(newer.item.mediaUrl && newer.item.mediaUrl === older.item.mediaUrl);
    const audio = await playing(page);
    await release(2);
    await release(1);
    assert.ok(await audio.evaluate(a => !a.paused));
    assert.ok(await main.getByTestId("open-song").isVisible());

    await page.waitForFunction(end => performance.now() >= end, boundary);
    assert.ok(await audio.evaluate(a => a.paused && !a.ended));
    assert.equal(await main.getByText(track, { exact: true }).count(), 0);
    for (const id of ["play", "open-song", "karaoke"]) assert.equal(await main.getByTestId(id).count(), 0);
  } finally {
    await itemDeadline(site, null);
    await credit(start + 26000);
  }
}

async function nameOnly(page: Page, site: Site, group: string) {
  const same = group === north;
  const name = same ? track : "Static in Bloom";
  const label = same ? "Harbor Tapes" : "Platform Signals";
  const setName = (value: string | null) => site.pool.query(`UPDATE community_authors SET display_name=$1
    WHERE community_id=$2 AND author_id=$3`, [value, north, author]);
  const list = await catalog(page, site);
  const prior = list.authors.find(a => a.communityId === north && a.authorId === author);
  assert.ok(prior?.displayName);
  const { read, release } = await checks(page, site, [[group, same ? second : post], [north, post]]);
  const player = page.getByTestId("player");
  const playingPost = await read(0, () => row(page, name).getByTestId("play").click());
  assert.equal(playingPost.item.authorId, author);
  await release(0);
  const audio = await playing(page);
  await player.getByText(label, { exact: true }).waitFor();
  try {
    await setName(null);
    const detail = await read(1, () => row(page, title).getByTestId("song-detail").click());
    assert.equal(detail.item.authorId, author);
    assert.deepEqual(detail.authors, [{ ...prior, displayName: null }]);
    assert.ok(detail.item.kind === "song" && detail.item.artistOverride === artist);
    await release(1);
    const main = page.getByRole("main");
    await main.getByText(artist, { exact: true }).waitFor();
    assert.equal(await page.getByText(prior.displayName, { exact: true }).count(), 0);
    assert.ok(await player.getByText(same ? "Unknown artist" : label, { exact: true }).isVisible());
    assert.ok(await audio.evaluate(a => a === window.playedMedia && !a.paused));
  } finally {
    await setName(prior.displayName);
  }
}

async function switchTracks(page: Page, site: Site) {
  const list = await catalog(page, site);
  const other = list.items.find(s => s.communityId === north && s.postId === second);
  assert.ok(other?.mediaUrl);
  const { read, release } = await checks(page, site, [[north, post], [north, second]]);
  const label = track + " · Live take";
  const rename = (value: string | null) => site.pool.query(`UPDATE community_post_overlays SET title_override=$1
    WHERE community_id=$2 AND post_id=$3`, [value, north, second]);
  try {
    await read(0, () => row(page, title).getByTestId("play").click());
    const first = await playing(page);
    await rename(label);
    const next = await read(1, () => row(page, track).getByTestId("play").click());
    assert.ok(next.item.kind === "song" && next.item.titleOverride === label);
    const audio = await playing(page);
    assert.ok(await first.evaluate(a => a.paused && !a.hasAttribute("src")));
    // Complete the old check first. The healthy new check must be accepted
    // immediately since the fixture admits no further attempts.
    await release(0);
    await release(1);
    await page.getByTestId("player").getByText(label, { exact: true }).waitFor();
    assert.ok(await audio.evaluate(a => a === window.playedMedia && !a.paused));
    assert.equal(await page.getByTestId("song").count(), list.items.length);
  } finally {
    await rename(other.titleOverride);
  }
}

export async function checkExpiry(site: Site, scenario: Scenario) {
  await scenario("a healthy check for a replaced song preserves the new player check", page => switchTracks(page, site));
  await scenario("item expiry in transit stops the old audio and removes the row", page => expiredInFlight(page, site));
  await scenario("a tied detail renewal cannot extend a shorter player grant", page => overlappingDeadlines(page, site));
  await scenario("clearing a display name updates the player and preserves the artist override",
    page => nameOnly(page, site, north));
  await scenario("clearing a name preserves the same author in another community",
    page => nameOnly(page, site, south));
}
