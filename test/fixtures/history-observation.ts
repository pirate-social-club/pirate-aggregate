import assert from "node:assert/strict";
import { withTransaction, type PgPool } from "../../packages/db/store.ts";
import { deploymentId, parseFeed, parseHealth } from "../../packages/public-api/contract.ts";
import type { Coverage } from "../../packages/replay/windows.ts";

type Head = Pick<Coverage, "scanned" | "scannedHash" | "served" | "servedHash" | "freeze">;
type RangeRow = Coverage["ranges"][number];
type LogRow = Omit<Coverage["logs"][number], "blockNumber"> & {
  blockNumber: string;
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
    const { rows: ranges } = await client.query<RangeRow>(`
      SELECT from_block::text AS height, to_block::text AS "endHeight", contract_address AS address,
        from_block_hash AS hash, to_block_hash AS "endHash", log_count AS count
      FROM scan_ranges WHERE deployment_id=$1 AND canonical
      ORDER BY from_block, contract_address COLLATE "C"`, [deploymentId]);
    const { rows: raw } = await client.query<LogRow>(`
      SELECT block_number::text AS "blockNumber", block_hash AS "blockHash", parent_hash AS parent,
        tx_hash AS "transactionHash", tx_index AS "transactionIndex", log_index AS "logIndex",
        contract_address AS address, topic0, topics_json AS topics, data_hex AS data
      FROM raw_logs WHERE deployment_id=$1 AND canonical
      ORDER BY block_number, tx_index, log_index`, [deploymentId]);
    const logs = raw.map(({ blockNumber, ...log }) => ({ ...log, blockNumber: BigInt(blockNumber) }));
    const { rows: jobs } = await client.query<Coverage["jobs"][number]>(`
      SELECT block_number::text AS height, job_kind AS kind, community_id AS community, target_id AS target,
        target_rev::text AS rev, block_hash AS hash, tx_hash AS tx, log_index AS "index", status
      FROM worker_pending_jobs WHERE deployment_id=$1
      ORDER BY block_number, job_kind COLLATE "C", log_index`, [deploymentId]);
    return { ...head, headers, ranges, logs, jobs };
  });
}

// Save deterministic observations before validation. Opaque feed tokens and
// credentials must never enter the report, including on a failed response.
export async function observeCoverage(pool: PgPool, api: string, nowMs: number, evidence: Record<string, unknown>) {
  assert.match(api, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
  const base = api + "/v1/" + deploymentId;
  const state = await readCoverage(pool);
  evidence.state = state;
  const response = await fetch(base + "/health", { redirect: "error" });
  evidence.healthStatus = response.status;
  const healthBody: unknown = await response.json();
  const feed = await fetch(base + "/feed", { redirect: "error" });
  const worker: Coverage = { ...state, feedStatus: feed.status };
  delete evidence.state;
  const validate = async () => {
    const { scanned, served, servedHash, freeze } = state;
    const blocked = freeze !== null || served === null;
    assert.equal(response.status, 200);
    const health = parseHealth(healthBody, deploymentId);
    evidence.health = health;
    assert.equal(health.scannedBlock, scanned);
    assert.equal(health.servedBlock, served);
    assert.equal(health.servedBlockHash, servedHash);
    assert.equal(health.frozen, blocked);
    assert.equal(feed.status, blocked ? 503 : 200);
    if (blocked) {
      assert.deepEqual(await feed.json(), {
        error: "unavailable", message: "Discovery unavailable.", retryable: true,
      });
    } else {
      const { snapshot } = parseFeed(await feed.json(), { deploymentId, nowMs });
      evidence.snapshot = snapshot;
      assert.equal(snapshot.blockNumber, served);
      assert.equal(snapshot.blockHash, servedHash);
      assert.equal(snapshot.evaluatedAtMs, nowMs);
    }
  };
  return { worker, validate };
}
