import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { reduceHistory } from "./history.ts";
import type { History, Log, Pins } from "./types.ts";
import type { Coverage, Window } from "./windows.ts";

function order(a: Log, b: Log) {
  return Number(a.blockNumber - b.blockNumber) ||
    a.transactionIndex - b.transactionIndex || a.logIndex - b.logIndex;
}

function fault(left: Log[], right: Log[], expected: Log[]) {
  if (!isDeepStrictEqual(left, right)) return "dual_source_log_mismatch";
  // reduceHistory verified both receipt sets and block-wide log positions.
  const seen = new Set<number>();
  for (const log of left) {
    if (!expected.some(entry => isDeepStrictEqual(log, entry))) return "receipt_log_mismatch";
    if (seen.has(log.logIndex)) return "duplicate_scanned_log";
    seen.add(log.logIndex);
  }
  return seen.size === expected.length ? null : "receipt_sibling_log_missing";
}

export function replayRanges(
  pins: Pins, histories: History[], windows: Window[], nowMs: number, through: 98n | 100n,
): Coverage {
  reduceHistory(pins, histories, nowMs);
  const blocks = histories[0].blocks.filter(b => b.number >= 98n && b.number <= through);
  const contracts = [pins.directory, pins.posts].sort((a, b) => a.address < b.address ? -1 : 1);
  const pairs = blocks.flatMap(block => contracts
    .filter(contract => contract.deploymentBlock <= block.number)
    .map(({ address }) => {
      const [left, right] = histories.map(({ providerGroup }) => {
        const matches = windows.filter(w => w.provider === providerGroup &&
          w.height === block.number && w.address === address);
        assert.equal(matches.length, 1, "Expected one window per source, height and contract");
        return matches[0].logs.toSorted(order);
      });
      const expected = block.receipts.flatMap(r => r.logs).filter(log => log.address === address);
      return { block, address, left, right, expected };
    }));
  assert.equal(windows.length, pairs.length * 2, "Unexpected replay window");

  // Height 98 is already committed. A fault anywhere in 99–100 rejects both heights.
  let freeze: string | null = null;
  for (const { block, left, right, expected } of pairs) {
    const reason = fault(left, right, expected);
    if (reason) {
      assert(block.number > 98n, "Invalid committed prefix");
      freeze = "recovery_resume:" + reason;
      break;
    }
  }

  const scanned = freeze ? 98n : through;
  const hash = blocks.find(b => b.number === scanned)!.hash;
  const served = scanned === histories[0].safe;
  const committed = pairs.filter(p => p.block.number <= scanned);
  // This fixture has a single configuration and song publication per
  // community. reduceHistory verified their exact receipt slots and revisions.
  const jobs: Coverage["jobs"] = [];
  const zero = "0x" + "0".repeat(64);
  for (const block of blocks.filter(b => b.number <= scanned && (b.number === 98n || b.number === 100n))) {
    const height = String(block.number), hash = block.hash;
    const config = block.number === 98n;
    for (const receipt of block.receipts) {
      const log = receipt.logs[config ? 3 : 0];
      jobs.push({ height, hash, kind: config ? "config_hydrate" : "post_hydrate",
        community: log.topics[1], target: log.topics[config ? 1 : 2], rev: "1",
        tx: log.transactionHash, index: log.logIndex, status: "pending" });
    }
    jobs.push({ height, hash, kind: "reconcile_block", community: zero, target: height, rev: "0",
      tx: zero, index: 0, status: served ? "done" : "pending" });
  }
  return {
    scanned: String(scanned), scannedHash: hash, freeze,
    served: served ? String(scanned) : null, servedHash: served ? hash : null,
    headers: blocks.filter(b => b.number <= scanned).map(b => ({
      height: String(b.number), hash: b.hash, parent: b.parentHash,
    })),
    ranges: committed.map(({ block, address, left }) => ({
      height: String(block.number), endHeight: String(block.number), address,
      hash: block.hash, endHash: block.hash, count: left.length,
    })),
    jobs,
    logs: committed.flatMap(p => p.left.map(log => ({
      ...log, parent: p.block.parentHash, topic0: log.topics[0],
    }))).sort(order),
    feedStatus: served ? 200 : 503,
  };
}
