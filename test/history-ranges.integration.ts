import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { admitDeployment } from "../packages/db/store.ts";
import { reopenFrozenDeploymentAfterRecovery, syncDeploymentCycle } from "../packages/ingestor/scanner.ts";
import { runTipWatcherPass } from "../packages/ingestor/tip-watcher.ts";
import { digest } from "../packages/replay/cold.ts";
import { differences } from "../packages/replay/differences.ts";
import { replayRanges } from "../packages/replay/ranges.ts";
import type { History, Pins } from "../packages/replay/types.ts";
import type { Coverage, Window } from "../packages/replay/windows.ts";
import { observeCoverage } from "./fixtures/history-observation.ts";
import { fixtureService } from "./fixtures/journey-service.ts";
import { SyntheticChainSource } from "./fixtures/synthetic-chain.ts";
import { listen, withDatabase } from "./fixtures/web-site.ts";

const output = process.env.REPLAY_OUTPUT!;
const sourcePath = "withdrawal/inputs.json";
const raw = await readFile(join(output, sourcePath));
const numeric = new Set(["number", "blockNumber", "deploymentBlock", "safe", "tip"]);
const input: { tree: string; pins: Pins; histories: History[]; watcherAtMs: number } =
  JSON.parse(raw.toString(), (key, value) => numeric.has(key) ? BigInt(value) : value);
assert.equal(input.tree, process.env.REPLAY_TREE);
const { pins, histories, watcherAtMs } = input;
const clock = () => watcherAtMs;
const options = { clock, maxAnchorWalkBlocks: 1, scanOptions: { initialWindowBlocks: 1n } };

// All RPC responses are fixed before either side starts. The scanner may stop
// at the first unresolved contract. Keep its actual requests separately.
function responses(): Window[] {
  const all: Window[] = [];
  for (const h of histories) {
    for (const { address, deploymentBlock } of [pins.directory, pins.posts]) {
      for (const block of h.blocks) {
        if (block.number < deploymentBlock || block.number > h.safe) continue;
        const logs = block.receipts.flatMap(r => r.logs.filter(l => l.address === address));
        all.push({ provider: h.providerGroup, address, height: block.number, logs: structuredClone(logs) });
      }
    }
  }
  return all;
}

function providers(windows: Window[], requested: number[]) {
  const [primary, secondary] = histories.map((h, index) => {
    const source = new SyntheticChainSource({
      name: index ? "archive" : "primary", providerGroup: h.providerGroup,
      chainId: h.chainId, genesisHash: h.genesisHash, directoryAddress: pins.directory.address,
      directoryCode: h.directoryCode, directoryStartBlock: pins.directory.deploymentBlock,
      postsAddress: pins.posts.address, postsCode: h.postsCode, postsStartBlock: pins.posts.deploymentBlock,
    });
    for (const b of h.blocks) {
      const receipts = b.receipts.map(r => {
        assert.equal(r.status, "success");
        return { ...r, status: "success" as const };
      });
      source.addBlock({ ...b, receipts }, b.number <= h.safe);
    }
    const getLogs = source.getLogs.bind(source);
    source.getLogs = async query => {
      if (query.fromBlock === h.tip && query.toBlock === h.tip) return getLogs(query);
      assert.equal(query.fromBlock, query.toBlock);
      const i = windows.findIndex(w => w.provider === h.providerGroup && w.address === query.address &&
        w.height === query.fromBlock);
      assert(i >= 0);
      requested.push(i);
      return structuredClone(windows[i].logs);
    };
    return source;
  });
  return { primary, secondary };
}

const cases = ["empty", "reordered", "omitted", "duplicate", "disagreement",
  "missing-block", "both-duplicate", "both-missing", "both-changed"];
