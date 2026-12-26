import assert from "node:assert/strict";
import test from "node:test";
import { syncDeploymentCycle } from "../packages/ingestor/scanner.ts";
import { runTipWatcherPass } from "../packages/ingestor/tip-watcher.ts";
import type { EgressClient } from "../packages/net/egress.ts";
import { deploymentId } from "../packages/public-api/contract.ts";
import { digest } from "../packages/replay/cold.ts";
import { differences } from "../packages/replay/differences.ts";
import { publisher, type Approval } from "../packages/replay/publisher.ts";
import { createDiscoveryPoller, pollSongArtwork } from "../packages/worker/discovery-poller.ts";
import { hydratePendingConfigRevisions, hydratePendingPostRevisions } from "../packages/worker/hydrator.ts";
import { editionAccess } from "./fixtures/edition-access.ts";
import { source } from "./fixtures/fork-source.ts";
import { atReceipt } from "./fixtures/journey-discovery.ts";
import { start } from "./fixtures/public-projection.ts";
import { published } from "./fixtures/published.ts";
import { publicationHistory } from "./fixtures/publisher-chain.ts";
import { gateway, publisherState } from "./fixtures/publisher-worker.ts";
import { withDatabase } from "./fixtures/web-site.ts";

test("Rotate, revoke the publishing revision inclusively, recover and restore", async () => {
  let now = start;
  const clock = () => now;
  await withDatabase(clock, async (pool, config, root) => {
    const { media, pins, blobs, evidence, service, api, links, checkpoints, extra, save, retain } =
      await published(pool, config, root, clock, "publisher");
    try {
      const first = media.publications[0];
      const { origin, communityId, postId, artwork } = first;
      const { histories, files, manifests, configs } = await publicationHistory(evidence, first);
      await retain([...files].filter(([key]) => !evidence.files.has(key)));
      const raw = { ...evidence, files };
      const attempts: Approval[] = [];
      const requests: string[] = [];
      const actions: unknown[] = [];
      Object.assign(extra, { histories, attempts, requests, actions });
      const template = JSON.parse(evidence.pages.find(p => p.origin === origin)!.body);
      const targets = [...links];
      let safe = 100;
      const prefix = () => histories.map(h => ({ ...h, safe: BigInt(safe), tip: BigInt(safe + 1),
        blocks: h.blocks.slice(0, safe - 95) }));
      const options = { ...gateway(files, requests), deploymentId, clock, blobStore: blobs };

      async function compare(name: string) {
        const point = { name, atMs: now, safe, targets: [...targets], attempts: attempts.length };
        checkpoints.push(point);
        await save();
        const cold = await publisher(raw, prefix(), attempts, now);
        const state = await publisherState(pool, communityId);
        Object.assign(point, { cold, state });
        await save();
        const worker = { state, access: await editionAccess(api, now, targets) };
        const diff = differences(cold, worker);
        Object.assign(point, { worker, diff });
        await save();
        assert.deepEqual(diff, [], name + " " + JSON.stringify(diff));
        const peer = worker.access.items.find(i => i.communityId !== communityId)!;
        assert(peer.feed?.media && peer.post?.artwork);
        console.log("publisher", name, safe, cold.state.recovery, "differences", diff.length);
        return { worker, cold, point };
      }

      async function advance(height: number, revision?: number) {
        safe = height;
        now = start + (height - 100) * 1_000;
        const [primary, secondary] = prefix().map(h => source(pins, h));
        const action = { safe, atMs: now };
        actions.push(action);
        await save();
        const scan = await syncDeploymentCycle(pool, pins, { primary, secondary }, { clock });
        Object.assign(action, { scan: scan.status });
        assert.equal(scan.status, "synced");
        assert.equal(scan.servedBlock, BigInt(height));
        const tip = await runTipWatcherPass(pool, pins, primary, { clock });
        assert.equal(tip.status, "ok");
        const configuration = await hydratePendingConfigRevisions(pool, options);
        const songs = await hydratePendingPostRevisions(pool, options);
        Object.assign(action, { configuration, songs });
        if (revision) {
          const path = "/v1/" + deploymentId + "/posts/" + communityId + "/" + postId +
            "/r/" + revision + "/" + manifests[revision - 1];
          targets.push({ communityId, postId, mediaUrl: path + "/media", artworkUrl: path + "/artwork" });
        }
      }

      let seq = 0, bound = 0, generation = "";
      async function approve(cfg: number, revision: number, hashRevision: number, picture = false) {
        now += 100;
        const reset = bound !== cfg;
        if (reset) {
          bound = cfg;
          generation = "1d23601c-9758-43e2-9480-bc8e903f4ab" + cfg;
          seq = 0;
        }
        const since = String(seq || 1);
        const counter = String(++seq);
        const item = { ...template.posts[0], chainRevision: String(revision), manifestSha256: manifests[hashRevision - 1] };
        const { posts, snapshotId, baseSeq, offset, totalCount, complete, nextCursor, ...common } = template;
        const base = { ...common, generation, issuedAtMs: now, headSeq: counter, openDraws: [],
          binding: { ...template.binding, configurationRevision: String(cfg), configurationSha256: configs[cfg - 1] } };
        const responses: string[] = [];
        const path = origin + "/api/public/discovery/v1?mode=";
        const urls: string[] = [];
        if (reset) {
          responses.push(JSON.stringify({ ...base, snapshotId: generation, baseSeq, offset, totalCount,
            complete, nextCursor, posts: [item] }));
          urls.push(path + "snapshot&limit=100");
        }
        responses.push(JSON.stringify({ ...base, mode: "delta", since, seq: counter, responseVersion: String(seq + 1),
          hasMore: false, events: reset ? [] : [{ type: "post_upsert", seq: counter, ...item }] }));
        urls.push(path + "delta&generation=" + generation + "&since=" + since + "&limit=200");
        attempts.push({ atMs: now, responses, ...(picture && { picture: digest(artwork) }) });
        await save();
        let i = 0;
        const egress: EgressClient = {
          async fetch({ url, policy }) {
            requests.push(url);
            assert.deepEqual(policy, { kind: "community", verifiedOrigin: origin });
            if (picture && i === urls.length) {
              assert.equal(url, origin + "/api/public/posts/" + postId + "/artwork");
              return { status: 200, headers: { "content-type": "image/jpeg" }, body: artwork };
            }
            assert.equal(url, urls[i]);
            return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(responses[i++]) };
          },
        };
        await atReceipt(config.schema, now, async db => {
          const poll = await createDiscoveryPoller({ egress, clock }).pollCommunity({ pool: db, deploymentId, communityId });
          actions.push(poll);
          assert.deepEqual(poll, { status: "ok", mode: reset ? "snapshot" : "delta", generation, seq: BigInt(seq) });
          if (picture) assert.deepEqual(await pollSongArtwork(db,
            { deploymentId, communityId, postId, egress, clock, blobStore: blobs }), { updated: true });
        });
      }

      await compare("published");
      await advance(102, 2);
      await compare("rotated");
      await approve(2, 2, 2, true);
      await compare("second-live");
      await advance(104);
      await compare("revoked");
      await approve(3, 2, 2);
      await compare("latest-only");
      await approve(3, 2, 1);
      await compare("wrong-revision");
      await approve(3, 1, 2);
      const denied = await compare("wrong-digest");
      const changed = structuredClone(denied.worker);
      const index = targets.findIndex(t => t.communityId === communityId);
      changed.access.routes[index].media = 206;
      const mismatch = differences(denied.cold, changed);
      assert.deepEqual(mismatch, [{ path: "/access/routes/" + index + "/media", cold: 404, worker: 206 }]);
      extra.intentionalFault = mismatch;
      await approve(3, 1, 1, true);
      await compare("exact-fallback");
      await advance(106, 3);
      await compare("restore-awaiting-approval");
      await approve(3, 3, 3, true);
      await compare("restored");
      await advance(108);
      await compare("dropped-revocation");
      const wrong = structuredClone(prefix());
      wrong[1].blocks[5].receipts[0].logs[1].data = "0x00";
      await assert.rejects(publisher(raw, wrong, attempts, now), /Source disagreement/);
      await assert.rejects(publisher(raw, prefix(), [...attempts, attempts.at(-1)!], now), assert.AssertionError);
    } catch (error) {
      await save(error);
      throw error;
    } finally {
      await service.close();
    }
  });
});
