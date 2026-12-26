import assert from "node:assert/strict";
import test from "node:test";
import { chromium, type Page } from "playwright";
import { backingChange } from "./fixtures/feed-edition.ts";
import { anonymousLive, renewedTitle, titleFromSong, titleFromVideo } from "./fixtures/feed-labels.ts";
import { checkLottery } from "./fixtures/feed-lottery.ts";
import { checkOverlap } from "./fixtures/feed-overlap.ts";
import { profileRefresh } from "./fixtures/feed-profile.ts";
import { profileWithdrawal } from "./fixtures/feed-races.ts";
import { base, browse, credit, filters, playClip, profile, readFeed, released, scope } from "./fixtures/feed-journey.ts";
import { live, uuid, video } from "./fixtures/mixed-projection.ts";
import { author, north, post, start } from "./fixtures/public-projection.ts";
import { bindHost, host, newHost } from "./fixtures/web-catalog.ts";
import { installClock } from "./fixtures/web-clicks.ts";
import { observeJson, withSite, type Site } from "./fixtures/web-site.ts";

const screens = { desktop: { width: 1440, height: 960 }, phone: { width: 390, height: 844 } };
type Options = { size?: keyof typeof screens; destination?: string; paginate?: boolean; playback?: boolean };
const advance = (page: Page, ms: number) => page.evaluate(end => window.clickClock.advance(end), ms);
const videoPath = scope + "/p/" + video;
const videoApi = base + "/posts/" + north + "/" + video;
const authorApi = base + "/authors/" + north + "/" + author;
const liveApi = base + "/live/" + north + "/" + live;

async function recheck(page: Page, site: Site, action: string, path: string, status = 200) {
  const button = page.getByTestId("open-" + action);
  await button.waitFor();
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().split("?")[0] === site.api + path && r.request().method() === "GET"),
    button.click(),
  ]);
  assert.equal(response.status(), status);
}

async function shortCredit({ pool }: Site, run: (expire: () => Promise<void>) => Promise<void>) {
  const prior = await pool.query(
    "SELECT expires_at_ms FROM community_authors WHERE community_id=$1 AND author_id=$2", [north, author]);
  async function set(at: number) {
    await pool.query("UPDATE community_authors SET expires_at_ms=$1 WHERE community_id=$2 AND author_id=$3",
      [at, north, author]);
  }
  try {
    await set(start + 4000);
    await run(() => set(start));
  } finally {
    await set(prior.rows[0].expires_at_ms);
  }
}

async function pages(page: Page, site: Site) {
  await shortCredit(site, async expire => {
    const first = await readFeed(page, site, () => page.goto(site.web), { limit: 2 });
    assert.equal(first.items.length, 2);
    assert.ok(first.nextCursor);
    const clip = await playClip(page);
    await clip.evaluate(v => v.focus());
    const at = await clip.evaluate(v => v.currentTime);
    const label = page.getByTestId("feed-video").getByTestId("author-detail");
    await label.waitFor();
    await expire();
    const bounds = { limit: 2, snapshotExpiresAtMs: first.snapshotExpiresAtMs };
    const renewed = await readFeed(page, site, () => advance(page, 2000), { ...bounds, cursor: first.pageCursor });
    assert.equal(renewed.nextCursor, first.nextCursor);
    assert.equal(renewed.authors.length, 0);
    await label.waitFor({ state: "detached" });
    assert.ok(!(await page.locator("main").textContent())?.includes(credit));
    await page.waitForFunction(({ clip, at }) => !clip.paused && clip.currentTime > at, { clip, at });
    assert.ok(await clip.evaluate(v => document.activeElement === v && document.querySelector("video") === v));

    const next = await readFeed(page, site, () => page.getByRole("button", { name: /next/i }).click(),
      { ...bounds, cursor: first.nextCursor });
    assert.equal(next.items.length, 2);
    await released(page, clip);
    const previous = await readFeed(page, site, () => page.getByRole("button", { name: /previous/i }).click(),
      { ...bounds, cursor: first.pageCursor });
    assert.deepEqual(previous.items, renewed.items);
    await page.getByTestId("play-video").waitFor();
    assert.equal(await page.locator("video").count(), 0);
  });
}

