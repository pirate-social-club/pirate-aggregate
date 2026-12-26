import assert from "node:assert/strict";
import type { Page } from "playwright";
import { deploymentId, parseCommunity, parsePost } from "../../packages/public-api/contract.ts";
import { author, north, post, second, start } from "./public-projection.ts";
import { artist, bindHost, community, host, newHost, title } from "./web-catalog.ts";
import { browserJson, type Site } from "./web-site.ts";

type Scenario = (name: string, run: (page: Page) => Promise<void>) => Promise<void>;
const base = "/v1/" + deploymentId;
const group = base + "/communities/" + north;
const song = (id: string) => base + "/posts/" + north + "/" + id;
const context = { deploymentId, communityId: north, nowMs: start };
const row = (page: Page, text: string) => page.getByTestId("song").filter({ hasText: text });
const groupLink = (page: Page) => row(page, title).getByRole("link", { name: community, exact: true });

async function play(page: Page, site: Site, id: string) {
  const [response] = await Promise.all([
    page.waitForResponse(site.api + song(id)),
    row(page, id === post ? title : "Night Ferry").getByTestId("play").click(),
  ]);
  const result = parsePost(await browserJson(page, response), { ...context, postId: id });
  await page.waitForFunction(() => window.playedMedia && !window.playedMedia.paused &&
    window.playedMedia.currentTime > 0);
  return result;
}

// Hold completed reads in the browser. Optionally gate dispatch of a separate
// player renewal until the new origin is committed. Never replace a response.
async function hold(page: Page, target: string, delayDispatch = false) {
  const state = await page.evaluateHandle(({ target, delayDispatch }) => {
    const send = window.fetch.bind(window);
    const dispatch = Promise.withResolvers<void>();
    const deliver = Promise.withResolvers<void>();
    const gate = { ready: false, dispatch, deliver };
    window.observedJson.delete(target);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== target) return send(input, init);
      if (delayDispatch) await dispatch.promise;
      const response = await send(input, init);
      if (response.ok) {
        // observeJson has already cloned this response for browserJson.
        await window.observedJson.get(url);
        gate.ready = true;
        await deliver.promise;
      }
      return response;
    };
    return gate;
  }, { target, delayDispatch });
  return {
    wait: () => page.waitForFunction(g => g.ready, state),
    dispatch: () => state.evaluate(g => g.dispatch.resolve()),
    release: () => state.evaluate(async g => {
      g.deliver.resolve();
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }),
  };
}

async function hostChange(page: Page, site: Site, practice: boolean) {
  const { web, api, pool } = site;
  const check = api + (practice ? song(post) : group);
  const renewal = api + song(second);
  const action = page.getByTestId(practice ? "lottery" : "open-community");
  // A short item grant schedules a real player renewal on the other song.
  const expires = (at: number | null) => pool.query(
    "UPDATE community_post_overlays SET item_expires_at_ms=$1 WHERE community_id=$2 AND post_id=$3",
    [at, north, second]);
  const { rows: [original] } = await pool.query(`SELECT picture_binding, avatar_binding, cover_binding,
    avatar_poll, cover_poll FROM community_discovery_state WHERE community_id=$1`, [north]);
  try {
    await expires(start + 8000);
    await page.goto(web);
    const playing = await play(page, site, second);
    assert.equal(playing.item.deadlineMs, start + 8000);
    await expires(null);
    const heldRenewal = await hold(page, renewal, true);
    await (practice ? row(page, title).getByTestId("song-detail") : groupLink(page)).click();
    const main = page.getByRole("main");
    await main.getByText(host, { exact: true }).waitFor();
    const click = await hold(page, check);
    const [old] = await Promise.all([page.waitForResponse(check), action.click()]);
    await click.wait();
    const body = await browserJson(page, old);
    const origin = practice ? parsePost(body, { ...context, postId: post }).communities[0].canonicalOrigin
      : parseCommunity(body, context).item.canonicalOrigin;
    assert.equal(origin, "https://" + host);

    await bindHost(pool, north, newHost);
    const [later] = await Promise.all([page.waitForResponse(renewal), heldRenewal.dispatch()]);
    await heldRenewal.wait();
    const fresh = parsePost(await browserJson(page, later), { ...context, postId: second });
    assert.equal(fresh.communities[0].canonicalOrigin, "https://" + newHost);
    // Let the player consume its response before returning the older click.
    await heldRenewal.release();
    await click.release();
    const updated = main.getByText(newHost, { exact: true });
    const retry = main.getByTestId("retry");
    await updated.or(retry).first().waitFor();
    if (await retry.isVisible()) await retry.click();
    await updated.waitFor();
    assert.equal(await main.getByText(host, { exact: true }).count(), 0);
    assert.equal(new URL(page.url()).origin, web);
  } finally {
    await expires(null);
    await bindHost(pool, north, host);
    // Migration 0004 rotates all three picture bindings on each host change.
    await pool.query(`UPDATE community_discovery_state SET picture_binding=$1,avatar_binding=$2,
      cover_binding=$3,avatar_poll=$4,cover_poll=$5 WHERE community_id=$6`,
      [original.picture_binding, original.avatar_binding, original.cover_binding,
        original.avatar_poll, original.cover_poll, north]);
  }
}

