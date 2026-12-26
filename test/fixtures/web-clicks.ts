import assert from "node:assert/strict";
import type { Page } from "playwright";
import { deploymentId, parseCommunity, parsePost } from "../../packages/public-api/contract.ts";
import { author, north, post, second, south, start } from "./public-projection.ts";
import { community, sourceText, title } from "./web-catalog.ts";
import { browserJson, type Site } from "./web-site.ts";
import { gateReads } from "./web-checks.ts";

type Scenario = (name: string, run: (page: Page) => Promise<void>) => Promise<void>;
const context = { deploymentId, communityId: north, nowMs: start };
const row = (page: Page, name: string) => page.getByTestId("song").filter({ hasText: name });
const base = "/v1/" + deploymentId;
const song = (id: string) => base + "/posts/" + north + "/" + id;

async function delisted(page: Page, { api, web, pool }: Site, lottery: boolean) {
  const target = api + (lottery ? song(post) : base + "/communities/" + north);
  const listed = (value: boolean) => pool.query(
    "UPDATE communities SET listed_at_block=$1 WHERE community_id=$2", [value, north]);
  await page.goto(web + "/#/songs");
  await row(page, title).waitFor();
  const { read, release, count } = await gateReads(page);
  await row(page, "Night Ferry").getByTestId("play").click();
  await page.waitForFunction(() => window.playedMedia && !window.playedMedia.paused &&
    window.playedMedia.currentTime > 0);
  const audio = await page.evaluateHandle(() => window.playedMedia!);
  const link = lottery ? row(page, title).getByTestId("song-detail") :
    row(page, title).getByRole("link", { name: community, exact: true });
  await link.click();

  async function destination(index: number) {
    const data = await browserJson(page, await read(index, target));
    if (!lottery) {
      const { item } = parseCommunity(data, context);
      assert.ok(item.communityUrl);
      return item.communityUrl;
    }
    const { item } = parsePost(data, { ...context, postId: post });
    assert.ok(item.kind === "song" && item.openDraw);
    return item.openDraw.rewardPillUrl;
  }

  const initial = await destination(1);
  await release(1);
  const main = page.getByRole("main");
  const location = page.url();
  let navigations = 0;
  page.on("request", request => {
    if (request.isNavigationRequest()) navigations++;
  });
  await main.getByTestId(lottery ? "lottery" : "open-community").click();
  assert.equal(await destination(2), initial);
  try {
    await listed(false);
    assert.equal((await read(0, api + song(second))).status(), 404);
    assert.equal(await count(), 3);
    await release(0);
    // Finish the player check before handing the older success to the page.
    await page.waitForFunction(a => a.paused && !a.hasAttribute("src"), audio);
    await release(2);
    assert.equal((await read(3, target)).status(), 404);
    await release(3);
    await main.getByText(/no longer available/i).waitFor();
    await main.getByTestId("retry").waitFor();
    assert.equal(await main.locator("a[href], img, article").count(), 0);
    for (const id of ["open-community", "open-song", "lyrics", "lottery", "play"]) {
      assert.equal(await main.getByTestId(id).count(), 0);
    }
    assert.equal(navigations, 0);
    assert.equal(page.url(), location);
  } finally {
    await listed(true);
  }
}

declare global {
  interface Window {
    clickClock: { wake: () => number; advance: (end: number) => void; elapse: (ms: number) => void };
  }
}

// Freeze the app's two time sources together. Only drive the library clock
// callback, identified by its initial 500 ms heartbeat. HTTP, media, animation
// frames and unrelated timers continue to use the browser's native scheduling.
export async function installClock(page: Page) {
  await page.addInitScript(() => {
    let tick = 0, serial = 0;
    const wall = Date.now();
    Date.now = () => wall + tick;
    Object.defineProperty(performance, "now", { value: () => tick });
    let clock: (() => void) | undefined;
    const timers = new Map<number, number>();
    window.setTimeout = new Proxy(window.setTimeout, {
      apply(real, receiver, args) {
        const [callback, delay] = args;
        if (!clock && delay === 500 && typeof callback === "function") clock = callback as () => void;
        if (!clock || callback !== clock) return Reflect.apply(real, receiver, args);
        timers.set(--serial, tick + delay);
        return serial;
      },
    });
    window.clearTimeout = new Proxy(window.clearTimeout, {
      apply(real, receiver, args) {
        if (!timers.delete(args[0])) return Reflect.apply(real, receiver, args);
      },
    });
    const wake = () => Math.min(...timers.values());
    window.clickClock = {
      wake,
      elapse(ms) { tick += ms; },
      advance(end) {
        for (let n = 0; wake() <= end; n++) {
          if (n === 10) throw new Error("Clock did not advance");
          tick = wake();
          const entry = Array.from(timers).find(([, at]) => at === tick)!;
          timers.delete(entry[0]);
          clock!();
        }
        tick = end;
      },
    };
  });
}

