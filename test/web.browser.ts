import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { chromium, type Page } from "playwright";
import { deploymentId, parsePost, parseSongs } from "../packages/public-api/contract.ts";
import { north, post, start } from "./fixtures/public-projection.ts";
import { artist, bindHost, community, host, newHost, sourceText, title } from "./fixtures/web-catalog.ts";
import { browserJson, observeJson, withSite, type Site } from "./fixtures/web-site.ts";
import { checkPages } from "./fixtures/web-pages.ts";
import { checkRaces } from "./fixtures/web-races.ts";
import { checkScope } from "./fixtures/web-scope.ts";

const base = "/v1/" + deploymentId;
const detail = base + "/posts/" + north + "/" + post;
const directory = base + "/communities/" + north;
const row = (page: Page) => page.getByTestId("song").filter({ hasText: title });
const player = (page: Page) => page.getByTestId("player");
const screens = {
  desktop: { width: 1440, height: 960 },
  phone: { width: 390, height: 844 },
};

declare global {
  interface Window { playedMedia?: HTMLMediaElement }
}

async function capture(page: Page, name: string, fullPage = false) {
  const width = page.viewportSize()!.width;
  assert.equal(await page.evaluate(() => innerWidth), width);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name);
  const output = process.env.WEB_SCREENSHOTS;
  if (!output) return;
  await mkdir(output, { recursive: true });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(Array.from(document.images).filter(img => {
      const rect = img.getBoundingClientRect();
      return rect.width && rect.bottom > 0 && rect.top < innerHeight;
    }).map(img => img.decode()));
  });
  await page.screenshot({ path: join(output, name + ".png"), animations: "disabled", fullPage });
}

async function play(page: Page) {
  await row(page).getByTestId("play").click();
  await player(page).waitFor();
  await page.waitForFunction(() => {
    const audio = window.playedMedia;
    return audio instanceof HTMLAudioElement && !audio.paused && audio.currentTime > 0.35;
  });
  assert.ok((await player(page).textContent())?.includes(title));
}

async function openDetail(page: Page, site: Site) {
  const link = row(page).getByTestId("song-detail");
  const path = await link.getAttribute("href");
  assert.ok(path?.startsWith("#/") && path.includes(deploymentId) && path.includes(north) && path.includes(post));
  await page.evaluate(url => { window.observedJson.delete(url); }, site.api + detail);
  const [response] = await Promise.all([page.waitForResponse(site.api + detail), link.click()]);
  const result = parsePost(await browserJson(page, response), {
    deploymentId, communityId: north, postId: post, nowMs: Number(response.headers()["x-pirate-evaluated-at"]),
  });
  assert.ok(result.item.kind === "song" && result.item.lyrics === sourceText);
  assert.ok(path?.endsWith("/r/" + result.item.displayedRevision + "/" + result.item.manifestSha256));
  await page.getByTestId("open-song").waitFor();
  assert.equal(new URL(page.url()).hash, path);
  await page.getByTestId("lyrics").filter({ hasText: sourceText }).waitFor();
  assert.equal(await page.getByTestId("lyrics").textContent(), sourceText);
  await page.getByText(title, { exact: true }).first().waitFor();
  await page.getByText(host, { exact: false }).first().waitFor();
  await page.getByTestId("lottery").waitFor();
  assert.ok((await page.locator("body").textContent())?.includes("Lottery · Testnet practice"));
}

