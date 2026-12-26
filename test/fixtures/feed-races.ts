import assert from "node:assert/strict";
import type { Page } from "playwright";
import { deploymentId, parseAuthor } from "../../packages/public-api/contract.ts";
import { base, profile, scope } from "./feed-journey.ts";
import { video } from "./mixed-projection.ts";
import { author, north, post, start } from "./public-projection.ts";
import { gateReads } from "./web-checks.ts";
import { browserJson, type Site } from "./web-site.ts";

export async function profileWithdrawal(page: Page, { api, web, pool }: Site) {
  const url = api + base + "/authors/" + north + "/" + author + "?limit=30";
  const context = { deploymentId, communityId: north, authorId: author, nowMs: start };
  const [response] = await Promise.all([page.waitForResponse(url), page.goto(web + "/" + profile)]);
  const initial = parseAuthor(await browserJson(page, response), context);
  const cursor = initial.pageCursor;
  const renewal = url + "&cursor=" + cursor;
  const bounds = { ...context, cursor, snapshotExpiresAtMs: initial.snapshotExpiresAtMs };
  const open = page.getByTestId("open-author");
  await open.waitFor();
  const song = page.getByTestId("feed-song").filter({
    has: page.locator('a[href^="' + scope + "/p/" + post + '/r/"]'),
  });
  const clip = page.getByTestId("feed-video");
  await clip.getByTestId("play-video").waitFor();
  assert.equal(await clip.getByTestId("backing-song").getAttribute("href"),
    await song.getByTestId("song-detail").getAttribute("href"));

  let navigations = 0;
  page.on("request", request => {
    if (request.isNavigationRequest()) navigations++;
  });
  const { read, release, count } = await gateReads(page);
  await song.getByTestId("play").click();
  await page.waitForFunction(() => {
    const audio = document.querySelector("audio");
    return audio && !audio.paused && audio.currentTime > 0;
  });
  const audio = await page.evaluateHandle(() => document.querySelector("audio")!);

  // Leave the post check queued. Deliver the complete profile first so
  // the click has already passed its initial checks and is waiting on audio.
  await open.click();
  const stale = parseAuthor(await browserJson(page, await read(1, renewal)), bounds);
  assert.deepEqual(stale.items, initial.items);
  assert.ok(stale.items.some(i => i.kind === "song" && i.postId === post && i.mediaUrl));
  assert.ok(stale.items.some(i => i.kind === "video" && i.postId === video && i.backingSongPostId === post));
  await release(1);
  assert.ok(await open.isDisabled());
  assert.equal(await count(), 2);

  async function checkWithdrawal() {
    assert.equal(await song.count(), 0);
    assert.equal(await clip.count(), 0);
    assert.equal(await page.getByText("Backing track", { exact: true }).count(), 0);
    assert.equal(await page.locator("audio, video").count(), 0);
    assert.equal(navigations, 0);
    assert.equal(page.url(), web + "/" + profile);
  }

  const withdraw = (value: boolean) => pool.query(
    "UPDATE community_post_overlays SET withdrawn=$1 WHERE community_id=$2 AND post_id=$3", [value, north, post]);
  try {
    assert.equal((await withdraw(true)).rowCount, 1);
    assert.equal((await read(0, api + base + "/posts/" + north + "/" + post)).status(), 404);
    await release(0);
    await page.waitForFunction(a => a.paused && !a.hasAttribute("src") && !a.buffered.length, audio);
    await checkWithdrawal();

    // The retry must use the same window and must not replay Open profile.
    // Inspect the page again while even the fresh response is held back.
    const fresh = parseAuthor(await browserJson(page, await read(2, renewal)), bounds);
    assert.deepEqual(fresh.items, initial.items.filter(i => i.postId !== post && i.postId !== video));
    await checkWithdrawal();
    await release(2);
    await page.getByTestId("feed-live").waitFor();
    assert.equal(await page.getByTestId("feed-song").count(), 1);
    assert.ok(await open.isEnabled());
    assert.equal(await count(), 3);
    await checkWithdrawal();
  } finally {
    await withdraw(false);
    await audio.dispose();
  }
}