async function rearm(page: Page, { api, web, pool }: Site) {
  const url = api + song(post);
  const item = (value: number | null) => pool.query(`UPDATE community_post_overlays SET item_expires_at_ms=$1
    WHERE community_id=$2 AND post_id=$3`, [value, north, post]);
  const cutoff = (value: number) => pool.query(`UPDATE community_open_draws SET cutoff_at_ms=$1
    WHERE community_id=$2 AND post_id=$3`, [value, north, post]);
  await installClock(page);
  try {
    // Keep the community count deadline independent of the song grant.
    await cutoff(start);
    await page.goto(web + "/#/songs");
    await row(page, title).getByTestId("song-detail").click();
    const main = page.getByRole("main");
    await main.getByTestId("lyrics").waitFor();
    const { read, release, count } = await gateReads(page);
    await main.getByTestId("play").click();
    await page.waitForFunction(() => window.playedMedia && window.playedMedia.currentTime > 0);
    await page.getByTestId("toggle").click();
    await page.waitForFunction(() => window.playedMedia!.paused);
    const prior = parsePost(await browserJson(page, await read(0, url)), { ...context, postId: post });
    assert.ok(prior.item.kind === "song" && prior.item.mediaUrl && prior.item.deadlineMs > start + 20000);
    await item(start + 100);
    const open = main.getByTestId("open-song");
    await open.click();
    const click = parsePost(await browserJson(page, await read(1, url)), { ...context, postId: post });
    assert.ok(click.item.kind === "song" && click.item.mediaUrl === prior.item.mediaUrl);
    assert.equal(click.item.songUrl, prior.item.songUrl);
    assert.equal(click.item.manifestSha256, prior.item.manifestSha256);
    assert.deepEqual(click.communities, prior.communities);
    const interval = click.item.deadlineMs - click.snapshot.evaluatedAtMs;
    assert.equal(interval, 100);
    assert.equal(await page.evaluate(() => window.clickClock.wake()), 500);
    await release(1);
    assert.ok(await open.isDisabled());
    assert.equal(await count(), 2);

    // The first post stays held. No input or media event between the two
    // measurements can repair a failure to rearm before the await.
    const state = await page.evaluate(end => {
      const { clickClock, playedMedia } = window;
      const wake = clickClock.wake();
      clickClock.advance(end - 1);
      const before = {
        lyrics: document.querySelector('[data-testid="lyrics"]')?.textContent,
        buffered: playedMedia!.paused && playedMedia!.hasAttribute("src"),
      };
      clickClock.advance(end);
      return {
        wake, before, stopped: playedMedia!.paused && !playedMedia!.hasAttribute("src"),
        cleared: !document.querySelector('main article, main img, main a[href], [data-testid="lyrics"], [data-testid="open-song"]'),
      };
    }, interval);
    assert.ok(state.wake <= interval, "The click must rearm the timer before waiting for the player");
    assert.deepEqual(state.before, { lyrics: sourceText, buffered: true });
    assert.ok(state.stopped);
    assert.ok(state.cleared);
    assert.equal(await page.getByTestId("player").locator("a[href], audio, img").count(), 0);
    assert.ok(!(await page.locator("body").textContent())?.includes(title));
    assert.equal(new URL(page.url()).origin, web);
  } finally {
    await Promise.all([item(null), cutoff(start + 24000)]);
  }
}

