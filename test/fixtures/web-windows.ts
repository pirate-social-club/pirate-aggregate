import assert from "node:assert/strict";
import type { JSHandle, Page } from "playwright";
import { deploymentId, parsePost, parseSongs, type Song } from "../../packages/public-api/contract.ts";
import { addCatalogRows, author, north, post, south, start } from "./public-projection.ts";
import { title } from "./web-catalog.ts";
import { browserJson, type Site } from "./web-site.ts";
import { installClock } from "./web-clicks.ts";

type Scenario = (name: string, run: (page: Page) => Promise<void>) => Promise<void>;
const base = "/v1/" + deploymentId;
const context = { deploymentId, nowMs: start };
const row = (page: Page, name: string) => page.getByTestId("song").filter({ hasText: name });
const next = (page: Page) => page.getByRole("button", { name: /next page/i });
const previous = (page: Page) => page.getByRole("button", { name: /previous/i });
const isTrack = (s: Song) => s.communityId === north && s.postId === post;

// Separate dispatch from delivery. Only explicitly admitted reads reach the
// service, so a later post check or list retry cannot hide stale playback.
async function catalog(page: Page, { api, web }: Site) {
  const songs = api + base + "/songs?limit=30";
  const detail = api + base + "/posts/" + north + "/" + post;
  const [response] = await Promise.all([page.waitForResponse(songs), page.goto(web + "/#/songs")]);
  const first = parseSongs(await browserJson(page, response), context);
  await row(page, title).getByTestId("play").waitFor();
  const track = first.items.find(isTrack);
  assert.ok(track?.mediaUrl && track.artworkUrl);

  const calls = await page.evaluateHandle(() => {
    const send = window.fetch.bind(window);
    const reads: { url: string; dispatch: () => void; deliver: () => void }[] = [];
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const dispatch = Promise.withResolvers<void>();
      const deliver = Promise.withResolvers<void>();
      reads.push({ url, dispatch: () => dispatch.resolve(), deliver: () => deliver.resolve() });
      const signal = init?.signal;
      signal?.throwIfAborted();
      signal?.addEventListener("abort", () => {
        dispatch.reject(signal.reason);
        deliver.resolve();
      }, { once: true });
      await dispatch.promise;
      window.observedJson.delete(url);
      const response = await send(input, init);
      await window.observedJson.get(url);
      await deliver.promise;
      return response;
    };
    return reads;
  });

  async function pending(index: number, url: string) {
    await page.waitForFunction(({ calls, index }) => calls.length > index, { calls, index });
    assert.equal(await calls.evaluate((reads, i) => reads[i].url, index), url);
  }

  async function read(index: number, url: string) {
    await pending(index, url);
    const [result] = await Promise.all([
      page.waitForResponse(url), calls.evaluate((reads, i) => reads[i].dispatch(), index),
    ]);
    return browserJson(page, result);
  }

  async function release(index: number) {
    await calls.evaluate(async (reads, i) => {
      reads[i].deliver();
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }, index);
  }

  async function play() {
    await row(page, title).getByTestId("play").click();
    await page.waitForFunction(() => window.playedMedia && !window.playedMedia.paused &&
      window.playedMedia.currentTime > 0);
    return page.evaluateHandle(() => window.playedMedia!);
  }

  const playerRead = async (index: number) => {
    const value = parsePost(await read(index, detail), { ...context, communityId: north, postId: post });
    assert.ok(value.item.kind === "song" && value.item.mediaUrl === track.mediaUrl);
    assert.equal(value.item.manifestSha256, track.manifestSha256);
    assert.equal(value.item.displayedRevision, track.displayedRevision);
    return { item: value.item, snapshot: value.snapshot };
  };

  const windowUrl = (cursor: string) => songs + "&cursor=" + cursor;
  async function windowRead(index: number, cursor: string) {
    const value = parseSongs(await read(index, windowUrl(cursor)), {
      ...context, cursor, snapshotExpiresAtMs: first.snapshotExpiresAtMs,
    });
    await release(index);
    return value;
  }

  async function successor() {
    assert.ok(first.nextCursor && first.items.length === 30);
    await next(page).click();
    const second = await windowRead(1, first.nextCursor);
    assert.equal(second.items.length, 1);
    const [last] = second.items;
    await row(page, last.titleOverride ?? last.originalTitle).waitFor();
    await previous(page).waitFor();
    assert.equal(await row(page, title).count(), 0);
    return second;
  }

  return { first, track, play, playerRead, release, pending, windowUrl, windowRead, successor };
}

