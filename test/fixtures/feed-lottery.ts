import assert from "node:assert/strict";
import { join } from "node:path";
import type { Page, Response } from "playwright";
import { deploymentId, parsePost } from "../../packages/public-api/contract.ts";
import { base, readFeed, scope } from "./feed-journey.ts";
import { selectBacking } from "./mixed-projection.ts";
import { author, north, post, start } from "./public-projection.ts";
import { bindHost, community, host, newHost } from "./web-catalog.ts";
import { gateReads } from "./web-checks.ts";
import { browserJson, type Site } from "./web-site.ts";

type Scenario = (name: string, run: (page: Page) => Promise<void>,
  options?: { size?: "desktop" | "phone"; destination?: string }) => Promise<void>;

const detail = base + "/posts/" + north + "/" + post;
const destination = "https://" + host + "/?sing=" + post;
const path = "/?from=feed&token=discard&sing=discard#/feed";
const pin = scope + "/p/" + post + "/r/";
const shortCutoff = 2000;
const originalCutoff = start + 25000;

async function openCard(page: Page, site: Site) {
  const feed = await readFeed(page, site, () => page.goto(site.web + path));
  const song = feed.items.find(i => i.communityId === north && i.postId === post);
  assert.ok(song?.kind === "song" && song.openDraw && song.displayedRevision === "1");
  assert.equal(song.openDraw.rewardPillUrl, destination);
  const row = page.getByTestId("feed-song").filter({
    has: page.locator('a[href="' + pin + '1/' + song.manifestSha256 + '"]'), hasText: "Backing track",
  });
  const offer = row.getByTestId("feed-offer");
  const button = row.getByTestId("feed-lottery");
  await button.waitFor();
  assert.ok(await button.evaluate(b => b instanceof HTMLButtonElement && !b.disabled));
  assert.equal((await button.innerText()).trim(), "Lottery · Testnet practice");
  const text = await offer.innerText();
  assert.ok(text.includes(community) && text.includes(host));
  const time = offer.locator("time");
  assert.ok(await time.isVisible() && (await time.innerText()).trim());
  assert.equal(await time.getAttribute("datetime"), new Date(song.openDraw.cutoffAtMs).toISOString());
  // The other community uses the same post ID. The video shares the song title.
  assert.equal(await page.getByTestId("feed-song").count(), 3);
  assert.equal(await page.getByTestId("feed-video").count(), 1);
  assert.equal(await page.getByTestId("feed-live").count(), 1);
  assert.equal(await page.getByTestId("feed-lottery").count(), 1);
  assert.equal(await page.getByTestId("feed-offer").count(), 1);
  assert.equal(page.url(), site.web + path);
  const routes: string[] = [], navigations: string[] = [];
  page.on("framenavigated", frame => {
    if (frame === page.mainFrame()) routes.push(frame.url());
  });
  page.on("request", request => {
    if (request.isNavigationRequest()) navigations.push(request.url());
  });
  return { row, button, offer, song, routes, navigations, cursor: feed.pageCursor };
}

async function success(page: Page, site: Site, size: string) {
  const { row, button, routes } = await openCard(page, site);
  if (process.env.WEB_SCREENSHOTS) {
    await row.evaluate(async node => {
      await document.fonts.ready;
      await Promise.all(Array.from(node.querySelectorAll("img"), img => {
        img.loading = "eager";
        return img.decode();
      }));
    });
    await row.screenshot({ path: join(process.env.WEB_SCREENSHOTS, "feed-" + size + "-lottery.png") });
  }
  const events: string[] = [];
  page.on("request", request => {
    if (request.isNavigationRequest()) events.push(request.url());
    if (request.resourceType() === "fetch" && request.url().split("?")[0] !== site.api + base + "/feed") {
      events.push(request.method() + " " + request.url());
    }
  });
  page.on("response", response => {
    if (response.url() === site.api + detail) events.push(String(response.status()));
  });
  await button.click();
  await page.waitForURL(destination);
  assert.deepEqual(events, ["GET " + site.api + detail, "200", destination]);
  assert.deepEqual(routes, [destination]);
}

