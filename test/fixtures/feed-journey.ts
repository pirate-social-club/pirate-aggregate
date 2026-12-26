import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { JSHandle, Page } from "playwright";
import { deploymentId, parseFeed, type FeedItem } from "../../packages/public-api/contract.ts";
import { author, north, post, south, start } from "./public-projection.ts";
import { browserJson, type Site } from "./web-site.ts";

export const base = "/v1/" + deploymentId;
export const scope = "#/d/" + deploymentId + "/c/" + north;
export const profile = scope + "/a/" + author;
export const credit = "Low Tide Ensemble";
const cards = '[data-testid="feed-song"], [data-testid="feed-video"], [data-testid="feed-live"]';

function pin(item: FeedItem) {
  const path = "#/d/" + deploymentId + "/c/" + item.communityId;
  return item.kind === "live" ? path + "/live/" + item.postId + "/" + item.liveVersion :
    path + "/p/" + item.postId + "/r/" + item.displayedRevision + "/" + item.manifestSha256;
}

async function checkCards(page: Page, items: FeedItem[]) {
  const rows = page.locator(cards);
  // The browser can finish cloning the response before the client redraws.
  await page.waitForFunction(({ cards, pins }) => {
    const rows = Array.from(document.querySelectorAll(cards));
    return rows.length === pins.length && rows.every((row, i) =>
      Array.from(row.querySelectorAll("a")).some(a => a.getAttribute("href") === pins[i]));
  }, { cards, pins: items.map(pin) });
  assert.equal(await rows.count(), items.length);
  for (const [index, item] of items.entries()) {
    const row = rows.nth(index);
    assert.equal(await row.getAttribute("data-testid"), "feed-" + item.kind);
    assert.equal(await row.getByTestId(item.kind + "-detail").getAttribute("href"), pin(item));
  }
}

type WindowOptions = {
  kind?: FeedItem["kind"] | "all";
  communityId?: string;
  cursor?: string;
  snapshotExpiresAtMs?: number;
  limit?: number;
};

export async function readFeed(page: Page, site: Site, act: () => Promise<unknown>, options: WindowOptions = {}) {
  // Previous and resume can request a URL already seen in this document.
  if (page.url() !== "about:blank") await page.evaluate(() => window.observedJson.clear());
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === "GET" && r.url().split("?")[0] === site.api + base + "/feed"),
    act(),
  ]);
  const query = new URL(response.url()).searchParams;
  assert.equal(query.get("kind") ?? "all", options.kind ?? "all");
  assert.equal(query.get("community"), options.communityId ?? null);
  assert.equal(query.get("cursor"), options.cursor ?? null);
  assert.equal(query.get("limit") ?? "30", "30");
  const result = parseFeed(await browserJson(page, response), { deploymentId, nowMs: start, ...options });
  await checkCards(page, result.items);
  return result;
}

async function capture(page: Page, name: string, fullPage = true) {
  const width = page.viewportSize()!.width;
  assert.equal(await page.evaluate(() => innerWidth), width);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name);
  const output = process.env.WEB_SCREENSHOTS;
  if (!output) return;
  await mkdir(output, { recursive: true });
  await page.evaluate(async full => {
    await document.fonts.ready;
    if (full) for (const img of Array.from(document.images)) img.loading = "eager";
  }, fullPage);
  await page.waitForFunction(full => Array.from(document.images).every(img => {
    const bounds = img.getBoundingClientRect();
    return (!full && (bounds.top >= innerHeight || bounds.bottom <= 0)) ||
      (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0);
  }), fullPage);
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(output, "feed-" + name + ".png"), fullPage, animations: "disabled" });
}

export async function playClip(page: Page) {
  const slot = page.locator(".video-slot");
  const poster = slot.getByTestId("play-video");
  await poster.waitFor();
  assert.equal(await page.locator("video").count(), 0);
  await poster.click();
  await slot.locator("video").waitFor();
  const clip = await page.evaluateHandle(() => document.querySelector("video")!);
  await page.waitForFunction(v => !v.paused && v.currentTime > 0.25 && v.videoWidth > 0, clip);
  assert.equal(await poster.count(), 0);
  assert.ok(await clip.evaluate(v => v.controls && v.playsInline && !v.autoplay &&
    v.crossOrigin === "anonymous" && !document.fullscreenElement));
  return clip;
}

export async function released(page: Page, clip: JSHandle<HTMLVideoElement>) {
  await page.waitForFunction(v => v.paused && !v.hasAttribute("src") &&
    !v.buffered.length && v.readyState === HTMLMediaElement.HAVE_NOTHING, clip);
  assert.equal(await page.locator("video").count(), 0);
  await clip.dispose();
}