for (const name of cases) {
  test("Paired one-block history windows / " + name, async () => {
    const windows = responses();
    const targets: number[] = [];
    for (const [i, w] of windows.entries()) {
      if (w.address !== pins.directory.address || w.height !== 99n ||
        (!name.startsWith("both-") && w.provider !== histories[1].providerGroup)) continue;
      targets.push(i);
      if (name === "reordered") w.logs.reverse();
      if (name === "omitted" || name === "both-missing") w.logs.splice(1, 1);
      if (name === "duplicate" || name === "both-duplicate") w.logs.push(w.logs[0]);
      if (name === "missing-block") w.logs.length = 0;
      if (name === "disagreement" || name === "both-changed") {
        const data = w.logs[0].data;
        w.logs[0] = { ...w.logs[0], data: `0x${data.slice(2, -1)}1` };
      }
    }
    const clean = responses();
    const requested: number[] = [], repaired: number[] = [];
    const checkpoints: object[] = [];
    const record = () => writeFile(join(output, "history-" + name + ".json"), JSON.stringify({
      tree: input.tree, sourcePath, sourceSha256: digest(raw), nowMs: clock(), windows, requested,
      clean, repaired, checkpoints,
    }, (_, v) => typeof v === "bigint" ? String(v) : v, 2) + "\n");
    await record();
    assert.equal(targets.length, name.startsWith("both-") ? 2 : 1);
    if (name !== "empty") assert.notDeepEqual(windows, clean);
    const prefix = replayRanges(pins, histories, windows.filter(w => w.height === 98n), clock(), 98n);
    const expected = replayRanges(pins, histories, windows, clock(), 100n);
    const complete = replayRanges(pins, histories, clean, clock(), 100n);
    assert.throws(() => replayRanges(pins, histories, clean.slice(1), clock(), 100n), /window/);
    assert.equal(complete.ranges.filter(r => r.count === 0).length, 2);
    assert.equal(complete.logs.length, 16);
    assert.equal(complete.served, "100");
    assert.equal(prefix.served, null);
    assert.equal(prefix.feedStatus, 503);
    assert.equal(expected.freeze === null, name === "empty" || name === "reordered");

    await withDatabase(clock, async (pool, config, root) => {
      const { deployment, create } = await fixtureService(root);
      assert.deepEqual(deployment, pins);
      await admitDeployment(pool, deployment);
      const service = create(config);
      try {
        const api = await listen(service.server);
        async function compare(stage: string, cold: Coverage, result: unknown) {
          const worker = await observeCoverage(pool, api, clock());
          const diff = differences(cold, worker);
          checkpoints.push({ stage, cold, worker, result, diff, requests: requested.length, repairs: repaired.length });
          await record();
          assert.deepEqual(diff, []);
          console.log("history", name, stage, worker.scanned, worker.served, worker.freeze, worker.feedStatus);
        }
        const sources = providers(windows, requested);
        const first = await syncDeploymentCycle(pool, deployment, sources, { ...options, maxBlocksPerCycle: 1n });
        await compare("prefix", prefix, first);
        assert.equal(first.status, "backfilling");
        const trial = await syncDeploymentCycle(pool, deployment, sources, options);
        assert(targets.every(i => requested.includes(i)));
        if (trial.status === "frozen") {
          await compare("frozen", expected, trial);
          assert.equal(expected.freeze, "recovery_resume:" + trial.freezeReason);
          const fixed = providers(clean, repaired);
          const retry = await syncDeploymentCycle(pool, deployment, fixed, options);
          await compare("retry", expected, retry);
          assert.deepEqual(retry, trial);
          assert.deepEqual(repaired, []);
          const recovery = await reopenFrozenDeploymentAfterRecovery(pool, deployment, fixed, options);
          assert.equal(recovery.unfrozen, true);
          const watcher = await runTipWatcherPass(pool, deployment, fixed.primary, { clock });
          assert.equal(watcher.status, "ok");
          await compare("recovered", complete, recovery);
          assert.deepEqual([...new Set(repaired)].sort(), clean.flatMap((w, i) => w.height > 98n ? [i] : []));
        } else {
          assert.equal(trial.status, "synced");
          const watcher = await runTipWatcherPass(pool, deployment, sources.primary, { clock });
          assert.equal(watcher.status, "ok");
          await compare("accepted", expected, trial);
          assert.deepEqual(expected, complete);
          assert.equal(new Set(requested).size, windows.length);
        }
      } finally {
        await service.close();
      }
    });
  });
}