async function heldClick(page: Page, site: Site, card: Awaited<ReturnType<typeof openCard>>) {
  const gates = await gateReads(page);
  // Observe cancellation and optional list renewals without changing any response.
  const calls = await page.evaluateHandle(() => {
    const send = window.fetch;
    const log: { url: string; signal?: AbortSignal | null }[] = [];
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      log.push({ url: input instanceof Request ? input.url : String(input), signal: init?.signal });
      return send(input, init);
    };
    return log;
  });
  await card.button.click();
  assert.equal(await card.button.count(), 0);
  const wait = card.row.getByTestId("checking-offer");
  assert.ok(await wait.isVisible() && await wait.isDisabled());
  assert.ok(await wait.evaluate(node => node === document.activeElement));
  assert.equal(await card.offer.locator("time").count(), 0);
  const response = await gates.read(0, site.api + detail);
  assert.equal(response.request().method(), "GET");
  assert.equal(page.url(), site.web + path);
  assert.deepEqual(card.routes, []);
  assert.deepEqual(card.navigations, []);
  const aborted = () => calls.evaluate(log => log[0].signal?.aborted);
  assert.equal(await aborted(), false);

  async function finish() {
    // An abort opens the delivery gate itself. In that case the client may
    // discard the response without reading its body.
    if (!await aborted()) await gates.release(0);
    if (await gates.count() > 1) {
      const url = await calls.evaluate(log => log[1].url);
      const list = site.api + base + "/feed?limit=30";
      assert.ok(url === list + "&kind=all" || url === list + "&cursor=" + card.cursor + "&kind=all");
      assert.equal((await gates.read(1, url)).status(), 200);
      await gates.release(1);
    }
    assert.ok(await gates.count() <= 2);
    assert.equal(page.url(), site.web + path);
    assert.deepEqual(card.routes, []);
    assert.deepEqual(card.navigations, []);
  }
  return { gates, response, aborted, finish };
}

async function checkedSong(page: Page, response: Response) {
  const { item } = parsePost(await browserJson(page, response), {
    deploymentId, communityId: north, postId: post, nowMs: start,
  });
  assert.ok(item.kind === "song");
  return item;
}

async function cutoff(site: Site, at: number) {
  const result = await site.pool.query(`UPDATE community_open_draws SET cutoff_at_ms=$1
    WHERE deployment_id=$2 AND community_id=$3 AND post_id=$4`, [at, deploymentId, north, post]);
  assert.equal(result.rowCount, 1);
}

async function expiry(page: Page, site: Site, held: boolean) {
  try {
    await cutoff(site, start + shortCutoff);
    const card = await openCard(page, site);
    assert.equal(card.song.openDraw?.deadlineMs, start + shortCutoff);
    if (held) {
      const click = await heldClick(page, site, card);
      const song = await checkedSong(page, click.response);
      assert.deepEqual(song.openDraw, card.song.openDraw);
      await page.evaluate(end => window.clickClock.advance(end), shortCutoff);
      // The service clock stays fixed. Only subsequent list reads see closure.
      await cutoff(site, start);
      await click.finish();
    } else {
      // Keep the early renewal pending across the boundary in one browser task.
      await gateReads(page);
      const state = await page.evaluate(end => {
        const visible = () => !!document.querySelector('[data-testid="feed-lottery"]');
        window.clickClock.advance(end - 1);
        const before = visible();
        window.clickClock.advance(end);
        return { before, after: visible() };
      }, shortCutoff);
      assert.deepEqual(state, { before: true, after: false });
    }
    assert.equal(await page.getByTestId("feed-offer").count(), 0);
    assert.equal(await card.button.count(), 0);
    assert.ok(await card.row.getByTestId("song-detail").isVisible());
  } finally {
    await cutoff(site, originalCutoff);
  }
}

type Change = "withdrawal" | "early closure" | "replacement cutoff" | "host change" | "edition change";

async function stale(page: Page, site: Site, change: Change) {
  const card = await openCard(page, site);
  const update = async (changed: boolean) => {
    if (change === "host change") return bindHost(site.pool, north, changed ? newHost : host);
    if (change === "edition change") return selectBacking(site.pool, changed ? 2 : 1);
    if (change === "early closure") return cutoff(site, changed ? start : originalCutoff);
    if (change === "replacement cutoff") return cutoff(site, changed ? originalCutoff - 5000 : originalCutoff);
    const result = await site.pool.query(`UPDATE community_post_overlays SET withdrawn=$1
      WHERE deployment_id=$2 AND community_id=$3 AND post_id=$4`, [changed, deploymentId, north, post]);
    assert.equal(result.rowCount, 1);
  };
  try {
    const digest = await update(true);
    const click = await heldClick(page, site, card);
    if (change === "withdrawal") {
      assert.equal(click.response.status(), 404);
    } else {
      const song = await checkedSong(page, click.response);
      if (change === "early closure") {
        assert.ok(song.karaokeUrl && !song.openDraw);
      } else if (change === "replacement cutoff") {
        assert.equal(song.openDraw?.rewardPillUrl, destination);
        assert.equal(song.openDraw?.cutoffAtMs, originalCutoff - 5000);
      } else if (change === "host change") {
        assert.equal(song.openDraw?.rewardPillUrl, "https://" + newHost + "/?sing=" + post);
      } else {
        assert.equal(song.displayedRevision, "2");
        assert.equal(song.manifestSha256, digest);
        assert.notEqual(digest, card.song.manifestSha256);
        assert.deepEqual(song.openDraw, card.song.openDraw);
      }
    }
    await click.finish();
    if (change === "replacement cutoff" && await card.offer.count()) {
      assert.equal(await card.offer.locator("time").getAttribute("datetime"), new Date(originalCutoff - 5000).toISOString());
    } else if (change === "host change" && await card.offer.count()) {
      const text = await card.offer.innerText();
      assert.ok(text.includes(newHost) && !text.includes(host));
    } else {
      assert.equal(await card.offer.count(), 0);
      assert.equal(await card.button.count(), 0);
    }
  } finally {
    await update(false);
  }
}

