import assert from "node:assert/strict";
import test from "node:test";
import { syncDeploymentCycle } from "../packages/ingestor/scanner.ts";
import { runTipWatcherPass } from "../packages/ingestor/tip-watcher.ts";
import type { EgressClient } from "../packages/net/egress.ts";
import { deploymentId } from "../packages/public-api/contract.ts";
import { authority, type ProofInput } from "../packages/replay/authority.ts";
import { digest } from "../packages/replay/cold.ts";
import { differences } from "../packages/replay/differences.ts";
import { createDiscoveryPoller, pollSongArtwork } from "../packages/worker/discovery-poller.ts";
import { hydratePendingConfigRevisions } from "../packages/worker/hydrator.ts";
import { withTransaction } from "../packages/db/store.ts";
import { discoveryPages } from "./fixtures/discovery-pages.ts";
import { source } from "./fixtures/fork-source.ts";
import { atReceipt } from "./fixtures/journey-discovery.ts";
import { proofAccess } from "./fixtures/proof-access.ts";
import { proofBlock } from "./fixtures/proof-block.ts";
import { start } from "./fixtures/public-projection.ts";
import { published } from "./fixtures/published.ts";
import { publicationHistory } from "./fixtures/publisher-chain.ts";
import { gateway } from "./fixtures/publisher-worker.ts";
import { withDatabase } from "./fixtures/web-site.ts";