export async function browse(page: Page, site: Site, size: string) {
  const all = await readFeed(page, site, () => page.goto(site.web));
  assert.equal(new URL(page.url()).hash, "#/feed");
  const nav = page.locator("header nav");
  for (const [name, href] of [["For You", "#/feed"], ["Songs", "#/songs"], ["Communities", "#/communities"]]) {
    assert.equal(await nav.getByRole("link", { name, exact: true }).getAttribute("href"), href);
  }
  const video = all.items.find(item => item.kind === "video");
  assert.ok(video?.mediaUrl);
  const row = page.getByTestId("feed-video");
  assert.equal(await row.locator(".video-slot").getAttribute("data-video"), pin(video));
  assert.equal(await row.getByTestId("author-detail").getAttribute("href"), profile);
  assert.ok((await row.textContent())?.includes(credit));
  const other = page.getByTestId("feed-song").filter({ hasText: "Harbor Tapes" });
  assert.equal(await other.getByTestId("author-detail").getAttribute("href"), profile.replace(north, south));
  assert.equal(await page.locator('main [data-testid^="open-"], main a[href^="http"], video, audio').count(), 0);
  await capture(page, size + "-mixed");

  const [bytes, clip] = await Promise.all([
    page.waitForResponse(r => r.url() === site.api + video.mediaUrl && r.request().resourceType() === "media"),
    playClip(page),
  ]);
  assert.equal(bytes.status(), 206);
  assert.equal(bytes.headers()["content-type"], "video/mp4");
  assert.equal(await clip.evaluate(v => v.currentSrc), site.api + video.mediaUrl);
  await clip.evaluate(v => v.scrollIntoView({ block: "center" }));
  await capture(page, size + "-playing", false);
  assert.ok(await clip.evaluate(v => !v.paused && !v.ended));

  await row.getByTestId("author-detail").click();
  await page.getByTestId("open-author").waitFor();
  await released(page, clip);
  assert.equal(new URL(page.url()).hash, profile);
  await page.getByText("Local releases", { exact: true }).waitFor();
  assert.ok(!(await page.locator("main").innerText()).includes("Harbor Tapes"));
  await checkCards(page, all.items.filter(i => i.communityId === north && i.authorId === author));
  await capture(page, size + "-author");

  await row.getByTestId("video-detail").click();
  await page.getByTestId("open-video").waitFor();
  assert.equal(new URL(page.url()).hash, pin(video));
  await page.getByTestId("play-video").waitFor();
  assert.equal(await page.locator("video").count(), 0);
  await capture(page, size + "-video");

  await nav.getByRole("link", { name: "For You", exact: true }).click();
  await page.getByTestId("feed-live").getByTestId("live-detail").click();
  await page.getByTestId("open-live").waitFor();
  const live = all.items.find(item => item.kind === "live");
  assert.ok(live);
  assert.equal(new URL(page.url()).hash, pin(live));
  const text = await page.locator("main").textContent() ?? "";
  assert.ok(text.includes("Open stage") && text.includes("cove.invalid"));
  assert.equal(await page.locator('audio, video, source, iframe, [data-testid^="play-"]').count(), 0);
  await capture(page, size + "-live-handoff");
}

export async function filters(page: Page, site: Site) {
  await readFeed(page, site, () => page.goto(site.web + "/#/feed"));
  for (const communityId of [undefined, north]) {
    if (communityId) {
      await page.getByTestId("feed-video").locator('a[href="' + scope + '"]').first().click();
      const browse = page.getByTestId("browse-feed");
      await readFeed(page, site, () => browse.click(), { communityId });
    }
    const path = communityId ? scope + "/feed" : "#/feed";
    assert.equal(new URL(page.url()).hash, path);
    for (const [kind, name] of [["song", "Songs"], ["video", "Videos"], ["live", "Live"], ["all", "All"]] as const) {
      const link = page.getByTestId("filter-" + kind).and(page.getByRole("link", { name, exact: true }));
      const href = kind === "all" ? path : path + "/" + kind;
      assert.equal(await link.getAttribute("href"), href);
      await readFeed(page, site, () => link.click(), { kind, communityId });
      assert.equal(new URL(page.url()).hash, href);
    }
  }
  await page.getByTestId("feed-song").filter({ hasText: "Backing track" }).getByTestId("song-detail").click();
  await page.getByTestId("open-song").waitFor();
  assert.ok(new URL(page.url()).hash.startsWith(scope + "/p/" + post + "/r/"));
  await page.getByTestId("lottery").waitFor();
}
