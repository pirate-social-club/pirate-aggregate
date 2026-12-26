import assert from "node:assert/strict";
import type { Page } from "playwright";
import { deploymentId, parsePost, parseSongs } from "../../packages/public-api/contract.ts";
import { north, post, south, start } from "./public-projection.ts";
import { community, title } from "./web-catalog.ts";
import { browserJson, type Site } from "./web-site.ts";

type Read = "player" | "route";
type Order = "player first" | "route first" | "old player";
type Scenario = (name: string, run: (page: Page) => Promise<void>) => Promise<void>;
const base = "/v1/" + deploymentId;
const detail = base + "/posts/" + north + "/" + post;
const row = (page: Page) => page.getByTestId("song").filter({ hasText: title });

// The first post check belongs to play(). The route may then request the
// identical URL. Gate each call once, leaving subsequent revalidation alone.
async function begin(page: Page, { web, api }: Site, list = false) {
  const songs = api + base + "/songs?limit=30";
  const [response] = await Promise.all([page.waitForResponse(songs), page.goto(web + "/#/songs")]);
  const first = parseSongs(await browserJson(page, response), { deploymentId, nowMs: start });
  await row(page).waitFor();
  const urls = {
    player: api + detail,
    route: list ? songs + "&cursor=" + first.pageCursor : api + detail,
  };
  const gates = await page.evaluateHandle(urls => {
    const gate = () => ({
      called: false, ready: false,
      dispatch: Promise.withResolvers<void>(), deliver: Promise.withResolvers<void>(),
    });
    const player = gate(), route = gate();
    const send = window.fetch.bind(window);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const next = url === urls.player && !player.called ? player :
        url === urls.route && !route.called ? route : undefined;
      if (!next) return send(input, init);
      next.called = true;
      await next.dispatch.promise;
      const response = await send(input, init);
      // Finish the real HTTP read before changing the projection. Preserve
      // the original Response and AbortSignal for the production reader.
      await response.clone().arrayBuffer();
      next.ready = true;
      await next.deliver.promise;
      return response;
    };
    return { player, route };
  }, urls);

  await row(page).getByTestId("play").click();
  await page.waitForFunction(g => g.player.called && window.playedMedia &&
    !window.playedMedia.paused && window.playedMedia.currentTime > 0, gates);
  const audio = await page.evaluateHandle(() => window.playedMedia!);
  await page.getByTestId("player").getByText(title, { exact: true }).waitFor();

  async function read(which: Read, status: number, present = true) {
    const [result] = await Promise.all([
      page.waitForResponse(urls[which]),
      gates.evaluate((g, key) => g[key].dispatch.resolve(), which),
    ]);
    assert.equal(result.status(), status);
    await page.waitForFunction(({ g, key }) => g[key].ready, { g: gates, key: which } as const);
    if (status !== 200) return;
    const ctx = { deploymentId, nowMs: start };
    if (list && which === "route") {
      const renewed = parseSongs(await browserJson(page, result), {
        ...ctx, cursor: first.pageCursor, snapshotExpiresAtMs: first.snapshotExpiresAtMs,
      });
      assert.equal(renewed.items.some(s => s.communityId === north && s.postId === post), present);
    } else {
      const postRead = parsePost(await browserJson(page, result), { ...ctx, communityId: north, postId: post });
      assert.ok(postRead.item.kind === "song" && postRead.item.titleOverride === title);
    }
  }

  async function deliver(which: Read) {
    await gates.evaluate(async (g, key) => {
      g[key].deliver.resolve();
      // The buffered response can now be consumed or rejected as cancelled.
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }, which);
  }

  async function stopped() {
    await page.waitForFunction(old => old.paused && !old.ended, audio);
    assert.ok(await audio.evaluate(old => old.paused && !old.hasAttribute("src")));
    assert.ok(!(await page.getByTestId("player").textContent())?.includes(title));
  }

  return { read, deliver, stopped };
}

