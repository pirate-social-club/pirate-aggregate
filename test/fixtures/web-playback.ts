import assert from "node:assert/strict";
import type { Page } from "playwright";
import { deploymentId, parsePost, parseSongs } from "../../packages/public-api/contract.ts";
import { north, post } from "./public-projection.ts";
import { sourceText, title } from "./web-catalog.ts";
import { gateReads } from "./web-checks.ts";
import { browserJson, type Site } from "./web-site.ts";

type Scenario = (name: string, run: (page: Page) => Promise<void>) => Promise<void>;
const base = "/v1/" + deploymentId;
const detail = base + "/posts/" + north + "/" + post;
const row = (page: Page) => page.getByTestId("song").filter({ hasText: title });

// Keep the clock moving monotonically across scenarios. Each starts with a
// fresh watcher sample and discovery grant, independent of prior CI timings.
export async function refreshGrants({ pool }: Site, now: number) {
  await pool.query("UPDATE tip_watcher_state SET last_ok_at=to_timestamp($1)", [now / 1000]);
  await pool.query(`UPDATE community_discovery_state SET last_ok_at=to_timestamp($1),
    issued_at_ms=$2, grant_expires_at_ms=$3`, [now / 1000, now, now + 27000]);
  await pool.query("UPDATE community_authors SET expires_at_ms=$1 WHERE expires_at_ms>$2", [now + 26000, now]);
}

export async function checkRenewals(site: Site, clock: () => number, scenario: Scenario,
  play: (page: Page) => Promise<void>) {
  const { api, pool, web } = site;
  await scenario("opening the playing song retries a detail older than the player check", async page => {
    await refreshGrants(site, clock());
    await page.goto(web);
    await row(page).waitFor();
    const { read, release, count } = await gateReads(page);
    const url = api + detail;
    async function check(index: number, minEvaluatedAtMs?: number) {
      const response = await read(index, url);
      return parsePost(await browserJson(page, response), {
        deploymentId, communityId: north, postId: post, minEvaluatedAtMs,
        nowMs: Number(response.headers()["x-pirate-evaluated-at"]),
      });
    }

    // Play queues the first check. Dispatch the route first, then evaluate
    // the player against the same grants on a later service clock tick.
    await play(page);
    assert.equal(await count(), 1);
    const audio = await page.evaluateHandle(() => window.playedMedia!);
    try {
      const link = page.getByTestId("player").getByRole("link").filter({ hasText: title });
      const path = await link.getAttribute("href");
      assert.ok(path?.includes("/r/"));
      await link.click();
      const route = await check(1);
      if (clock() <= route.snapshot.evaluatedAtMs) await new Promise(resolve => setTimeout(resolve, 1));
      const player = await check(0);
      const floor = player.snapshot.evaluatedAtMs;
      assert.ok(floor > route.snapshot.evaluatedAtMs);
      assert.ok(player.item.kind === "song" && player.item.mediaUrl && player.item.lyrics === sourceText);
      assert.ok(player.item.deadlineMs > floor + 15000);
      assert.deepEqual(player.item, route.item);
      assert.deepEqual(player.communities, route.communities);
      assert.deepEqual(player.authors, route.authors);
      assert.equal(player.snapshot.deadlineMs, route.snapshot.deadlineMs);
      await release(0);
      assert.equal(await count(), 2);
      await release(1);

      // Only an automatic third read can resolve the route. Hold its body
      // until the response has been validated against the player's floor.
      const fresh = await check(2, floor);
      assert.deepEqual(fresh.item, player.item);
      assert.ok(await audio.evaluate(a => a === window.playedMedia && !a.paused));
      const main = page.getByRole("main");
      assert.equal(await main.getByTestId("lyrics").count(), 0);
      await release(2);
      await main.getByTestId("open-song").waitFor();
      assert.equal(await main.getByTestId("lyrics").textContent(), sourceText);
      assert.equal(await main.getByTestId("retry").count(), 0);
      assert.equal(new URL(page.url()).hash, path);
      const position = await audio.evaluate(a => a.currentTime);
      await page.waitForFunction(at => window.playedMedia!.currentTime > at, position);
      assert.ok(await audio.evaluate(a => a === window.playedMedia && !a.paused && !a.ended));
    } finally {
      await audio.dispose();
    }
  });

  await scenario("playback renews after a page extends its grant and the listener leaves", async page => {
    await refreshGrants(site, clock());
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

  await scenario("a later list arriving first cannot consume the player's renewal", async page => {
    await refreshGrants(site, clock());
    const initial = clock() + 7000;
    const set = (expiry: number | null, label: string) => pool.query(`UPDATE community_post_overlays
      SET item_expires_at_ms=$1, title_override=$2 WHERE community_id=$3 AND post_id=$4`, [expiry, label, north, post]);
    const checkedTitle = "Light Through Water · Live take";
    const url = api + detail;
    const list = api + base + "/songs?limit=30";
    try {
      await set(initial, title);
      const [response] = await Promise.all([page.waitForResponse(list), page.goto(web)]);
      const first = parseSongs(await browserJson(page, response), {
        deploymentId, nowMs: Number(response.headers()["x-pirate-evaluated-at"]),
      });
      assert.equal(first.items[0].deadlineMs, initial);
      const next = list + "&cursor=" + first.pageCursor;
      await Promise.all([page.waitForResponse(url), play(page)]);
      const audio = await page.evaluateHandle(() => window.playedMedia!);
      // Complete the player's HTTP read before sending the list, then hold
      // that response until the list's newer evaluation has been rendered.
      const gate = await page.evaluateHandle(({ url, next }) => {
        const send = window.fetch.bind(window);
        const held = Promise.withResolvers<void>();
        const deliver = Promise.withResolvers<void>();
        let first = true;
        window.observedJson.delete(url);
        window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
          const path = input instanceof Request ? input.url : String(input);
          if (path === next) await held.promise;
          if (path !== url || !first) return send(input, init);
          first = false;
          const response = await send(input, init);
          await response.clone().arrayBuffer();
          held.resolve();
          await deliver.promise;
          return response;
        };
        return deliver;
      }, { url, next });
      const both = Promise.all([page.waitForResponse(url), page.waitForResponse(next)]);
      await set(null, checkedTitle);
      const [playerRead, listRead] = await both;
      const at = Number(playerRead.headers()["x-pirate-evaluated-at"]);
      assert.ok(Number(listRead.headers()["x-pirate-evaluated-at"]) > at);
      const grant = parsePost(await browserJson(page, playerRead), {
        deploymentId, communityId: north, postId: post, nowMs: at,
      });
      assert.ok(grant.item.deadlineMs > initial);
      await page.getByTestId("song").getByText(checkedTitle, { exact: true }).waitFor();
      const [retry] = await Promise.all([page.waitForResponse(url), gate.evaluate(g => g.resolve())]);
      assert.equal(retry.status(), 200);
      assert.ok(Number(retry.headers()["x-pirate-evaluated-at"]) > at);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, initial - clock() + 350)));
      assert.ok(await audio.evaluate(a => a === window.playedMedia && !a.paused && a.currentTime > 4));
      await audio.dispose();
    } finally {
      await set(null, title);
    }
  });
}
