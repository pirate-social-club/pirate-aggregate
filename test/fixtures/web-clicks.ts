import assert from "node:assert/strict";
import type { Page } from "playwright";
import { deploymentId, parseCommunity, parsePost } from "../../packages/public-api/contract.ts";
import { north, post, second, start } from "./public-projection.ts";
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
  await page.goto(web);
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
    await page.goto(web);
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

export async function checkClicks(site: Site, scenario: Scenario) {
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
