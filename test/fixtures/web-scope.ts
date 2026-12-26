import assert from "node:assert/strict";
import type { Page } from "playwright";
import { deploymentId, parseCommunity, parsePost, parseSongs } from "../../packages/public-api/contract.ts";
import { addCatalogRows, author, north, post, second, start } from "./public-projection.ts";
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
// player check until the fixture changes. Never replace a response.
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
    await page.goto(web + "/#/songs");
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
  await page.goto(web + "/#/songs");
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
  await page.goto(web + "/#/songs");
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

// Keep the initial post check pending while the audio plays from its list
// grant. Dispatch it only after the route or click has read the old state.
async function buffered(page: Page, site: Site, id = post) {
  const url = site.api + song(id);
  const gate = await hold(page, url, true);
  await row(page, id === post ? title : "Night Ferry").getByTestId("play").click();
  await page.waitForFunction(() => window.playedMedia && !window.playedMedia.paused &&
    window.playedMedia.currentTime > 0);
  const audio = await page.evaluateHandle(() => window.playedMedia!);
  async function dispatch() {
    const [response] = await Promise.all([page.waitForResponse(url), gate.dispatch()]);
    return response;
  }
  async function update() {
    const response = await dispatch();
    const fresh = parsePost(await browserJson(page, response), { ...context, postId: id });
    await gate.release();
    return fresh;
  }
  return { audio, dispatch, update };
}

async function closedLottery(page: Page, site: Site) {
  const { pool, web, api } = site;
  const cutoff = (value: number) => pool.query(`UPDATE community_open_draws SET cutoff_at_ms=$1
    WHERE community_id=$2 AND post_id=$3`, [value, north, post]);
  await page.goto(web + "/#/songs");
  const player = await buffered(page, site, second);
  await row(page, title).getByTestId("song-detail").click();
  const lottery = page.getByTestId("lottery");
  await lottery.waitFor();
  const check = api + song(post);
  const click = await hold(page, check);
  const [old] = await Promise.all([page.waitForResponse(check), lottery.click()]);
  await click.wait();
  const previous = parsePost(await browserJson(page, old), { ...context, postId: post });
  assert.ok(previous.item.kind === "song" && previous.item.openDraw);
  const { cutoffAtMs } = previous.item.openDraw;
  const before = previous.communities[0];
  assert.equal(before.openDrawCount, 1);
  try {
    await cutoff(start);
    const current = (await player.update()).communities[0];
    assert.equal(current.openDrawCount, 0);
    assert.equal(current.canonicalOrigin, before.canonicalOrigin);
    assert.equal(current.deadlineMs, before.deadlineMs);
    assert.deepEqual(current.features, before.features);
    await click.release();
    // Wait until the click is settled. The pill is hidden during any check.
    const karaoke = page.locator('[data-testid="karaoke"]:enabled');
    const retry = page.getByTestId("retry");
    await karaoke.or(retry).first().waitFor();
    if (await retry.isVisible()) await retry.click();
    await karaoke.waitFor();
    assert.equal(await lottery.count(), 0);
    assert.equal(new URL(page.url()).origin, web);
  } finally {
    await cutoff(cutoffAtMs);
  }
}

