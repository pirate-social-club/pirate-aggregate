import assert from "node:assert/strict";
import test from "node:test";
import { reopenFrozenDeploymentAfterRecovery, syncDeploymentCycle } from "../packages/ingestor/scanner.ts";
import { runTipWatcherPass } from "../packages/ingestor/tip-watcher.ts";
import type { EgressClient } from "../packages/net/egress.ts";
import { deploymentId } from "../packages/public-api/contract.ts";
import { differences } from "../packages/replay/differences.ts";
import { recover } from "../packages/replay/reorg.ts";
import { createDiscoveryPoller, pollSongArtwork } from "../packages/worker/discovery-poller.ts";
import { access } from "./fixtures/access.ts";
import { discoveryPages } from "./fixtures/discovery-pages.ts";
import { forkObservation } from "./fixtures/fork-observation.ts";
import { fork, source } from "./fixtures/fork-source.ts";
import { atReceipt } from "./fixtures/journey-discovery.ts";
import { start } from "./fixtures/public-projection.ts";
import { published } from "./fixtures/published.ts";
import { withDatabase } from "./fixtures/web-site.ts";

test("Replace a served block, roll back and fence the old watcher and artwork poll", async () => {
  let now = start;
  const clock = () => now;
  await withDatabase(clock, async (pool, config, root) => {
    const { media, blobs, evidence, service, api, links, pins, checkpoints, save, extra } =
      await published(pool, config, root, clock, "reorg");
    try {
      const branch = fork(evidence.histories);
      const atMs = start + 1_000;
      const { communityId, origin, postId, artwork } = media.publications[0];
      const { snapshot, delta } = discoveryPages(evidence.pages.find(p => p.origin === origin)!.body);
      const generation = "44dfeb65-01be-4fdd-8cdc-1ef8d4ad1c22";
      const pages = [
        JSON.stringify({ ...JSON.parse(snapshot(atMs, 1, generation, 1)), snapshotId: generation }),
        delta(atMs, 2, generation, 1, 1, []),
      ].map(body => ({ origin, body, atMs }));
      const calls: string[] = [];
      Object.assign(extra, { branch, pages, calls, atMs });
      await save();
      const expected = await recover(evidence, branch, pages, atMs);
      const [primary, secondary] = branch.map(h => source(pins, h));
      const options = { clock, scanOptions: { initialWindowBlocks: 1n } };

      let initialVersion = 0n;
      async function check(name: keyof typeof expected, results = {}) {
        const cold = expected[name];
        const { version, ...state } = await forkObservation(pool);
        const point = { name, atMs: now, cold, state, version };
        checkpoints.push(point);
        await save();
        const worker = { state, access: await access(api, now, links), ...results };
        const diff = differences(cold, worker);
        Object.assign(point, { worker, diff });
        await save();
        assert.deepEqual(diff, [], name + " " + JSON.stringify(diff));
        if (name === "published") initialVersion = BigInt(version);
        else assert(BigInt(version) > initialVersion, "Freeze must advance the deployment fence");
        console.log("reorg", name, state.served, state.freeze, "differences", diff.length);
        return worker;
      }
      await check("published");

      // Pause both old workers after they read the original deployment fence.
      // No wall-clock sleeps, direct projection changes or mocked commit calls.
      const resume = Promise.withResolvers<void>();
      const polling = Promise.withResolvers<void>();
      const observing = Promise.withResolvers<void>();
      const old = source(pins, evidence.histories[0]);
      const latest = old.getLatestBlock.bind(old);
      old.getLatestBlock = async () => {
        observing.resolve();
        await resume.promise;
        return latest();
      };
      const picture = (pause: boolean): EgressClient => ({
        async fetch({ url, policy }) {
          calls.push(url);
          assert.equal(url, origin + "/api/public/posts/" + postId + "/artwork");
          assert.deepEqual(policy, { kind: "community", verifiedOrigin: origin });
          if (pause) {
            polling.resolve();
            await resume.promise;
          }
          return { status: 200, headers: { "content-type": "image/jpeg" }, body: artwork };
        },
      });
      function fetchArt(pause: boolean) {
        return atReceipt(config.schema, now, db => pollSongArtwork(db, {
          deploymentId, communityId, postId, egress: picture(pause), clock, blobStore: blobs,
        }));
      }
      const watcher = runTipWatcherPass(pool, pins, old, { clock });
      const art = fetchArt(true);
      try {
        await Promise.race([Promise.all([observing.promise, polling.promise]),
          watcher.then(() => assert.fail("Watcher ended before replacement")),
          art.then(() => assert.fail("Artwork poll ended before replacement"))]);
        now = atMs;
        const getBlock = primary.getBlockByNumber.bind(primary);
        let walked = false;
        primary.getBlockByNumber = async height => {
          if (!walked && height === 99n) {
            walked = true;
            await check("walking");
          }
          return getBlock(height);
        };
        const scan = await syncDeploymentCycle(pool, pins, { primary, secondary }, options);
        extra.scan = scan;
        await save();
        assert.equal(scan.status, "reorg_rolled_back");
        assert(walked);
        assert.equal(String(scan.ancestorBlockNumber), expected.rollback.state.served);
        assert.equal(scan.ancestorBlockHash, expected.rollback.state.hash);
        await check("rollback");
        const recovery = await reopenFrozenDeploymentAfterRecovery(pool, pins, { primary, secondary }, options);
        extra.recovery = recovery;
        assert(recovery.unfrozen);
        await check("unwatched");
        const tip = await runTipWatcherPass(pool, pins, primary, { clock });
        assert.equal(tip.status, "ok");
        await media.rehydrate(pool, blobs);
        await check("watched");

        const urls = [origin + "/api/public/discovery/v1?mode=snapshot&limit=100",
          origin + "/api/public/discovery/v1?mode=delta&generation=" + generation + "&since=1&limit=200"];
        let index = 0;
        const egress: EgressClient = {
          async fetch({ url, policy }) {
            calls.push(url);
            assert.deepEqual(policy, { kind: "community", verifiedOrigin: origin });
            assert.equal(url, urls[index]);
            return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(pages[index++].body) };
          },
        };
        const poller = createDiscoveryPoller({ clock, egress });
        const promoted = await atReceipt(config.schema, now, db =>
          poller.pollCommunity({ pool: db, deploymentId, communityId }));
        assert.deepEqual(promoted, { status: "ok", mode: "snapshot", generation, seq: 1n });
        await check("permitted");
      } finally {
        resume.resolve();
        await Promise.allSettled([art, watcher]);
      }
      const staleWatcher = (await watcher).status;
      const stale = await art;
      const staleArtwork = stale.updated ? "accepted" : stale.reason;
      await check("fenced", { staleWatcher, staleArtwork });
      assert.deepEqual(await fetchArt(false), { updated: true });
      const recovered = await check("recovered");
      const bad = structuredClone(recovered);
      bad.state.watcher = evidence.histories[0].blocks[4].hash;
      const mismatch = differences(expected.recovered, bad);
      assert.deepEqual(mismatch, [{ path: "/state/watcher", cold: branch[0].blocks[4].hash, worker: bad.state.watcher }]);
      extra.intentionalFault = mismatch;
      await save();
      await assert.rejects(recover(evidence, [branch[0], evidence.histories[1]], pages, atMs));
      const corrupt = structuredClone(branch);
      for (const h of corrupt) h.blocks[3].receipts[0].logs[0].blockHash = evidence.histories[0].blocks[3].hash;
      await assert.rejects(recover(evidence, corrupt, pages, atMs));
    } catch (error) {
      await save(error);
      throw error;
    } finally {
      await service.close();
    }
  });
});