test("Historical policy repair, Web2 expiry and surviving Handshake authority", async () => {
  let now = start;
  const clock = () => now;
  await withDatabase(clock, async (pool, config, root) => {
    const { media, pins, blobs, evidence, service, api, links, checkpoints, extra, save, retain } =
      await published(pool, config, root, clock, "authority");
    try {
      const first = media.publications[0];
      const { origin, communityId, postId, artwork } = first;
      const { histories, files, configs } = await publicationHistory(evidence, first);
      const { block, registry, code } = proofBlock(pins, communityId, start);
      for (const h of histories) {
        h.safe = 106n;
        h.tip = 107n;
        h.blocks = h.blocks.slice(0, 11);
        h.blocks[5] = { ...h.blocks[5], receipts: h.blocks[5].receipts.slice(0, 1) };
        h.blocks[9] = structuredClone(block);
      }
      const objects = [...files].filter(([, bytes]) => configs.slice(1, 3).includes(digest(bytes)));
      assert.equal(objects.length, 2);
      await retain(objects);
      const [uri, authentic] = objects.find(([, bytes]) => digest(bytes) === configs[1])!;
      const [currentUri, current] = objects.find(([, bytes]) => digest(bytes) === configs[2])!;
      assert.equal(digest(authentic), configs[1]);
      assert.equal(digest(current), configs[2]);
      const offered = new Map(evidence.files).set(currentUri, current);
      const requests: string[] = [], deliveries: unknown[] = [];
      now = start + 6000;
      const proof: ProofInput = { histories, registry, code, watcherAtMs: now, pages: [], picture: null };
      Object.assign(extra, { proof, deliveries, requests });
      await save();
      const [primary, secondary] = histories.map(h => {
        const provider = source(pins, h);
        provider.defaultCodes.set(registry, code);
        return provider;
      });
      const scan = await syncDeploymentCycle(pool, pins, { primary, secondary }, { clock });
      extra.scan = scan.status;
      assert.equal(scan.status, "synced");
      assert.equal(scan.servedBlock, 106n);
      const watcher = await runTipWatcherPass(pool, pins, primary, { clock });
      assert.equal(watcher.status, "ok");

      async function compare(name: string) {
        const point = { name, atMs: now, deliveries: deliveries.length, pages: proof.pages.length,
          requests: requests.length };
        checkpoints.push(point);
        await save();
        const cold = await authority({ ...evidence, files: offered }, proof, now);
        const state = await withTransaction(pool, async client => {
          await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
          const args = [deploymentId, communityId];
          const { rows: [community] } = await client.query(
            "SELECT policy_state AS policy FROM communities WHERE deployment_id=$1 AND community_id=$2", args);
          const { rows: configs } = await client.query(`
            SELECT config_revision::text AS revision, validation_state AS status,
              '0x' || encode(sha256(raw_manifest_bytes),'hex') AS digest
              FROM config_revisions WHERE deployment_id=$1 AND community_id=$2 ORDER BY config_revision`, args);
          return { policy: community.policy, configs };
        });
        Object.assign(point, { cold, state });
        await save();
        const worker = { state, ...await proofAccess(api, now, links) };
        const diff = differences(cold, worker);
        Object.assign(point, { worker, diff });
        await save();
        assert.deepEqual(diff, [], name + " " + JSON.stringify(diff));
        const peer = worker.access.items.find(item => item.communityId !== communityId)!;
        assert(peer.fresh && peer.card && peer.oldMedia === 206 && peer.oldArtwork === 206);
        console.log("authority", name, state.policy, "differences", diff.length);
        return { cold, worker };
      }

      async function hydrate(name: string, bytes?: Buffer) {
        if (bytes) offered.set(uri, bytes);
        const begin = requests.length;
        const delivery = { atMs: now, uri, digest: bytes ? digest(bytes) : null, begin };
        deliveries.push(delivery);
        await save();
        const result = await hydratePendingConfigRevisions(pool, {
          ...gateway(offered, requests), deploymentId, clock, blobStore: blobs, retryBackoffMs: 500,
        });
        Object.assign(delivery, { result, end: requests.length });
        await compare(name);
        assert(requests.slice(begin).includes(uri));
      }
      await hydrate("missing-history");
      now = start + 7000;
      await hydrate("misdelivered-history", current);
      now = start + 8000;
      await hydrate("authentic-history", authentic);

      now += 100;
      const generation = "52ab124c-fc8e-497e-94ad-19c09f77fec0";
      const seed = JSON.parse(evidence.pages.find(p => p.origin === origin)!.body);
      Object.assign(seed.binding, { configurationRevision: "3", configurationSha256: configs[2] });
      const { snapshot, delta } = discoveryPages(JSON.stringify(seed));
      const bodies = [JSON.stringify({ ...JSON.parse(snapshot(now, 1, generation, 1)), snapshotId: generation }),
        delta(now, 2, generation, 1, 1, [])];
      const path = origin + "/api/public/";
      const urls = [path + "discovery/v1?mode=snapshot&limit=100",
        path + "discovery/v1?mode=delta&generation=" + generation + "&since=1&limit=200",
        path + "posts/" + postId + "/artwork"];
      let index = 0;
      const egress: EgressClient = {
        async fetch({ url, policy }) {
          requests.push(url);
          assert.equal(url, urls[index]);
          assert.deepEqual(policy, { kind: "community", verifiedOrigin: origin });
          const i = index++;
          if (i === 2) {
            proof.picture = digest(artwork);
            return { status: 200, headers: { "content-type": "image/jpeg" }, body: artwork };
          }
          proof.pages.push({ origin, body: bodies[i], atMs: now });
          return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(bodies[i]) };
        },
      };
      await atReceipt(config.schema, now, async db => {
        const result = await createDiscoveryPoller({ egress, clock }).pollCommunity({ pool: db, deploymentId, communityId });
        assert.deepEqual(result, { status: "ok", mode: "snapshot", generation, seq: 1n });
        assert.deepEqual(await pollSongArtwork(db, { deploymentId, communityId, postId, egress, clock, blobStore: blobs }),
          { updated: true });
      });
      await compare("republished");
      // The scanner, watcher and all local workers stop here. No new events.
      now = start + 13_999;
      await compare("both-proofs");
      now++;
      const expired = await compare("hns-only");
      const bad = structuredClone(expired.worker);
      const i = bad.directory.findIndex(d => d.communityId === communityId);
      bad.directory[i].listed!.url = origin + "/#/";
      const injected = differences(expired.cold, bad);
      assert.deepEqual(injected, [{ path: "/directory/" + i + "/listed/url", cold: null, worker: origin + "/#/" }]);
      extra.intentionalFault = injected;
      now = start + 15_999;
      await compare("last-hns");
      now++;
      await compare("no-proof");
      await assert.rejects(authority({ ...evidence, files: offered }, { ...proof, code: "0x00" }, now),
        assert.AssertionError);
    } catch (error) {
      await save(error);
      throw error;
    } finally {
      await service.close();
    }
  });
});