async function browse(page: Page, site: Site, size: keyof typeof screens) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().split("?")[0] === site.api + base + "/songs"),
    page.goto(site.web),
  ]);
  const catalog = parseSongs(await browserJson(page, response), {
    deploymentId, nowMs: Number(response.headers()["x-pirate-evaluated-at"]),
  });
  assert.equal(catalog.items.length, 6);
  assert.ok(catalog.items.every(item => item.artworkUrl && item.mediaUrl));
  const first = catalog.items[0];
  assert.equal(first.titleOverride, title);
  assert.equal(first.artistOverride, artist);
  await row(page).getByText(title, { exact: true }).waitFor();
  assert.equal(await page.getByTestId("song").count(), catalog.items.length);
  assert.ok((await row(page).textContent())?.includes(artist));
  assert.equal(await page.getByRole("main").evaluate(node => getComputedStyle(node).outlineStyle), "none");
  await page.waitForFunction(src => Array.from(document.images).some(img =>
    img.src === src && img.naturalWidth > 0), site.api + first.artworkUrl);
  await capture(page, size + "-songs");
  if (size === "desktop") {
    await page.keyboard.press("Tab");
    assert.ok(await page.evaluate(() => {
      const active = document.activeElement;
      return active?.matches("a:focus-visible, button:focus-visible") && getComputedStyle(active).outlineStyle === "solid";
    }), "Keyboard focus remains visible on the first control");
  }

  await play(page);
  assert.equal(await page.evaluate(() => window.playedMedia!.currentSrc), site.api + first.mediaUrl);
  const toggle = player(page).getByTestId("toggle");
  await toggle.click();
  await page.waitForFunction(() => window.playedMedia!.paused);
  const audio = await page.evaluateHandle(() => window.playedMedia!);
  const paused = await audio.evaluate(a => a.currentTime);
  const seek = player(page).getByTestId("seek");
  assert.equal(await seek.getAttribute("type"), "range");
  const box = await seek.boundingBox();
  assert.ok(box && box.width > 40 && box.x >= 0 && box.x + box.width <= screens[size].width);
  await seek.click({ position: { x: box.width / 2, y: box.height / 2 } });
  await page.waitForFunction(before => {
    const a = window.playedMedia!;
    return a.paused && !a.seeking && a.currentTime > before + 3 && Math.abs(a.currentTime / a.duration - 0.5) < 0.1;
  }, paused);
  const position = await audio.evaluate(a => a.currentTime);
  await toggle.click();
  await page.waitForFunction(at => window.playedMedia!.currentTime > at + 0.3, position);
  await capture(page, size + "-playing");

  await page.getByRole("link", { name: "Communities", exact: true }).and(page.locator('a[href="#/communities"]')).click();
  const group = page.getByTestId("community").filter({ hasText: community });
  await group.waitFor();
  assert.match(await group.textContent() ?? "", /web2/i);
  assert.match(await group.textContent() ?? "", /hns/i);
  await page.waitForFunction(url => Array.from(document.images).some(img =>
    img.src.startsWith(url) && img.naturalWidth > 0), site.api + directory + "/");
  const heading = page.getByRole("heading", { name: "Communities", exact: true });
  for (const viewport of size === "phone" ? [{ width: 320, height: 720 }, screens.phone] : [screens.desktop]) {
    await page.setViewportSize(viewport);
    assert.ok(await heading.evaluate(node => {
      const height = parseFloat(getComputedStyle(node).lineHeight);
      return node.getBoundingClientRect().height <= height + 1 && document.documentElement.scrollWidth <= innerWidth;
    }), "Directory heading fits on one line at " + viewport.width);
  }
  await capture(page, size + "-communities");
  await group.getByTestId("community-detail").click();
  const browseSongs = page.getByRole("link", { name: "Browse songs", exact: true });
  await browseSongs.waitFor();
  await capture(page, size + "-community");
  await browseSongs.click();
  await row(page).waitFor();
  assert.ok(new URL(page.url()).hash.includes(north));
  assert.equal(await page.getByTestId("song").count(), 2);
  await capture(page, size + "-community-songs");
  await page.getByRole("link", { name: "Songs", exact: true }).and(page.locator('a[href="#/songs"]')).click();
  await row(page).waitFor();
  await openDetail(page, site);
  assert.ok(await audio.evaluate(a => a === window.playedMedia && !a.paused));
  await page.waitForFunction(at => window.playedMedia!.currentTime > at + 0.7, position);
  await capture(page, size + "-song-detail");

  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await page.getByTestId("lyrics").waitFor({ state: "hidden" });
  assert.ok(await audio.evaluate(a => a.paused));
  const [fresh] = await Promise.all([
    page.waitForResponse(site.api + detail),
    page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))),
  ]);
  assert.equal(fresh.status(), 200);
  await page.getByTestId("lyrics").waitFor();
  await capture(page, size + "-lyrics", true);
  await audio.dispose();
}