function overlay(site: Site, withdrawn: boolean, artwork = true) {
  return site.pool.query(`UPDATE community_post_overlays SET withdrawn=$1,has_artwork=$2
    WHERE community_id=$3 AND post_id=$4`, [withdrawn, artwork, north, post]);
}

async function stopped(page: Page, audio: JSHandle<HTMLMediaElement>) {
  assert.ok(await audio.evaluate(a => a.paused && !a.ended && !a.hasAttribute("src")));
  assert.equal(await row(page, title).count(), 0);
  assert.equal(await page.getByTestId("player").getByText(title, { exact: true }).count(), 0);
}

async function withdrawalDuringRetry(page: Page, site: Site) {
  // An unrelated credit schedules a renewal while the song still has a long grant.
  const credit = (at: number) => site.pool.query(`UPDATE community_authors SET expires_at_ms=$1
    WHERE community_id=$2 AND author_id=$3`, [at, south, author]);
  try {
    await credit(start + 4000);
    const { first, track, play, playerRead, pending, windowUrl, windowRead, release } = await catalog(page, site);
    await credit(start + 26000);
    const url = windowUrl(first.pageCursor);
    await pending(0, url);
    const audio = await play();
    const art = page.getByTestId("player").locator("img");
    await page.waitForFunction(() =>
      document.querySelector<HTMLImageElement>('[data-testid="player"] img')?.naturalWidth);
    await overlay(site, false, false);
    const update = await playerRead(1);
    assert.equal(update.item.artworkUrl, null);
    assert.equal(update.item.deadlineMs, track.deadlineMs);
    await overlay(site, true, false);
    await release(1);
    await art.waitFor({ state: "detached" });
    assert.ok(await audio.evaluate(a => !a.paused));
    assert.ok(await row(page, title).isVisible());

    const renewal = await windowRead(0, first.pageCursor);
    assert.equal(renewal.items.length, first.items.length - 1);
    assert.ok(!renewal.items.some(isTrack));
    // Any retry is still waiting for dispatch. A safe local filter can also
    // complete without requesting another copy of the window.
    await page.waitForFunction(a => a.paused, audio);
    await stopped(page, audio);
  } finally {
    await overlay(site, false);
    await credit(start + 26000);
  }
}

async function returnAfterWithdrawal(page: Page, site: Site) {
  const remove = await addCatalogRows(site.pool, 25);
  try {
    const { first, play, playerRead, release, successor, windowRead } = await catalog(page, site);
    const audio = await play();
    await playerRead(0);
    await release(0);
    await successor();
    assert.ok(await audio.evaluate(a => a === window.playedMedia && !a.paused));
    await overlay(site, true);
    await previous(page).click();
    const returned = await windowRead(2, first.pageCursor);
    assert.equal(returned.items.length, 29);
    assert.ok(!returned.items.some(isTrack));
    await next(page).waitFor();
    assert.equal(await page.getByTestId("song").count(), 29);
    assert.equal(await previous(page).count(), 0);
    await stopped(page, audio);
  } finally {
    await overlay(site, false);
    await remove();
  }
}