async function exclusion(page: Page, site: Site) {
  await page.goto(site.web);
  await page.getByTestId("feed-song").filter({ hasText: "Backing track" }).getByTestId("play").click();
  await page.waitForFunction(() => {
    const a = document.querySelector("audio");
    return a && !a.paused && a.currentTime > 0;
  });
  const audio = await page.evaluateHandle(() => document.querySelector("audio")!);
  const clip = await playClip(page);
  assert.ok(await audio.evaluate(a => a.paused && !a.ended));
  await page.getByTestId("toggle").click();
  await page.waitForFunction(a => !a.paused, audio);
  await page.waitForFunction(v => v.paused && !v.ended, clip);
  // Native controls can resume the same clip without another card click.
  await clip.evaluate(v => v.play());
  await page.waitForFunction(a => a.paused && !a.ended, audio);
  assert.ok(await clip.evaluate(v => !v.paused));

  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await released(page, clip);
  assert.ok(await audio.evaluate(a => a.paused && !a.hasAttribute("src")));
  assert.equal(await page.getByTestId("feed-video").count(), 0);
  await readFeed(page, site, () =>
    page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))));
  await page.getByTestId("play-video").waitFor();
  assert.equal(await page.locator("video, audio").count(), 0);
  await audio.dispose();
}

async function withdraw(page: Page, site: Site, id: string) {
  const set = (value: boolean) => site.pool.query(
    "UPDATE community_post_overlays SET withdrawn=$1 WHERE community_id=$2 AND post_id=$3", [value, north, id]);
  await shortCredit(site, async () => {
    const first = await readFeed(page, site, () => page.goto(site.web));
    const playing = await playClip(page);
    try {
      await set(true);
      const next = await readFeed(page, site, () => advance(page, 2000),
        { cursor: first.pageCursor, snapshotExpiresAtMs: first.snapshotExpiresAtMs });
      assert.ok(!next.items.some(i => i.postId === video));
      assert.equal(next.items.some(i => i.postId === post && i.communityId === north), id !== post);
      await released(page, playing);
      assert.equal(await page.getByTestId("play-video").count(), 0);
    } finally {
      await set(false);
    }
  });
}