async function clickAtExpiry(page: Page, { web, pool }: Site, group: boolean) {
  await installClock(page);
  const grant = (at: number | null) => group ?
    pool.query("UPDATE community_discovery_state SET grant_expires_at_ms=$1 WHERE community_id=$2", [at, north]) :
    pool.query("UPDATE community_post_overlays SET item_expires_at_ms=$1 WHERE community_id=$2 AND post_id=$3",
      [at, north, post]);
  const path = "/#/d/" + deploymentId + "/c/" + north + (group ? "" : "/p/" + post);
  const action = group ? "open-community" : "open-song";
  try {
    await grant(start + 2000);
    await page.goto(web + path);
    await page.getByTestId(action).waitFor();
    const state = await page.evaluate(id => {
      // Hold the early renewal. Simulate one millisecond passing while
      // the click cancels it, before a timer callback can run.
      let calls = 0, cancelled = 0;
      window.fetch = (_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_, reject) => {
        calls++;
        const signal = init!.signal!;
        signal.addEventListener("abort", () => {
          cancelled++;
          window.clickClock.elapse(1);
          reject(signal.reason);
        }, { once: true });
      });
      const visible = () => !!document.querySelector("main article, main img, main a[href], main button");
      window.clickClock.advance(1999);
      const before = visible();
      document.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')!.click();
      const checking = visible();
      window.clickClock.advance(2500);
      return { before, checking, later: visible(), calls, cancelled };
    }, action);
    assert.deepEqual(state, { before: true, checking: false, later: false, calls: 2, cancelled: 1 });
    const text = await page.getByRole("main").innerText();
    assert.ok(!text.includes(community) && !text.includes(title) && !text.includes(sourceText));
    assert.equal(new URL(page.url()).origin, web);
  } finally {
    await grant(group ? start + 27000 : null);
  }
}

async function expiresBeforeHandoff(page: Page, { api, web, pool }: Site) {
  await installClock(page);
  const item = (value: number | null) => pool.query(`UPDATE community_post_overlays SET item_expires_at_ms=$1
    WHERE community_id=$2 AND post_id=$3`, [value, north, post]);
  await page.goto(web + "/#/d/" + deploymentId + "/c/" + north + "/p/" + post);
  const open = page.getByTestId("open-song");
  await open.waitFor();
  const location = page.url();
  const { read, release } = await gateReads(page);
  const url = api + song(post);
  await open.click();
  try {
    await item(start + 100);
    const response = parsePost(await browserJson(page, await read(0, url)), { ...context, postId: post });
    assert.equal(response.item.deadlineMs, start + 100);
  } finally {
    await item(null);
  }
  // Move time forward when the accepted detail is rendered, immediately
  // before the final navigation check. The renewed detail must not navigate.
  await page.evaluate(() => {
    const main = document.querySelector("main")!;
    const replace = main.replaceChildren.bind(main);
    main.replaceChildren = (...nodes) => {
      replace(...nodes);
      if (main.querySelector('[data-testid="open-song"]:enabled')) {
        main.replaceChildren = replace;
        window.clickClock.elapse(100);
      }
    };
  });
  await release(0);
  await page.getByRole("main").getByText("Refreshing…").waitFor();
  assert.equal(await page.getByTestId("lyrics").count(), 0);
  await page.evaluate(() => window.clickClock.advance(1100));
  assert.equal((await read(1, url)).status(), 200);
  await release(1);
  await open.waitFor();
  assert.ok(await open.isEnabled());
  assert.equal(await page.getByTestId("lyrics").textContent(), sourceText);
  assert.equal(page.url(), location);
}

