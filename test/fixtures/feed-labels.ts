import assert from "node:assert/strict";
import type { Page } from "playwright";
import { liveVersionOf } from "../../packages/core/identity.ts";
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
