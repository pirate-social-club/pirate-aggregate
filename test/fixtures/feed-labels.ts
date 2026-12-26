import assert from "node:assert/strict";
import type { Page } from "playwright";
import { liveVersionOf } from "../../packages/core/identity.ts";
import { deploymentId, parseFeed, parsePost } from "../../packages/public-api/contract.ts";
import { gateReads } from "./web-checks.ts";
import { browserJson } from "./web-site.ts";
import { credit, playClip, profile, readFeed, scope } from "./feed-journey.ts";
import { live, video } from "./mixed-projection.ts";
import { author, generation, north, post, second, start } from "./public-projection.ts";
import type { Site } from "./web-site.ts";

export async function anonymousLive(page: Page, site: Site) {
  const first = await readFeed(page, site, () => page.goto(site.web + "/#/feed/live"), { kind: "live" });
  const [session] = first.items;
  assert.ok(session.kind === "live" && session.communityId === north && session.postId === live);
  assert.equal(session.authorId, author);
  assert.equal(liveVersionOf({ ...session, generation }), session.liveVersion);
  const card = page.getByTestId("feed-live");
  assert.equal(await card.getByTestId("author-detail").getAttribute("href"), profile);

  // Keep the author public. Only this new version of the session is anonymous.
  const version = liveVersionOf({ ...session, generation, authorId: null });
  assert.notEqual(version, session.liveVersion);
  const replace = (id: string | null, hash: string) => site.pool.query(
    "UPDATE community_live_cards SET author_id=$1,live_version=$2 WHERE community_id=$3 AND post_id=$4",
    [id, hash, north, live]);
  try {
    assert.equal((await replace(null, version)).rowCount, 1);
    const all = await readFeed(page, site, () => page.getByTestId("filter-all").click());
    const current = all.items.find(i => i.communityId === north && i.postId === live);
    assert.ok(current?.kind === "live" && current.liveVersion === version && current.authorId === null);
    assert.equal(await card.getByTestId("author-detail").count(), 0);
    assert.ok(!(await card.textContent())?.includes(credit));
    assert.ok(all.authors.some(a => a.communityId === north && a.authorId === author && a.displayName === credit));
    for (const id of [post, second, video]) {
      const item = all.items.find(i => i.communityId === north && i.postId === id);
      assert.ok(item && item.authorId === author);
      const row = page.getByTestId("feed-" + item.kind).filter({
        has: page.locator('a[data-testid="' + item.kind + '-detail"][href^="' + scope + "/p/" + id + '/r/"]'),
      });
      const link = row.getByTestId("author-detail");
      assert.equal(await link.count(), 1);
      assert.equal(await link.getAttribute("href"), profile);
      assert.ok((await link.textContent())?.includes(credit));
    }
  } finally {
    await replace(session.authorId, session.liveVersion);
  }
}

export async function renewedTitle(page: Page, site: Site) {
  const { pool, web, api } = site;
  const prior = await pool.query(
    "SELECT expires_at_ms FROM community_authors WHERE community_id=$1 AND author_id=$2", [north, author]);
  const { rows: [song] } = await pool.query(
    `SELECT o.title_override, r.original_title FROM community_post_overlays o
      JOIN post_revisions r ON r.deployment_id=o.deployment_id AND r.community_id=o.community_id
        AND r.post_id=o.post_id AND r.revision=o.chain_revision AND r.manifest_sha256=o.manifest_sha256
      WHERE o.community_id=$1 AND o.post_id=$2`, [north, post]);
  const expiry = (at: number) => pool.query(
    "UPDATE community_authors SET expires_at_ms=$1 WHERE community_id=$2 AND author_id=$3", [at, north, author]);
  const title = (value: string | null) => pool.query(
    "UPDATE community_post_overlays SET title_override=$1 WHERE community_id=$2 AND post_id=$3", [value, north, post]);
  try {
    // A short credit schedules an early check without shortening the video grant.
    await expiry(start + 4000);
    const first = await readFeed(page, site, () => page.goto(web + "/#/feed/video"), { kind: "video" });
    const [before] = first.items;
    assert.ok(before.kind === "video" && before.postId === video && before.backingSongPostId === post && before.mediaUrl);
    assert.equal(first.authors[0].deadlineMs, start + 4000);
    assert.ok(before.deadlineMs > start + 4000);
    assert.equal(before.backingSongTitle, song.title_override);
    const clip = await playClip(page);
    assert.equal(await clip.evaluate(v => v.getAttribute("aria-label")), "Video · " + before.backingSongTitle);
    const at = await clip.evaluate(v => v.currentTime);

    await title(null);
    const renewed = await readFeed(page, site, () => page.evaluate(() => window.clickClock.advance(2000)),
      { kind: "video", cursor: first.pageCursor, snapshotExpiresAtMs: first.snapshotExpiresAtMs });
    const [after] = renewed.items;
    assert.ok(after.kind === "video");
    assert.equal(after.backingSongTitle, song.original_title);
    assert.notEqual(after.backingSongTitle, before.backingSongTitle);
    assert.deepEqual(after, { ...before, backingSongTitle: song.original_title });

    // The pinned link is unchanged, so wait for the new visible title before
    // comparing the accessible name on the original, still playing element.
    await page.getByTestId("video-detail").getByText(after.backingSongTitle, { exact: true }).waitFor();
    assert.equal(await clip.evaluate(v => v.getAttribute("aria-label")), "Video · " + after.backingSongTitle);
    assert.ok(await clip.evaluate(v => document.querySelector("video") === v && document.activeElement === v));
    assert.equal(await clip.evaluate(v => v.currentSrc), api + after.mediaUrl);
    await page.waitForFunction(({ clip, at }) => !clip.paused && clip.currentTime > at, { clip, at });
    await clip.dispose();
  } finally {
    await Promise.all([title(song.title_override), expiry(prior.rows[0].expires_at_ms)]);
  }
}