async function closeDeadlines(page: Page, { api, web, pool }: Site, playing: boolean, held = false) {
  // This song has a visible credit, no artist override and no open draws.
  const name = "Static in Bloom";
  const url = api + base + "/posts/" + south + "/" + post;
  const path = "/#/d/" + deploymentId + "/c/" + south + "/p/" + post;
  const credit = (at: number) => pool.query(`UPDATE community_authors SET expires_at_ms=$1
    WHERE community_id=$2 AND author_id=$3`, [at, south, author]);
  const item = (at: number | null) => pool.query(`UPDATE community_post_overlays SET item_expires_at_ms=$1
    WHERE community_id=$2 AND post_id=$3`, [at, south, post]);
  const advance = (ms: number) => page.evaluate(end => window.clickClock.advance(end), ms);
  const grant = (data: unknown, ms: number) => parsePost(data, {
    deploymentId, communityId: south, postId: post, nowMs: start + ms,
  });
  await installClock(page);
  try {
    await credit(start + 6000);
    await item(start + 6400);
    if (playing) await page.goto(web + "/#/songs");
    const [response] = await Promise.all([
      page.waitForResponse(url),
      playing ? row(page, name).getByTestId("play").click() : page.goto(web + path),
    ]);
    const first = grant(await browserJson(page, response), 0);
    assert.ok(first.item.kind === "song" && first.item.mediaUrl && !first.item.openDraw);
    assert.equal(first.item.deadlineMs, start + 6400);
    assert.equal(first.authors[0].deadlineMs, start + 6000);
    assert.ok(first.communities[0].deadlineMs > start + 10000);
    const view = playing ? page.getByTestId("player") : page.getByRole("main");
    const label = view.getByText("Platform Signals", { exact: true });
    await label.waitFor();
    if (playing) {
      await page.waitForFunction(() => window.playedMedia && !window.playedMedia.paused &&
        window.playedMedia.currentTime > 0);
      await page.getByRole("link", { name: "Communities", exact: true }).click();
      await page.getByTestId("community").first().waitFor();
    }
    const audio = playing ? await page.evaluateHandle(() => window.playedMedia!) : undefined;
    const { read, release, count } = await gateReads(page);
    await advance(2999);
    assert.equal(await count(), 0);
    await advance(3000);
    assert.equal(await count(), 1);
    const location = page.url();
    const click = held && !playing;
    let navigations = 0;
    if (click) {
      page.on("request", request => {
        if (request.isNavigationRequest()) navigations++;
      });
      // Open song supersedes the queued renewal before dispatch, still at
      // 3000 ms. Only the check for this deliberate click reaches the API.
      const open = view.getByTestId("open-song");
      await open.click();
      assert.ok(await open.isDisabled());
      assert.equal(await count(), 2);
    }
    const index = click ? 1 : 0;
    const early = grant(await browserJson(page, await read(index, url)), 3000);
    assert.deepEqual(early.item, first.item);
    assert.deepEqual(early.authors, first.authors);
    if (!held) await release(index);

    await advance(4000);
    await item(null);
    await advance(5999);
    assert.ok(await label.isVisible());
    assert.equal(await count(), index + 1);
    await advance(6000);
    assert.equal(await label.count(), 0);
    assert.ok(await view.getByText("Unknown artist", { exact: true }).isVisible());
    if (held) {
      // No competing check at credit expiry. The buffered 200 is now too
      // old for its credit, but the recording still has 300 ms to renew.
      await advance(6100);
      assert.equal(await count(), index + 1);
      await release(index);
      assert.equal(await label.count(), 0);
      assert.equal(await count(), index + 2, "Retry immediately after the credit expires in transit");
      if (audio) assert.ok(await audio.evaluate(a => a === window.playedMedia && !a.paused));
    } else {
      assert.equal(await count(), 2, "Recheck while the recording still has 400 ms left");
    }

    // The service clock is fixed. Omit the expired credit from the real
    // response only after observing its removal in the browser.
    await credit(start);
    const extended = grant(await browserJson(page, await read(index + 1, url)), held ? 6100 : 6000);
    assert.equal(extended.authors.length, 0);
    assert.ok(extended.item.kind === "song");
    assert.equal(extended.item.mediaUrl, first.item.mediaUrl);
    assert.equal(extended.item.manifestSha256, first.item.manifestSha256);
    assert.ok(extended.item.deadlineMs > start + 10000);
    await release(index + 1);
    // Cross the old item deadline before a separate Communities retry is due.
    await advance(held ? 6500 : 7000);
    assert.equal(await count(), index + 2);
    assert.equal(navigations, 0);
    assert.equal(page.url(), location);
    assert.equal(await label.count(), 0);
    assert.ok(await view.getByText(name, { exact: true }).isVisible());
    if (audio) {
      assert.ok(await page.getByTestId("community").first().isVisible());
      const position = await audio.evaluate(a => a.currentTime);
      await page.waitForFunction(at => window.playedMedia!.currentTime > at, position);
      assert.ok(await audio.evaluate(a => a === window.playedMedia && !a.paused && !a.ended));
      await audio.dispose();
    } else {
      assert.ok(await view.getByTestId("play").isVisible());
      assert.ok(await view.getByTestId("open-song").isEnabled());
    }
  } finally {
    await Promise.all([credit(start + 26000), item(null)]);
  }
}

export async function checkClicks(site: Site, scenario: Scenario) {
  await scenario("player renews the recording as its credit expires in Communities",
    page => closeDeadlines(page, site, true));
  await scenario("song detail renews at credit expiry before the recording expires",
    page => closeDeadlines(page, site, false));
  await scenario("a player check losing its credit in transit retries before the recording expires",
    page => closeDeadlines(page, site, true, true));
  await scenario("an Open song check losing its credit in transit refreshes without replaying the click",
    page => closeDeadlines(page, site, false, true));
  await scenario("an accepted detail expiring just before handoff refreshes without leaving",
    page => expiresBeforeHandoff(page, site));
  for (const group of [true, false]) {
    await scenario((group ? "community" : "song") + " redraw clears a detail expiring during the click",
      page => clickAtExpiry(page, site, group));
  }
  await scenario("a completed player 404 forces a fresh community check after delisting",
    page => delisted(page, site, false));
  await scenario("a completed player 404 forces a fresh lottery check on another song",
    page => delisted(page, site, true));
  await scenario("Open song rearms expiry before waiting for the paused player", page => rearm(page, site));
}
