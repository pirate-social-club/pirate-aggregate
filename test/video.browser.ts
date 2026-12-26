import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium, type Page } from "playwright";
import { withTransaction } from "../packages/db/store.ts";
import { deploymentId, parsePost } from "../packages/public-api/contract.ts";
import { createReadService } from "../services/public-api.ts";
import { openIsolatedTestDatabase } from "./fixtures/isolated-deployments.ts";
import { mixedProjection, video } from "./fixtures/mixed-projection.ts";
import { north, start } from "./fixtures/public-projection.ts";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

async function playClip(page: Page, web: string, api: string) {
  const detail = api + "/v1/" + deploymentId + "/posts/" + north + "/" + video;
  const allowed = new Set([web + "/", detail]);
  let blocked = 0;
  await page.context().route("**/*", async route => {
    const request = route.request();
    const headers = await request.allHeaders();
    if (allowed.has(request.url()) && request.method() === "GET" &&
        !headers.cookie && !headers.authorization && !headers.referer) return route.continue();
    blocked++;
    await route.abort();
  });
  await page.goto(web);
  const json = await page.evaluate(async url => {
    const response = await fetch(url, { credentials: "omit", redirect: "error" });
    if (!response.ok) throw new Error("Post detail returned " + response.status);
    return response.json();
  }, detail);
  const { item } = parsePost(json, { deploymentId, communityId: north, postId: video, nowMs: start });
  assert.ok(item.kind === "video" && item.mediaUrl);
  const src = api + item.mediaUrl;
  allowed.add(src);

  const [response, playback] = await Promise.all([
    page.waitForResponse(r => r.url() === src && r.request().resourceType() === "media"),
    page.evaluateHandle(async url => {
      const clip = document.querySelector("video")!;
      clip.src = url;
      await clip.play();
      const state = { clip, frameTime: 0 };
      const track: VideoFrameRequestCallback = (_, frame) => {
        state.frameTime = frame.mediaTime;
        clip.requestVideoFrameCallback(track);
      };
      clip.requestVideoFrameCallback(track);
      return state;
    }, src),
  ]);
  const headers = await response.request().allHeaders();
  assert.equal(headers.origin, web);
  assert.match(headers.range, /^bytes=0-/);
  assert.equal(response.status(), 206);
  assert.equal(response.headers()["content-type"], "video/mp4");
  assert.match(response.headers()["content-range"], /^bytes 0-\d+\/\d+$/);
  await page.waitForFunction(({ clip, frameTime }) => !clip.paused && clip.currentTime > 0.3 && frameTime > 0.2, playback);
  assert.deepEqual(await playback.evaluate(({ clip }) => {
    clip.pause();
    return [clip.currentSrc, clip.playsInline, document.fullscreenElement === null,
      clip.videoWidth, clip.videoHeight, clip.duration];
  }), [src, true, true, 288, 512, 6]);
  await playback.evaluate(({ clip }) => { clip.currentTime = 3; });
  await page.waitForFunction(({ clip }) => !clip.seeking && Math.abs(clip.currentTime - 3) < 0.1, playback);
  await playback.evaluate(({ clip }) => clip.play());
  await page.waitForFunction(({ clip, frameTime }) => !clip.paused && clip.currentTime > 3.3 && frameTime > 3.2, playback);

  // The whole clip can already be buffered when Chromium seeks.
  const range = await page.evaluate(async url => {
    const part = await fetch(url, { credentials: "omit", redirect: "error", headers: { Range: "bytes=4-7" } });
    return { status: part.status, range: part.headers.get("content-range"), body: await part.text() };
  }, src);
  assert.equal(range.status, 206);
  assert.match(range.range ?? "", /^bytes 4-7\/\d+$/);
  assert.equal(range.body, "ftyp");
  assert.equal(blocked, 0);
}

// Run separately from the HTTP and web suites. Migration 0003 reserves cluster-wide roles.
test("Chromium plays and seeks the approved silent VP9 clip", { timeout: 90_000 }, async t => {
  const db = await openIsolatedTestDatabase(process.env.DATABASE_URL);
  const { pool, schemaName: schema } = db;
  const roles = [schema + "_reader", schema + "_writer"];
  let created = false;
  let root: string | undefined;
  try {
    root = await mkdtemp(join(tmpdir(), "aggregate-video-"));
    const urls = roles.map(role => {
      const url = new URL(process.env.DATABASE_URL!);
      url.username = role;
      url.password = randomUUID();
      return url;
    });
    await withTransaction(pool, async client => {
      for (const migration of ["0003_public_reads", "0004_picture_bindings", "0005_mixed_reads"]) {
        await client.query(await readFile(new URL("../sql/" + migration + ".sql", import.meta.url), "utf8"));
      }
      for (const [i, url] of urls.entries()) {
        const group = i ? "aggregate_snapshot_writer" : "aggregate_reader";
        await client.query(`CREATE ROLE ${url.username} LOGIN INHERIT PASSWORD '${url.password}' IN ROLE ${group}`);
      }
    });
    created = true;
    await mixedProjection(pool, root);
    const service = createReadService({ schema, blobRoot: root, clock: () => start,
      readerUrl: urls[0].href, snapshotWriterUrl: urls[1].href });
    const server = createServer();
    try {
      const api = await listen(service.server);
      server.on("request", (_, res) => {
        res.writeHead(200, { "Content-Type": "text/html", "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": `default-src 'none'; connect-src ${api}; media-src ${api}` });
        res.end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">' +
          '<video muted playsinline crossorigin="anonymous"></video>');
      });
      const web = await listen(server);
      const browser = await chromium.launch({ args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
      try {
        const screens = { desktop: { width: 1440, height: 960 }, mobile: { width: 390, height: 844 } };
        for (const [name, viewport] of Object.entries(screens)) {
          await t.test(name, async () => {
            const context = await browser.newContext({ viewport, serviceWorkers: "block",
              isMobile: name === "mobile", hasTouch: name === "mobile" });
            try {
              context.setDefaultTimeout(10_000);
              await playClip(await context.newPage(), web, api);
            } finally {
              await context.close();
            }
          });
        }
      } finally {
        await browser.close();
      }
    } finally {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      await service.close();
    }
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
});