async function profilePractice(page: Page, site: Site) {
  // The built site must still load on engines without this newer Promise API.
  await page.addInitScript(() => { Reflect.deleteProperty(Promise, "withResolvers"); });
  const card = await openCard(page, site);
  assert.equal(await page.evaluate(() => "withResolvers" in Promise), false);
  await card.row.getByTestId("author-detail").click();
  await page.getByTestId("open-author").waitFor();
  assert.equal(new URL(page.url()).hash, scope + "/a/" + author);
  const [response] = await Promise.all([
    page.waitForResponse(site.api + detail),
    page.getByTestId("feed-lottery").click(),
  ]);
  assert.equal(response.status(), 200);
  await page.waitForURL(destination);
  assert.deepEqual(card.navigations, [destination]);
}

async function expiredCredit(page: Page, site: Site) {
  const creditUntil = (at: number) => site.pool.query(`UPDATE community_authors SET expires_at_ms=$1
    WHERE deployment_id=$2 AND community_id=$3 AND author_id=$4`, [at, deploymentId, north, author]);
  const prior = await site.pool.query(`SELECT expires_at_ms FROM community_authors
    WHERE deployment_id=$1 AND community_id=$2 AND author_id=$3`, [deploymentId, north, author]);
  try {
    assert.equal((await creditUntil(start + 4000)).rowCount, 1);
    const card = await openCard(page, site);
    const byline = card.row.getByTestId("author-detail");
    assert.ok(await byline.isVisible());
    const gates = await gateReads(page);
    await page.evaluate(() => window.clickClock.advance(2000));
    const pageUrl = site.api + base + "/feed?limit=30&cursor=" + card.cursor + "&kind=all";
    assert.equal((await gates.read(0, pageUrl)).status(), 200);
    await gates.release(0);

    // The browser has removed the byline locally. No replacement feed
    // has arrived, and the post still grants the same edition and draw.
    await creditUntil(start);
    await page.evaluate(() => window.clickClock.advance(4000));
    assert.equal(await byline.count(), 0);
    assert.equal(await gates.count(), 1);
    await card.button.click();
    const checked = await checkedSong(page, await gates.read(1, site.api + detail));
    assert.equal(checked.authorId, null);
    assert.equal(checked.manifestSha256, card.song.manifestSha256);
    assert.deepEqual(checked.openDraw, card.song.openDraw);
    await Promise.all([page.waitForURL(destination), gates.deliver(1)]);
    assert.deepEqual(card.routes, [destination]);
    assert.deepEqual(card.navigations, [destination]);
  } finally {
    await creditUntil(Number(prior.rows[0].expires_at_ms));
  }
}

async function leave(page: Page, site: Site) {
  const card = await openCard(page, site);
  const { response, gates, aborted } = await heldClick(page, site, card);
  assert.deepEqual((await checkedSong(page, response)).openDraw, card.song.openDraw);
  await page.getByTestId("filter-video").click();
  const list = await gates.read(1, site.api + base + "/feed?limit=30&kind=video");
  assert.equal(list.status(), 200);
  assert.equal(await aborted(), true);
  await gates.release(1);
  await page.getByTestId("feed-video").getByTestId("play-video").waitFor();
  assert.equal(await page.getByTestId("feed-offer").count(), 0);
  assert.equal(await gates.count(), 2);
  assert.deepEqual(card.navigations, []);
  assert.deepEqual(card.routes, [site.web + path + "/video"]);
}

export async function checkLottery(site: Site, scenario: Scenario) {
  for (const size of ["desktop", "phone"] as const) {
    await scenario(size + " lottery goes straight to practice after one scoped check",
      page => success(page, site, size), { size, destination });
  }
  await scenario("lottery disappears at cutoff while the song stays", page => expiry(page, site, false));
  await scenario("lottery expires with a positive check in flight", page => expiry(page, site, true));
  for (const change of ["withdrawal", "early closure", "replacement cutoff", "host change", "edition change"] as const) {
    await scenario("lottery refuses a stale click after " + change, page => stale(page, site, change));
  }
  await scenario("feed to author to practice works without Promise.withResolvers",
    page => profilePractice(page, site), { destination });
  await scenario("a lottery click after the byline expires keeps the current offer",
    page => expiredCredit(page, site), { destination });
  await scenario("changing the feed filter cancels a held lottery check", page => leave(page, site));
}