test("anonymous listening in the built site", { timeout: 180_000 }, async t => {
  const browser = await chromium.launch({ args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
  // Start advancing the service clock for the last three scenarios. Its
  // monotonicity guard spans all requests, including those between cases.
  let epoch: number | undefined;
  const clock = () => start + (epoch === undefined ? 0 : Math.floor(performance.now() - epoch));
  try {
    await withSite(browser, clock, async site => {
      const { api, web, pool } = site;
      async function scenario(name: string, run: (page: Page) => Promise<void>, size: keyof typeof screens = "desktop",
        destination?: string) {
        await t.test(name, async () => {
          const context = await browser.newContext({
            viewport: screens[size], isMobile: size === "phone", hasTouch: size === "phone",
            serviceWorkers: "block", timezoneId: "UTC",
          });
          try {
            context.setDefaultTimeout(9_000);
            const page = await context.newPage();
            await observeJson(page, api);
            let unexpected = 0, errors = 0, handoffs = 0;
            page.on("pageerror", () => errors++);
            await context.route("**/*", async route => {
              const request = route.request();
              const url = new URL(request.url());
              const headers = await request.allHeaders();
              const read = ["GET", "HEAD", "OPTIONS"].includes(request.method());
              const anonymous = read && !headers.cookie && !headers.authorization && !url.username && !url.password;
              if (anonymous && url.origin === web) return route.continue();
              if (anonymous && !headers.referer && url.origin === api && url.pathname.startsWith(base + "/")) {
                return route.continue();
              }
              if (anonymous && !headers.referer && destination && url.href.split("#")[0] === destination.split("#")[0]
                  && request.isNavigationRequest() && request.frame() === page.mainFrame()) {
                handoffs++;
                return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Community</title>" });
              }
              unexpected++;
              await route.abort();
            });
            // Observe the real element even when it lives outside the DOM.
            await page.addInitScript(offset => {
              const wall = Date.now;
              Date.now = () => wall() + offset;
              const play = HTMLMediaElement.prototype.play;
              HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
                window.playedMedia = this;
                return play.call(this);
              };
            }, start - Date.now() + (size === "phone" ? -1 : 1) * 31_536_000_000);
            await run(page);
            assert.equal(unexpected, 0, "Unexpected network, method, credentials or referrer");
            assert.equal(errors, 0, "Unhandled browser errors");
            assert.equal(handoffs, destination ? 1 : 0);
            assert.equal(context.pages().length, 1);
            assert.equal((await context.cookies()).length, 0);
            assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
          } finally {
            await context.close();
          }
        });
      }

      for (const size of ["desktop", "phone"] as const) {
        await scenario(size + " catalog, transport controls and resume", page => browse(page, site, size), size);
      }

      await scenario("renew an empty page, follow its successor and recover from invalidation",
        page => checkPages(page, site));
      await checkRaces(site, scenario);
      await checkScope(site, scenario);

      async function enter(page: Page) {
        await page.goto(web + "/?from=library#/songs");
        await openDetail(page, site);
      }

      async function clickCheck(page: Page, action: string) {
        const [response] = await Promise.all([
          page.waitForResponse(api + detail), page.getByTestId(action).click(),
        ]);
        assert.equal(response.status(), 200);
      }

      await scenario("an old edition link cannot silently open the current recording", async page => {
        await page.goto(web);
        const href = await row(page).getByTestId("song-detail").getAttribute("href");
        assert.ok(href?.includes("/r/2/"));
        const stale = href!.replace("/r/2/", "/r/1/");
        const [response] = await Promise.all([
          page.waitForResponse(api + detail),
          page.evaluate(value => { location.hash = value; }, stale),
        ]);
        assert.equal(response.status(), 200);
        await page.getByRole("main").filter({ hasText: /edition|version/i }).waitFor();
        for (const id of ["lyrics", "play", "open-song", "lottery"]) {
          assert.equal(await page.getByTestId(id).count(), 0);
        }
        await page.goBack();
        await row(page).waitFor();
      });

      const practice = "https://" + host + "/?sing=" + post;
      await scenario("practice opens the exact destination after a new read", async page => {
        await enter(page);
        await page.reload();
        await page.getByTestId("lyrics").waitFor();
        await clickCheck(page, "lottery");
        await page.waitForURL(practice);
      }, "phone", practice);

      await scenario("a draw closed since rendering cannot hand off", async page => {
        await enter(page);
        await pool.query("UPDATE community_open_draws SET cutoff_at_ms=$1 WHERE community_id=$2 AND post_id=$3",
          [start,north,post]);
        await clickCheck(page, "lottery");
        await page.getByText(/destination or availability changed/i).waitFor();
        await page.getByTestId("lottery").waitFor({ state: "hidden" });
        assert.equal(new URL(page.url()).origin, web);
      });

      const changed = "https://" + newHost + "/#song-" + post;
      await scenario("a changed host requires a second deliberate action", async page => {
        await page.goto(web);
        await row(page).getByTestId("song-detail").click();
        await page.getByTestId("open-song").waitFor();
        await page.getByText(host).first().waitFor();
        await bindHost(pool, north, newHost);
        await clickCheck(page, "open-song");
        await page.getByText(newHost).first().waitFor();
        assert.equal(new URL(page.url()).origin, web);
        await clickCheck(page, "open-song");
        await page.waitForURL(changed);
      }, "desktop", changed);

      await scenario("a draw and credit expire in flight while the song remains authorized", async page => {
        const cutoff = start + 5500;
        await pool.query("UPDATE community_authors SET expires_at_ms=$1 WHERE community_id=$2", [cutoff, north]);
        await pool.query("UPDATE community_post_overlays SET artist_override=NULL WHERE community_id=$1", [north]);
        await pool.query("UPDATE community_open_draws SET cutoff_at_ms=$1 WHERE community_id=$2 AND post_id=$3",
          [cutoff, north, post]);
        epoch = performance.now();
        await page.goto(web + "/#/d/" + deploymentId + "/c/" + north + "/p/" + post);
        const credit = page.getByText("Harbor Tapes", { exact: true });
        await credit.waitFor();
        await page.getByTestId("lottery").waitFor();
        // Hold only successful pre-cutoff post responses until both grants
        // expire. The media element continues on its separate authorization.
        const delayed = await page.evaluateHandle(({ url, cutoff }) => {
          const state = { count: 0 };
          const send = window.fetch.bind(window);
          window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
            const response = await send(input, init);
            const at = Number(response.headers.get("x-pirate-evaluated-at"));
            if (response.url === url && response.ok && at > 0 && at < cutoff) {
              await response.clone().arrayBuffer();
              state.count++;
              await new Promise(resolve => setTimeout(resolve, cutoff - at + 250));
            }
            return response;
          };
          return state;
        }, { url: api + detail, cutoff });
        const renewed = page.waitForResponse(r => r.url() === api + detail &&
          Number(r.headers()["x-pirate-evaluated-at"]) >= cutoff);
        await page.getByTestId("play").click();
        await page.waitForFunction(() => window.playedMedia && window.playedMedia.currentTime > 0);
        const audio = await page.evaluateHandle(() => window.playedMedia!);
        await page.getByTestId("lottery").waitFor({ state: "hidden" });
        assert.equal((await renewed).status(), 200);
        await credit.first().waitFor({ state: "hidden" });
        assert.ok(await delayed.evaluate(state => state.count > 0));
        await page.getByTestId("lyrics").waitFor();
        assert.equal(await audio.evaluate(a => a === window.playedMedia && !a.paused), true);
        await audio.dispose();
      });

      await scenario("playback renews after a page extends its grant and the listener leaves", async page => {
        const until = (deadline: number | null) => pool.query(`UPDATE community_post_overlays SET item_expires_at_ms=$1
          WHERE community_id=$2 AND post_id=$3`, [deadline, north, post]);
        const initial = clock() + 6000;
        const extended = initial + 4500;
        const url = api + detail;
        async function nextGrant() {
          const pending = page.waitForResponse(url);
          await page.evaluate(url => { window.observedJson.delete(url); }, url);
          const response = await pending;
          return parsePost(await browserJson(page, response), {
            deploymentId, communityId: north, postId: post, nowMs: Number(response.headers()["x-pirate-evaluated-at"]),
          }).item.deadlineMs;
        }
        try {
          await until(initial);
          await page.goto(web);
          await row(page).waitFor();
          const playing = nextGrant();
          await play(page);
          assert.equal(await playing, initial);
          const audio = await page.evaluateHandle(() => window.playedMedia!);
          await until(extended);
          const adopted = nextGrant();
          await row(page).getByTestId("song-detail").click();
          await page.getByTestId("lyrics").waitFor();
          assert.equal(await adopted, extended);
          const early = nextGrant();
          await page.getByRole("link", { name: "Communities", exact: true }).click();
          await page.getByTestId("community").first().waitFor();
          assert.equal(await early, extended);
          // Only a later post check can renew the track beyond this deadline.
          const refreshed = nextGrant();
          await until(null);
          assert.ok(await refreshed > extended);
          await new Promise(resolve => setTimeout(resolve, Math.max(0, extended - clock() + 350)));
          assert.ok(await audio.evaluate(a => a === window.playedMedia && !a.paused && a.currentTime > 5));
          await audio.dispose();
        } finally {
          await until(null);
        }
      });

      await scenario("retry after loss of authority and stop independently on withdrawal", async page => {
        await pool.query("UPDATE tip_watcher_state SET last_ok_at=to_timestamp($1)", [start / 1000 - 60]);
        await page.goto(web);
        await page.getByTestId("retry").first().waitFor();
        assert.equal(await page.getByTestId("song").count(), 0);
        await pool.query("UPDATE tip_watcher_state SET last_ok_at=to_timestamp($1)", [start / 1000]);
        await pool.query(`UPDATE community_post_overlays SET item_expires_at_ms=$1
          WHERE community_id=$2 AND post_id=$3`, [clock() + 7500,north,post]);
        await page.getByTestId("retry").first().click();
        await play(page);
        const audio = await page.evaluateHandle(() => window.playedMedia!);
        await page.getByRole("link", { name: "Communities", exact: true }).click();
        await page.getByTestId("community").first().waitFor();
        assert.equal(await audio.evaluate(a => a.paused), false);
        const renewal = page.waitForResponse(r => r.url() === api + detail && r.status() === 404);
        await pool.query(`UPDATE community_post_overlays SET withdrawn=true
          WHERE community_id=$1 AND post_id=$2`, [north,post]);
        await renewal;
        await page.waitForFunction(() => window.playedMedia!.paused);
        assert.ok(await audio.evaluate(a => a.paused && !a.ended));
        await page.getByRole("link", { name: "Songs", exact: true }).click();
        await page.getByTestId("song").first().waitFor();
        assert.equal(await row(page).count(), 0);
        await audio.dispose();
      });
    });
  } finally {
    await browser.close();
  }
});
