import assert from "node:assert/strict";
import type { Page } from "playwright";
import { deploymentId, parseFeed, parsePost } from "../../packages/public-api/contract.ts";
import { base, readFeed, scope } from "./feed-journey.ts";
import { north, post, second, south, start } from "./public-projection.ts";
import { host } from "./web-catalog.ts";
import { gateReads } from "./web-checks.ts";
import { browserJson, type Site } from "./web-site.ts";

type Scenario = (name: string, run: (page: Page) => Promise<void>,
  options: { playback: true; destination?: string }) => Promise<void>;
type SetTime = (ms: number) => void;
const destination = "https://" + host + "/?sing=" + post;

async function begin(page: Page, site: Site, playing: string) {
  const first = await readFeed(page, site, () => page.goto(site.web + "/#/feed"));
  const target = first.items.find(i => i.communityId === north && i.postId === post);
  const track = first.items.find(i => i.communityId === playing && i.postId === post);
  assert.ok(target?.kind === "song" && target.openDraw?.rewardPillUrl === destination);
  assert.ok(track?.kind === "song" && track.mediaUrl);
  const row = (id: string) => page.getByTestId("feed-song").filter({
    has: page.locator('a[href^="' + scope.replace(north, id) + "/p/" + post + '/r/"]'),
  });
  const lottery = row(north).getByTestId("feed-lottery");
  const gates = await gateReads(page);
  const url = (id: string) => site.api + base + "/posts/" + id + "/" + post;
  const check = async (index: number, nowMs: number) => {
    const response = await gates.read(index, url(north));
    const detail = parsePost(await browserJson(page, response), { deploymentId, communityId: north, postId: post, nowMs });
    assert.equal(detail.snapshot.evaluatedAtMs, nowMs);
    assert.ok(detail.item.kind === "song");
    assert.equal(detail.item.manifestSha256, target.manifestSha256);
    return { item: detail.item, community: detail.communities[0] };
  };
  await row(playing).getByTestId("play").click();
  const audio = await page.evaluateHandle(() => document.querySelector("audio")!);
  await page.waitForFunction(a => !a.paused && a.currentTime > 0, audio);
  assert.equal(await audio.evaluate(a => a.currentSrc), site.api + track.mediaUrl);
  assert.equal(await gates.count(), 1);
  return { first, target, lottery, audio, gates, check, url, row };
}

async function restored(page: Page, site: Site, setTime: SetTime) {
  const sibling = (at: number) => site.pool.query(`UPDATE community_open_draws SET cutoff_at_ms=$1
    WHERE deployment_id=$2 AND community_id=$3 AND post_id=$4`, [at, deploymentId, north, second]);
  const grant = (at: number) => site.pool.query(`UPDATE community_open_draws SET grant_expires_at_ms=$1
    WHERE deployment_id=$2 AND community_id=$3 AND post_id=$4`, [at, deploymentId, north, post]);
  try {
    // The sibling sets the count deadline for both the player and the feed.
    assert.equal((await sibling(start + 4000)).rowCount, 1);
    const { first, target, lottery, gates, check, audio } = await begin(page, site, north);
    const initial = await check(0, start);
    assert.equal(initial.community.openDrawCount, 2);
    assert.equal(initial.community.countDeadlineMs, start + 4000);
    assert.deepEqual(initial.item.openDraw, target.openDraw);
    await gates.release(0);
    const attempts: string[] = [];
    page.on("request", request => {
      if (request.isNavigationRequest()) attempts.push(request.url());
    });

    // At half the interval the clock queues player read 1, then feed read 2.
    const at = start + 2000;
    setTime(at);
    await page.evaluate(() => window.clickClock.advance(2000));
    assert.equal(await gates.count(), 3);
    await lottery.click();
    assert.equal(await lottery.count(), 0);
    assert.equal(await gates.count(), 3);

    assert.equal((await grant(at)).rowCount, 1);
    const lost = await check(1, at);
    assert.equal(lost.community.openDrawCount, 1);
    assert.deepEqual(lost.item, { ...initial.item, openDraw: null });
    await gates.release(1);
    assert.ok(await audio.evaluate(a => a.isConnected && !a.paused));
    assert.equal(await gates.count(), 3);

    // A strictly later evaluation can restore the edition and its exact offer.
    // That new permission must not carry the earlier click through the loss.
    await grant(start + 26000);
    setTime(at + 1);
    const cursor = first.pageCursor;
    const response = await gates.read(2, site.api + base + "/feed?limit=30&cursor=" + cursor + "&kind=all");
    const renewed = parseFeed(await browserJson(page, response), {
      deploymentId, nowMs: at + 1, cursor, snapshotExpiresAtMs: first.snapshotExpiresAtMs,
    });
    assert.equal(renewed.snapshot.evaluatedAtMs, at + 1);
    assert.deepEqual(renewed.items, first.items);
    await gates.release(2);
    // Do not let a held, still-authorized post mask an erroneous handoff.
    if (await gates.count() === 4) {
      const confirmed = await check(3, at + 1);
      assert.deepEqual(confirmed.item.openDraw, target.openDraw);
      await gates.release(3);
    }
    assert.ok(await gates.count() <= 4);
    assert.deepEqual(attempts, []);
    assert.equal(page.url(), site.web + "/#/feed");
    assert.ok(await lottery.isVisible() && await lottery.isEnabled());
  } finally {
    setTime(start);
    await Promise.all([sibling(start), grant(start + 26000)]);
  }
}

async function unrelated(page: Page, site: Site, setTime: SetTime) {
  const withdraw = (value: boolean) => site.pool.query(`UPDATE community_post_overlays SET withdrawn=$1
    WHERE deployment_id=$2 AND community_id=$3 AND post_id=$4`, [value, deploymentId, south, post]);
  try {
    // Both songs have the same post ID. Only the southern player loses its grant.
    const { target, lottery, gates, check, audio, url, row } = await begin(page, site, south);
    await lottery.click();
    const confirmed = await check(1, start);
    assert.deepEqual(confirmed.item.openDraw, target.openDraw);
    assert.equal((await withdraw(true)).rowCount, 1);
    assert.equal((await gates.read(0, url(south))).status(), 404);
    await gates.release(0);
    await page.waitForFunction(a => !a.isConnected && a.paused && !a.hasAttribute("src"), audio);
    assert.equal(await row(south).count(), 0);
    assert.equal(await gates.count(), 2);
    assert.equal(page.url(), site.web + "/#/feed");

    // Keep the old document alive until release has observed the consumed body.
    // The scenario's normal route still validates and serves the one navigation.
    const allow = Promise.withResolvers<void>();
    await page.route(destination, async route => {
      await allow.promise;
      await route.fallback();
    });
    try {
      await gates.release(1);
      assert.equal(await gates.count(), 2);
    } finally {
      allow.resolve();
    }
    await page.waitForURL(destination);
  } finally {
    setTime(start);
    await withdraw(false);
  }
}

export async function checkOverlap(site: Site, scenario: Scenario, setTime: SetTime) {
  await scenario("another community losing its playing song does not cancel practice",
    page => unrelated(page, site, setTime), { playback: true, destination });
  // Run last on this site. The HTTP handler rejects any further requests
  // after the fixture clock returns to start from a later evaluation.
  await scenario("a restored draw needs a new click after the player saw its withdrawal",
    page => restored(page, site, setTime), { playback: true });
}
