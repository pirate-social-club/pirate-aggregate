import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { deploymentId, parseHealth } from "../packages/public-api/contract.ts";
import { computeIpfsUnixfsUri, UNREGISTERED_OWNER_POLICY_HASH } from "../packages/core/manifests.ts";
import { createFileBlobStorage } from "../packages/worker/hydrator.ts";
import { digest, replay, type Evidence } from "../packages/replay/cold.ts";
import { differences } from "../packages/replay/differences.ts";
import { verifyFiles } from "../packages/replay/files.ts";
import { reduceHistory } from "../packages/replay/history.ts";
import type { Page } from "../packages/replay/types.ts";
import { ingest } from "./fixtures/journey-chain.ts";
import { discover } from "./fixtures/journey-discovery.ts";
import { inputs } from "./fixtures/journey-inputs.ts";
import { prepareMedia } from "./fixtures/journey-media.ts";
import { fixtureService } from "./fixtures/journey-service.ts";
import { start } from "./fixtures/public-projection.ts";
import { readWorker } from "./fixtures/replay-worker.ts";
import { listen, withDatabase } from "./fixtures/web-site.ts";

// Fixed 64x64 frame from the ingestion image tests. No browser or encoder needed.
const progressive = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAx" +
    "NDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIy" +
    "MjIyMjIyMjL/wgARCABAAEADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/9oA" +
    "DAMBAAIQAxAAAAGfgAAAAAAAAAAAAAAA/8QAFBABAAAAAAAAAAAAAAAAAAAAYP/aAAgBAQABBQIB/8QAFBEBAAAAAAAAAAAAAAAA" +
    "AAAAQP/aAAgBAwEBPwEH/8QAFBEBAAAAAAAAAAAAAAAAAAAAQP/aAAgBAgEBPwEH/8QAFBABAAAAAAAAAAAAAAAAAAAAYP/aAAgB" +
    "AQAGPwIB/8QAFBABAAAAAAAAAAAAAAAAAAAAYP/aAAgBAQABPyEB/9oADAMBAAIAAwAAABAAAAAAAAAAAAAAAAD/xAAUEQEAAAAA" +
    "AAAAAAAAAAAAAABA/9oACAEDAQE/EAf/xAAUEQEAAAAAAAAAAAAAAAAAAABA/9oACAECAQE/EAf/xAAUEAEAAAAAAAAAAAAAAAAA" +
    "AABg/9oACAEBAAE/EAH/2Q==",
    "base64",
  );

function json(data: unknown) {
  return JSON.stringify(data, (_, value) => typeof value === "bigint" ? String(value) : value, 2) + "\n";
}

async function rejectFaults(input: Evidence) {
  const { pins, histories, pages, files } = input;
  const wrong = structuredClone(histories);
  const second = wrong[1].blocks;
  second[3] = { ...second[3], receipts: [...second[3].receipts].reverse() };
  assert.throws(() => reduceHistory(pins, wrong, start), /receipt/);
  second[3] = histories[1].blocks[3];
  const receipt = second[1].receipts[0];
  const log = receipt.logs[0];
  second[1] = { ...second[1], receipts: [{ ...receipt, logs: [
    { ...log, data: "0x" + "1".repeat(64) as `0x${string}` }, ...receipt.logs.slice(1),
  ] }, second[1].receipts[1]] };
  assert.throws(() => reduceHistory(pins, wrong, start), /source disagreement/);
  second.splice(2, 1);
  assert.throws(() => reduceHistory(pins, wrong, start), /coverage/);
  const [edition] = reduceHistory(pins, histories, start);
  const original = files.get(edition.configUri)!;
  const origin = JSON.parse(original.toString()).app.origin;
  const custom = origin + ":8443";
  const config = Buffer.from(original.toString().replaceAll(origin, custom));
  const { uri, sha256 } = await computeIpfsUnixfsUri(config);
  await assert.rejects(verifyFiles(pins, { ...edition, configUri: uri, configSha256: sha256,
    originSha256: digest(custom) }, new Map(files).set(uri, config), input.policy), /Invalid replay origin/);
  const wrongRoot = new Map(files).set(edition.manifestUri, original);
  await assert.rejects(verifyFiles(pins, { ...edition, configUri: edition.manifestUri },
    wrongRoot, input.policy), /UnixFS root/);
  await assert.rejects(replay({ ...input, policy: digest("unsupported") }, start));
  const wrongDraw = pages.map(p => ({ ...p, body: p.body.replace('"practiceOnly":true', '"practiceOnly":false') }));
  await assert.rejects(replay({ ...input, pages: wrongDraw }, start), /discovery/);
  const corrupt = new Map(files);
  corrupt.delete(edition.configUri);
  await assert.rejects(replay({ ...input, files: corrupt }, start), /Missing/);
  corrupt.set(edition.configUri, Buffer.from("{}"));
  await assert.rejects(replay({ ...input, files: corrupt }, start), /SHA-256/);
  await assert.rejects(replay({ ...input, pages: pages.slice(1) }, start), /discovery/);
  await assert.rejects(replay({ ...input, pages: [...pages, pages[1]] }, start), /discovery/);
  await assert.rejects(replay({ ...input, pictures: new Map() }, start), /Artwork/);
  await assert.rejects(replay({ ...input, holds: [{}] }, start));
  await assert.rejects(replay({ ...input, overrides: [{}] }, start));
}