async function shortGrant(page: Page, site: Site) {
  const { web, api, pool } = site;
  const deadline = start + 5000;
  const grant = (value: number) => pool.query(
    "UPDATE community_discovery_state SET grant_expires_at_ms=$1 WHERE community_id=$2", [value, north]);
  await page.goto(web);
  const initial = await play(page, site, post);
  assert.ok(initial.item.deadlineMs > deadline);
  const audio = await page.evaluateHandle(() => window.playedMedia!);
  try {
    await grant(deadline);
    const player = await hold(page, api + song(post));
    const [response] = await Promise.all([page.waitForResponse(api + group), groupLink(page).click()]);
    const detail = parseCommunity(await browserJson(page, response), context);
    assert.ok(detail.item.discoveryFresh && detail.item.deadlineMs === deadline);
    const open = page.getByTestId("open-community");
    await open.waitFor();
    assert.equal(await audio.evaluate(a => a.paused), false);
    const route = await hold(page, api + group);
    await route.wait();
    // The community must expire even while its renewal is outstanding.
    // Its own expiry provides a visible boundary for the independent audio.
    await open.waitFor({ state: "hidden" });
    assert.ok(await audio.evaluate(a => a.paused && !a.ended && !a.hasAttribute("src")));
    assert.equal(await page.getByTestId("player").getByText(title, { exact: true }).count(), 0);
    await route.release();
    await player.release();
    assert.ok(await audio.evaluate(a => a.paused));
  } finally {
    await grant(start + 27000);
  }
}

async function creditLoss(page: Page, site: Site) {
  const { web, api, pool } = site;
  const credit = (value: number) => pool.query(
    "UPDATE community_authors SET expires_at_ms=$1 WHERE community_id=$2 AND author_id=$3", [value, north, author]);
  await page.goto(web);
  const sibling = row(page, "Night Ferry");
  const other = row(page, "Static in Bloom");
  const player = page.getByTestId("player");
  await sibling.getByText("Harbor Tapes", { exact: true }).waitFor();
  await other.getByText("Platform Signals", { exact: true }).waitFor();
  try {
    await credit(start);
    const fresh = await play(page, site, post);
    assert.equal(fresh.item.authorId, null);
    assert.equal(fresh.authors.length, 0);
    await sibling.getByText("Unknown artist", { exact: true }).waitFor();
    await row(page, title).getByText(artist, { exact: true }).waitFor();
    await player.getByText(artist, { exact: true }).waitFor();
    await other.getByText("Platform Signals", { exact: true }).waitFor();

    // Switching tracks must not restore the withdrawn credit, even briefly
    // while waiting for the sibling's own post check.
    const held = await hold(page, api + song(second));
    await sibling.getByTestId("play").click();
    await held.wait();
    await player.getByText("Night Ferry", { exact: true }).waitFor();
    assert.ok((await player.innerText()).includes("Unknown artist"));
    assert.equal(await page.getByText("Harbor Tapes", { exact: true }).count(), 0);
    await held.release();
    await player.getByText("Unknown artist", { exact: true }).waitFor();
    await other.getByText("Platform Signals", { exact: true }).waitFor();
  } finally {
    await credit(start + 26000);
  }
}

export async function checkScope(site: Site, scenario: Scenario) {
  await scenario("a newer player host vetoes an earlier community click", page => hostChange(page, site, false));
  await scenario("a newer player host vetoes practice on another song", page => hostChange(page, site, true));
  await scenario("a shorter community grant bounds buffered playback", page => shortGrant(page, site));
  await scenario("shared credit loss preserves overrides and unrelated credits", page => creditLoss(page, site));
}
