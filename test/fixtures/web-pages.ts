import assert from "node:assert/strict";
import type { Page } from "playwright";
import { deploymentId, parseSongs } from "../../packages/public-api/contract.ts";
import { addCatalogRows, north, start } from "./public-projection.ts";
import { browserJson, type Site } from "./web-site.ts";

// Remove the entire first page during its grant. Its successor must still be
// reachable by the original ordinals. Then invalidate the snapshot itself.
export async function checkPages(page: Page, { pool, api, web }: Site) {
  const list = api + "/v1/" + deploymentId + "/songs?limit=30";
  const remove = await addCatalogRows(pool, 30);
  const credit = (expiry: number) => pool.query(
    "UPDATE community_authors SET expires_at_ms=$1 WHERE community_id=$2", [expiry, north]);
  let removed = false;
  try {
    await credit(start + 5500);
    const [response] = await Promise.all([page.waitForResponse(list), page.goto(web + "/#/songs")]);
    const first = parseSongs(await browserJson(page, response), { deploymentId, nowMs: start });
    assert.equal(first.items.length, 30);
    assert.ok(first.nextCursor);
    const renewal = page.waitForResponse(list + "&cursor=" + first.pageCursor);
    const rows = page.getByTestId("song");
    await rows.first().waitFor();
    assert.equal(await rows.count(), 30);
    await remove();
    removed = true;
    await credit(start + 26000);
    const empty = parseSongs(await browserJson(page, await renewal), {
      deploymentId, nowMs: start, cursor: first.pageCursor, snapshotExpiresAtMs: first.snapshotExpiresAtMs,
    });
    assert.equal(empty.items.length, 0);
    assert.equal(empty.nextCursor, first.nextCursor);
    await rows.first().waitFor({ state: "hidden" });
    const [next] = await Promise.all([
      page.waitForResponse(list + "&cursor=" + first.nextCursor),
      page.getByRole("button", { name: /next page/i }).click(),
    ]);
    assert.equal(next.status(), 200);
    await rows.first().waitFor();
    assert.equal(await rows.count(), 6);
    await rows.first().getByTestId("play").click();
    await page.waitForFunction(() => window.playedMedia && window.playedMedia.currentTime > 0);
    const audio = await page.evaluateHandle(() => window.playedMedia!);
    await pool.query("DELETE FROM feed_snapshots");
    const [invalid, restart] = await Promise.all([
      page.waitForResponse(list + "&cursor=" + first.pageCursor),
      page.waitForResponse(list),
      page.getByRole("button", { name: /previous/i }).click(),
    ]);
    assert.equal(invalid.status(), 409);
    assert.equal(restart.status(), 200);
    await rows.first().waitFor();
    assert.equal(await rows.count(), 6);
    assert.equal(await page.getByRole("button", { name: /previous|next page/i }).count(), 0);
    assert.equal(await audio.evaluate(a => a === window.playedMedia && !a.paused), true);
    await audio.dispose();
  } finally {
    if (!removed) await remove();
    await credit(start + 26000);
  }
}
