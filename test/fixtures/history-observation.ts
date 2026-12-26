import assert from "node:assert/strict";
import { withTransaction, type PgPool } from "../../packages/db/store.ts";
import { deploymentId, parseFeed, parseHealth } from "../../packages/public-api/contract.ts";
import type { Coverage } from "../../packages/replay/windows.ts";

type Head = Pick<Coverage, "scanned" | "scannedHash" | "served" | "servedHash" | "freeze">;
type RangeRow = Coverage["ranges"][number] & { endHeight: string; endHash: string };
type LogRow = Omit<Coverage["logs"][number], "blockNumber"> & {
  blockNumber: string; parent: string; topic0: string;
};

async function readCoverage(pool: PgPool) {
  return withTransaction(pool, async client => {
    await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    const { rows: [head] } = await client.query<Head>(`
      SELECT scanned_block::text AS scanned, scanned_block_hash AS "scannedHash",
        served_block::text AS served, served_block_hash AS "servedHash", freeze_reason AS freeze
      FROM deployments WHERE deployment_id=$1 AND enabled AND chain_id=6343 AND is_testnet`, [deploymentId]);
    assert.ok(head);
    const { rows: headers } = await client.query<Coverage["headers"][number]>(`
      SELECT block_number::text AS height, block_hash AS hash, parent_hash AS parent
      FROM block_headers WHERE deployment_id=$1 AND canonical ORDER BY block_number`, [deploymentId]);
    const byHeight = new Map(headers.map(h => [h.height, h]));
    assert.equal(byHeight.get(head.scanned)?.hash, head.scannedHash);
    assert.equal(head.served === null ? null : byHeight.get(head.served)?.hash, head.servedHash);

    const { rows: bounds } = await client.query<RangeRow>(`
      SELECT from_block::text AS height, to_block::text AS "endHeight", contract_address AS address,
        from_block_hash AS hash, to_block_hash AS "endHash", log_count AS count
      FROM scan_ranges WHERE deployment_id=$1 AND canonical
      ORDER BY from_block, contract_address COLLATE "C"`, [deploymentId]);
    const ranges = bounds.map(({ endHeight, endHash, ...range }) => {
      assert.equal(endHeight, range.height);
      assert.equal(endHash, range.hash);
      assert.equal(range.hash, byHeight.get(range.height)?.hash);
      return range;
    });
    const { rows: raw } = await client.query<LogRow>(`
      SELECT block_number::text AS "blockNumber", block_hash AS "blockHash", parent_hash AS parent,
        tx_hash AS "transactionHash", tx_index AS "transactionIndex", log_index AS "logIndex",
        contract_address AS address, topic0, topics_json AS topics, data_hex AS data
      FROM raw_logs WHERE deployment_id=$1 AND canonical
      ORDER BY block_number, tx_index, log_index`, [deploymentId]);
    const logs = raw.map(({ blockNumber, parent, topic0, ...log }) => {
      const header = byHeight.get(blockNumber);
      assert.equal(log.blockHash, header?.hash);
      assert.equal(parent, header?.parent);
      assert.equal(topic0, log.topics[0]);
      return { ...log, blockNumber: BigInt(blockNumber) };
    });
    return { ...head, headers, ranges, logs };
  });
}

export async function observeCoverage(pool: PgPool, api: string, nowMs: number): Promise<Coverage> {
  assert.match(api, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
  const base = api + "/v1/" + deploymentId;
  const state = await readCoverage(pool);
  const { scanned, served, servedHash, freeze } = state;
  if (scanned === "98") assert.equal(served, null);
  if (scanned === "100" && freeze === null) assert.equal(served, scanned);
  const blocked = freeze !== null || served === null;
  const response = await fetch(base + "/health", { redirect: "error" });
  assert.equal(response.status, 200);
  const health = parseHealth(await response.json(), deploymentId);
  assert.equal(health.scannedBlock, scanned);
  assert.equal(health.servedBlock, served);
  assert.equal(health.servedBlockHash, servedHash);
  assert.equal(health.frozen, blocked);

  const feed = await fetch(base + "/feed", { redirect: "error" });
  assert.equal(feed.status, blocked ? 503 : 200);
  if (blocked) {
    assert.deepEqual(await feed.json(), {
      error: "unavailable", message: "Discovery unavailable.", retryable: true,
    });
  } else {
    assert.equal(served, "100");
    const { snapshot } = parseFeed(await feed.json(), { deploymentId, nowMs });
    assert.equal(snapshot.blockNumber, served);
    assert.equal(snapshot.blockHash, servedHash);
    assert.equal(snapshot.evaluatedAtMs, nowMs);
  }
  return { ...state, feedStatus: feed.status };
}
