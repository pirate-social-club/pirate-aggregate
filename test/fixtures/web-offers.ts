import assert from "node:assert/strict";
import type { Page } from "playwright";
import { deploymentId, parsePost } from "../../packages/public-api/contract.ts";
import { north, post, second, start } from "./public-projection.ts";
import { sourceText, title } from "./web-catalog.ts";
import { browserJson, type Site } from "./web-site.ts";

type Scenario = (name: string, run: (page: Page) => Promise<void>) => Promise<void>;
const context = { deploymentId, nowMs: start, communityId: north };
const row = (page: Page, name: string) => page.getByTestId("song").filter({ hasText: name });

function cutoff(site: Site, id: string, at: number) {
  return site.pool.query(`UPDATE community_open_draws SET cutoff_at_ms=$1
    WHERE community_id=$2 AND post_id=$3`, [at, north, id]);
}

// Gate each browser read separately, including repeated reads of the same
// detail. A retry cannot update the page until the test admits it.
async function checks(page: Page, { web, api }: Site) {
  const base = api + "/v1/" + deploymentId + "/posts/" + north + "/";
  await page.goto(web);
  await row(page, title).waitFor();
  const calls = await page.evaluateHandle(() => {
    const send = window.fetch.bind(window);
    const reads: {
      url: string; dispatch: () => void; deliver: () => void; response?: Response;
    }[] = [];
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const dispatch = Promise.withResolvers<void>();
      const deliver = Promise.withResolvers<void>();
      const index = reads.push({ url, dispatch: () => dispatch.resolve(), deliver: () => deliver.resolve() }) - 1;
      const signal = init?.signal;
      signal?.throwIfAborted();
      signal?.addEventListener("abort", () => {
        dispatch.reject(signal.reason);
        deliver.resolve();
      }, { once: true });
      await dispatch.promise;
      window.observedJson.delete(url);
      const response = await send(input, init);
      await response.clone().arrayBuffer();
      reads[index].response = response;
      await deliver.promise;
      return response;
    };
    return reads;
  });

  async function read(index: number, id: string) {
    const url = base + id;
    await page.waitForFunction(({ calls, index }) => calls.length > index, { calls, index });
    assert.equal(await calls.evaluate((r, i) => r[i].url, index), url);
    const [response] = await Promise.all([
      page.waitForResponse(url), calls.evaluate((r, i) => r[i].dispatch(), index),
    ]);
    await page.waitForFunction(({ calls, index }) => !!calls[index].response, { calls, index });
    return response;
  }

  async function song(index: number, postId = post) {
    const response = await read(index, postId);
    const detail = parsePost(await browserJson(page, response), { ...context, postId });
    assert.ok(detail.item.kind === "song" && detail.item.mediaUrl);
    return { item: detail.item, community: detail.communities[0] };
  }

  async function release(index: number) {
    await calls.evaluate((r, i) => r[i].deliver(), index);
    // The client reads the original successful body and releases its lock.
    // Merely receiving headers or finishing the observer clone is too early.
    await page.waitForFunction(({ calls, index }) => {
      const response = calls[index].response!;
      return !response.ok || (response.bodyUsed && !response.body?.locked);
    }, { calls, index });
  }

  async function play() {
    await row(page, "Night Ferry").getByTestId("play").click();
    await page.waitForFunction(() => window.playedMedia && !window.playedMedia.paused &&
      window.playedMedia.currentTime > 0);
  }

  async function enter(index: number) {
    await row(page, title).getByTestId("song-detail").click();
    const detail = await song(index);
    await release(index);
    await page.getByTestId("open-song").waitFor();
    assert.equal(await page.getByTestId("lyrics").textContent(), sourceText);
    return detail;
  }

  const count = () => calls.evaluate(r => r.length);
  return { play, enter, read, song, release, count };
}

async function withdrawnDuringWait(page: Page, site: Site) {
  const withdraw = (value: boolean) => site.pool.query(`UPDATE community_post_overlays SET withdrawn=$1
    WHERE community_id=$2 AND post_id=$3`, [value, north, post]);
  try {
    // Keep the shared count unchanged when the target disappears.
    await cutoff(site, post, start);
    const { play, enter, song, release, read, count } = await checks(page, site);
    await play();
    const player = await song(0, second);
    assert.equal(player.community.openDrawCount, 0);
    const before = await enter(1);
    const location = page.url();
    let navigations = 0;
    page.on("request", request => {
      if (request.isNavigationRequest()) navigations++;
    });
    const main = page.getByRole("main");
    const open = main.getByTestId("open-song");
    await open.click();
    const click = await song(2);
    assert.equal(click.item.songUrl, before.item.songUrl);
    assert.equal(click.item.displayedRevision, before.item.displayedRevision);
    assert.equal(click.item.manifestSha256, before.item.manifestSha256);
    assert.deepEqual(click.community, player.community);
    await release(2);
    assert.ok(await open.isDisabled());
    await withdraw(true);
    assert.equal(await count(), 3, "The second target check must wait for the player");
    await release(0);
    const fresh = await read(3, post);
    assert.equal(fresh.status(), 404);
    await release(3);
    await main.getByText(/no longer available/i).waitFor();
    await main.getByTestId("retry").waitFor();
    assert.equal(navigations, 0);
    assert.equal(page.url(), location);
    assert.equal(await main.locator("article, img, a[href]").count(), 0);
    for (const id of ["open-song", "play", "lyrics", "karaoke", "lottery"]) {
      assert.equal(await main.getByTestId(id).count(), 0);
    }
    const text = await main.textContent();
    assert.ok(!text?.includes(title) && !text?.includes(sourceText));
  } finally {
    await Promise.all([withdraw(false), cutoff(site, post, start + 24000)]);
  }
}

