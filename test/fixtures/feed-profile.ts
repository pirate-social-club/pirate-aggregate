import assert from "node:assert/strict";
import type { Page } from "playwright";
import { deploymentId, parseAuthor, parsePost } from "../../packages/public-api/contract.ts";
import { base, profile } from "./feed-journey.ts";
import { live, video } from "./mixed-projection.ts";
import { author, north, post, second, start } from "./public-projection.ts";
import { gateReads } from "./web-checks.ts";
import { browserJson, type Site } from "./web-site.ts";

export async function profileRefresh(page: Page, { api, web, pool }: Site) {
  // The runner requests two items from the service while preserving the client URL.
  const url = api + base + "/authors/" + north + "/" + author + "?limit=30";
  const context = { deploymentId, communityId: north, authorId: author, nowMs: start, limit: 2 };
  const [response] = await Promise.all([page.waitForResponse(url), page.goto(web + "/" + profile)]);
  const first = parseAuthor(await browserJson(page, response), context);
  assert.deepEqual(first.items.map(i => i.postId), [video, second]);
  assert.ok(first.nextCursor);
  const next = page.getByRole("button", { name: /next page/i });
  const previous = page.getByRole("button", { name: /previous/i });
  await next.waitFor();
  let navigations = 0;
  page.on("request", request => {
    if (request.isNavigationRequest()) navigations++;
  });

  const { read, release, count } = await gateReads(page);
  async function authorPage(index: number, cursor: string) {
    // Check the exact outbound cursor even if the service reuses a snapshot.
    const result = await read(index, url + "&cursor=" + cursor);
    const data = parseAuthor(await browserJson(page, result), {
      ...context, cursor, snapshotExpiresAtMs: first.snapshotExpiresAtMs,
    });
    await release(index);
    return data;
  }

  await next.click();
  const current = await authorPage(0, first.nextCursor);
  assert.deepEqual(current.items.map(i => i.postId), [post, live]);
  const [song] = current.items;
  assert.ok(song.kind === "song" && song.mediaUrl && current.community.display);
  const row = page.getByTestId("feed-song");
  await previous.waitFor();
  const pin = await row.getByTestId("song-detail").getAttribute("href");
  assert.ok(pin?.endsWith("/r/" + song.displayedRevision + "/" + song.manifestSha256));

  const original = current.community.display.description;
  const updated = "New recordings from the coast.";
  assert.notEqual(original, updated);
  const describe = (description: string) => pool.query(
    "UPDATE community_discovery_state SET display_json=display_json || $1::jsonb WHERE deployment_id=$2 AND community_id=$3",
    [{ description }, deploymentId, north]);
  try {
    assert.equal((await describe(updated)).rowCount, 1);
    await row.getByTestId("play").click();
    const check = await read(1, api + base + "/posts/" + north + "/" + post);
    const detail = parsePost(await browserJson(page, check), { deploymentId, communityId: north, postId: post, nowMs: start });
    assert.equal(detail.communities[0].display?.description, updated);
    assert.ok(detail.item.kind === "song" && detail.item.mediaUrl === song.mediaUrl);
    const audio = await page.evaluateHandle(() => document.querySelector("audio")!);
    await page.waitForFunction(a => !a.paused && a.currentTime > 0, audio);
    assert.equal(await audio.evaluate(a => a.currentSrc), api + song.mediaUrl);
    await release(1);

    const refreshed = await authorPage(2, current.pageCursor);
    assert.equal(refreshed.community.display?.description, updated);
    assert.deepEqual(refreshed.items, current.items);
    await page.getByTestId("feed-live").waitFor();
    assert.equal(await row.getByTestId("song-detail").getAttribute("href"), pin);
    assert.equal(await next.count(), 0);
    assert.ok(await audio.evaluate(a => document.querySelector("audio") === a && !a.paused));

    const at = await audio.evaluate(a => a.currentTime);
    await previous.click();
    const back = await authorPage(3, first.pageCursor);
    assert.equal(back.community.display?.description, updated);
    assert.deepEqual(back.items, first.items);
    await page.getByTestId("play-video").waitFor();
    assert.ok(await next.isVisible());
    assert.equal(await previous.count(), 0);
    await page.waitForFunction(({ audio, at }) => !audio.paused && audio.currentTime > at, { audio, at });
    assert.ok(await audio.evaluate(a => document.querySelector("audio") === a && !a.ended));
    assert.equal(await count(), 4);
    assert.equal(navigations, 0);
    assert.equal(page.url(), web + "/" + profile);
    await audio.dispose();
  } finally {
    await describe(original);
  }
}