async function expiredPlayer(page: Page, site: Site) {
  const remove = await addCatalogRows(site.pool, 25);
  const restore = () => site.pool.query(`UPDATE tip_watcher_state SET last_ok_at=to_timestamp($1)
    WHERE deployment_id=$2`, [start / 1000, deploymentId]);
  try {
    const { first, play, playerRead, release, successor, windowRead } = await catalog(page, site);
    const audio = await play();
    // Shorten only the pending post's deployment grant. Both list windows
    // retain their ordinary deadlines with the service clock fixed.
    await site.pool.query(`UPDATE tip_watcher_state t SET last_ok_at=to_timestamp($1-d.max_watcher_stale_seconds)
      FROM deployments d WHERE d.deployment_id=t.deployment_id AND t.deployment_id=$2`,
      [start / 1000 + 1, deploymentId]);
    const { snapshot } = await playerRead(0);
    assert.equal(snapshot.deadlineMs, start + 1000);
    await restore();
    const second = await successor();
    assert.ok(second.snapshot.deadlineMs > snapshot.deadlineMs);
    // Even measuring from body receipt would suffice. Wait from the later
    // page transition so no fixed dispatch or rendering speed is required.
    const boundary = await page.evaluate(ms => performance.now() + ms, snapshot.deadlineMs - snapshot.evaluatedAtMs);
    await page.waitForFunction(end => performance.now() >= end, boundary);
    assert.ok(await audio.evaluate(a => !a.paused));
    await release(0);
    await page.waitForFunction(a => a.paused, audio);
    await stopped(page, audio);
    assert.equal(await page.getByTestId("song").count(), 0);

    const retry = await windowRead(2, second.pageCursor);
    assert.deepEqual(retry.items.map(s => s.songKey), second.items.map(s => s.songKey));
    const [last] = second.items;
    await row(page, last.titleOverride ?? last.originalTitle).waitFor();
    assert.equal(await page.getByTestId("song").count(), 1);
    assert.equal(await next(page).count(), 0);
    await previous(page).click();
    const returned = await windowRead(3, first.pageCursor);
    assert.equal(returned.items.length, 30);
    await row(page, title).waitFor();
    assert.equal(await previous(page).count(), 0);
    assert.ok(await audio.evaluate(a => a.paused));
  } finally {
    await restore();
    await remove();
  }
}

async function rearmDuringRetry(page: Page, site: Site) {
  const credit = (at: number) => site.pool.query(`UPDATE community_authors SET expires_at_ms=$1
    WHERE community_id=$2 AND author_id=$3`, [at, south, author]);
  const deadline = (at: number | null) => site.pool.query(`UPDATE community_post_overlays SET item_expires_at_ms=$1
    WHERE community_id=$2 AND post_id=$3`, [at, north, post]);
  await installClock(page);
  try {
    await credit(start + 2000);
    const { first, play, playerRead, pending, windowUrl, windowRead, release } = await catalog(page, site);
    await credit(start + 26000);
    const url = windowUrl(first.pageCursor);
    await page.evaluate(() => window.clickClock.advance(1000));
    await pending(0, url);
    const audio = await play();
    await page.getByTestId("toggle").click();
    await page.waitForFunction(a => a.paused, audio);

    // A player response removes artwork during the pending list renewal.
    // This vetoes the in-flight window without stopping the recording.
    await overlay(site, false, false);
    assert.equal((await playerRead(1)).item.artworkUrl, null);
    await release(1);
    await page.getByTestId("player").locator("img").waitFor({ state: "detached" });
    await deadline(start + 1100);
    const result = await windowRead(0, first.pageCursor);
    assert.equal(result.items.find(isTrack)?.deadlineMs, start + 1100);
    await pending(2, url);
    // No retry may return or repair the grants before the old timer fires.
    const observed = await audio.evaluate(a => {
      const nextWake = window.clickClock.wake();
      window.clickClock.advance(1099);
      const buffered = a.hasAttribute("src");
      window.clickClock.advance(1100);
      return { nextWake, buffered, cleared: !a.hasAttribute("src") };
    });
    assert.ok(observed.nextWake <= 1100 && observed.buffered && observed.cleared);
    await stopped(page, audio);
  } finally {
    await deadline(null);
    await overlay(site, false);
    await credit(start + 26000);
  }
}

export async function checkWindows(site: Site, scenario: Scenario) {
  await scenario("a conflicting list retry rearms the shortened player and row deadlines", page => rearmDuringRetry(page, site));
  await scenario("a vetoed list renewal applies a withdrawal before its retry", page => withdrawalDuringRetry(page, site));
  await scenario("Previous stops playback when the original window loses the song", page => returnAfterWithdrawal(page, site));
  await scenario("an expired player response retries the current window", page => expiredPlayer(page, site));
}
