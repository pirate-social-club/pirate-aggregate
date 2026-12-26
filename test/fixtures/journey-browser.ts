import assert from "node:assert/strict";
import { join } from "node:path";
import type { Browser, Page } from "playwright";
import { deploymentId } from "../../packages/public-api/contract.ts";
import { imagesReady, isolated } from "./isolated-web.ts";
import type { Publication } from "./journey-inputs.ts";

const scope = (p: Publication) => "#/d/" + deploymentId + "/c/" + p.communityId;
const song = (p: Publication) => scope(p) + "/p/" + p.postId;
const revision = (p: Publication) => "/r/1/" + p.manifestSha256;
const card = (page: Page, p: Publication) => page.getByTestId("feed-song").filter({
  has: page.locator('a[href="' + song(p) + revision(p) + '"]'),
});

async function capture(page: Page, name: string) {
  if (process.env.WEB_SCREENSHOTS) {
    await page.screenshot({ path: join(process.env.WEB_SCREENSHOTS, "journey-" + name + ".png") });
  }
}

async function openFeed(page: Page, web: string, publications: Publication[]) {
  await page.goto(web + "/");
  await page.getByRole("heading", { name: "For You", exact: true }).waitFor();
  assert.equal(page.url(), web + "/#/feed");
  await card(page, publications[0]).waitFor();
  assert.equal(await page.getByTestId("feed-song").count(), publications.length);
  for (const p of publications) {
    assert.equal(await card(page, p).getByTestId("song-detail").getAttribute("title"), p.title);
  }
  await imagesReady(page);
  for (const p of publications) {
    assert.ok(await card(page, p).locator('img[src$="/artwork"]').isVisible());
  }
}

async function playAndSeek(page: Page, publication: Publication, detail: string) {
  const media = detail + revision(publication) + "/media";
  const [grant, stream] = await Promise.all([
    page.waitForResponse(detail),
    page.waitForResponse(media),
    card(page, publication).getByTestId("play").click(),
  ]);
  assert.equal(grant.status(), 200);
  assert.ok([200, 206].includes(stream.status()));
  await page.waitForFunction(url => {
    const a = window.playedMedia;
    return a instanceof HTMLAudioElement && a.currentSrc === url && !a.paused &&
      a.currentTime > 0 && a.seekable.length > 0 && Number.isFinite(a.duration);
  }, media);
  const audio = await page.evaluateHandle(() => window.playedMedia!);
  const player = page.getByTestId("player");
  const toggle = player.getByTestId("toggle");
  await toggle.click();
  await page.waitForFunction(a => a.paused, audio);
  const paused = await audio.evaluate(a => a.currentTime);
  const seek = player.getByTestId("seek");
  const box = await seek.boundingBox();
  assert.ok(box);
  await seek.click({ position: { x: box.width / 2, y: box.height / 2 } });
  await page.waitForFunction(before => {
    const a = window.playedMedia!;
    return a.paused && !a.seeking && a.currentTime > before && Math.abs(a.currentTime / a.duration - 0.5) < 0.1;
  }, paused);
  const position = await audio.evaluate(a => a.currentTime);
  await toggle.click();
  await page.waitForFunction(at => window.playedMedia!.currentTime > at, position);
  await imagesReady(page);
  return audio;
}