async function removedPictures(page: Page, site: Site) {
  const { pool, web, api } = site;
  await page.goto(web + "/#/songs");
  const player = await buffered(page, site);
  const [response] = await Promise.all([page.waitForResponse(api + group), groupLink(page).click()]);
  const before = parseCommunity(await browserJson(page, response), context).item;
  assert.ok(before.display?.avatar && before.display.cover);
  const sources = [api + before.display.avatar.url, api + before.display.cover.url];
  await page.waitForFunction(urls => urls.every(url => Array.from(document.images).some(img =>
    img.closest("main") && img.currentSrc === url && img.naturalWidth && img.getClientRects().length)), sources);
  const { rows: [original] } = await pool.query(`SELECT display_json, avatar_binding, cover_binding,
    avatar_poll, cover_poll FROM community_discovery_state WHERE community_id=$1`, [north]);
  try {
    await pool.query(`UPDATE community_discovery_state SET display_json=display_json || $1::jsonb
      WHERE community_id=$2`, [{ avatarUrl: null, coverUrl: null }, north]);
    const fresh = await player.update();
    const current = fresh.communities[0];
    assert.ok(current.display && !current.display.avatar && !current.display.cover);
    assert.equal(current.canonicalOrigin, before.canonicalOrigin);
    assert.ok(fresh.item.mediaUrl);
    const withdrawn = page.locator(sources.map(url => 'main img[src="' + url + '"]').join(", "));
    await withdrawn.first().waitFor({ state: "detached" });
    await page.getByTestId("open-community").waitFor();
    const position = await player.audio.evaluate(a => a.currentTime);
    await page.waitForFunction(at => window.playedMedia!.currentTime > at, position);
    assert.ok(await player.audio.evaluate(a => a === window.playedMedia && !a.paused));
    assert.equal(await withdrawn.count(), 0);
  } finally {
    // Restore bindings after the display change has fired the rotation trigger.
    await pool.query("UPDATE community_discovery_state SET display_json=$1 WHERE community_id=$2",
      [original.display_json, north]);
    await pool.query(`UPDATE community_discovery_state SET avatar_binding=$1,cover_binding=$2,
      avatar_poll=$3,cover_poll=$4 WHERE community_id=$5`,
      [original.avatar_binding, original.cover_binding, original.avatar_poll, original.cover_poll, north]);
  }
}

async function nextDuringWithdrawal(page: Page, site: Site) {
  const { pool, web, api } = site;
  const list = api + base + "/songs?limit=30";
  const withdraw = (value: boolean) => pool.query(`UPDATE community_post_overlays SET withdrawn=$1
    WHERE community_id=$2 AND post_id=$3`, [value, north, post]);
  const remove = await addCatalogRows(pool, 25);
  try {
    const [response] = await Promise.all([page.waitForResponse(list), page.goto(web + "/#/songs")]);
    const first = parseSongs(await browserJson(page, response), { deploymentId, nowMs: start });
    assert.ok(first.nextCursor && first.items.length === 30);
    const player = await buffered(page, site);
    const url = list + "&cursor=" + first.nextCursor;
    const transition = await hold(page, url);
    const next = page.getByRole("button", { name: /next page/i });
    const previous = page.getByRole("button", { name: /previous/i });
    const [success] = await Promise.all([page.waitForResponse(url), next.click()]);
    await transition.wait();
    const successor = parseSongs(await browserJson(page, success), {
      deploymentId, nowMs: start, cursor: first.nextCursor, snapshotExpiresAtMs: first.snapshotExpiresAtMs,
    });
    assert.equal(successor.items.length, 1);
    const [last] = successor.items;
    const finalRow = row(page, last.titleOverride ?? last.originalTitle);

    await withdraw(true);
    assert.equal((await player.dispatch()).status(), 404);
    await page.waitForFunction(a => a.paused && !a.ended, player.audio);
    await transition.release();
    // Either filtering or re-reading the successor must keep this ordinal.
    await previous.waitFor();
    await finalRow.waitFor();
    const rows = page.getByTestId("song");
    assert.equal(await rows.count(), 1);
    assert.equal(await next.count(), 0);
    await previous.click();
    await row(page, "Night Ferry").waitFor();
    await next.waitFor();
    assert.equal(await rows.count(), 29);
    assert.equal(await row(page, title).count(), 0);
    assert.equal(await finalRow.count(), 0);
    assert.equal(await previous.count(), 0);
  } finally {
    await withdraw(false);
    await remove();
  }
}

export async function checkScope(site: Site, scenario: Scenario) {
  await scenario("a newer player host vetoes an earlier community click", page => hostChange(page, site, false));
  await scenario("a newer player host vetoes practice on another song", page => hostChange(page, site, true));
  await scenario("a shorter community grant bounds buffered playback", page => shortGrant(page, site));
  await scenario("shared credit loss preserves overrides and unrelated credits", page => creditLoss(page, site));
  await scenario("zero open draws vetoes a pending lottery click on another song", page => closedLottery(page, site));
  await scenario("withdrawn community pictures disappear while audio continues", page => removedPictures(page, site));
  await scenario("a player 404 during Next preserves the successor and Previous", page => nextDuringWithdrawal(page, site));
}