// Run serially after the other browser suites sharing the database roles.
test("For You in the built anonymous site", { timeout: 180_000 }, async t => {
  const browser = await chromium.launch({ args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
  try {
    let serviceTime: number = start;
    await withSite(browser, () => serviceTime, async site => {
      const { api, web, pool } = site;
      async function scenario(name: string, run: (page: Page) => Promise<void>, options: Options = {}) {
        await t.test(name, async () => {
          const { size = "desktop", destination } = options;
          const context = await browser.newContext({
            viewport: screens[size], isMobile: size === "phone", hasTouch: size === "phone",
            deviceScaleFactor: size === "phone" ? 2 : 1, serviceWorkers: "block", timezoneId: "UTC",
          });
          try {
            context.setDefaultTimeout(10_000);
            const page = await context.newPage();
            await observeJson(page, api);
            await installClock(page);
            let blocked = 0, handoffs = 0;
            const errors: Error[] = [];
            page.on("pageerror", error => errors.push(error));
            await context.route("**/*", async route => {
              const req = route.request();
              const url = new URL(req.url());
              const headers = await req.allHeaders();
              const read = ["GET", "HEAD", "OPTIONS"].includes(req.method());
              if (read && !url.username && !url.password && !headers.cookie && !headers.authorization) {
                if (url.origin === web && ["/", "/app.js", "/styles.css", "/favicon.ico"].includes(url.pathname)) {
                  return route.continue();
                }
                if (!headers.referer && url.origin === api && url.pathname.startsWith(base + "/") &&
                    (options.playback || (req.resourceType() !== "media" && !url.pathname.endsWith("/media")))) {
                  if (options.paginate && (url.pathname === base + "/feed" || url.pathname === authorApi) &&
                      req.method() === "GET") {
                    // Keep the client URL unchanged. The service issues and validates
                    // the smaller window, including the original response headers.
                    url.searchParams.set("limit", "2");
                    const response = await route.fetch({ url: url.href, maxRedirects: 0 });
                    return route.fulfill({ response });
                  }
                  return route.continue();
                }
                if (destination && !headers.referer && req.method() === "GET" &&
                    req.isNavigationRequest() && req.frame() === page.mainFrame() &&
                    url.href.split("#")[0] === destination.split("#")[0]) {
                  handoffs++;
                  return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Community</title>" });
                }
              }
              blocked++;
              return route.abort();
            });
            await run(page);
            if (destination) {
              await page.waitForURL(destination);
              assert.equal(page.url(), destination);
            } else {
              assert.equal(new URL(page.url()).origin, web);
            }
            assert.equal(handoffs, destination ? 1 : 0);
            assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
            assert.equal(blocked, 0, "Unexpected origin, credentials, referrer, method or media request");
            assert.deepEqual(errors, []);
            assert.equal(context.pages().length, 1);
            assert.equal((await context.cookies()).length, 0);
          } finally {
            await context.close();
          }
        });
      }

      for (const size of ["desktop", "phone"] as const) {
        await scenario(size + " mixed feed, inline playback, author, video and Live",
          page => browse(page, site, size), { size, playback: true });
      }
      await scenario("global and community filters keep their scope", page => filters(page, site));
      await scenario("a real cursor renews the playing edition, then Next and Previous replace the page",
        page => pages(page, site), { paginate: true, playback: true });
      await scenario("audio and video take turns and neither resumes after sleep",
        page => exclusion(page, site), { playback: true });
      for (const id of [video, post]) {
        await scenario("playing clip stops on withdrawal of " + (id === video ? "video" : "backing song"),
          page => withdraw(page, site, id), { playback: true });
      }

      for (const isProfile of [false, true]) {
        await scenario("credit expiry clears " + (isProfile ? "the entire profile" : "only the playing clip credit"),
          page => shortCredit(site, async expire => {
            await page.goto(web + "/" + (isProfile ? profile : "#/feed/video"));
            const main = page.locator("main");
            await main.filter({ hasText: credit }).waitFor();
            const clip = await playClip(page);
            // Cross the cutoff in one browser task. Even an outstanding
            // positive renewal cannot be used to display the expired name.
            await expire();
            const state = await page.evaluate(({ clip, credit }) => {
              const text = () => document.querySelector("main")!.textContent!;
              window.clickClock.advance(1999);
              window.clickClock.advance(3999);
              const before = text().includes(credit);
              window.clickClock.advance(4000);
              return { before, after: text().includes(credit), bio: text().includes("Local releases"),
                actions: document.querySelectorAll('[data-testid="open-author"], a[href*="/a/"]').length,
                playing: clip.isConnected && !clip.paused };
            }, { clip, credit });
            assert.deepEqual(state, { before: true, after: false, bio: false, actions: 0, playing: !isProfile });
            if (isProfile) await released(page, clip);
          }), { playback: true });
      }

      await scenario("the scoped profile hands off only after another author read", async page => {
        await page.goto(web + "/?from=feed" + profile);
        await recheck(page, site, "author", authorApi);
      }, { destination: "https://" + host + "/#profile-" + author });
      await scenario("an unavailable credit cannot hand off", page => shortCredit(site, async expire => {
        await page.goto(web + "/" + profile);
        await page.getByTestId("open-author").waitFor();
        await expire();
        await recheck(page, site, "author", authorApi, 404);
        await page.getByTestId("open-author").waitFor({ state: "detached" });
        assert.ok(!(await page.locator("main").textContent())?.includes(credit));
      }));

      await scenario("Live rechecks the exact session path without loading any media", async page => {
        await page.goto(web + "/?from=feed#/feed/live");
        await page.getByTestId("live-detail").click();
        await page.getByTestId("open-live").waitFor();
        assert.equal(await page.locator("audio, video, iframe, source").count(), 0);
        await recheck(page, site, "live", liveApi);
      }, { destination: "https://" + host + "/posts/open-stage/" });
      await scenario("an expired Live grant refuses the pending destination", async page => {
        await page.goto(web + "/#/feed/live");
        await page.getByTestId("live-detail").click();
        await page.getByTestId("open-live").waitFor();
        const prior = await pool.query(
          "SELECT grant_expires_at_ms FROM community_live_cards WHERE community_id=$1 AND post_id=$2", [north, live]);
        const grant = (at: number) => pool.query(
          "UPDATE community_live_cards SET grant_expires_at_ms=$1 WHERE community_id=$2 AND post_id=$3", [at, north, live]);
        try {
          await grant(start);
          await recheck(page, site, "live", liveApi, 404);
          await page.getByTestId("open-live").waitFor({ state: "detached" });
          assert.equal(await page.locator("audio, video, iframe, source").count(), 0);
        } finally {
          await grant(prior.rows[0].grant_expires_at_ms);
        }
      });

      await scenario("a withdrawn video refuses handoff and clears the playing detail", async page => {
        await page.goto(web + "/" + videoPath);
        const clip = await playClip(page);
        try {
          await pool.query("UPDATE community_post_overlays SET withdrawn=true WHERE community_id=$1 AND post_id=$2",
            [north, video]);
          await recheck(page, site, "video", videoApi, 404);
          await released(page, clip);
          assert.equal(await page.getByTestId("open-video").count(), 0);
        } finally {
          await pool.query("UPDATE community_post_overlays SET withdrawn=false WHERE community_id=$1 AND post_id=$2",
            [north, video]);
        }
      }, { playback: true });

      await scenario("video shows the replacement host and requires a second deliberate click", async page => {
        await page.goto(web + "/?from=feed" + videoPath);
        const main = page.locator("main");
        await main.filter({ hasText: host }).waitFor();
        assert.ok(new URL(page.url()).hash.startsWith(videoPath + "/r/1/"));
        try {
          await bindHost(pool, north, newHost);
          await recheck(page, site, "video", videoApi);
          await main.filter({ hasText: newHost }).waitFor();
          assert.equal(new URL(page.url()).origin, web);
          assert.ok(!(await main.textContent())?.includes(host));
          await recheck(page, site, "video", videoApi);
        } finally {
          await bindHost(pool, north, host);
        }
      }, { destination: "https://" + newHost + "/#video-" + uuid });

      await scenario("Open profile cannot restore a withdrawn recording or its video",
        page => profileWithdrawal(page, site), { playback: true });
      await scenario("a replacement Live version keeps other posts credited",
        page => anonymousLive(page, site), { playback: true });
      await scenario("an inline renewal updates the accessible title without replacing the video",
        page => renewedTitle(page, site), { playback: true });
      await scenario("a song title edit preserves its playing video and updates both labels",
        page => titleFromSong(page, site), { playback: true });
      await scenario("a video-only title edit refreshes the audio bar without stopping playback",
        page => titleFromVideo(page, site), { playback: true });
      await scenario("an updated community keeps the profile window and its Previous cursor",
        page => profileRefresh(page, site), { playback: true, paginate: true });
      await checkLottery(site, scenario);
      await scenario("a video-only page can disprove the edition playing in the audio bar",
        page => backingChange(page, site), { playback: true });
      await checkOverlap(site, scenario, at => { serviceTime = at; });
    }, "feed");
  } finally {
    await browser.close();
  }
});
