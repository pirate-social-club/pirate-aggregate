import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { deploymentId, parseAuthor, parseFeed, parsePost } from "../../packages/public-api/contract.ts";
import { base, profile, readFeed, scope } from "./feed-journey.ts";
import { author, north, post, second, south, start } from "./public-projection.ts";
import { host } from "./web-catalog.ts";
import { gateReads } from "./web-checks.ts";
import { browserJson, type Site } from "./web-site.ts";

type Scenario = (name: string, run: (page: Page) => Promise<void>,
  options: { playback: true; destination?: string }) => Promise<void>;
type SetTime = (ms: number) => void;
const destination = "https://" + host + "/?sing=" + post;
const authorPath = base + "/authors/" + north + "/" + author + "?limit=30";
const authorScope = { deploymentId, communityId: north, authorId: author };

async function initialPage(page: Page, site: Site, nowMs: number, onProfile: boolean) {
  if (!onProfile && nowMs === start) return readFeed(page, site, () => page.goto(site.web + "/#/feed"));
  // readFeed validates against start. Later scenarios share the advancing API clock.
  const [response] = await Promise.all([
    page.waitForResponse(site.api + (onProfile ? authorPath : base + "/feed?limit=30&kind=all")),
    page.goto(site.web + "/" + (onProfile ? profile : "#/feed")),
  ]);
  const data = await browserJson(page, response);
  return onProfile ? parseAuthor(data, { ...authorScope, nowMs }) : parseFeed(data, { deploymentId, nowMs });
}

async function begin(page: Page, site: Site, playing: string, nowMs: number, onProfile = false) {
  const first = await initialPage(page, site, nowMs, onProfile);
  assert.equal(first.snapshot.evaluatedAtMs, nowMs);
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
    return { item: detail.item, community: detail.communities[0], authors: detail.authors };
  };
  await row(playing).getByTestId("play").click();
  const audio = await page.evaluateHandle(() => document.querySelector("audio")!);
  await page.waitForFunction(a => !a.paused && a.currentTime > 0, audio);
  assert.equal(await audio.evaluate(a => a.currentSrc), site.api + track.mediaUrl);
  assert.equal(await gates.count(), 1);
  return { first, target, lottery, audio, gates, check, url, row };
}

async function restored(page: Page, site: Site, setTime: SetTime, listFirst: boolean) {
  const opened = listFirst ? start + 3000 : start;
  setTime(opened);
  const sibling = (at: number) => site.pool.query(`UPDATE community_open_draws SET cutoff_at_ms=$1
    WHERE deployment_id=$2 AND community_id=$3 AND post_id=$4`, [at, deploymentId, north, second]);
  const grant = (at: number) => site.pool.query(`UPDATE community_open_draws SET grant_expires_at_ms=$1
    WHERE deployment_id=$2 AND community_id=$3 AND post_id=$4`, [at, deploymentId, north, post]);
  try {
    // The sibling sets the count deadline for both the player and the feed.
    assert.equal((await sibling(opened + 4000)).rowCount, 1);
    const { first, target, lottery, gates, check, audio } = await begin(page, site, north, opened);
    const initial = await check(0, opened);
    assert.equal(initial.community.openDrawCount, 2);
    assert.equal(initial.community.countDeadlineMs, opened + 4000);
    assert.deepEqual(initial.item.openDraw, target.openDraw);
    await gates.release(0);
    const attempts: string[] = [];
    page.on("request", request => {
      if (request.isNavigationRequest()) attempts.push(request.url());
    });

    // At half the interval the clock queues player read 1, then feed read 2.
    const at = opened + 2000;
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
    if (!listFirst) {
      await gates.release(1);
      assert.ok(await audio.evaluate(a => a.isConnected && !a.paused));
      assert.equal(await gates.count(), 3);
    }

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
    if (listFirst) {
      // The list has advanced the playing edition's evaluation. The older
      // post still disproves uninterrupted permission for the pending click.
      assert.equal(await gates.count(), 3);
      assert.ok(await page.getByTestId("checking-offer").isVisible());
      await gates.release(1);
    }
    assert.ok(await audio.evaluate(a => a.isConnected && !a.paused));
    // Do not let a held, still-authorized post mask an erroneous handoff.
    if (await gates.count() === 4) {
      const confirmed = await check(3, at + 1);
      assert.deepEqual(confirmed.item.openDraw, target.openDraw);
      await gates.release(3);
    }
    assert.ok(await gates.count() <= 4);
    assert.deepEqual(attempts, []);
    assert.equal(page.url(), site.web + "/#/feed");
    assert.equal(await page.getByTestId("checking-offer").count(), 0);
    if (!listFirst) assert.ok(await lottery.isVisible() && await lottery.isEnabled());
  } finally {
    await Promise.all([sibling(start), grant(start + 26000)]);
  }
}

async function unrelated(page: Page, site: Site) {
  const withdraw = (value: boolean) => site.pool.query(`UPDATE community_post_overlays SET withdrawn=$1
    WHERE deployment_id=$2 AND community_id=$3 AND post_id=$4`, [value, deploymentId, south, post]);
  try {
    // Both songs have the same post ID. Only the southern player loses its grant.
    const { target, lottery, gates, check, audio, url, row } = await begin(page, site, south, start);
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

    // Observe the successful check at the destination. Chromium can suspend
    // animation frames in the old document as soon as navigation starts.
    const actions: string[] = [];
    page.on("request", request => {
      if (request.resourceType() === "fetch" || request.isNavigationRequest()) actions.push(request.url());
    });
    await Promise.all([page.waitForURL(destination), gates.deliver(1)]);
    assert.deepEqual(actions, [destination]);
  } finally {
    await withdraw(false);
  }
}