for (const scenario of ["withdrawal", "cutoff"]) {
  test("Cold replay against incremental ingestion and discovery / " + scenario, async () => {
    const tree = process.env.REPLAY_TREE!;
    assert.match(tree, /^[0-9a-f]{40}$/);
    const output = join(process.env.REPLAY_OUTPUT!, scenario);
    await mkdir(output, { recursive: true });
    const save = (name: string, value: unknown) => writeFile(join(output, name + ".json"), json(value));
    let now = start;
    const clock = () => now;
    await withDatabase(clock, async (pool, config, root) => {
      const { deployment: pins, create } = await fixtureService(root);
      const service = create(config);
      try {
        const blobs = createFileBlobStorage(config.blobRoot);
        const { publications, files, hydrate } = await prepareMedia(pins, inputs, inputs.map(() => progressive), clock);
        const histories = await ingest(pool, pins, publications, clock);
        const pictures = new Map(publications.map(p => [p.origin, Buffer.from(p.artwork)] as const));
        const pages: Page[] = [];
        const evidence: Evidence = { pins, histories, watcherAtMs: start, files, pictures,
          policy: UNREGISTERED_OWNER_POLICY_HASH, holds: [], overrides: [], pages };
        const inventory: { key: string; sha256: string; length: number }[] = [];
        for (const [key, bytes] of [...files, ...pictures].sort(([a], [b]) => a < b ? -1 : 1)) {
          const sha256 = digest(bytes);
          await writeFile(join(output, sha256), bytes);
          inventory.push({ key, sha256, length: bytes.length });
        }
        const { files: _files, pictures: _pictures, ...raw } = evidence;
        const record = () => save("inputs", { schema: "aggregate.synthetic-replay/1", scenario, tree,
          confirmation: "safe", ...raw, inventory });
        await record();
        await hydrate(pool, blobs);
        const withdraw = await discover(pool, config.schema, blobs, pins, publications, clock, p => pages.push(p));
        const api = await listen(service.server);

        async function compare(offset: number, count: number, draws: number) {
          assert(start + offset >= now);
          now = start + offset;
          await record();
          const cold = await replay(evidence, now);
          const worker = await readWorker(pool, api, now);
          const diff = differences(cold, worker);
          await save("at-" + offset, { pageCount: pages.length, cold, worker, diff, resolutions: [] });
          assert.deepEqual(diff, []);
          assert.equal(worker.revisions.length, 2);
          assert.equal(worker.feed.length, count);
          assert.equal(worker.feed.filter(item => item.draw).length, draws);
          assert(worker.feed.every(item => item.media && item.artwork && item.karaokeUrl));
          console.log(scenario, offset, "songs", count, "draws", draws, "differences", diff.length);
          return { cold, worker };
        }

        const { cold, worker } = await compare(0, 2, 1);
        assert.deepEqual(await replay(evidence, start), cold);
        if (scenario === "withdrawal") {
          await rejectFaults(evidence);
          const altered = structuredClone(worker);
          altered.evaluatedAtMs++;
          altered.revisions[0].eligible = false;
          // Mutate one path without changing the same card in the local observation.
          altered.feed[0] = { ...altered.feed[0], media: false };
          altered.locals[1].removed = true;
          const mismatch = differences(cold, altered);
          assert.deepEqual(mismatch, [
            { path: "/evaluatedAtMs", cold: start, worker: start + 1 },
            { path: "/feed/0/media", cold: true, worker: false },
            { path: "/locals/1/removed", cold: false, worker: true },
            { path: "/revisions/0/eligible", cold: true, worker: false },
          ]);
          await save("intentional-faults", { mismatch });
          assert(differences(cold, { ...worker, feed: [...worker.feed].reverse() }).length > 0);
          assert.deepEqual(differences(cold, { ...worker, feed: worker.feed.slice(0, 1) }),
            [{ path: "/feed/1", cold: cold.feed[1] }]);
          now = start + 1000;
          await withdraw();
          const after = await compare(1000, 1, 0);
          assert.equal(after.worker.feed[0].communityId, publications[1].communityId);
          await compare(17_999, 1, 0);
          await compare(18_000, 0, 0);
        } else {
          await compare(9999, 2, 1);
          await compare(10_000, 2, 0);
          await compare(18_000, 0, 0);
          const stale = await compare(26_000, 0, 0);
          assert.equal(stale.worker.directory.length, 2);
          assert(stale.worker.directory.every(c => c.proofs.web2 && !c.discoveryFresh && !c.communityUrl));
          await compare(29_999, 0, 0);

          // At equality the watcher closes reads even though the safe head is still young.
          now = start + 30_000;
          await assert.rejects(replay(evidence, now), /Watcher expired/);
          const base = api + "/v1/" + deploymentId;
          const health = parseHealth(await (await fetch(base + "/health", { redirect: "error" })).json(), deploymentId);
          const feed = await fetch(base + "/feed", { redirect: "error" });
          await feed.arrayBuffer();
          await save("watcher-expiry", { now, cold: "Watcher expired", health, status: feed.status });
          assert.equal(health.servedBlockHash, cold.blockHash);
          assert.equal(health.watcherAgeSeconds, 30);
          assert.equal(health.blockAgeSeconds, 40);
          assert.equal(health.freezeReason, "freshness");
          assert.equal(feed.status, 503);
        }
      } finally {
        await service.close();
      }
    });
  });
}
