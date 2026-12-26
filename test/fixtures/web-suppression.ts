import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { deploymentId, parsePost } from "../../packages/public-api/contract.ts";
import { author, north, post, start } from "./public-projection.ts";
import { sourceText, title } from "./web-catalog.ts";
import { browserJson, type Site } from "./web-site.ts";

type Scenario = (name: string, run: (page: Page) => Promise<void>) => Promise<void>;
type Reader = "player" | "route";
const context = { deploymentId, communityId: north, postId: post, nowMs: start };

// Both checks use the same URL. Play starts the first, then an action or
// renewal starts the second. Keep any later retry from supplying the 404.
async function checks(page: Page, url: string) {
  const gates = await page.evaluateHandle(url => {
    const send = window.fetch.bind(window);
    const slot = () => ({
      called: false, ready: false, signal: null as AbortSignal | null,
      dispatch: Promise.withResolvers<void>(), deliver: Promise.withResolvers<void>(),
    });
    const player = slot(), route = slot();
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = input instanceof Request ? input.url : String(input);
      if (target !== url) return send(input, init);
      const read = !player.called ? player : !route.called ? route : slot();
      read.called = true;
      read.signal = init?.signal ?? null;
      read.signal?.throwIfAborted();
      read.signal?.addEventListener("abort", () => {
        read.dispatch.reject(read.signal?.reason);
        read.deliver.resolve();
      }, { once: true });
      await read.dispatch.promise;
      window.observedJson.delete(url);
      const response = await send(input, init);
      await response.clone().arrayBuffer();
      read.ready = true;
      await read.deliver.promise;
      return response;
    };
    return { player, route };
  }, url);

  async function read(key: Reader, status: number) {
    await page.waitForFunction(({ gates, key }) => gates[key].called, { gates, key } as const);
    const [response] = await Promise.all([
      page.waitForResponse(url), gates.evaluate((g, k) => g[k].dispatch.resolve(), key),
    ]);
    assert.equal(response.status(), status);
    await page.waitForFunction(({ gates, key }) => gates[key].ready, { gates, key } as const);
    return response;
  }

  async function deliver(key: Reader) {
    assert.equal(await gates.evaluate((g, k) => g[k].signal?.aborted, key), false,
      "The pending " + key + " check was cancelled");
    await gates.evaluate(async (g, k) => {
      g[k].deliver.resolve();
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }, key);
  }

  await page.getByRole("main").getByTestId("play").click();
  await page.waitForFunction(g => g.player.called && window.playedMedia &&
    !window.playedMedia.paused && window.playedMedia.currentTime > 0, gates);
  const audio = await page.evaluateHandle(() => window.playedMedia!);
  return { audio, read, deliver };
}

async function overlap(page: Page, { web, api, pool }: Site, suppressed: Reader, renewal = false) {
  const url = api + "/v1/" + deploymentId + "/posts/" + north + "/" + post;
  const missing = suppressed === "player" ? "route" : "player";
  const override = randomUUID();
  const credit = (at: number) => pool.query(`UPDATE community_authors SET expires_at_ms=$1
    WHERE community_id=$2 AND author_id=$3`, [at, north, author]);
  const withdraw = (value: boolean) => pool.query(`UPDATE community_post_overlays SET withdrawn=$1
    WHERE community_id=$2 AND post_id=$3`, [value, north, post]);

  await page.goto(web + "/#/songs");
  const link = page.getByTestId("song").filter({ hasText: title }).getByTestId("song-detail");
  await link.waitFor();
  try {
    // Only the installed detail needs a short credit to trigger a page check.
    if (renewal) await credit(start + 5000);
    const [response] = await Promise.all([page.waitForResponse(url), link.click()]);
    const before = parsePost(await browserJson(page, response), context);
    assert.ok(before.item.kind === "song" && before.item.mediaUrl && before.item.lyrics === sourceText);
    if (renewal) {
      assert.equal(before.authors[0].deadlineMs, start + 5000);
      await credit(start + 26000);
    }
    const main = page.getByRole("main");
    const open = main.getByTestId("open-song");
    await open.waitFor();
    await main.getByText(title, { exact: true }).waitFor();
    assert.equal(await main.getByTestId("lyrics").textContent(), sourceText);
    const location = page.url();
    let navigations = 0;
    page.on("request", request => {
      if (request.isNavigationRequest()) navigations++;
    });

    const { audio, read, deliver } = await checks(page, url);
    await pool.query(`INSERT INTO moderation_overrides
      (override_id,deployment_id,scope_kind,community_id,target_id,action,reason_code)
      VALUES($1,$2,'post',$3,$4,'suppress_media','fixture')`, [override, deploymentId, north, post]);
    if (!renewal) await open.click();
    const earlier = parsePost(await browserJson(page, await read(suppressed, 200)), context);
    assert.ok(earlier.item.kind === "song" && earlier.item.mediaUrl === null);
    assert.equal(earlier.item.titleOverride, title);
    assert.equal(earlier.item.songUrl, before.item.songUrl);
    assert.equal(earlier.item.displayedRevision, before.item.displayedRevision);
    assert.equal(earlier.item.manifestSha256, before.item.manifestSha256);
    assert.equal(earlier.communities[0].deadlineMs, before.communities[0].deadlineMs);
    await withdraw(true);
    await read(missing, 404);
    assert.ok(await audio.evaluate(a => a === window.playedMedia && !a.paused));

    // The 404 is still held. Suppression alone must stop the original element.
    await deliver(suppressed);
    assert.ok(await audio.evaluate(a => a.paused && !a.ended && !a.hasAttribute("src")));
    assert.equal(navigations, 0);
    assert.equal(page.url(), location);
    await deliver(missing);

    // A temporary blank page or a generic refresh failure cannot satisfy this.
    await main.getByText(/no longer available/i).waitFor();
    await main.getByTestId("retry").waitFor();
    assert.ok(!(await page.locator("body").textContent())?.includes(title));
    assert.ok(!(await main.textContent())?.includes(sourceText));
    for (const id of ["lyrics", "play", "open-song"]) assert.equal(await main.getByTestId(id).count(), 0);
    assert.ok(await audio.evaluate(a => a.paused && !a.hasAttribute("src")));
    assert.equal(navigations, 0);
    assert.equal(page.url(), location);
  } finally {
    await Promise.all([
      pool.query("DELETE FROM moderation_overrides WHERE override_id=$1", [override]),
      withdraw(false),
      renewal && credit(start + 26000),
    ]);
  }
}

export async function checkSuppression(site: Site, scenario: Scenario) {
  await scenario("Open song loses media while the player holds a withdrawal",
    page => overlap(page, site, "route"));
  await scenario("player suppression preserves the Open song withdrawal",
    page => overlap(page, site, "player"));
  await scenario("player suppression preserves the automatic detail renewal withdrawal",
    page => overlap(page, site, "player", true));
}
