import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright";
import { checkMirror } from "../apps/web/mirror.ts";
import { createReadService } from "../services/public-api.ts";
import { isolated } from "./fixtures/isolated-web.ts";
import { withJourneyBrowser } from "./fixtures/journey-https.ts";
import { exerciseMirror } from "./fixtures/mirror-journey.ts";
import { north, post, start } from "./fixtures/public-projection.ts";
import { seedFeedCatalog } from "./fixtures/web-catalog.ts";
import { withDatabase } from "./fixtures/web-site.ts";

const web = "https://aggregate.invalid";

// Serve only the unpacked static assets. The context blocks all other
// destinations except the real read service on loopback HTTPS.
async function serve(page: Page, entry: string, root: string) {
  const files = new Map([
    [entry, ["index.html", "text/html"]],
    [entry + "styles.css", ["styles.css", "text/css"]],
    [entry + "app.js", ["app.js", "text/javascript"]],
  ]);
  const loaded = new Set<string>();
  await page.route(url => files.has(url.origin + url.pathname), async route => {
    const req = route.request();
    const url = new URL(req.url());
    const headers = await req.allHeaders();
    assert.ok(!url.username && !url.password && req.method() === "GET");
    assert.ok(!headers.authorization && !headers.cookie && !headers.referer);
    const [file, contentType] = files.get(url.origin + url.pathname)!;
    loaded.add(file);
    await route.fulfill({ contentType, body: await readFile(join(root, "web", file)) });
  });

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
  return loaded;
}

test("Unpacked mirror reads, shares and expires on both isolated origins", { timeout: 90_000 }, async t => {
  const root = process.env.MIRROR_PACKAGE;
  assert.ok(root);
  const { directoryCid } = await checkMirror(root, web);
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
          ["desktop", "https://gateway.invalid/ipfs/" + directoryCid + "/"],
          ["phone", "https://app.pirate.invalid/"],
        ] as const) {
          await t.test(size + " packaged mirror", async () => {
            const began = now;
            await pool.query(`UPDATE community_post_overlays SET item_expires_at_ms=$1
              WHERE community_id=$2 AND post_id=$3`, [began + 4000, north, post]);
            const first = requests.length;
            await isolated(browser, { web, loopbackHttps: true }, size, async page => {
              const loaded = await serve(page, entry, root);
              await exerciseMirror(page, entry, web, began, offset => { now = began + offset; }, size === "phone");
              assert.deepEqual([...loaded].sort(), ["app.js", "index.html", "styles.css"]);
              const checks: boolean[] = await page.evaluate(() => Reflect.get(window, "anonymousReads"));
              assert.ok(checks.length >= 3 && checks.every(Boolean));
              const reads = requests.slice(first);
              assert.ok(reads.every(r => r.path.startsWith("/v1/") && r.origin === new URL(entry).origin));
              for (const suffix of ["/feed", "/artwork", "/media"]) {
                assert.ok(reads.some(r => r.path.split("?")[0].endsWith(suffix)), suffix);
              }
            });
          });
        }
      });
    } finally {
      await service.close();
    }
  });
});