async function overlap(page: Page, site: Site, list: boolean, order: Order) {
  const { pool } = site;
  // A different community's short credit schedules a same-cursor list
  // renewal without shortening the playing song's independent grant.
  const credit = (ms: number) => pool.query(
    "UPDATE community_authors SET expires_at_ms=$1 WHERE community_id=$2", [start + ms, south]);
  const withdraw = (value: boolean) => pool.query(
    "UPDATE community_post_overlays SET withdrawn=$1 WHERE community_id=$2 AND post_id=$3",
    [value, north, post]);
  try {
    if (list) await credit(5500);
    const { read, deliver, stopped } = await begin(page, site, list);
    if (list) await credit(26000);
    else await row(page).getByTestId("song-detail").click();

    // In the reverse race a positive player check predates a missing row
    // in the same window or a 404 on the song's own detail route.
    const stale = order === "old player" ? "player" : "route";
    const loss = stale === "route" ? "player" : "route";
    await read(stale, 200);
    await withdraw(true);
    await read(loss, list && loss === "route" ? 200 : 404, false);

    const main = page.getByRole("main");
    if (order === "route first") {
      await deliver("route");
      if (list) await row(page).waitFor();
      else await page.getByTestId("open-song").waitFor();
      await deliver("player");
      await stopped();
    } else {
      await deliver(loss);
      await stopped();
      await main.getByText(title, { exact: true }).waitFor({ state: "hidden" });
      // A later correction must not hide a transient restoration of the row.
      const observed = await page.evaluateHandle(text => {
        let restored = false;
        const observer = new MutationObserver(() => {
          if (document.body.innerText.includes(text)) restored = true;
        });
        observer.observe(document.body, { childList: true, characterData: true, subtree: true });
        return () => {
          observer.disconnect();
          return restored;
        };
      }, title);
      await deliver(stale);
      assert.equal(await observed.evaluate(finish => finish()), false, "Stale title returned");
    }
    // Wait for a settled page so a loading state cannot pass the assertions.
    await main.getByTestId("retry").or(main.getByTestId("song")).first().waitFor();
    assert.equal(await row(page).count(), 0);
    assert.ok(!(await main.innerText()).includes(title));
    assert.equal(await main.getByTestId("open-song").count(), 0);
    assert.equal(await main.getByTestId("lyrics").count(), 0);
    await stopped();
  } finally {
    await withdraw(false);
    if (list) await credit(26000);
  }
}

export async function checkRaces(site: Site, scenario: Scenario) {
  const { pool, api } = site;
  for (const list of [true, false]) {
    const pageKind = list ? "list renewal" : "detail";
    for (const order of ["player first", "route first", "old player"] as const) {
      await scenario(pageKind + " overlaps withdrawal with " + order,
        page => overlap(page, site, list, order));
    }
  }

  await scenario("an old player check preserves a withdrawal on a different edition link", async page => {
    const { read, deliver, stopped } = await begin(page, site);
    const href = await row(page).getByTestId("song-detail").getAttribute("href");
    assert.ok(href?.includes("/r/2/"));
    const pin = href!.replace("/r/2/", "/r/1/");
    const withdraw = (value: boolean) => pool.query(
      "UPDATE community_post_overlays SET withdrawn=$1 WHERE community_id=$2 AND post_id=$3",
      [value, north, post]);
    try {
      await read("player", 200);
      await withdraw(true);
      await page.evaluate(next => { location.hash = next; }, pin);
      await read("route", 404);
      await deliver("player");
      await deliver("route");
      const main = page.getByRole("main");
      await main.getByText(/no longer available/i).waitFor();
      await main.getByTestId("retry").waitFor();
      await stopped();
      assert.equal(new URL(page.url()).hash, pin);
      assert.equal(await main.locator("article, img, a[href]").count(), 0);
      assert.ok(!(await main.innerText()).includes(title));
    } finally {
      await withdraw(false);
    }
  });

  await scenario("community detail 404 stops its buffered song", async page => {
    const { read, deliver, stopped } = await begin(page, site);
    await read("player", 200);
    await deliver("player");
    await page.getByRole("link", { name: "Communities", exact: true }).click();
    const entry = page.getByTestId("community").filter({ hasText: community });
    await entry.waitFor();
    const listed = (value: boolean) => pool.query(
      "UPDATE communities SET listed_at_block=$1 WHERE community_id=$2", [value, north]);
    try {
      await listed(false);
      assert.equal(await page.evaluate(() => window.playedMedia!.paused), false);
      const [result] = await Promise.all([
        page.waitForResponse(api + base + "/communities/" + north),
        entry.getByTestId("community-detail").click(),
      ]);
      assert.equal(result.status(), 404);
      await page.getByTestId("retry").waitFor();
      await stopped();
    } finally {
      await listed(true);
    }
  });

  await scenario("player 503 clears the visible community directory", async page => {
    const { read, deliver, stopped } = await begin(page, site);
    await page.getByRole("link", { name: "Communities", exact: true }).click();
    const entries = page.getByTestId("community");
    await entries.first().waitFor();
    assert.equal(await entries.count(), 3);
    const watcher = (age: number) => pool.query(
      "UPDATE tip_watcher_state SET last_ok_at=to_timestamp($1) WHERE deployment_id=$2",
      [start / 1000 - age, deploymentId]);
    try {
      await watcher(60);
      await read("player", 503);
      assert.equal(await page.evaluate(() => window.playedMedia!.paused), false);
      assert.equal(await entries.count(), 3);
      await deliver("player");
      await stopped();
      await page.getByTestId("retry").waitFor();
      assert.equal(await entries.count(), 0);
      assert.equal(await page.getByTestId("community-detail").count(), 0);
    } finally {
      await watcher(0);
    }
  });
}