async function expiredProfile(page: Page, site: Site, setTime: SetTime) {
  const opened = start + 6000;
  const expires = opened + 4000;
  const override = randomUUID();
  const credit = (at: number) => site.pool.query(`UPDATE community_authors SET expires_at_ms=$1
    WHERE deployment_id=$2 AND community_id=$3 AND author_id=$4`, [at, deploymentId, north, author]);
  setTime(opened);
  try {
    assert.equal((await credit(expires)).rowCount, 1);
    const { first, target, lottery, gates, check, audio } = await begin(page, site, north, opened, true);
    assert.ok("author" in first && first.author.deadlineMs === expires);
    assert.ok(target.openDraw && target.openDraw.deadlineMs > expires + 1 && target.deadlineMs > expires + 1);
    const initial = await check(0, opened);
    assert.equal(initial.authors[0].deadlineMs, expires);
    assert.ok(initial.item.mediaUrl);
    await gates.release(0);

    // Both early renewals must finish before the click. Keep the browser
    // clock frozen during delivery so no later player retry can intervene.
    const early = opened + 2000;
    setTime(early);
    await page.evaluate(() => window.clickClock.advance(2000));
    assert.equal(await gates.count(), 3);
    assert.deepEqual(await check(1, early), initial);
    await gates.release(1);
    const cursor = first.pageCursor;
    const renewal = site.api + authorPath + "&cursor=" + cursor;
    const updated = parseAuthor(await browserJson(page, await gates.read(2, renewal)), {
      ...authorScope, nowMs: early, cursor, snapshotExpiresAtMs: first.snapshotExpiresAtMs,
    });
    assert.equal(updated.snapshot.evaluatedAtMs, early);
    assert.equal(updated.author.deadlineMs, expires);
    assert.deepEqual(updated.items, first.items);
    await gates.release(2);
    await page.waitForFunction(a => !a.paused && a.readyState === HTMLMediaElement.HAVE_ENOUGH_DATA &&
      a.buffered.length && a.buffered.end(a.buffered.length - 1) > a.currentTime, audio);
    const attempts: string[] = [];
    page.on("request", request => {
      if (request.isNavigationRequest()) attempts.push(request.url());
    });
    await page.evaluate(() => window.clickClock.advance(3999));
    assert.equal(await gates.count(), 3);
    await lottery.click();
    assert.equal(await gates.count(), 4);

    // The post response advances the browser's server estimate across the
    // profile deadline. The song and its draw are still independently valid.
    await site.pool.query(`INSERT INTO moderation_overrides
      (override_id,deployment_id,scope_kind,community_id,target_id,action,reason_code)
      VALUES ($1,$2,'post',$3,$4,'suppress_media','fixture')`, [override, deploymentId, north, post]);
    setTime(expires + 1);
    const suppressed = await check(3, expires + 1);
    assert.deepEqual(suppressed.authors, []);
    assert.equal(suppressed.item.authorId, null);
    assert.equal(suppressed.item.mediaUrl, null);
    assert.deepEqual(suppressed.item.openDraw, target.openDraw);
    assert.ok(await page.getByTestId("open-author").isVisible());
    assert.ok(await audio.evaluate(a => a.isConnected && !a.paused && a.buffered.length > 0));
    await gates.release(3);

    // No other response can have stopped playback. Even the profile 404
    // remains gated until the original element has dropped its buffered data.
    assert.ok(await audio.evaluate(a => !a.isConnected && a.paused && !a.hasAttribute("src")));
    await page.waitForFunction(a => !a.buffered.length && a.readyState === HTMLMediaElement.HAVE_NOTHING, audio);
    assert.equal(await page.getByTestId("open-author").count(), 0);
    assert.equal((await gates.read(4, renewal)).status(), 404);
    await gates.release(4);
    await page.getByRole("main").getByText(/no longer available/i).waitFor();
    assert.equal(await page.locator("audio").count(), 0);
    assert.equal(await gates.count(), 5);
    assert.equal(page.url(), site.web + "/" + profile);
    assert.deepEqual(attempts, []);
  } finally {
    await Promise.all([
      site.pool.query("DELETE FROM moderation_overrides WHERE override_id=$1", [override]),
      credit(start + 26000),
    ]);
  }
}

export async function checkOverlap(site: Site, scenario: Scenario, setTime: SetTime) {
  // Keep this group last. Server time advances across browser contexts.
  // The HTTP handler rejects a clock reset while it is still serving reads.
  try {
    await scenario("another community losing its playing song does not cancel practice",
      page => unrelated(page, site), { playback: true, destination });
    await scenario("a restored draw needs a new click after the player saw its withdrawal",
      page => restored(page, site, setTime, false), { playback: true });
    await scenario("a delayed player withdrawal cancels the click even after the feed restored the draw",
      page => restored(page, site, setTime, true), { playback: true });
    await scenario("a practice check losing media at profile expiry stops buffered audio",
      page => expiredProfile(page, site, setTime), { playback: true });
  } finally {
    setTime(start);
  }
}
