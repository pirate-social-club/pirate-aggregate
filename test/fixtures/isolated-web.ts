import assert from "node:assert/strict";
import type { Browser, Page } from "playwright";
import { deploymentId } from "../../packages/public-api/contract.ts";
import { mirrorHosts } from "./journey-https.ts";
import { installClock } from "./web-clicks.ts";
import type { Site } from "./web-site.ts";

const base = "/v1/" + deploymentId;
export const mirror = "https://mirror.invalid";
const screens = { desktop: { width: 1440, height: 960 }, phone: { width: 390, height: 844 } };
export type Size = keyof typeof screens;

// A same-document navigation can discard a body from Chromium's network
// inspector. Save the exact bytes the isolated router hands to the browser.
export const documents = new WeakMap<Page, string>();
export const firstDetails = new WeakMap<Page, { url: string; body: unknown }>();

type Target = Pick<Site, "web" | "api"> | { web: string; loopbackHttps: true; staticOrigin?: string };

export async function isolated(browser: Browser, site: Target, size: Size, run: (page: Page) => Promise<void>,
  afterHtml?: () => Promise<void>, mirrorEntry = false, destination?: string) {
  const { web } = site;
  const api = "api" in site ? site.api : undefined;
  const staticOrigin = "staticOrigin" in site ? site.staticOrigin : undefined;
  assert.equal(web, "https://aggregate.invalid");
  if (staticOrigin !== undefined) assert.ok(mirrorHosts.some(name => staticOrigin === "https://" + name));
  if (api !== undefined) assert.match(api, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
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
    let blocked = 0, handoffs = 0;
    // The journey uses a native loopback HTTPS connection, including images
    // and ranges Chromium may cancel. Intercept only attempts to leave it.
    // The share suite still needs its relay for the mirror and held JSON.
    const intercept = (url: URL) => api !== undefined || (url.origin !== web && url.origin !== staticOrigin) ||
      !!url.username || !!url.password;
    await context.route(intercept, async route => {
      const req = route.request();
      const url = new URL(req.url());
      const headers = await req.allHeaders();
      // Observe a practice navigation without resolving or contacting its host.
      if (destination && req.url() === destination && req.isNavigationRequest() &&
          req.frame() === page.mainFrame() && req.method() === "GET" &&
          !headers.cookie && !headers.authorization && !headers.referer) {
        handoffs++;
        return route.fulfill({ contentType: "text/html", body: "<title>Practice</title>" });
      }
      // The mirror can serve only the three static files. All data still
      // comes from the configured aggregate, including the artwork.
      const staticFile = mirrorEntry && url.origin === mirror &&
        ["/index.html", "/styles.css", "/app.js"].includes(url.pathname);
      if (!api || (!staticFile && url.origin !== web) || url.username || url.password || req.method() !== "GET" ||
          headers.cookie || headers.authorization || headers.referer) {
        blocked++;
        return route.abort();
      }
      // Hold the first detail read until the already delivered preview is out of date.
      if (url.pathname.startsWith(base + "/posts/") && afterHtml) {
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
    assert.equal(handoffs, destination ? 1 : 0);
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

// Do not leave a view or advance its permission clock while the browser
// is still waiting for an intercepted picture from that view.
export async function imagesReady(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    for (const image of Array.from(document.images)) image.loading = "eager";
  });
  await page.waitForFunction(() => Array.from(document.images).every(i => i.complete && i.naturalWidth > 0));
}
