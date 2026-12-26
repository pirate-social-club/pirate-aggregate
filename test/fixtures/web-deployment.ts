import assert from "node:assert/strict";
import type { Page } from "playwright";
import { deploymentId, parsePost, parseSongs } from "../../packages/public-api/contract.ts";
import { north, post, south, start } from "./public-projection.ts";
import { sourceText, title } from "./web-catalog.ts";
import { browserJson, type Site } from "./web-site.ts";

type Scenario = (name: string, run: (page: Page) => Promise<void>) => Promise<void>;
type View = "list" | "detail" | "pending";
type Read = "player" | "detail";
const context = { deploymentId, nowMs: start };
const playing = "Static in Bloom";
const row = (page: Page, name: string) => page.getByTestId("song").filter({ hasText: name });

// The player starts first, but the other community's detail must reach the
// service before the watcher changes. Allow no further responses.
async function checks(page: Page, base: string) {
  const urls = { player: base + "/posts/" + south + "/" + post, detail: base + "/posts/" + north + "/" + post };
  const gates = await page.evaluateHandle(urls => {
    const send = window.fetch.bind(window);
    const slot = () => ({
      called: false, retry: false, dispatch: Promise.withResolvers<void>(), deliver: Promise.withResolvers<void>(),
    });
    const player = slot(), detail = slot();
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === urls.player && player.called) player.retry = true;
      const read = url === urls.player && !player.called ? player :
        url === urls.detail && !detail.called ? detail : slot();
      read.called = true;
      const signal = init?.signal;
      signal?.throwIfAborted();
      signal?.addEventListener("abort", () => {
        read.dispatch.reject(signal.reason);
        read.deliver.resolve();
      }, { once: true });
      await read.dispatch.promise;
      window.observedJson.delete(url);
      const response = await send(input, init);
      await window.observedJson.get(url);
      await read.deliver.promise;
      return response;
    };
    return { player, detail };
  }, urls);

  async function read(key: Read) {
    await page.waitForFunction(({ gates, key }) => gates[key].called, { gates, key } as const);
    const [result] = await Promise.all([
      page.waitForResponse(urls[key]), gates.evaluate((g, k) => g[k].dispatch.resolve(), key),
    ]);
    const value = parsePost(await browserJson(page, result), {
      ...context, communityId: key === "player" ? south : north, postId: post,
    });
    assert.ok(value.item.kind === "song" && value.item.mediaUrl);
    assert.equal(value.snapshot.evaluatedAtMs, start);
    return { snapshot: value.snapshot, item: value.item };
  }

  async function release(key: Read) {
    await gates.evaluate(async (g, k) => {
      g[k].deliver.resolve();
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }, key);
  }

  await row(page, playing).getByTestId("play").click();
  await page.waitForFunction(g => g.player.called && window.playedMedia &&
    !window.playedMedia.paused && window.playedMedia.currentTime > 0, gates);
  const audio = await page.evaluateHandle(() => window.playedMedia!);
  return { read, release, audio, gates };
}

async function expiry(page: Page, { web, api, pool }: Site, view: View) {
  const base = api + "/v1/" + deploymentId;
  const [response] = await Promise.all([page.waitForResponse(base + "/songs?limit=30"), page.goto(web + "/#/songs")]);
  const list = parseSongs(await browserJson(page, response), context);
  const song = list.items.find(s => s.communityId === south && s.postId === post);
  assert.ok(song?.mediaUrl && song.deadlineMs > start + 20000);
  await row(page, title).getByTestId("play").waitFor();
  const { read, release, audio, gates } = await checks(page, base);
  const main = page.getByRole("main");
  const player = page.getByTestId("player");
  await player.getByText(playing, { exact: true }).waitFor();

  if (view !== "list") {
    await row(page, title).getByTestId("song-detail").click();
    const older = await read("detail");
    assert.ok(older.snapshot.deadlineMs > start + 20000 && older.item.deadlineMs > start + 20000);
    assert.equal(older.item.lyrics, sourceText);
    if (view === "detail") {
      await release("detail");
      await main.getByTestId("open-song").waitFor();
      assert.equal(await main.getByTestId("lyrics").textContent(), sourceText);
      assert.ok(await main.locator("img").count() > 0);
    }
  }

  // The fixed service evaluation is older than the browser's running clock.
  // Include all elapsed time since navigation, plus two seconds for delivery.
  const seconds = await page.evaluate(() => Math.ceil(performance.now() / 1000) + 2);
  const deadline = start + seconds * 1000;
  assert.ok(deadline < start + 20000 && deadline < list.snapshot.deadlineMs);
  try {
    await pool.query(`UPDATE tip_watcher_state t SET last_ok_at=to_timestamp($1-d.max_watcher_stale_seconds)
      FROM deployments d WHERE d.deployment_id=t.deployment_id AND t.deployment_id=$2`,
      [deadline / 1000, deploymentId]);
    const short = await read("player");
    assert.equal(short.snapshot.deadlineMs, deadline);
    assert.equal(short.item.deadlineMs, deadline);
    assert.equal(short.item.mediaUrl, song.mediaUrl);
  } finally {
    await pool.query("UPDATE tip_watcher_state SET last_ok_at=to_timestamp($1) WHERE deployment_id=$2",
      [start / 1000, deploymentId]);
  }

  assert.ok(await page.evaluate(end => performance.now() < end, deadline - start));
  await release("player");
  if (view === "pending") await release("detail");
  // A valid grant schedules an early player check while the audio still plays.
  // A response rejected for expiry in transit would already have stopped it.
  await page.waitForFunction(g => g.player.retry || window.playedMedia!.paused, gates);
  assert.ok(await gates.evaluate(g => g.player.retry));
  assert.ok(await audio.evaluate(a => a === window.playedMedia && !a.paused));
  if (view === "list") {
    for (const name of [playing, title]) assert.ok(await row(page, name).getByTestId("play").isVisible());
  } else if (view === "detail") {
    assert.ok(await main.getByTestId("open-song").isVisible());
  }

  // No later read can repair the display. A stopped player can retain an
  // expiry message, but must lose the recording, artwork and controls.
  await page.waitForFunction(a => a.paused, audio);
  assert.ok(await audio.evaluate(a => !a.ended && !a.hasAttribute("src")));
  assert.equal(await main.locator("a[href], img, article").count(), 0);
  for (const id of ["song", "play", "lyrics", "open-song", "karaoke", "lottery"]) {
    assert.equal(await main.getByTestId(id).count(), 0);
  }
  assert.equal(await player.locator("a[href], img, audio").count(), 0);
  for (const id of ["toggle", "seek"]) assert.ok(!await player.getByTestId(id).isVisible());
  const body = await page.locator("body").textContent();
  for (const text of [playing, title, sourceText]) assert.ok(!body?.includes(text));
}

export async function checkDeployment(site: Site, scenario: Scenario) {
  await scenario("a shorter player deployment deadline expires every community in Songs",
    page => expiry(page, site, "list"));
  await scenario("a shorter player deployment deadline expires another community's detail",
    page => expiry(page, site, "detail"));
  await scenario("an overlapping initial detail cannot extend the player deployment deadline",
    page => expiry(page, site, "pending"));
}
