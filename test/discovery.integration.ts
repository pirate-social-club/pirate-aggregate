import assert from "node:assert/strict";
import test from "node:test";
import type { EgressClient } from "../packages/net/egress.ts";
import { deploymentId } from "../packages/public-api/contract.ts";
import { digest } from "../packages/replay/cold.ts";
import { differences } from "../packages/replay/differences.ts";
import { discovery, type Attempt } from "../packages/replay/discovery.ts";
import { createDiscoveryPoller, pollSongArtwork } from "../packages/worker/discovery-poller.ts";
import { access } from "./fixtures/access.ts";
import { discoveryPages } from "./fixtures/discovery-pages.ts";
import { atReceipt } from "./fixtures/journey-discovery.ts";
import { start } from "./fixtures/public-projection.ts";
import { published } from "./fixtures/published.ts";
import { withDatabase } from "./fixtures/web-site.ts";

test("Lost discovery pages and permission recovery while another community stays available", async () => {
  let now = start;
  const clock = () => now;
  await withDatabase(clock, async (pool, config, root) => {
    const { media, blobs, evidence, service, api, links, checkpoints, save } =
      await published(pool, config, root, clock, "discovery", 12_000);
    try {
      const { origin, communityId, postId, generation: g, artwork } = media.publications[0];
      const { delta, snapshot } = discoveryPages(evidence.pages.find(p => p.origin === origin)!.body);
      const attempts: Attempt[] = [];
      const at = (offset: number) => start + offset;

      async function check(name: string, offset: number, responses: Attempt["responses"] = [], picture = false) {
        now = at(offset);
        const input: Attempt = { atMs: now, responses, ...(picture && { artwork: digest(artwork) }) };
        attempts.push(input);
        const requests: string[] = [];
        const checkpoint = { name, origin, input, requests };
        checkpoints.push(checkpoint);
        await save();
        const cold = await discovery(evidence, origin, attempts);
        const egress: EgressClient = {
          async fetch({ url, policy }) {
            const wire = responses[requests.push(url) - 1];
            assert.deepEqual(policy, { kind: "community", verifiedOrigin: origin });
            if (picture) return { status: 200, headers: { "content-type": "image/jpeg" }, body: artwork };
            assert.notEqual(wire, undefined);
            return { status: typeof wire === "string" ? 200 : wire,
              headers: { "content-type": "application/json" }, body: Buffer.from(typeof wire === "string" ? wire : "") };
          },
        };
        let result = "idle";
        if (picture || responses.length) {
          result = await atReceipt(config.schema, now, async db => {
            if (picture) {
              const r = await pollSongArtwork(db, { deploymentId, communityId, postId, egress, clock, blobStore: blobs });
              return r.updated ? "verified" : "unavailable";
            }
            const poller = createDiscoveryPoller({ egress, clock });
            const r = await poller.pollCommunity({ pool: db, deploymentId, communityId });
            return r.status === "ok" ? r.mode : r.status === "error" ? r.code : r.status;
          });
        }
        const { rows: [state] } = await pool.query(`
          SELECT generation, active_seq::text AS seq, grant_expires_at_ms::float8 AS grant,
                 resync_required AS resync, pending_generation AS pending
            FROM community_discovery_state WHERE deployment_id=$1 AND community_id=$2`, [deploymentId, communityId]);
        Object.assign(checkpoint, { cold, result, state });
        await save();
        const worker = { state, requests, result, access: await access(api, now, links) };
        const diff = differences(cold, worker);
        Object.assign(checkpoint, { worker, diff });
        await save();
        assert.deepEqual(diff, [], name + " " + JSON.stringify(diff));
        const peer = worker.access.items.find(i => i.communityId !== communityId)!;
        assert(peer.fresh && peer.card && peer.oldMedia === 206 && peer.oldArtwork === 206);
        console.log("discovery", name, result, "differences", diff.length);
        return { cold, worker, checkpoint };
      }

      await check("published", 0);
      // The producer has withdrawn the song. The reader cannot know until
      // delivery, and a failed request cannot renew the last permission.
      const withdrawal = delta(at(11_000), 3, g, 1, 2, ["remove"]);
      const offline = await check("withdrawal-offline", 11_000, [503]);
      Object.assign(offline.checkpoint, { undelivered: withdrawal });
      await check("last-granted", 11_999, [503]);
      const expired = await check("grant-expired", 12_000, [503]);
      const bad = structuredClone(expired.worker);
      const index = bad.access.items.findIndex(i => i.communityId === communityId);
      bad.access.items[index].oldMedia = 206;
      const mismatch = differences(expired.cold, bad);
      assert.deepEqual(mismatch, [{ path: "/access/items/" + index + "/oldMedia", cold: 404, worker: 206 }]);
      Object.assign(expired.checkpoint, { intentionalFault: mismatch });
      await save();
      await check("withdrawal-delivered", 12_100, [withdrawal]);
      await check("repeated", 12_200, [withdrawal]);
      await check("restored", 12_300, [delta(at(12_300), 4, g, 2, 3, ["allow"])]);
      await check("artwork-verified", 12_400, [], true);
      await check("artwork-withheld", 12_500, [delta(at(12_500), 5, g, 3, 4, ["no-art"])]);
      await check("artwork-permitted", 12_600, [delta(at(12_600), 6, g, 4, 5, ["allow"], at(15_000))]);
      await check("artwork-refetched", 12_700, [], true);

      // since < seq < headSeq. The next page is missing. A subsequent poll
      // repeats the removal with a fresh response version and finishes.
      const lost = await check("lost-tail", 13_000, [delta(at(13_000), 7, g, 5, 7, ["remove"]), 503]);
      assert.equal(lost.worker.state.grant, at(15_000));
      const retry = await check("retry", 13_100, [delta(at(13_100), 8, g, 5, 7, ["remove"]),
        delta(at(13_100), 9, g, 6, 7, ["allow"])]);
      assert.equal(retry.worker.state.grant, at(26_000));
      await check("retry-artwork", 13_200, [], true);

      const next = "eadd8e83-659a-4f71-9338-000000000001";
      await check("reset-catchup-conflict", 14_000, [409, snapshot(at(14_000), 1, next, 1), 409]);
      await check("reset-promoted", 14_100, [snapshot(at(14_100), 2, next, 1), delta(at(14_100), 3, next, 1, 1, [])]);
      await check("recovered", 14_200, [], true);
      const corrupt = structuredClone(attempts);
      corrupt[4].responses[0] = withdrawal.replace(postId, media.publications[1].postId);
      await assert.rejects(discovery(evidence, origin, corrupt), assert.AssertionError);
    } catch (error) {
      await save(error);
      throw error;
    } finally {
      await service.close();
    }
  });
});