async function playingSong(page: Page, site: Site) {
  const list = await readFeed(page, site, () => page.goto(site.web));
  const song = list.items.find(i => i.communityId === north && i.postId === post);
  const backing = list.items.find(i => i.communityId === north && i.postId === video);
  assert.ok(song?.kind === "song" && song.mediaUrl && song.titleOverride && song.titleOverride !== song.originalTitle);
  assert.ok(backing?.kind === "video" && backing.mediaUrl && backing.backingSongPostId === post);
  assert.equal(backing.backingSongTitle, song.titleOverride);
  const previous = song.titleOverride;
  const title = song.originalTitle;
  const mediaUrl = song.mediaUrl;
  const gates = await gateReads(page);
  const row = page.getByTestId("feed-song").filter({ hasText: previous });
  await row.getByTestId("play").click();
  const audio = await page.evaluateHandle(() => document.querySelector("audio")!);
  await page.waitForFunction(a => !a.paused && a.currentTime > 0, audio);
  assert.equal(await audio.evaluate(a => a.currentSrc), site.api + mediaUrl);
  assert.equal(await gates.count(), 1);

  const api = site.api + "/v1/" + deploymentId;
  async function playerCheck(override: string | null) {
    const response = await gates.read(0, api + "/posts/" + north + "/" + post);
    const { item } = parsePost(await browserJson(page, response), {
      deploymentId, communityId: north, postId: post, nowMs: start,
    });
    assert.ok(item.kind === "song");
    assert.equal(item.titleOverride, override);
    assert.equal(item.originalTitle, title);
    assert.equal(item.mediaUrl, mediaUrl);
    // Wait for the player callback to repaint, even if its title is unchanged.
    const old = await row.elementHandle();
    assert.ok(old);
    await gates.release(0);
    await page.waitForFunction(node => !node.isConnected, old);
    await old.dispose();
  }

  const setTitle = (value: string | null) => site.pool.query(
    "UPDATE community_post_overlays SET title_override=$1 WHERE community_id=$2 AND post_id=$3", [value, north, post]);
  async function checkLabels(action: "Play" | "Pause") {
    const link = page.getByTestId("video-detail");
    assert.equal(await link.textContent(), title);
    assert.equal(await link.getAttribute("title"), title);
    const bar = page.getByTestId("player");
    assert.ok(await bar.getByText(title, { exact: true }).isVisible());
    assert.equal(await bar.getByTestId("toggle").getAttribute("aria-label"), action + " " + title);
    assert.ok(await page.evaluate(old => !document.body.textContent?.includes(old) &&
      Array.from(document.querySelectorAll("[title], [aria-label], [alt]")).every(node =>
        ["title", "aria-label", "alt"].every(attr => !node.getAttribute(attr)?.includes(old))), previous));
  }
  return { api, gates, audio, backing, previous, title, setTitle, playerCheck, checkLabels };
}

export async function titleFromSong(page: Page, site: Site) {
  const state = await playingSong(page, site);
  try {
    await state.setTitle(null);
    const clip = await playClip(page);
    const at = await clip.evaluate(v => v.currentTime);
    assert.equal(await clip.evaluate(v => v.getAttribute("aria-label")), "Video · " + state.previous);
    assert.ok(await state.audio.evaluate(a => a.paused && !a.ended));

    // Only the delayed song check can reveal the edit to the mixed feed.
    await state.playerCheck(null);
    assert.ok(await clip.evaluate(v => document.querySelector("video") === v && !v.paused));
    assert.equal(await clip.evaluate(v => v.currentSrc), site.api + state.backing.mediaUrl);
    assert.equal(await clip.evaluate(v => v.getAttribute("aria-label")), "Video · " + state.title);
    assert.ok(await page.getByTestId("feed-song").getByText(state.title, { exact: true }).isVisible());
    await state.checkLabels("Play");
    await page.waitForFunction(({ clip, at }) => !clip.paused && clip.currentTime > at, { clip, at });
    assert.equal(await state.gates.count(), 1);
    await clip.dispose();
  } finally {
    await state.setTitle(state.previous);
    await state.audio.dispose();
  }
}

export async function titleFromVideo(page: Page, site: Site) {
  const state = await playingSong(page, site);
  const { audio, gates, previous, title } = state;
  await state.playerCheck(previous);
  try {
    await state.setTitle(null);
    await page.getByTestId("filter-video").click();
    const response = await gates.read(1, state.api + "/feed?limit=30&kind=video");
    const list = parseFeed(await browserJson(page, response), { deploymentId, nowMs: start, kind: "video" });
    assert.deepEqual(list.items, [{ ...state.backing, backingSongTitle: title }]);
    const at = await audio.evaluate(a => a.currentTime);
    assert.ok(await page.getByTestId("player").getByText(previous, { exact: true }).isVisible());

    // No song row or further player read can supply the new title.
    await gates.release(1);
    await page.getByTestId("play-video").waitFor();
    assert.equal(await page.getByTestId("feed-song").count(), 0);
    assert.ok(await audio.evaluate(a => document.querySelector("audio") === a && !a.paused));
    await state.checkLabels("Pause");
    await page.waitForFunction(({ audio, at }) => !audio.paused && audio.currentTime > at, { audio, at });
    assert.equal(await gates.count(), 2);
  } finally {
    await state.setTitle(previous);
    await audio.dispose();
  }
}
