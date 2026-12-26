import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { deploymentId, parseCommunity, parsePost } from "../packages/public-api/contract.ts";
import { base, scope } from "./fixtures/feed-journey.ts";
import { selectBacking, video } from "./fixtures/mixed-projection.ts";
import { north, post, start } from "./fixtures/public-projection.ts";
import { artist, community } from "./fixtures/web-catalog.ts";
import { installClock } from "./fixtures/web-clicks.ts";
import { withSite, type Site } from "./fixtures/web-site.ts";

const screens = { desktop: { width: 1440, height: 960 }, phone: { width: 390, height: 844 } };
type Size = keyof typeof screens;
type Kind = "community" | "song" | "video";
const mirror = "https://mirror.invalid";
const song = scope + "/p/" + post;
const songApi = base + "/posts/" + north + "/" + post;
const request = { deploymentId, communityId: north, nowMs: start };
const preview = 'meta[property^="og:"], link[rel="canonical"], [data-initial-route]';

// A same-document navigation can discard a body from Chromium's network
// inspector. Save the exact bytes the isolated router hands to the browser.
const documents = new WeakMap<Page, string>();
const firstDetails = new WeakMap<Page, { url: string; body: unknown }>();

async function isolated(browser: Browser, site: Site, size: Size, run: (page: Page) => Promise<void>,
  afterHtml?: () => Promise<void>, mirrorEntry = false) {
  const { web, api } = site;
  assert.equal(web, "https://aggregate.invalid");
  assert.match(api, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
  const context = await browser.newContext({
    viewport: screens[size], isMobile: size === "phone", hasTouch: size === "phone",
    serviceWorkers: "block", timezoneId: "UTC", permissions: ["clipboard-read", "clipboard-write"],
  });
  try {
    context.setDefaultTimeout(10_000);
    const page = await context.newPage();
    await page.addInitScript(() => Object.defineProperty(window, "entryLength", { value: history.length }));
    await installClock(page);
    const errors: Error[] = [];
    page.on("pageerror", error => errors.push(error));
    let blocked = 0;
    await context.route("**/*", async route => {
      const req = route.request();
      const url = new URL(req.url());
      const headers = await req.allHeaders();
      // The mirror can serve only the three static files. All data still
      // comes from the configured aggregate, including the artwork.
      const staticFile = mirrorEntry && url.origin === mirror &&
        ["/index.html", "/styles.css", "/app.js"].includes(url.pathname);
      if ((!staticFile && url.origin !== web) || url.username || url.password || req.method() !== "GET" ||
          headers.cookie || headers.authorization || headers.referer) {
        blocked++;
        return route.abort();
      }
      // Hold the first detail read until the already delivered preview is out of date.
      if (url.pathname === songApi && afterHtml) {
        const edit = afterHtml;
        afterHtml = undefined;
        await edit();
      }
      const response = await route.fetch({ url: api + url.pathname + url.search, maxRedirects: 0 });
      assert.equal(response.headers()["set-cookie"], undefined);
      if (req.isNavigationRequest()) documents.set(page, await response.text());
      // Rejecting a superseded edition cancels the fetch and its clones.
      // Capture the first actual JSON response before handing it to the app.
      if (url.pathname.startsWith(base + "/") && !firstDetails.has(page) &&
          response.headers()["content-type"]?.startsWith("application/json")) {
        firstDetails.set(page, { url: req.url(), body: await response.json() });
      }
      await route.fulfill({ response });
    });
    await run(page);
    assert.equal(blocked, 0, "Unexpected origin, method, credentials or referrer");
    assert.deepEqual(errors, []);
    assert.deepEqual(await context.cookies(), []);
    assert.equal(context.pages().length, 1);
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  } finally {
    // A renewal can leave a reauthorized picture in flight. Finish its
    // real HTTP read before closing the context, even on assertion failure.
    try {
      await context.unrouteAll({ behavior: "wait" });
    } finally {
      await context.close();
    }
  }
}

async function open(page: Page, web: string, path: string, detail: string, suffix = "") {
  const canonical = web + path.slice(1);
  const [response, script, style, html] = await Promise.all([
    page.waitForResponse(web + detail),
    page.waitForResponse(web + "/app.js"),
    page.waitForResponse(web + "/styles.css"),
    page.goto(canonical + suffix),
  ]);
  assert.ok(html && html.status() === 200 && html.url().split(/[?#]/, 1)[0] === canonical);
  assert.match(html.headers()["content-type"], /^text\/html/);
  assert.match(html.headers()["cache-control"], /no-store/);
  assert.equal(script.status(), 200);
  assert.equal(style.status(), 200);
  assert.match(script.headers()["content-type"], /^text\/javascript/);
  assert.match(style.headers()["content-type"], /^text\/css/);
  // Parse the server response separately from the already running application.
  const documentText = documents.get(page);
  assert.ok(documentText);
  const tags = await page.evaluate(source => {
    const doc = new DOMParser().parseFromString(source, "text/html");
    const og = (key: string) => doc.querySelector('meta[property="og:' + key + '"]')?.getAttribute("content");
    return {
      title: og("title"), url: og("url"), image: og("image"),
      canonical: doc.querySelector('link[rel="canonical"]')?.getAttribute("href"),
      route: doc.querySelector("[data-initial-route]")?.getAttribute("data-initial-route"),
      assets: !!doc.querySelector('script[src="/app.js"]') && !!doc.querySelector('link[href="/styles.css"]'),
    };
  }, documentText);
  assert.ok(tags.assets && tags.title?.trim());
  assert.equal(tags.url, canonical);
  assert.equal(tags.canonical, canonical);
  assert.equal(await page.locator(preview).count(), 0);
  // The application must replace the entry even if the browser retained
  // an earlier about:blank document in the tab.
  assert.ok(await page.evaluate(() => history.length === Reflect.get(window, "entryLength")));
  const first = firstDetails.get(page);
  assert.ok(first);
  assert.equal(response.status(), 200);
  assert.equal(first.url, response.url());
  return { tags, canonical, data: first.body };
}

// Do not leave a view or advance its permission clock while the browser
// is still waiting for an intercepted picture from that view.
async function imagesReady(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    for (const image of Array.from(document.images)) image.loading = "eager";
  });
  await page.waitForFunction(() => Array.from(document.images).every(i => i.complete && i.naturalWidth > 0));
}

async function capture(page: Page, name: string) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const output = process.env.WEB_SCREENSHOTS;
  if (!output) return;
  await mkdir(output, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(output, "share-" + name + ".png"), fullPage: true, animations: "disabled" });
}

