import assert from "node:assert/strict";
import type { Page } from "playwright";
import { deploymentId, parseFeed, parsePost } from "../../packages/public-api/contract.ts";
import { base, readFeed } from "./feed-journey.ts";
import { selectBacking, video } from "./mixed-projection.ts";
import { north, post, start } from "./public-projection.ts";
import { gateReads } from "./web-checks.ts";
import { browserJson, type Site } from "./web-site.ts";

async function playSecondEdition(page: Page, site: Site, digest: string) {
  const list = await readFeed(page, site, () => page.goto(site.web + "/#/feed/song"), { kind: "song" });
  const song = list.items.find(i => i.communityId === north && i.postId === post);
  assert.ok(song?.kind === "song" && song.mediaUrl && song.displayedRevision === "2");
  assert.equal(song.manifestSha256, digest);

  const gates = await gateReads(page);
  const row = page.getByTestId("feed-song").filter({ hasText: "Backing track" });
  await row.getByTestId("play").click();
  const response = await gates.read(0, site.api + base + "/posts/" + north + "/" + post);
  const { item } = parsePost(await browserJson(page, response), {
    deploymentId, communityId: north, postId: post, nowMs: start,
  });
  assert.ok(item.kind === "song" && item.displayedRevision === "2");
  assert.equal(item.manifestSha256, digest);
  assert.equal(item.mediaUrl, song.mediaUrl);

  // A successful player check repaints the list. Wait for that callback
  // and real playback before changing the edition served by the API.
  const before = await row.elementHandle();
  assert.ok(before);
  await gates.release(0);
  await page.waitForFunction(node => !node.isConnected, before);
  await before.dispose();
  await row.waitFor();
  const audio = await page.evaluateHandle(() => document.querySelector("audio")!);
  await page.waitForFunction(a => !a.paused && a.currentTime > 0 && a.readyState === HTMLMediaElement.HAVE_ENOUGH_DATA, audio);
  assert.equal(await audio.evaluate(a => a.currentSrc), site.api + song.mediaUrl);
  return { gates, audio };
}

export async function backingChange(page: Page, site: Site) {
  const second = await selectBacking(site.pool, 2);
  let playing: Awaited<ReturnType<typeof playSecondEdition>>;
  let first: string;
  try {
    playing = await playSecondEdition(page, site, second);
  } finally {
    first = await selectBacking(site.pool, 1);
  }
  assert.notEqual(first, second);
  const { gates, audio } = playing;
  try {
    await page.getByTestId("filter-video").click();
    const response = await gates.read(1, site.api + base + "/feed?limit=30&kind=video");
    const { items } = parseFeed(await browserJson(page, response), { deploymentId, nowMs: start, kind: "video" });
    assert.equal(items.length, 1);
    const [clip] = items;
    assert.ok(clip.kind === "video" && clip.mediaUrl && clip.communityId === north && clip.postId === video);
    assert.equal(clip.backingSongPostId, post);
    assert.equal(clip.backingSongRev, "1");
    assert.equal(clip.backingSongManifestSha256, first);

    // Hold all other reads. Navigation alone must leave the audio playing.
    assert.ok(await audio.evaluate(a => a.isConnected && !a.paused && !a.ended && !a.error));
    await gates.release(1);
    await page.getByTestId("feed-video").getByTestId("play-video").waitFor();
    await page.waitForFunction(a => !a.isConnected && a.paused && !a.hasAttribute("src") &&
      !a.buffered.length && a.readyState === HTMLMediaElement.HAVE_NOTHING, audio);
    assert.equal(await page.locator("audio").count(), 0);
    assert.equal(await gates.count(), 2);
  } finally {
    await audio.dispose();
  }
}