export async function exercise(browser: Browser, web: string, publications: Publication[],
  start: number, advance: (offsetMs: number) => void, withdraw: () => Promise<number>,
  checkWithdrawal: () => Promise<void>) {
  const [first, second] = publications;
  const detail = web + "/v1/" + deploymentId + "/posts/" + first.communityId + "/" + first.postId;
  const destination = first.origin + "/?sing=" + first.postId;
  const shared = web + song(first).slice(1);
  await isolated(browser, { web, loopbackHttps: true }, "phone", async page => {
    const response = await page.goto(shared);
    assert.ok(response);
    assert.equal((await response.serverAddr())?.ipAddress, "127.0.0.1");
    assert.match((await response.securityDetails())?.protocol ?? "", /^TLS/);
    assert.equal(response.status(), 200);
    assert.equal(await page.getByTestId("lyrics").textContent(), first.lyric);
    assert.equal(page.url(), web + "/" + song(first) + revision(first));
    await imagesReady(page);
    await openFeed(page, web, publications);
    const offer = card(page, first).getByTestId("feed-offer");
    const lottery = offer.getByTestId("feed-lottery");
    assert.equal(await page.getByTestId("feed-lottery").count(), 1);
    assert.equal((await lottery.innerText()).trim(), "Lottery · Testnet practice");
    const text = await offer.innerText();
    assert.ok(text.includes(first.name) && text.includes(new URL(first.origin).host));
    assert.equal(await offer.locator("time").getAttribute("datetime"), new Date(start + 10_000).toISOString());

    await capture(page, "phone-feed");
    const events: string[] = [];
    page.on("response", response => {
      if (response.request().resourceType() === "fetch" &&
          response.headers()["content-type"]?.startsWith("application/json")) {
        events.push(response.status() + " " + response.url());
      }
    });
    page.on("request", request => {
      if (request.isNavigationRequest()) events.push(request.url());
    });
    await lottery.click();
    await page.waitForURL(destination);
    assert.deepEqual(events, ["200 " + detail, destination]);
    console.log("JOURNEY secure share and practice handoff passed");
  }, undefined, false, destination);

  await isolated(browser, { web, loopbackHttps: true }, "desktop", async page => {
    await page.addInitScript(() => {
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
        window.playedMedia = this;
        return play.call(this);
      };
    });
    await openFeed(page, web, publications);
    await card(page, first).locator('a[href="' + scope(first) + '"]').click();
    await page.getByTestId("open-community").waitFor();
    assert.equal(await page.locator("main h1").textContent(), first.name);
    await page.getByText("Web2", { exact: true }).waitFor();
    await imagesReady(page);
    await page.getByTestId("browse-feed").click();
    await card(page, first).waitFor();
    assert.equal(await page.getByTestId("feed-song").count(), 1);
    await imagesReady(page);

    const audio = await playAndSeek(page, first, detail);
    // Opening the pinned detail renews the playing track without advancing the clock.
    const [renewal] = await Promise.all([
      page.waitForResponse(detail),
      card(page, first).getByTestId("song-detail").click(),
    ]);
    assert.equal(renewal.status(), 200);
    assert.equal(await page.getByTestId("lyrics").textContent(), first.lyric);
    assert.equal(await page.locator("main h1").textContent(), first.title);
    const pinned = web + "/" + song(first) + revision(first);
    assert.equal(page.url(), pinned);
    await imagesReady(page);
    assert.ok(await page.locator('main img[src="' + detail + revision(first) + '/artwork"]').isVisible());
    await capture(page, "desktop-song");
    await page.evaluate(() => navigator.clipboard.writeText("Before copy"));
    await page.getByTestId("copy-link").click();
    await page.waitForFunction(async url => await navigator.clipboard.readText() === url, shared);
    await imagesReady(page);

    console.log("JOURNEY playback, seek and copy passed");
    advance(1000);
    await page.evaluate(() => window.clickClock.advance(1000));
    const accepted = await withdraw();
    assert.ok(await audio.evaluate(a => a === window.playedMedia && !a.paused && a.isConnected));
    const [denial] = await Promise.all([
      page.waitForResponse(detail),
      page.getByTestId("lottery").click(),
    ]);
    assert.equal(denial.status(), 404);
    await page.getByText(/no longer available/i).waitFor();
    await page.waitForFunction(a => a.paused && !a.hasAttribute("src") && !a.isConnected, audio);
    const stopped = performance.now();
    assert.equal(page.url(), pinned);
    assert.equal(await page.locator("main article, audio").count(), 0);
    await imagesReady(page);
    await checkWithdrawal();
    console.log("JOURNEY accepted delta to observed click denial and playback stop ms", Math.round(stopped - accepted),
      "through fresh HTTP checks ms", Math.round(performance.now() - accepted));

    await page.getByRole("link", { name: "For You", exact: true }).click();
    const remaining = card(page, second);
    await remaining.waitFor();
    assert.equal(await page.getByTestId("feed-song").count(), 1);
    assert.equal(await page.getByTestId("feed-lottery").count(), 0);
    await imagesReady(page);
    assert.ok(await remaining.locator('img[src$="/artwork"]').isVisible());
    await capture(page, "desktop-remaining");
    await remaining.getByTestId("song-detail").click();
    assert.equal(await page.getByTestId("lyrics").textContent(), second.lyric);
    assert.equal(await page.locator("main h1").textContent(), second.title);
    await page.getByTestId("play").waitFor();
    await imagesReady(page);
    const unavailable = await page.goto(shared);
    assert.equal(unavailable?.status(), 404);
    assert.equal(await page.locator('meta[property="og:image"], link[rel="canonical"], [data-initial-route]').count(), 0);
    assert.ok(!(await page.content()).includes(first.title));
  });
}
