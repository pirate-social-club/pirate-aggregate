import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { RequestListener } from "node:http";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright";
import { checkMirror } from "../apps/web/mirror.ts";
import { createReadService } from "../services/public-api.ts";
import { isolated } from "./fixtures/isolated-web.ts";
import { mirrorHosts, withJourneyBrowser } from "./fixtures/journey-https.ts";
import { exerciseMirror } from "./fixtures/mirror-journey.ts";
import { north, post, start } from "./fixtures/public-projection.ts";
import { seedFeedCatalog } from "./fixtures/web-catalog.ts";
import { withDatabase } from "./fixtures/web-site.ts";

const web = "https://aggregate.invalid";

// Both the page and the API use real loopback HTTPS, including the
// browser's cross-origin connection from a nested gateway path.
async function staticFiles(root: string) {
  const assets = new Map<string, { type: string; body: Buffer }>();
  for (const [file, type] of [["index.html", "text/html"], ["app.js", "text/javascript"], ["styles.css", "text/css"]]) {
    assets.set(file, { type, body: await readFile(join(root, "web", file)) });
  }
  const loaded = new Set<string>();
  let entry = "";
  const serve: RequestListener = (req, res) => {
    const url = "https://" + req.headers.host + req.url?.split("?")[0];
    const file = url === entry ? "index.html" : url === entry + "app.js" ? "app.js" :
      url === entry + "styles.css" ? "styles.css" : "";
    const asset = assets.get(file);
    if (!asset) {
      res.writeHead(404).end();
      return;
    }
    loaded.add(file);
    res.writeHead(200, { "Content-Type": asset.type + "; charset=utf-8" }).end(asset.body);
  };
  return { serve, loaded, select(url: string) { entry = url; loaded.clear(); } };
}

async function observeRequests(page: Page) {
  page.on("requestfailed", req => {
    if (req.resourceType() !== "image") console.log("MIRROR", req.resourceType(), req.failure()?.errorText);
  });
  page.on("pageerror", error => console.log("MIRROR page error", error.name, error.message));
  // Check intent even when the browser has no ambient credentials to send.
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    const checks: boolean[] = [];
    Object.defineProperty(window, "anonymousReads", { value: checks });
    window.fetch = (input: RequestInfo | URL, options?: RequestInit) => {
      checks.push(options?.credentials === "omit" && options.mode === "cors" &&
        options.referrerPolicy === "no-referrer" && options.redirect === "error" && options.cache === "no-store");
      return fetch(input, options);
    };
  });
}

test("Unpacked mirror reads, shares and expires on both isolated origins", { timeout: 90_000 }, async t => {
  const root = process.env.MIRROR_PACKAGE;
  assert.ok(root);
  const { directoryCid } = await checkMirror(root, web);
  const files = await staticFiles(root);
  let now = start;
  await withDatabase(() => now, async (pool, config, tmp) => {
    const service = createReadService({ ...config, aggregateOrigin: web });
    const requests: { origin?: string; path: string }[] = [];
    service.server.prependListener("request", req => {
      requests.push({ origin: req.headers.origin, path: req.url ?? "" });
    });
    try {
      await withJourneyBrowser(tmp, service.server, async browser => {
        await seedFeedCatalog(pool, config.blobRoot, browser);
        for (const [size, entry] of [
          ["desktop", "https://" + mirrorHosts[0] + "/ipfs/" + directoryCid + "/"],
          ["phone", "https://" + mirrorHosts[1] + "/"],
        ] as const) {
          await t.test(size + " packaged mirror", async () => {
            const began = now;
            await pool.query(`UPDATE community_post_overlays SET item_expires_at_ms=$1
              WHERE community_id=$2 AND post_id=$3`, [began + 4000, north, post]);
            const first = requests.length;
            files.select(entry);
            const staticOrigin = new URL(entry).origin;
            await isolated(browser, { web, loopbackHttps: true, staticOrigin }, size, async page => {
              await observeRequests(page);
              await exerciseMirror(page, entry, web, began, offset => { now = began + offset; }, size === "phone");
              assert.deepEqual([...files.loaded].sort(), ["app.js", "index.html", "styles.css"]);
              const checks: boolean[] = await page.evaluate(() => Reflect.get(window, "anonymousReads"));
              assert.ok(checks.length >= 3 && checks.every(Boolean));
              const reads = requests.slice(first);
              assert.ok(reads.every(r => r.path.startsWith("/v1/") && r.origin === staticOrigin));
              for (const suffix of ["/feed", "/artwork", "/media"]) {
                assert.ok(reads.some(r => r.path.split("?")[0].endsWith(suffix)), suffix);
              }
            });
          });
        }
      }, files.serve);
    } finally {
      await service.close();
    }
  });
});
