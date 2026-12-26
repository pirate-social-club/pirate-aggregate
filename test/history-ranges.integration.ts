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
    let stage = "input";
    let failure: { stage: string; error: string } | undefined;
    const record = () => writeFile(join(output, "history-" + name + ".json"), JSON.stringify({
      tree: input.tree, sourcePath, sourceSha256: digest(raw), nowMs: clock(), windows, requested,
      clean, repaired, checkpoints, failure,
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
    assert.deepEqual(differences(prefix, { ...prefix, feedStatus: 200, jobs: prefix.jobs.slice(0, -1) })
      .map(d => d.path), ["/feedStatus", "/jobs/2"]);
    assert.equal(expected.freeze === null, name === "empty" || name === "reordered");

    await withDatabase(clock, async (pool, config, root) => {
      const { deployment, create } = await fixtureService(root);
      assert.deepEqual(deployment, pins);
      await admitDeployment(pool, deployment);
      const service = create(config);
      try {
        const api = await listen(service.server);
        const sources = providers(windows, requested);
        const fixed = providers(clean, repaired);

        async function checkpoint<T extends { status: string } | { unfrozen: boolean }>(
          label: string, cold: Coverage, call: () => Promise<T>,
        ) {
          stage = label;
          const observation: Record<string, unknown> = {};
          const entry: Record<string, unknown> = { stage, cold, observation };
          checkpoints.push(entry);
          try {
            const result = await call();
            entry.result = result;
            // Only the actual scanner outcome drives the watcher.
            const watch = "unfrozen" in result ? result.unfrozen : result.status === "synced";
            const source = "unfrozen" in result ? fixed.primary : sources.primary;
            const watcher = watch ? await runTipWatcherPass(pool, deployment, source, { clock }) : null;
            entry.watcher = watcher;
            const { worker, validate } = await observeCoverage(pool, api, clock(), observation);
            entry.worker = worker;
            const diff = differences(cold, worker);
            entry.diff = diff;
            assert.deepEqual(diff, []);
            await validate();
            if (watcher) assert.equal(watcher.status, "ok");
            console.log("history", name, stage, worker.scanned, worker.served, worker.freeze, worker.feedStatus);
            return result;
          } finally {
            entry.requests = requested.length;
            entry.repairs = repaired.length;
            await record();
          }
        }

        const first = await checkpoint("prefix", prefix, () =>
          syncDeploymentCycle(pool, deployment, sources, { ...options, maxBlocksPerCycle: 1n }));
        assert.equal(first.status, "backfilling");
        const accepts = expected.freeze === null;
        const trial = await checkpoint(accepts ? "accepted" : "frozen", expected, () =>
          syncDeploymentCycle(pool, deployment, sources, options));
        assert(targets.every(i => requested.includes(i)));
        if (trial.status === "frozen") {
          assert.equal(expected.freeze, "recovery_resume:" + trial.freezeReason);
          const retry = await checkpoint("retry", expected, () => syncDeploymentCycle(pool, deployment, fixed, options));
          assert.deepEqual(retry, trial);
          assert.deepEqual(repaired, []);
          const recovery = await checkpoint("recovered", complete, () =>
            reopenFrozenDeploymentAfterRecovery(pool, deployment, fixed, options));
          assert.equal(recovery.unfrozen, true);
          assert.deepEqual([...repaired].sort(), clean.flatMap((w, i) => w.height > 98n ? [i] : []));
        } else {
          assert.equal(trial.status, "synced");
          assert.deepEqual(expected, complete);
          assert.equal(new Set(requested).size, windows.length);
        }
      } catch (error) {
        failure = { stage, error: error instanceof Error ? error.name : "Unknown failure" };
        await record();
        throw error;
      } finally {
        await service.close();
      }
    });
  });
}
