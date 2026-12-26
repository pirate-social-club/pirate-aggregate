import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page, Response as BrowserResponse } from "playwright";
import { buildWeb } from "../../apps/web/build.ts";
import { withTransaction, type PgPool } from "../../packages/db/store.ts";
import { createReadService } from "../../services/public-api.ts";
import { openIsolatedTestDatabase } from "./isolated-deployments.ts";
import { seedFeedCatalog, seedWebCatalog } from "./web-catalog.ts";

export async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

export interface Site {
  pool: PgPool;
  web: string;
  api: string;
}

declare global {
  interface Window { observedJson: Map<string, Promise<unknown>> }
}

// Network.getResponseBody can lose an intercepted response during hash
// navigation. Read a clone of the actual browser response while it is live.
export async function observeJson(page: Page, api: string) {
  await page.addInitScript(origin => {
    const realFetch = window.fetch.bind(window);
    window.observedJson = new Map();
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await realFetch(input, init);
      if (response.ok && response.url.startsWith(origin + "/v1/") &&
          response.headers.get("content-type")?.startsWith("application/json")) {
        window.observedJson.set(response.url, response.clone().json().catch(() => undefined));
      }
      return response;
    };
  }, api);
}

export async function browserJson(page: Page, response: BrowserResponse) {
  if (response.status() !== 200) throw new Error("Expected a public JSON response");
  await page.waitForFunction(url => window.observedJson.has(url), response.url());
  return page.evaluate(url => window.observedJson.get(url), response.url());
}

// Run after the HTTP suites. Migration 0003 reserves cluster-wide roles.
export async function withDatabase(clock: () => number, run: (pool: PgPool,
  config: Parameters<typeof createReadService>[0], root: string) => Promise<void>) {
  const db = await openIsolatedTestDatabase(process.env.DATABASE_URL);
  const { pool, schemaName: schema } = db;
  const roles = [schema + "_reader", schema + "_writer"];
  let created = false;
  let root: string | undefined;
  try {
    root = await mkdtemp(join(tmpdir(), "aggregate-web-"));
    const urls = roles.map(role => {
      const url = new URL(process.env.DATABASE_URL!);
      url.username = role;
      url.password = randomUUID();
      return url;
    });
    await withTransaction(pool, async client => {
      for (const migration of ["0003_public_reads", "0004_picture_bindings", "0005_mixed_reads"]) {
        await client.query(await readFile(new URL("../../sql/" + migration + ".sql", import.meta.url), "utf8"));
      }
      for (const [i, url] of urls.entries()) {
        const group = i ? "aggregate_snapshot_writer" : "aggregate_reader";
        await client.query(`CREATE ROLE ${url.username} LOGIN INHERIT PASSWORD '${url.password}' IN ROLE ${group}`);
      }
    });
    created = true;
    const blobRoot = join(root, "blobs");
    const config = { schema, blobRoot, clock, readerUrl: urls[0].href, snapshotWriterUrl: urls[1].href };
    await run(pool, config, root);
  } finally {
    try {
      if (created) {
        await db.adminPool.query(`DROP SCHEMA ${schema} CASCADE`);
        await db.adminPool.query(`DROP ROLE ${roles.join(",")},aggregate_reader,aggregate_snapshot_writer`);
      }
    } finally {
      await Promise.all([db.close(), root && rm(root, { recursive: true, force: true })]);
    }
  }
}

export async function withSite(browser: Browser, clock: () => number, run: (site: Site) => Promise<void>,
  catalog?: "feed" | "share") {
  await withDatabase(clock, async (pool, config, root) => {
    const seed = catalog ? seedFeedCatalog : seedWebCatalog;
    await seed(pool, config.blobRoot, browser);
    const outdir = join(root, "web");
    if (catalog === "share") {
      // Only Chromium sees this synthetic origin. The suite maps it to
      // the real loopback listener before the first navigation.
      const web = "https://aggregate.invalid";
      await buildWeb({ origin: web, reportUrl: null, outdir });
      assert.throws(() => createReadService({ ...config, aggregateOrigin: "https://other.invalid", webRoot: outdir }),
        /Build and aggregate origins must agree/);
      const site = createReadService({ ...config, aggregateOrigin: web, webRoot: outdir });
      try {
        await run({ pool, api: await listen(site.server), web });
      } finally {
        await site.close();
      }
      return;
    }
    const service = createReadService(config);
    const files = new Map<string, { type: string; body: Buffer }>();
    const server = createServer((req, res) => {
      const path = req.url?.split("?")[0];
      const file = files.get(path === "/" ? "/index.html" : path ?? "");
      if (!file || req.method !== "GET") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": file.type, "Cache-Control": "no-store" });
      res.end(file.body);
    });
    try {
      const api = await listen(service.server);
      await buildWeb({ origin: api, reportUrl: null, outdir, testOnly: true });
      for (const [file, type] of Object.entries({
        "index.html": "text/html", "app.js": "text/javascript", "styles.css": "text/css",
      })) {
        files.set("/" + file, { type, body: await readFile(join(outdir, file)) });
      }
      const web = await listen(server);
      await run({ pool, api, web });
    } finally {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      await service.close();
    }
  });
}