async function manualCopy(page: Page, canonical: string) {
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, "writeText", {
      value: async () => { throw new DOMException("Clipboard denied", "NotAllowedError"); },
    });
  });
  await page.getByTestId("copy-link").click();
  const input = page.getByTestId("share-link").and(page.locator("input[readonly]"));
  await input.waitFor();
  assert.equal(await input.inputValue(), canonical);
  await imagesReady(page);
}

async function journey(page: Page, web: string, size: Size, kind: Kind) {
  const postId = kind === "video" ? video : post;
  const path = kind === "community" ? scope : scope + "/p/" + postId;
  const detail = kind === "community" ? base + "/communities/" + north : base + "/posts/" + north + "/" + postId;
  const { tags, canonical, data } = await open(page, web, path, detail);
  let hash = path;
  if (kind === "community") {
    const { item } = parseCommunity(data, request);
    assert.equal(item.display?.name, community);
    assert.ok(tags.title?.includes(community));
  } else {
    const { item } = parsePost(data, { ...request, postId });
    assert.equal(item.kind, kind);
    hash += "/r/" + item.displayedRevision + "/" + item.manifestSha256;
    if (item.kind === "song") {
      assert.ok(tags.title?.includes("Backing track") && item.artworkUrl);
      assert.equal(tags.image, web + item.artworkUrl);
    } else {
      assert.match(tags.title ?? "", /video|Backing track/i);
    }
  }
  assert.equal(tags.route?.replace(/^#/, ""), hash.slice(1));
  const current = web + "/" + hash;
  const visible = async () => {
    await page.getByTestId("open-" + kind).waitFor();
    await page.locator("main").filter({ hasText: kind === "community" ? community : "Backing track" }).waitFor();
    await imagesReady(page);
    assert.equal(page.url(), current);
    assert.equal(await page.locator(preview).count(), 0);
  };
  await visible();
  const copy = page.getByTestId("copy-link").and(page.getByRole("button", { name: /copy link/i }));
  await copy.waitFor();
  await capture(page, size + "-" + kind);
  await page.evaluate(() => navigator.clipboard.writeText("Before copy"));
  await copy.click();
  await page.waitForFunction(async url => await navigator.clipboard.readText() === url, canonical);
  assert.equal(await page.getByTestId("share-link").count(), 0);

  await page.locator('header nav a[href="#/feed"]').click();
  await page.getByTestId("feed-video").waitFor();
  assert.equal(page.url(), web + "/#/feed");
  await imagesReady(page);
  await page.goBack();
  await visible();
  await page.goForward();
  await page.getByTestId("feed-video").waitFor();
  assert.equal(page.url(), web + "/#/feed");
  await imagesReady(page);
  const link = kind === "community" ? page.getByTestId("feed-video").locator('a[href="' + scope + '"]') :
    page.getByTestId(kind + "-detail").and(page.locator('a[href="' + hash + '"]'));
  await link.click();
  await visible();
  const [fresh, root] = await Promise.all([page.waitForResponse(web + detail), page.reload()]);
  assert.ok(root && root.status() === 200 && new URL(root.url()).pathname === "/");
  assert.equal(fresh.status(), 200);
  await visible();
  await manualCopy(page, canonical);
  if (kind === "song") await capture(page, size + "-manual");
}

async function unavailable(page: Page) {
  assert.equal(await page.locator(preview).count(), 0);
  assert.equal(await page.locator('main article, main img, [data-testid="copy-link"], [data-testid="share-link"], ' +
    '[data-testid^="open-"], audio, video').count(), 0);
  const text = [await page.title(), await page.locator("body").innerText()].join(" ");
  for (const label of ["Backing track", artist, community]) assert.ok(!text.includes(label));
}

async function keepManualLink(page: Page, { web, pool }: Site) {
  const set = (ms: number) => pool.query(
    "UPDATE community_post_overlays SET item_expires_at_ms=$1 WHERE community_id=$2 AND post_id=$3",
    [start + ms, north, post]);
  async function renew(time: number, until: number) {
    await set(until);
    const prior = await page.locator("main h1").elementHandle();
    assert.ok(prior);
    const [result] = await Promise.all([
      page.waitForResponse(web + songApi),
      page.evaluate(at => window.clickClock.advance(at), time),
    ]);
    assert.equal(result.status(), 200);
    await page.waitForFunction(node => !node.isConnected, prior);
    await page.getByTestId("open-song").waitFor();
    await imagesReady(page);
  }
  try {
    await set(4000);
    const { canonical } = await open(page, web, song, songApi);
    const deny = await page.evaluateHandle(() => {
      let reject!: () => void;
      Object.defineProperty(navigator.clipboard, "writeText", {
        value: () => new Promise<void>((_, denied) => { reject = () => denied(new Error("Denied")); }),
      });
      return () => reject();
    });
    await page.getByTestId("copy-link").click();
    await imagesReady(page);
    await renew(2000, 8000);
    await deny.evaluate(finish => finish());
    const input = page.getByTestId("share-link");
    await input.waitFor();
    assert.equal(await input.inputValue(), canonical);
    await input.focus();
    await renew(5000, 12000);
    assert.equal(await input.inputValue(), canonical);
    assert.ok(await input.evaluate(field => field === document.activeElement));
    await page.locator('header nav a[href="#/feed"]').click();
    await page.getByTestId("feed-video").waitFor();
    assert.equal(await input.count(), 0);
    await imagesReady(page);
  } finally {
    await set(26000);
  }
}

async function withdrawn(page: Page, { web, pool }: Site) {
  const update = (withdrawn: boolean, deadline: number) => pool.query(
    "UPDATE community_post_overlays SET withdrawn=$1,item_expires_at_ms=$2 WHERE community_id=$3 AND post_id=$4",
    [withdrawn, deadline, north, post]);
  try {
    await update(false, start + 4000);
    const { canonical, data } = await open(page, web, song, songApi);
    const { item } = parsePost(data, { ...request, postId: post });
    assert.equal(item.deadlineMs, start + 4000);
    await manualCopy(page, canonical);
    await update(true, start + 4000);
    const [renewal] = await Promise.all([
      page.waitForResponse(web + songApi),
      page.evaluate(() => window.clickClock.advance(2000)),
    ]);
    assert.equal(renewal.status(), 404);
    await page.getByText(/no longer available/i).waitFor();
    await unavailable(page);

    const hidden = await page.goto(canonical);
    assert.ok(hidden && [404, 410].includes(hidden.status()));
    assert.match(hidden.headers()["content-type"], /^text\/html/);
    assert.match(hidden.headers()["cache-control"], /no-store/);
    const raw = documents.get(page);
    assert.ok(raw);
    assert.match(raw, /<title>[^<]+<\/title>/i);
    for (const value of [post, north, item.manifestSha256, "Backing track", artist, community,
      "data-initial-route", "og:image"]) assert.ok(!raw.includes(value));
  } finally {
    await update(false, start + 26000);
  }
}

test("Canonical links in the anonymous browser", { timeout: 120_000 }, async t => {
  const browser = await chromium.launch({ args: ["--host-resolver-rules=MAP * ~NOTFOUND"] });
  try {
    await withSite(browser, () => start, async site => {
      for (const size of ["desktop", "phone"] as const) {
        for (const kind of ["community", "song", "video"] as const) {
          await t.test(size + " " + kind, () =>
            isolated(browser, site, size, page => journey(page, site.web, size, kind)));
        }
      }
      await t.test("Root entry ignores query settings and copies only the configured origin", () =>
        isolated(browser, site, "desktop", async page => {
          const response = await page.goto(site.web + "/?from=library&origin=https://other.invalid" + song);
          assert.equal(response?.status(), 200);
          await manualCopy(page, site.web + song.slice(1));
        }));
      await t.test("Mirror fragments share the configured HTTPS page", () =>
        isolated(browser, site, "phone", async page => {
          const [response] = await Promise.all([
            page.waitForResponse(site.web + songApi),
            page.goto(mirror + "/index.html?from=mirror" + song),
          ]);
          assert.equal(response.status(), 200);
          await manualCopy(page, site.web + song.slice(1));
          assert.equal(new URL(page.url()).origin, mirror);
          assert.equal(await page.locator(preview).count(), 0);
        }, undefined, true));
      await t.test("A clipboard prompt and manual copy field survive matching renewals", () =>
        isolated(browser, site, "desktop", page => keepManualLink(page, site)));
      await t.test("Renewal removes the withdrawn song and its manual link", () =>
        isolated(browser, site, "phone", page => withdrawn(page, site)));
      await t.test("An edit between HTML and detail cannot replace the shared edition", async () => {
        const first = await selectBacking(site.pool, 1);
        let second = "";
        try {
          await isolated(browser, site, "desktop", async page => {
            // An appended fragment must not bypass the server-selected edition.
            const { tags, data } = await open(page, site.web, song, songApi, "?edition=2" + song);
            const hash = song + "/r/1/" + first;
            assert.equal(tags.route?.replace(/^#/, ""), hash.slice(1));
            const { item } = parsePost(data, { ...request, postId: post });
            assert.equal(item.displayedRevision, "2");
            assert.equal(item.manifestSha256, second);
            await page.getByText(/edition has changed/i).waitFor();
            assert.equal(page.url(), site.web + "/" + hash);
            await unavailable(page);
          }, async () => { second = await selectBacking(site.pool, 2); });
        } finally {
          await selectBacking(site.pool, 1);
        }
      });
    }, "share");
  } finally {
    await browser.close();
  }
});