async function independentOffer(page: Page, site: Site, player: boolean) {
  const earlier = start + (player ? 15000 : 5000);
  try {
    await cutoff(site, second, earlier);
    const { play, enter, song, release, count } = await checks(page, site);
    if (player) await play();
    const original = await enter(player ? 1 : 0);
    const draw = original.item.openDraw;
    assert.ok(draw && draw.deadlineMs > earlier);
    assert.equal(original.community.openDrawCount, 2);
    assert.equal(original.community.countDeadlineMs, earlier);
    const lottery = page.getByTestId("lottery");
    await lottery.waitFor();
    if (player) {
      // The sibling has closed. Its delayed player check still sees one draw.
      await cutoff(site, second, start);
      const sibling = await song(0, second);
      assert.equal(sibling.item.openDraw, null);
      assert.equal(sibling.community.openDrawCount, 1);
      assert.equal(sibling.community.countDeadlineMs, draw.deadlineMs);
      await release(0);
      assert.ok(await page.evaluate(() => !window.playedMedia!.paused));
    } else {
      // Allow the normal early renewal to confirm both offers. Freeze later
      // reads while the browser crosses the count deadline on its own.
      const boundary = await page.evaluate(ms => performance.now() + ms, earlier - start);
      const renewed = await song(1);
      assert.equal(renewed.community.openDrawCount, 2);
      assert.equal(renewed.community.countDeadlineMs, earlier);
      assert.deepEqual(renewed.item.openDraw, draw);
      await release(1);
      assert.ok(await page.evaluate(end => performance.now() < end, earlier - start));
      await cutoff(site, second, start);
      await page.waitForFunction(end => performance.now() >= end, boundary);
    }

    assert.ok(await lottery.isVisible() && await lottery.isEnabled());
    const prior = await count();
    await lottery.click();
    assert.ok(await page.getByTestId("open-song").isDisabled());
    const after = await count();
    assert.ok(after > prior);
    // Verify a real check for this offer, but hold delivery before handoff.
    const action = await song(after - 1);
    assert.equal(action.community.openDrawCount, 1);
    assert.deepEqual(action.item.openDraw, draw);
  } finally {
    await cutoff(site, second, start);
  }
}

export async function checkOffers(site: Site, scenario: Scenario) {
  for (const initial of [1, 2]) {
    const name = initial === 1 ? "the sole draw moves to another song with the same count and deadline" :
      "only the other song remains eligible after one of two draws closes";
    await scenario(name, async page => {
      const end = start + 15000;
      try {
        await cutoff(site, post, end);
        if (initial === 2) await cutoff(site, second, end);
        const { play, enter, song, release } = await checks(page, site);
        await play();
        const original = await enter(1);
        assert.equal(original.community.openDrawCount, initial);
        const location = page.url();
        const lottery = page.getByTestId("lottery");
        await lottery.click();
        const click = await song(2);
        assert.equal(click.item.openDraw?.deadlineMs, end);
        await Promise.all([cutoff(site, post, start), cutoff(site, second, end)]);
        const sibling = await song(0, second);
        assert.equal(sibling.item.openDraw?.deadlineMs, end);
        assert.deepEqual(sibling.community, { ...click.community, openDrawCount: 1 });
        await release(0);
        await release(2);
        // No retry can repair the old click. The post remains available but
        // the only draw in this community now belongs to its sibling.
        await page.locator('[data-testid="open-song"]:enabled').waitFor();
        await page.getByText(/destination or availability changed/i).waitFor();
        assert.equal(await lottery.count(), 0);
        assert.equal(page.url(), location);
        assert.equal(await page.getByTestId("lyrics").textContent(), sourceText);
      } finally {
        await Promise.all([cutoff(site, post, start + 24000), cutoff(site, second, start)]);
      }
    });
  }

  await scenario("a lower count during a lottery click requires another target check", async page => {
    try {
      await cutoff(site, second, start + 15000);
      const { play, enter, song, release } = await checks(page, site);
      await play();
      const original = await enter(1);
      assert.equal(original.community.openDrawCount, 2);
      const location = page.url();
      const lottery = page.getByTestId("lottery");
      await lottery.click();
      const click = await song(2);
      assert.ok(click.item.openDraw);
      await cutoff(site, second, start);
      const sibling = await song(0, second);
      assert.equal(sibling.community.openDrawCount, 1);
      assert.equal(sibling.item.openDraw, null);
      // The sibling finishes before the older click response arrives.
      // It cannot identify the remaining offer. Close that offer as well
      // before releasing the click, which must now recheck its own target.
      await release(0);
      await cutoff(site, post, start);
      await release(2);
      const fresh = await song(3);
      assert.equal(fresh.item.openDraw, null);
      await release(3);
      await page.getByText(/destination or availability changed/i).waitFor();
      assert.equal(await lottery.count(), 0);
      assert.equal(page.url(), location);
    } finally {
      await Promise.all([cutoff(site, post, start + 24000), cutoff(site, second, start)]);
    }
  });
  await scenario("Open song rechecks a withdrawal after waiting on another song",
    page => withdrawnDuringWait(page, site));
  await scenario("a sibling cutoff expires the count without closing this lottery",
    page => independentOffer(page, site, false));
  await scenario("a player count change from two to one preserves the other lottery",
    page => independentOffer(page, site, true));
}
