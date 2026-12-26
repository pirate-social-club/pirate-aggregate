import assert from "node:assert/strict";
import type { Locator, Page } from "playwright";
import { withTransaction } from "../../packages/db/store.ts";
import { deploymentId, parseCommunity, parsePost, parseSongs } from "../../packages/public-api/contract.ts";
import { north, post, second, south } from "./public-projection.ts";
import { community, sourceText, title } from "./web-catalog.ts";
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
  play: (page: Page) => Promise<void>, cachedScenario: Scenario) {
  const { api, pool, web } = site;
  await scenario("opening the playing song retries a detail older than the player check", async page => {
    await refreshGrants(site, clock());
    await page.goto(web + "/#/songs");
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

  await scenario("a late check for the old edition leaves the confirmed recording playing", async page => {
    await refreshGrants(site, clock());
    // The catalog hydrates both revisions of this post. Switch the display
    // pointers and overlay together, leaving their verified media intact.
    const select = (revision: 1 | 2) => withTransaction(pool, async client => {
      const args = [revision, deploymentId, north, post];
      const selected = await client.query(`UPDATE posts SET chain_latest_rev=$1, displayed_rev=$1
        WHERE deployment_id=$2 AND community_id=$3 AND post_id=$4 AND recovery_state='ok'`, args);
      assert.equal(selected.rowCount, 1);
      const overlay = await client.query(`UPDATE community_post_overlays o
        SET chain_revision=r.revision, manifest_sha256=r.manifest_sha256
        FROM post_revisions r WHERE r.deployment_id=$2 AND r.community_id=$3 AND r.post_id=$4
          AND r.revision=$1 AND r.hydration_state='ok' AND o.deployment_id=r.deployment_id
          AND o.community_id=r.community_id AND o.post_id=r.post_id`, args);
      assert.equal(overlay.rowCount, 1);
    });
    const url = api + detail;
    const context = { deploymentId, communityId: north };
    async function startFirst() {
      await select(1);
      try {
        await page.goto(web + "/#/songs");
        await row(page).waitFor();
        const gates = await gateReads(page);
        await play(page);
        const response = await gates.read(0, url);
        const old = parsePost(await browserJson(page, response), {
          ...context, postId: post, nowMs: Number(response.headers()["x-pirate-evaluated-at"]),
        });
        assert.ok(old.item.kind === "song" && old.item.displayedRevision === "1" && old.item.mediaUrl);
        const original = await page.evaluateHandle(() => window.playedMedia!);
        assert.equal(await original.evaluate(a => a.currentSrc), api + old.item.mediaUrl);
        return { gates, old, original };
      } finally {
        await select(2);
      }
    }

    const { gates, old, original } = await startFirst();
    let last = old.snapshot.evaluatedAtMs;
    async function later(index: number, target: string) {
      if (clock() <= last) await new Promise(resolve => setTimeout(resolve, 1));
      const response = await gates.read(index, target);
      const nowMs = Number(response.headers()["x-pirate-evaluated-at"]);
      assert.ok(nowMs > last);
      last = nowMs;
      return { data: await browserJson(page, response), ctx: { ...context, nowMs, minEvaluatedAtMs: nowMs } };
    }

    // Browse opens a fresh window. The first cursor is pinned to revision 1.
    await row(page).getByRole("link", { name: community, exact: true }).click();
    const directory = await later(1, api + base + "/communities/" + north);
    const group = parseCommunity(directory.data, directory.ctx);
    assert.deepEqual(group.item, old.communities[0]);
    await gates.release(1);
    await page.getByRole("link", { name: "Browse songs", exact: true }).click();
    const filtered = await later(2, api + base + "/songs?limit=30&community=" + north);
    const list = parseSongs(filtered.data, filtered.ctx);
    const next = list.items.find(s => s.postId === post);
    assert.ok(next?.mediaUrl && next.displayedRevision === "2");
    assert.notEqual(next.manifestSha256, old.item.manifestSha256);
    assert.ok(await original.evaluate(a => !a.paused));
    await gates.release(2);
    await page.waitForFunction(a => a.paused && !a.hasAttribute("src"), original);
    const link = row(page).getByTestId("song-detail");
    const path = await link.getAttribute("href");
    assert.ok(path?.endsWith("/r/2/" + next.manifestSha256));
    await play(page);
    const audio = await page.evaluateHandle(() => window.playedMedia!);
    assert.ok(await original.evaluate(a => a !== window.playedMedia));
    const newer = await later(3, url);
    const confirmed = parsePost(newer.data, { ...newer.ctx, postId: post });
    assert.ok(confirmed.item.kind === "song" && confirmed.item.displayedRevision === "2");
    assert.equal(confirmed.item.manifestSha256, next.manifestSha256);
    assert.equal(confirmed.item.mediaUrl, next.mediaUrl);
    assert.deepEqual(confirmed.communities, old.communities);
    await gates.release(3);
    assert.ok(clock() - old.snapshot.evaluatedAtMs < 10000);
    assert.ok(old.item.deadlineMs > clock() + 1000);
    await gates.release(0);

    // Keep subsequent checks gated so they cannot repair the row or player.
    assert.ok(await audio.evaluate(a => a === window.playedMedia && !a.paused));
    const position = await audio.evaluate(a => a.currentTime);
    await page.waitForFunction(at => window.playedMedia!.currentTime > at, position);
    assert.ok(await audio.evaluate((a, src) => a === window.playedMedia && !a.paused &&
      !a.ended && a.currentSrc === src, api + next.mediaUrl));
    assert.ok(await row(page).getByTestId("play").isVisible());
    assert.equal(await link.getAttribute("href"), path);
    assert.equal(await page.getByTestId("player").getByRole("link").getAttribute("href"), path);
    await original.dispose();
    await audio.dispose();
  });

  await cachedScenario("player renewal replaces verified artwork at the same URL while browsing Communities", async page => {
    await refreshGrants(site, clock());
    // The host-change case rotated the first community's picture binding.
    // Use two current JPEGs from the same unchanged community instead.
    const { rows } = await pool.query(`SELECT r.owner_id, r.owner_rev, r.sha256, o.item_expires_at_ms
      FROM public_media_refs r JOIN community_post_overlays o
        ON o.deployment_id=r.deployment_id AND o.community_id=r.community_id AND o.post_id=r.owner_id
        AND o.chain_revision=r.owner_rev AND o.manifest_sha256=r.picture_manifest AND o.artwork_sha256=r.sha256
      WHERE r.deployment_id=$1 AND r.community_id=$2 AND r.owner_kind='artwork'
        AND r.media_type='image/jpeg' AND r.owner_id IN ($3,$4)`, [deploymentId, south, post, second]);
    assert.equal(rows.length, 2);
    const original = rows.find(r => r.owner_id === post);
    const replacement = rows.find(r => r.owner_id === second);
    assert.ok(original && replacement && original.sha256 !== replacement.sha256);

    // Keep the target's own revision, manifest, binding and proof generation.
    // Commit the verified bytes reference and overlay together so there is
    // never a read with a missing artwork link, including during restoration.
    const bind = (digest: string, until: number | null) => withTransaction(pool, async client => {
      const ref = await client.query(`UPDATE blob_refs SET sha256=$1, storage_key=$1
        WHERE deployment_id=$2 AND community_id=$3 AND owner_kind='artwork' AND owner_id=$4 AND owner_rev=$5`,
        [digest, deploymentId, south, post, original.owner_rev]);
      assert.equal(ref.rowCount, 1);
      const card = await client.query(`UPDATE community_post_overlays SET artwork_sha256=$1, item_expires_at_ms=$2
        WHERE deployment_id=$3 AND community_id=$4 AND post_id=$5 AND chain_revision=$6`,
        [digest, until, deploymentId, south, post, original.owner_rev]);
      assert.equal(card.rowCount, 1);
    });

    const url = api + base + "/posts/" + south + "/" + post;
    const initial = clock() + 7000;
    const player = page.getByTestId("player");
    const target = page.getByTestId("song").filter({ hasText: "Static in Bloom" });
    const donor = page.getByTestId("song").filter({ hasText: "After the Last Train" });
    async function pixels(container: Locator) {
      const image = container.locator(".art:not(.avatar) img");
      await image.waitFor();
      const handle = await image.elementHandle();
      assert.ok(handle);
      await page.waitForFunction(node => node instanceof HTMLImageElement && node.complete && node.naturalWidth > 0, handle);
      return handle.evaluate(node => {
        const picture = node as HTMLImageElement;
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 12;
        canvas.getContext("2d")!.drawImage(picture, 0, 0, 12, 12);
        return canvas.toDataURL();
      });
    }
    let checks = 0;
    const pictures: { url: string; tag: string; deadline: number; checks: number }[] = [];
    page.on("response", response => {
      if (response.url() === url) checks++;
      if (response.url().startsWith(url + "/r/") && response.status() === 200 &&
          response.headers()["content-type"] === "image/jpeg") {
        const headers = response.headers();
        pictures.push({ url: response.url(), tag: headers.etag, deadline: Number(headers["x-pirate-deadline-ms"]), checks });
      }
    });

    try {
      await bind(original.sha256, initial);
      await page.goto(web + "/#/songs");
      // Delay only the renewing post until the switch is committed. Image
      // loads must reach the service whether the player uses fetch or img.
      const gate = await page.evaluateHandle(url => {
        const send = window.fetch.bind(window);
        const swapped = Promise.withResolvers<void>();
        let first = true;
        window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
          if ((input instanceof Request ? input.url : String(input)) === url) {
            if (!first) await swapped.promise;
            first = false;
            window.observedJson.delete(url);
          }
          return send(input, init);
        };
        return swapped;
      }, url);
      const expected = await pixels(donor);
      const [response] = await Promise.all([page.waitForResponse(url), target.getByTestId("play").click()]);
      const before = parsePost(await browserJson(page, response), {
        deploymentId, communityId: south, postId: post, nowMs: Number(response.headers()["x-pirate-evaluated-at"]),
      });
      assert.ok(before.item.kind === "song" && before.item.artworkUrl && before.item.mediaUrl);
      assert.equal(before.item.deadlineMs, initial);
      const artwork = api + before.item.artworkUrl;
      await page.waitForFunction(() => window.playedMedia && !window.playedMedia.paused &&
        window.playedMedia.currentTime > 0.35);
      const audio = await page.evaluateHandle(() => window.playedMedia!);
      const old = await pixels(player);
      assert.notEqual(old, expected);
      assert.ok(pictures.some(p => p.url === artwork && p.tag === '"' + original.sha256 + '"' && p.deadline === initial));
      await page.getByRole("link", { name: "Communities", exact: true }).click();
      await page.getByTestId("community").first().waitFor();
      await bind(replacement.sha256, null);
      assert.equal(checks, 1);
      const [renewed] = await Promise.all([page.waitForResponse(url), gate.evaluate(g => g.resolve())]);
      const after = parsePost(await browserJson(page, renewed), {
        deploymentId, communityId: south, postId: post, nowMs: Number(renewed.headers()["x-pirate-evaluated-at"]),
        minEvaluatedAtMs: before.snapshot.evaluatedAtMs,
      });
      assert.ok(after.snapshot.evaluatedAtMs < initial);
      assert.ok(after.item.kind === "song" && after.item.deadlineMs > initial + 10000);
      assert.equal(after.item.displayedRevision, before.item.displayedRevision);
      assert.equal(after.item.manifestSha256, before.item.manifestSha256);
      assert.equal(after.item.artworkUrl, before.item.artworkUrl);
      assert.equal(after.item.mediaUrl, before.item.mediaUrl);
      const position = await audio.evaluate(a => a.currentTime);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, initial - clock() + 350)));
      assert.ok(pictures.some(p => p.checks === 2 && p.url === artwork &&
        p.tag === '"' + replacement.sha256 + '"' && p.deadline > initial));
      assert.equal(await pixels(player), expected);
      assert.ok(await audio.evaluate((a, at) => a === window.playedMedia && !a.paused && a.currentTime > at, position));
      assert.equal(checks, 2);
      assert.equal(new URL(page.url()).hash, "#/communities");
      await audio.dispose();
    } finally {
      await bind(original.sha256, original.item_expires_at_ms);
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
      await page.goto(web + "/#/songs");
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
      const [response] = await Promise.all([page.waitForResponse(list), page.goto(web + "/#/songs")]);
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
