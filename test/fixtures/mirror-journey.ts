import assert from "node:assert/strict";
import { join } from "node:path";
import type { Page } from "playwright";
import { deploymentId, parsePost } from "../../packages/public-api/contract.ts";
import { imagesReady } from "./isolated-web.ts";
import { north, post } from "./public-projection.ts";
import { browserJson, observeJson } from "./web-site.ts";

export async function exerciseMirror(page: Page, entry: string, web: string, now: number,
  advance: (offsetMs: number) => void, mobile: boolean) {
  const song = "/d/" + deploymentId + "/c/" + north + "/p/" + post;
  const detail = web + "/v1/" + deploymentId + "/posts/" + north + "/" + post;
  const expiry = 4000;
  await observeJson(page, web);
  const [feed, html] = await Promise.all([
    page.waitForResponse(r => r.url().split("?")[0] === web + "/v1/" + deploymentId + "/feed"),
    page.goto(entry + "?api=https://override.invalid"),
  ]);
  assert.equal(html?.status(), 200);
  assert.equal(feed.status(), 200);
  assert.equal(await page.locator('meta[property^="og:"], link[rel="canonical"], [data-initial-route]').count(), 0);
  const link = page.getByTestId("feed-song").filter({ hasText: "Backing track" }).getByTestId("song-detail");
  await link.waitFor();
  const location = () => {
    const url = new URL(page.url());
    return url.origin + url.pathname + url.hash;
  };
  assert.equal(location(), entry + "#/feed");
  await imagesReady(page);
  const [response] = await Promise.all([page.waitForResponse(detail), link.click()]);
  const { item } = parsePost(await browserJson(page, response), {
    deploymentId, communityId: north, postId: post, nowMs: now,
  });
  assert.ok(item.kind === "song" && item.artworkUrl && item.mediaUrl);
  assert.equal(item.deadlineMs, now + expiry);
  const pinned = entry + "#" + song + "/r/" + item.displayedRevision + "/" + item.manifestSha256;
  await page.getByRole("heading", { name: "Backing track", exact: true }).waitFor();
  assert.equal(location(), pinned);
  await imagesReady(page);
  const picture = page.locator('main img[src="' + web + item.artworkUrl + '"]');
  assert.ok(await picture.isVisible());
  assert.equal(await picture.getAttribute("crossorigin"), "anonymous");

  await page.evaluate(() => navigator.clipboard.writeText("Before copy"));
  await page.getByTestId("copy-link").click();
  await page.waitForFunction(async url => await navigator.clipboard.readText() === url, web + song);
  const [grant, stream] = await Promise.all([
    page.waitForResponse(detail), page.waitForResponse(web + item.mediaUrl), page.getByTestId("play").click(),
  ]);
  assert.equal(grant.status(), 200);
  assert.ok([200, 206].includes(stream.status()));
  await page.waitForFunction(url => {
    const audio = document.querySelector("audio");
    return audio && audio.currentSrc === url && !audio.paused && audio.crossOrigin === "anonymous" &&
      audio.currentTime > 0 && audio.seekable.length > 0;
  }, web + item.mediaUrl);
  const audio = await page.evaluateHandle(() => document.querySelector("audio")!);
  await imagesReady(page);
  const output = process.env.WEB_SCREENSHOTS;
  if (output) await page.screenshot({
    path: join(output, mobile ? "mirror-hns.png" : "mirror-gateway.png"), animations: "disabled",
  });

  // Cross the deadline in one browser task so a renewal cannot mask a missed heartbeat.
  advance(expiry);
  const denied = page.waitForResponse(detail);
  const boundary = await audio.evaluate((a, end) => {
    window.clickClock.advance(end - 1);
    const playing = a.isConnected && !a.paused && !!document.querySelector("main article");
    window.clickClock.advance(end);
    return { playing, stopped: a.paused && !a.hasAttribute("src") && !a.isConnected,
      cleared: !document.querySelector("main article, audio") };
  }, expiry);
  assert.deepEqual(boundary, { playing: true, stopped: true, cleared: true });
  assert.equal((await denied).status(), 404);
  assert.equal(location(), pinned);
  await audio.dispose();
}
