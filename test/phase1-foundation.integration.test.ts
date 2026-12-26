import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { keccak256, type Address, type Hex } from "viem";
import {
  parseDeploymentRegistry,
  verifyDeploymentPinsAtSafeBlock,
  type AdmittedDeploymentConfig,
} from "../packages/core/deployments.ts";
import {
  validateDiscoveryResponse,
  type ExpectedDiscoveryBinding,
  type ValidatedDeltaResponse,
} from "../packages/core/discovery.ts";
import {
  buildAuthorUrl,
  buildLiveUrl,
  buildPracticeUrls,
  buildSongUrl,
  buildVideoUrl,
  evaluateAuthorVisibility,
  evaluateCommunityEligibility,
  evaluateLiveVisibility,
  evaluateOpenDrawVisibility,
  evaluatePostVisibility,
  MAX_HNS_PROOF_AGE_SEC,
  MAX_WEB2_PROOF_AGE_SEC,
} from "../packages/core/eligibility.ts";
import {
  AggregateError,
  normalizePublicReportUrl,
  parseStrictJson,
  requireCanonicalHttpsOrigin,
  sha256Hex,
  songKeyOf,
  videoPostIdOf,
} from "../packages/core/identity.ts";
import {
  admitDeployment,
  applyCommunityConfigAndRevocationsInTx,
  applyCommunityListingChangeInTx,
  applyDiscoveryDeltaChain,
  applyPostRevisionUpdateInTx,
  applyProofAuthorityInvalidationInTx,
  applyProofVerifierRotationInTx,
  commitFencedConfigHydration,
  commitFencedHydration,
  commitScannedBlockBatch,
  commitSnapshotAttemptWithDeltaChain,
  initializeProofAuthorityBaseline,
  invalidateCommunityDiscovery,
  publishSafeStateAndResolveHolds,
  recordAdverseHold,
  recordModerationOverride,
  rollbackDeploymentToAncestor,
  stageDiscoveryDeltaPage,
  stageDiscoverySnapshotPage,
  withTransaction,
  type PgPool,
} from "../packages/db/store.ts";
import {
  buildSimulated4326Deployment,
  buildSyntheticLowStartDeployment,
  encodeDirectoryConfigPairLogs,
  openIsolatedTestDatabase,
} from "./fixtures/isolated-deployments.ts";

const COMMUNITY_A = `0x${"1".repeat(64)}` as Hex;
const COMMUNITY_B = `0x${"2".repeat(63)}b` as Hex;
const INSTALL_A = `0x${"2".repeat(64)}` as Hex;
const INSTALL_B = `0x${"2".repeat(63)}c` as Hex;
const CONFIG_HASH_A = `0x${"3".repeat(64)}` as Hex;
const CONFIG_HASH_B = `0x${"4".repeat(64)}` as Hex;
const CONFIG_HASH_C = `0x${"5".repeat(64)}` as Hex;
const SONG_POST_A = `0x${"a".repeat(64)}` as Hex;
const SONG_POST_B = `0x${"6".repeat(64)}` as Hex;
const SONG_POST_C = `0x${"b".repeat(64)}` as Hex;
const SONG_POST_Q = `0x${"7".repeat(63)}9` as Hex;
const VIDEO_UUID_A = "550e8400-e29b-41d4-a716-446655440000";
const VIDEO_UUID_OTHER = "660e8400-e29b-41d4-a716-446655440001";
const EXPECTED_SONG_KEY_A = "0x1b314f4a89c1847b945863c8e37dfe08ac4c42035d2e16f0a0f9bca2a9e2bb78" as Hex;
const EXPECTED_VIDEO_ID_A = "0x2824ade8cbafc2e2e724d9b707c75867bad891855c2d7a6c282ff37310cfd31b" as Hex;
const MANIFEST_HASH_SONG = `0x${"c".repeat(64)}` as Hex;
const ARTWORK_HASH_SONG = `0x${"d".repeat(64)}` as Hex;
const AUDIO_HASH_SONG = `0x${"e".repeat(64)}` as Hex;
const MANIFEST_HASH_VIDEO = `0x${"f".repeat(64)}` as Hex;
const LIVE_POST_A = `0x${"4".repeat(64)}` as Hex;
const LIVE_POST_ENDED = `0x${"7".repeat(64)}` as Hex;
const AUTHOR_A = `0x${"5".repeat(64)}` as Hex;
const CONTROLLER_A = `0x${"9".repeat(40)}` as Address;
const PUBLISHER_A = `0x${"8".repeat(40)}` as Address;
const VERIFIER_LOWER = "0xabcdef0123456789abcdef0123456789abcdef01" as Address;
const VERIFIER_MIXED = "0xAbCdEf0123456789AbCdEf0123456789AbCdEf01";
const VERIFIER_ROTATED = "0x1234567890abcdef1234567890abcdef12345678" as Address;
const PUBLISHER_B = `0x${"7".repeat(40)}` as Address;
const PUBLISHER_C = `0x${"6".repeat(40)}` as Address;

const NOW_MS = 1_766_660_405_000;
const GEN_1 = "b9f44d0e-3f47-4a38-8d2e-9b4f1b0a1c7d";
const GEN_2 = "c8e55e1f-4a58-4b49-9e3f-0c5a2c1b2d8e";
const GEN_3 = "d7f66f20-5b69-4c5a-af40-1d6b3d2c3e9f";

function encodeWire(obj: unknown): string {
  return JSON.stringify(obj);
}

async function expectPgErrorCode(fn: () => Promise<unknown>, expectedCode: string): Promise<void> {
  await assert.rejects(fn, (err: unknown) => {
    const code = (err as { code?: string })?.code;
    assert.equal(code, expectedCode, `Expected PostgreSQL code ${expectedCode}, got ${String(code)}`);
    return true;
  });
}

async function resetDeploymentProjectionForFixture(pool: PgPool, deploymentId: string): Promise<void> {
  await withTransaction(pool, async (client) => {
    await client.query(`DELETE FROM publisher_revocations WHERE deployment_id = $1`, [deploymentId]);
    await client.query(`DELETE FROM post_revisions WHERE deployment_id = $1`, [deploymentId]);
    await client.query(`DELETE FROM posts WHERE deployment_id = $1`, [deploymentId]);
    await client.query(`DELETE FROM config_revisions WHERE deployment_id = $1`, [deploymentId]);
    await client.query(`DELETE FROM projection_applied_events WHERE deployment_id = $1`, [deploymentId]);
    await client.query(`DELETE FROM raw_logs WHERE deployment_id = $1`, [deploymentId]);
    await client.query(`DELETE FROM scan_ranges WHERE deployment_id = $1`, [deploymentId]);
  });
}

async function insertEncodedDirectoryConfigPair(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly directoryAddress: Address;
    readonly blockNumber: bigint;
    readonly blockHash: Hex;
    readonly parentHash: Hex;
    readonly txHash: Hex;
    readonly txIndex: number;
    readonly originLogIndex?: number;
    readonly configLogIndex?: number;
    readonly communityId: Hex;
    readonly configRevision: bigint;
    readonly controller: Address;
    readonly publisher: Address;
    readonly manifestSha256: Hex;
    readonly manifestUri: string;
    readonly originSha256: Hex | null;
    readonly originRevision: bigint;
    readonly controllerRevision: bigint;
  },
): Promise<void> {
  const encoded = encodeDirectoryConfigPairLogs(input);
  const originIdx = input.originLogIndex ?? 0;
  const configIdx = input.configLogIndex ?? 1;
  await pool.query(
    `INSERT INTO raw_logs (
       deployment_id, contract_address, block_hash, tx_hash, log_index,
       block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical
     ) VALUES
       ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,TRUE),
       ($1,$2,$3,$4,$12,$6,$7,$8,$13,$14::jsonb,$15,TRUE)`,
    [
      input.deploymentId,
      input.directoryAddress,
      input.blockHash,
      input.txHash,
      originIdx,
      input.blockNumber.toString(),
      input.parentHash,
      input.txIndex,
      encoded.origin.topic0,
      JSON.stringify(encoded.origin.topicsJson),
      encoded.origin.dataHex,
      configIdx,
      encoded.config.topic0,
      JSON.stringify(encoded.config.topicsJson),
      encoded.config.dataHex,
    ],
  );
}

test("Phase 1 foundation integration suite against isolated PostgreSQL 17 schema", async (t) => {
  // Refuse unqualified DB targets and missing opt-in; prove per-run schema cleanup preserves public tables.
  await assert.rejects(
    () => openIsolatedTestDatabase("postgres://pirate:pw@127.0.0.1:5432/production_db", "1"),
    (err: unknown) => err instanceof AggregateError && err.code === "unqualified_test_database",
  );
  await assert.rejects(
    () => openIsolatedTestDatabase("postgres://pirate:pw@127.0.0.1:5432/pirate_aggregate_test", "0"),
    (err: unknown) => err instanceof AggregateError && err.code === "test_database_opt_in_required",
  );

  const env = await openIsolatedTestDatabase(process.env.DATABASE_URL);
  const canaryTable = `public.canary_${randomUUID().replace(/-/g, "")}`;
  await env.adminPool.query(`CREATE TABLE ${canaryTable} (id INTEGER PRIMARY KEY)`);
  await env.adminPool.query(`INSERT INTO ${canaryTable} VALUES (42)`);

  const spRes = await env.pool.query<{ search_path: string }>(`SHOW search_path`);
  assert.equal(spRes.rows[0]?.search_path, env.schemaName);
  const probeEnv = await openIsolatedTestDatabase(process.env.DATABASE_URL);
  const probeSchemaName = probeEnv.schemaName;
  assert.notEqual(probeSchemaName, env.schemaName);
  await probeEnv.close();
  const droppedCheck = await env.adminPool.query(
    `SELECT 1 FROM information_schema.schemata WHERE schema_name = $1`,
    [probeSchemaName],
  );
  assert.equal(droppedCheck.rowCount, 0, "Closed isolated test schema must be removed");
  const canaryAfterProbeClose = await env.adminPool.query<{ id: number }>(`SELECT id FROM ${canaryTable}`);
  assert.equal(canaryAfterProbeClose.rows[0]?.id, 42, "Pre-existing public table must survive schema close");

  t.after(async () => {
    try {
      const check = await env.adminPool.query<{ id: number }>(`SELECT id FROM ${canaryTable}`);
      assert.equal(check.rows[0]?.id, 42, "Pre-existing public table must survive full integration suite");
    } finally {
      await env.adminPool.query(`DROP TABLE IF EXISTS ${canaryTable}`).catch(() => {});
      await env.close();
    }
  });

  const { pool } = env;
  const registryText = await readFile(
    new URL("../config/deployments.v1.json", import.meta.url),
    "utf8",
  );
  const registry = parseDeploymentRegistry(registryText);
  const dep6343 = registry.deployments[0] as AdmittedDeploymentConfig;
  const dep4326Test = buildSimulated4326Deployment(dep6343);
  const depLowTest = buildSyntheticLowStartDeployment(dep6343, 98n);

  await t.test("1. Strict JSON, reportUrl/origin parity, production 4326 guard, and immutable pin readmission", async () => {
    assert.throws(
      () => parseStrictJson('{"a":1,"\\u0061":2}'),
      (err: unknown) => err instanceof AggregateError && err.code === "duplicate_json_key",
    );
    assert.throws(
      () => parseStrictJson(new Uint8Array([0xff, 0xfe, 0xfd])),
      (err: unknown) => err instanceof AggregateError && err.code === "invalid_json",
    );
    assert.throws(
      () => parseStrictJson('{"a":"\\z"}'),
      (err: unknown) => err instanceof AggregateError && err.code === "invalid_json",
    );
    assert.throws(
      () => parseStrictJson({ pre: "parsed" } as unknown as string),
      (err: unknown) => err instanceof AggregateError && err.code === "invalid_raw_json_input",
    );

    assert.equal(
      normalizePublicReportUrl("https://Community-A.Example.Invalid/report/abuse"),
      "https://community-a.example.invalid/report/abuse",
    );
    assert.equal(normalizePublicReportUrl("https://Example.Invalid"), "https://example.invalid/");
    assert.equal(normalizePublicReportUrl("https://example.invalid:443/report"), "https://example.invalid/report");
    const maxLenPath = `https://example.invalid/${"a".repeat(2048 - "https://example.invalid/".length)}`;
    assert.equal(normalizePublicReportUrl(maxLenPath).length, 2048);
    for (const bad of [
      "mailto:ops@community-a.example.invalid",
      "https://community-a.example.invalid/report?x=1",
      "https://community-a.example.invalid/report?",
      "https://community-a.example.invalid/report#frag",
      "https://community-a.example.invalid/report#",
      "https://user@community-a.example.invalid/report",
      "https://community-a.example.invalid/../secret",
      "https://community-a.example.invalid/./report",
      "https://127.0.0.1/report",
      "https://localhost/report",
      `${maxLenPath}a`,
    ]) {
      assert.throws(
        () => normalizePublicReportUrl(bad),
        (err: unknown) => err instanceof AggregateError && err.code === "invalid_report_url",
      );
    }

    assert.equal(requireCanonicalHttpsOrigin("https://community-a.example.invalid"), "https://community-a.example.invalid");
    for (const badOrigin of [
      "https://community-a.example.invalid:8443",
      "https://community-a.example.invalid:443",
      "https://community-a.example.invalid/",
      "https://Community-A.Example.Invalid",
      "https://127.0.0.1",
      "https://localhost",
    ]) {
      assert.throws(
        () => requireCanonicalHttpsOrigin(badOrigin),
        (err: unknown) => err instanceof AggregateError && err.code === "invalid_origin",
      );
    }

    const rawObj = JSON.parse(registryText) as { schema: string; deployments: Record<string, unknown>[] };
    assert.throws(
      () =>
        parseDeploymentRegistry(
          encodeWire({
            schema: rawObj.schema,
            deployments: [{ ...rawObj.deployments[0], deploymentId: "megaeth-4326-v1", chainId: 4326, isTestnet: false }],
          }),
        ),
      (err: unknown) => err instanceof AggregateError && err.code === "unauthorized_chain_enabled",
    );
    assert.throws(
      () =>
        parseDeploymentRegistry(
          encodeWire({
            schema: rawObj.schema,
            deployments: [{ ...rawObj.deployments[0], isTestnet: false }],
          }),
        ),
      (err: unknown) => err instanceof AggregateError && err.code === "invalid_network_classification",
    );
    assert.throws(
      () =>
        parseDeploymentRegistry(
          encodeWire({
            schema: rawObj.schema,
            deployments: [{ ...rawObj.deployments[0], networkLabel: "MegaETH Mainnet" }],
          }),
        ),
      (err: unknown) => err instanceof AggregateError && err.code === "invalid_network_label",
    );
    for (const field of [
      { maxSafeBlockAgeSeconds: 601 },
      { maxWatcherStaleSeconds: 31 },
      { maxLocalGrantAgeSeconds: 31 },
    ]) {
      assert.throws(
        () =>
          parseDeploymentRegistry(
            encodeWire({
              schema: rawObj.schema,
              deployments: [{ ...rawObj.deployments[0], ...field }],
            }),
          ),
        (err: unknown) => err instanceof AggregateError && err.code === "invalid_integer",
      );
    }

    assert.equal(
      songKeyOf({ chainId: 6343, posts: dep6343.posts.address, communityId: COMMUNITY_A, postId: SONG_POST_A }),
      EXPECTED_SONG_KEY_A,
    );
    assert.equal(videoPostIdOf(COMMUNITY_A, VIDEO_UUID_A), EXPECTED_VIDEO_ID_A);

    const dirCode = "0x60016002" as Hex;
    const postsCode = "0x60036004" as Hex;
    const abiJson = '{"abi":"synthetic"}';
    const syntheticDep: AdmittedDeploymentConfig = {
      ...dep6343,
      directory: { ...dep6343.directory, runtimeHash: keccak256(dirCode), abiSha256: sha256Hex(abiJson) },
      posts: { ...dep6343.posts, runtimeHash: keccak256(postsCode) },
    };
    await verifyDeploymentPinsAtSafeBlock(syntheticDep, 38_184_649n, {
      getChainId: async () => 6343,
      getBlockHash: async (n: bigint) => (n === 0n ? dep6343.genesisHash : null),
      getCodeAt: async (addr: Address, block: bigint) =>
        addr === dep6343.directory.address
          ? block < dep6343.directory.deploymentBlock ? ("0x" as Hex) : dirCode
          : block < dep6343.posts.deploymentBlock ? ("0x" as Hex) : postsCode,
      getPostsDirectoryAt: async () => dep6343.directory.address,
      getDirectoryCompactAbiJson: () => abiJson,
    });

    await admitDeployment(pool, dep6343);
    await admitDeployment(pool, dep4326Test);
    await admitDeployment(pool, depLowTest);
    await assert.rejects(
      () => admitDeployment(pool, { ...dep6343, posts: { ...dep6343.posts, address: CONTROLLER_A } }),
      (err: unknown) => err instanceof AggregateError && err.code === "deployment_pin_mismatch",
    );
    const frozen = await pool.query<{ freeze_reason: string | null }>(
      `SELECT freeze_reason FROM deployments WHERE deployment_id = $1`,
      [dep6343.deploymentId],
    );
    assert.equal(frozen.rows[0]?.freeze_reason, "deployment_pin_mismatch");
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [dep6343.deploymentId]);
  });

  await t.test("2. SQL constraints, atomic reduction + hold clearance, refusal before reduction, and backward-head rejection", async () => {
    // Seed existing listed community on all three test deployments before testing delisting holds (R2 Finding 3).
    for (const dep of [dep6343, dep4326Test, depLowTest]) {
      await pool.query(
        `INSERT INTO communities (
           deployment_id, community_id, community_key, installation_id, controller, publisher,
           origin_url, origin_sha256, origin_revision, controller_revision, config_revision,
           config_sha256, listed_at_block, listing_revision, web2_verified_at_block,
           web2_revision, web2_accepted_gen, web2_observed_at, web2_valid_until, policy_state
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,1,4,$9,TRUE,1,TRUE,1,1,1766600000,1767200000,'ok')`,
        [
          dep.deploymentId,
          COMMUNITY_A,
          `0x${"7".repeat(64)}`,
          INSTALL_A,
          CONTROLLER_A,
          PUBLISHER_A,
          "https://community-a.example.invalid",
          sha256Hex("https://community-a.example.invalid"),
          CONFIG_HASH_A,
        ],
      );
    }

    await expectPgErrorCode(
      () =>
        pool.query(
          `UPDATE deployments SET served_block = 100, served_block_hash = $2, served_block_ts = 1766660390 WHERE deployment_id = $1`,
          [depLowTest.deploymentId, `0x${"7".repeat(64)}`],
        ),
      "23514",
    );
    await expectPgErrorCode(
      () =>
        pool.query(
          `UPDATE deployments SET scanned_block = 100, scanned_block_hash = NULL WHERE deployment_id = $1`,
          [depLowTest.deploymentId],
        ),
      "23514",
    );
    await expectPgErrorCode(
      () =>
        recordAdverseHold(pool, {
          deploymentId: depLowTest.deploymentId,
          scopeKind: "proof_type",
          proofType: null,
          reasonCode: "missing_type",
          observedBlockNumber: 105n,
          observedBlockHash: `0x${"5".repeat(64)}` as Hex,
          logIdentity: "bad:0",
        }),
      "23514",
    );

    const blobSha = `0x${"b".repeat(64)}` as Hex;
    const wrongSha = `0x${"d".repeat(64)}` as Hex;
    await pool.query(
      `INSERT INTO blob_objects (storage_key, sha256, cid, media_type, byte_length, storage_path)
       VALUES ('obj-1', $1, 'bafy1', 'audio/mpeg', 100, '/cache/obj-1')`,
      [blobSha],
    );
    await expectPgErrorCode(
      () =>
        pool.query(
          `INSERT INTO blob_refs (deployment_id, community_id, owner_kind, owner_id, owner_rev, sha256, storage_key)
           VALUES ($1,$2,'audio',$3,1,$4,'obj-1')`,
          [depLowTest.deploymentId, COMMUNITY_A, SONG_POST_A, wrongSha],
        ),
      "23503",
    );

    const h = (n: number) => `0x${"1".repeat(62)}${n.toString(16).padStart(2, "0")}` as Hex;
    const orphanH105 = `0x${"e".repeat(64)}` as Hex;
    for (let b = 98; b <= 111; b++) {
      await pool.query(
        `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp)
         VALUES ($1,$2,$3,$4,$5)`,
        [depLowTest.deploymentId, b, h(b), b === 98 ? `0x${"0".repeat(64)}` : h(b - 1), 1_766_660_300 + b],
      );
    }
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
       VALUES
         ($1,$2,98,111,$3,$4,19,TRUE),
         ($1,$5,98,111,$3,$4,8,TRUE)`,
      [depLowTest.deploymentId, depLowTest.directory.address, h(98), h(111), depLowTest.posts.address],
    );
    await pool.query(
      `UPDATE deployments SET scanned_block = 111, scanned_block_hash = $2 WHERE deployment_id = $1`,
      [depLowTest.deploymentId, h(111)],
    );
    const txPostARev1 = `0x${"1".repeat(63)}a` as Hex;
    const txPostBRev1 = `0x${"1".repeat(63)}b` as Hex;
    const txPostQRev1 = `0x${"1".repeat(63)}c` as Hex;
    const txApplied = `0x${"9".repeat(64)}` as Hex;
    const txDelist2 = `0x${"8".repeat(64)}` as Hex;
    const txRelist104 = `0x${"6".repeat(64)}` as Hex;
    const txRelist106 = `0x${"7".repeat(64)}` as Hex;
    const txWeb2Inv = `0x${"5".repeat(64)}` as Hex;
    const txWeb2Rot = `0x${"5".repeat(63)}1` as Hex;
    const txPostRev2 = `0x${"4".repeat(64)}` as Hex;
    const txUnsupported = `0x${"3".repeat(64)}` as Hex;
    const txPostRev3 = `0x${"2".repeat(64)}` as Hex;
    const txSongBRev2 = `0x${"1".repeat(64)}` as Hex;
    const txSongCRev1 = `0x${"1".repeat(63)}d` as Hex;
    const txSongQRev2 = `0x${"1".repeat(63)}e` as Hex;
    const txCfgRev5 = `0x${"2".repeat(63)}5` as Hex;
    const txCfgRev6 = `0x${"2".repeat(63)}6` as Hex;
    const txCfgRev7 = `0x${"2".repeat(63)}7` as Hex;
    const txCfgBMulti109 = `0x${"2".repeat(63)}8` as Hex;
    const txCfgBOrigin4 = `0x${"2".repeat(63)}a` as Hex;
    const cfg5Bytes = Buffer.from('{"cfg":"a5"}', "utf8");
    const cfg6Bytes = Buffer.from('{"cfg":"a6"}', "utf8");
    const cfg7Bytes = Buffer.from('{"cfg":"a7"}', "utf8");
    const cfgB2Bytes = Buffer.from('{"cfg":"b2"}', "utf8");
    const cfgB3Bytes = Buffer.from('{"cfg":"b3"}', "utf8");
    const cfgB4Bytes = Buffer.from('{"cfg":"b4-new-origin"}', "utf8");
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex)
       VALUES
         ($1,$11,$18,$19,0,100,$20,0,$6,'[]'::jsonb,'0x'),
         ($1,$11,$18,$21,0,100,$20,1,$6,'[]'::jsonb,'0x'),
         ($1,$11,$18,$22,0,100,$20,2,$6,'[]'::jsonb,'0x'),
         ($1,$2,$3,$4,0,104,$5,0,$6,'[]'::jsonb,'0x'),
         ($1,$2,$7,$8,0,105,$3,0,$6,'[]'::jsonb,'0x'),
         ($1,$2,$7,$9,0,105,$3,1,$6,'[]'::jsonb,'0x'),
         ($1,$2,$7,$10,0,105,$3,2,$6,'[]'::jsonb,'0x'),
         ($1,$11,$7,$12,0,105,$3,3,$6,'[]'::jsonb,'0x'),
         ($1,$2,$7,$13,0,105,$3,4,$6,'[]'::jsonb,'0x'),
         ($1,$2,$7,$23,0,105,$3,5,$6,'[]'::jsonb,'0x'),
         ($1,$2,$14,$15,0,106,$7,0,$6,'[]'::jsonb,'0x'),
         ($1,$11,$14,$16,0,106,$7,1,$6,'[]'::jsonb,'0x'),
         ($1,$11,$14,$17,0,106,$7,2,$6,'[]'::jsonb,'0x'),
         ($1,$11,$14,$24,0,106,$7,3,$6,'[]'::jsonb,'0x'),
         ($1,$11,$25,$26,0,107,$14,0,$6,'[]'::jsonb,'0x')`,
      [
        depLowTest.deploymentId,
        depLowTest.directory.address,
        h(104),
        txRelist104,
        h(103),
        `0x${"a".repeat(64)}`,
        h(105),
        txApplied,
        txDelist2,
        txWeb2Inv,
        depLowTest.posts.address,
        txPostRev2,
        txUnsupported,
        h(106),
        txRelist106,
        txPostRev3,
        txSongBRev2,
        h(100),
        txPostARev1,
        h(99),
        txPostBRev1,
        txPostQRev1,
        txWeb2Rot,
        txSongCRev1,
        h(107),
        txSongQRev2,
      ],
    );
    // Insert genuine ABI-encoded CommunityDirectoryV3 OriginConfigured (first) + ConfigurationPublished (second) pairs.
    const originShaCommATest2 = sha256Hex("https://community-a.example.invalid");
    const originShaCommBTest2 = sha256Hex("https://community-b.example.invalid");
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: depLowTest.deploymentId,
      directoryAddress: depLowTest.directory.address,
      blockNumber: 107n,
      blockHash: h(107),
      parentHash: h(106),
      txHash: txCfgRev5,
      txIndex: 1,
      communityId: COMMUNITY_A,
      configRevision: 5n,
      controller: CONTROLLER_A,
      publisher: PUBLISHER_B,
      manifestSha256: sha256Hex(cfg5Bytes),
      manifestUri: "ipfs://bafy-cfg5",
      originSha256: originShaCommATest2,
      originRevision: 1n,
      controllerRevision: 1n,
    });
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: depLowTest.deploymentId,
      directoryAddress: depLowTest.directory.address,
      blockNumber: 108n,
      blockHash: h(108),
      parentHash: h(107),
      txHash: txCfgRev6,
      txIndex: 0,
      communityId: COMMUNITY_A,
      configRevision: 6n,
      controller: CONTROLLER_A,
      publisher: PUBLISHER_B,
      manifestSha256: sha256Hex(cfg6Bytes),
      manifestUri: "ipfs://bafy-cfg6",
      originSha256: originShaCommATest2,
      originRevision: 1n,
      controllerRevision: 1n,
    });
    // Multi-pair receipt at block 109 (rev 2 at logs 0,1 and rev 3 at logs 2,3) to exercise crossed-pair rejection!
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: depLowTest.deploymentId,
      directoryAddress: depLowTest.directory.address,
      blockNumber: 109n,
      blockHash: h(109),
      parentHash: h(108),
      txHash: txCfgBMulti109,
      txIndex: 0,
      originLogIndex: 0,
      configLogIndex: 1,
      communityId: COMMUNITY_B,
      configRevision: 2n,
      controller: CONTROLLER_A,
      publisher: PUBLISHER_A,
      manifestSha256: sha256Hex(cfgB2Bytes),
      manifestUri: "ipfs://bafy-b2",
      originSha256: originShaCommBTest2,
      originRevision: 1n,
      controllerRevision: 1n,
    });
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: depLowTest.deploymentId,
      directoryAddress: depLowTest.directory.address,
      blockNumber: 109n,
      blockHash: h(109),
      parentHash: h(108),
      txHash: txCfgBMulti109,
      txIndex: 0,
      originLogIndex: 2,
      configLogIndex: 3,
      communityId: COMMUNITY_B,
      configRevision: 3n,
      controller: CONTROLLER_A,
      publisher: PUBLISHER_B,
      manifestSha256: sha256Hex(cfgB3Bytes),
      manifestUri: "ipfs://bafy-b3",
      originSha256: originShaCommBTest2,
      originRevision: 1n,
      controllerRevision: 1n,
    });
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: depLowTest.deploymentId,
      directoryAddress: depLowTest.directory.address,
      blockNumber: 110n,
      blockHash: h(110),
      parentHash: h(109),
      txHash: txCfgBOrigin4,
      txIndex: 0,
      communityId: COMMUNITY_B,
      configRevision: 4n,
      controller: CONTROLLER_A,
      publisher: PUBLISHER_B,
      manifestSha256: sha256Hex(cfgB4Bytes),
      manifestUri: "ipfs://bafy-b4",
      originSha256: sha256Hex("https://community-b-new.example.invalid"),
      originRevision: 2n,
      controllerRevision: 1n,
    });
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: depLowTest.deploymentId,
      directoryAddress: depLowTest.directory.address,
      blockNumber: 111n,
      blockHash: h(111),
      parentHash: h(110),
      txHash: txCfgRev7,
      txIndex: 0,
      communityId: COMMUNITY_A,
      configRevision: 7n,
      controller: CONTROLLER_A,
      publisher: PUBLISHER_B,
      manifestSha256: sha256Hex(cfg7Bytes),
      manifestUri: "ipfs://bafy-cfg7",
      originSha256: originShaCommATest2,
      originRevision: 1n,
      controllerRevision: 1n,
    });

    // Seed baseline proof authority (gen 1 at block 100), contiguous config_revisions 1..4 for COMMUNITY_A,
    // sibling COMMUNITY_B (config_revision=1) for isolation tests, and existing songs.
    await initializeProofAuthorityBaseline(pool, {
      deploymentId: depLowTest.deploymentId,
      proofType: "web2",
      verifier: CONTROLLER_A,
      generation: 1n,
      invalidatedAtSec: 1_766_600_000,
      blockNumber: 100n,
    });
    await pool.query(
      `INSERT INTO communities (
         deployment_id, community_id, community_key, installation_id, controller, publisher,
         origin_url, origin_sha256, origin_revision, controller_revision, config_revision,
         config_sha256, listed_at_block, listing_revision, web2_verified_at_block,
         web2_revision, web2_accepted_gen, web2_observed_at, web2_valid_until, policy_state
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,1,1,$9,TRUE,1,TRUE,1,1,1766600000,1767200000,'ok')`,
      [
        depLowTest.deploymentId,
        COMMUNITY_B,
        `0x${"8".repeat(64)}`,
        INSTALL_B,
        CONTROLLER_A,
        PUBLISHER_A,
        "https://community-b.example.invalid",
        sha256Hex("https://community-b.example.invalid"),
        sha256Hex('{"cfg":"b1"}'),
      ],
    );
    for (const cfgRev of [1, 2, 3, 4]) {
      await pool.query(
        `INSERT INTO config_revisions (
           deployment_id, community_id, config_revision, block_number, block_hash, tx_hash,
           tx_index, log_index, publisher, controller, origin_url, origin_sha256,
           origin_revision, controller_revision, manifest_uri, manifest_sha256,
           raw_manifest_bytes, validation_state
         ) VALUES ($1,$2,$3,100,$4,$5,0,$6,$7,$8,'https://community-a.example.invalid',$9,1,1,$10,$11,'\\x7b7d','ok')`,
        [
          depLowTest.deploymentId,
          COMMUNITY_A,
          cfgRev,
          h(100),
          txRelist104,
          cfgRev,
          PUBLISHER_A,
          CONTROLLER_A,
          sha256Hex("https://community-a.example.invalid"),
          `ipfs://bafy-a${cfgRev}`,
          cfgRev === 4 ? CONFIG_HASH_A : sha256Hex(`{"cfg":"a${cfgRev}"}`),
        ],
      );
    }
    await pool.query(
      `INSERT INTO config_revisions (
         deployment_id, community_id, config_revision, block_number, block_hash, tx_hash,
         tx_index, log_index, publisher, controller, origin_url, origin_sha256,
         origin_revision, controller_revision, manifest_uri, manifest_sha256,
         raw_manifest_bytes, validation_state
       ) VALUES ($1,$2,1,100,$3,$4,0,10,$5,$6,'https://community-b.example.invalid',$7,1,1,'ipfs://bafy-b1',$8,$9,'ok')`,
      [
        depLowTest.deploymentId,
        COMMUNITY_B,
        h(100),
        txRelist104,
        PUBLISHER_A,
        CONTROLLER_A,
        sha256Hex("https://community-b.example.invalid"),
        sha256Hex('{"cfg":"b1"}'),
        Buffer.from('{"cfg":"b1"}', "utf8"),
      ],
    );
    const songKeyBTest2 = songKeyOf({ chainId: 6343, posts: depLowTest.posts.address, communityId: COMMUNITY_A, postId: SONG_POST_B });
    const songKeyCTest2 = songKeyOf({ chainId: 6343, posts: depLowTest.posts.address, communityId: COMMUNITY_A, postId: SONG_POST_C });
    const songKeyQTest2 = songKeyOf({ chainId: 6343, posts: depLowTest.posts.address, communityId: COMMUNITY_A, postId: SONG_POST_Q });
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO posts (
           deployment_id, community_id, post_id, song_key, author_id, kind,
           chain_latest_rev, displayed_rev, recovery_state, first_block_number,
           first_tx_index, first_log_index, first_block_ts
         ) VALUES
           ($1,$2,$3,$4,$5,'song',1,1,'ok',100,0,0,1766660400),
           ($1,$2,$6,$7,$5,'song',1,1,'ok',100,1,0,1766660400),
           ($1,$2,$8,$9,$5,'song',1,NULL,'pending',106,3,0,1766660406),
           ($1,$2,$10,$11,$5,'song',1,1,'ok',100,2,0,1766660400)`,
        [
          depLowTest.deploymentId,
          COMMUNITY_A,
          SONG_POST_A,
          EXPECTED_SONG_KEY_A,
          AUTHOR_A,
          SONG_POST_B,
          songKeyBTest2,
          SONG_POST_C,
          songKeyCTest2,
          SONG_POST_Q,
          songKeyQTest2,
        ],
      );
      await client.query(
        `INSERT INTO post_revisions (
           deployment_id, community_id, post_id, revision, config_revision, block_number,
           block_hash, tx_hash, tx_index, log_index, manifest_uri, manifest_sha256, hydration_state
         ) VALUES
           ($1,$2,$3,1,1,100,$4,$5,0,0,'ipfs://bafy-r1',$6,'ok'),
           ($1,$2,$3,2,1,105,$7,$8,3,0,'ipfs://bafy-r2',$9,'pending'),
           ($1,$2,$3,3,1,106,$10,$11,1,0,'ipfs://bafy-r3',$12,'pending'),
           ($1,$2,$13,1,1,100,$4,$14,1,0,'ipfs://bafy-b1',$6,'ok'),
           ($1,$2,$13,2,1,106,$10,$15,2,0,'ipfs://bafy-b2',$9,'ok'),
           ($1,$2,$16,1,1,106,$10,$17,3,0,'ipfs://bafy-c1',$6,'pending'),
           ($1,$2,$18,1,1,100,$4,$19,2,0,'ipfs://bafy-q1',$6,'ok'),
           ($1,$2,$18,2,1,107,$20,$21,0,0,'ipfs://bafy-q2',$9,'pending')`,
        [
          depLowTest.deploymentId,
          COMMUNITY_A,
          SONG_POST_A,
          h(100),
          txPostARev1,
          MANIFEST_HASH_SONG,
          h(105),
          txPostRev2,
          ARTWORK_HASH_SONG,
          h(106),
          txPostRev3,
          AUDIO_HASH_SONG,
          SONG_POST_B,
          txPostBRev1,
          txSongBRev2,
          SONG_POST_C,
          txSongCRev1,
          SONG_POST_Q,
          txPostQRev1,
          h(107),
          txSongQRev2,
        ],
      );
      // Record canonical applied checkpoints for the baseline block-100 rev-1 songs.
      await client.query(
        `INSERT INTO projection_applied_events (
           deployment_id, contract_address, block_hash, tx_hash, log_index,
           block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
         ) VALUES
           ($1,$2,$3,$4,0,100,0,'post_revision_applied',$5,$6,'{"revision":"1"}'::jsonb,0),
           ($1,$2,$3,$7,0,100,1,'post_revision_applied',$5,$8,'{"revision":"1"}'::jsonb,0),
           ($1,$2,$3,$9,0,100,2,'post_revision_applied',$5,$10,'{"revision":"1"}'::jsonb,0)`,
        [
          depLowTest.deploymentId,
          depLowTest.posts.address,
          h(100),
          txPostARev1,
          COMMUNITY_A,
          SONG_POST_A,
          txPostBRev1,
          SONG_POST_B,
          txPostQRev1,
          SONG_POST_Q,
        ],
      );
    });

    const holdApplied = await recordAdverseHold(pool, {
      deploymentId: depLowTest.deploymentId,
      scopeKind: "community",
      communityId: COMMUNITY_A,
      reasonCode: "delist_tip",
      observedBlockNumber: 105n,
      observedBlockHash: h(105),
      logIdentity: `${txApplied}:0`,
    });
    const holdDup = await recordAdverseHold(pool, {
      deploymentId: depLowTest.deploymentId,
      scopeKind: "community",
      communityId: COMMUNITY_A,
      reasonCode: "delist_tip",
      observedBlockNumber: 105n,
      observedBlockHash: h(105),
      logIdentity: `${txApplied}:0`,
    });
    assert.equal(holdDup.created, false);
    assert.equal(holdDup.holdId, holdApplied.holdId);

    const holdOrphan = await recordAdverseHold(pool, {
      deploymentId: depLowTest.deploymentId,
      scopeKind: "proof_type",
      proofType: "web2",
      reasonCode: "web2_invalidated",
      observedBlockNumber: 105n,
      observedBlockHash: orphanH105,
      logIdentity: "orphan:0",
    });
    const holdGlobalWeb2 = await recordAdverseHold(pool, {
      deploymentId: depLowTest.deploymentId,
      scopeKind: "proof_type",
      proofType: "web2",
      reasonCode: "web2_invalidated",
      observedBlockNumber: 105n,
      observedBlockHash: h(105),
      logIdentity: `${txWeb2Inv}:0`,
    });
    const holdPostRev2 = await recordAdverseHold(pool, {
      deploymentId: depLowTest.deploymentId,
      scopeKind: "post",
      communityId: COMMUNITY_A,
      targetId: SONG_POST_A,
      reasonCode: "post_update_tip",
      observedBlockNumber: 105n,
      observedBlockHash: h(105),
      logIdentity: `${txPostRev2}:0`,
    });
    const holdUnresolved = await recordAdverseHold(pool, {
      deploymentId: depLowTest.deploymentId,
      scopeKind: "post",
      communityId: COMMUNITY_A,
      targetId: SONG_POST_A,
      reasonCode: "post_update_tip",
      observedBlockNumber: 105n,
      observedBlockHash: h(105),
      logIdentity: "unresolved:1",
    });

    // R4 Blocking 2: global proof invalidation hold with unchanged authority and post hold with unchanged rev 1 MUST fail!
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: 0n,
          safeBlockNumber: 105n,
          safeBlockHash: h(105),
          resolutions: [
            {
              holdId: holdGlobalWeb2.holdId,
              outcome: "applied",
              contractAddress: depLowTest.directory.address,
              txHash: txWeb2Inv,
              logIndex: 0,
            },
          ],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "hold_event_not_reduced",
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: 0n,
          safeBlockNumber: 105n,
          safeBlockHash: h(105),
          resolutions: [
            {
              holdId: holdPostRev2.holdId,
              outcome: "applied",
              contractAddress: depLowTest.posts.address,
              txHash: txPostRev2,
              logIndex: 0,
            },
          ],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "hold_event_not_reduced",
    );
    // Even if a mismatched checkpoint kind is manually planted in projection_applied_events without updating proof_authorities / posts, refusal holds!
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: 0n,
          safeBlockNumber: 105n,
          safeBlockHash: h(105),
          applyReduction: async (ctx) => {
            await ctx.client.query(
              `INSERT INTO projection_applied_events (
                 deployment_id, contract_address, block_hash, tx_hash, log_index,
                 block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
               ) VALUES ($1,$2,$3,$4,0,105,2,'community_config_updated',NULL,'web2','{}'::jsonb,0)`,
              [ctx.deploymentId, ctx.directoryAddress, h(105), txWeb2Inv],
            );
          },
          resolutions: [
            {
              holdId: holdGlobalWeb2.holdId,
              outcome: "applied",
              contractAddress: depLowTest.directory.address,
              txHash: txWeb2Inv,
              logIndex: 0,
            },
          ],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "hold_projection_not_applied",
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: 0n,
          safeBlockNumber: 105n,
          safeBlockHash: h(105),
          applyReduction: async (ctx) => {
            await ctx.client.query(
              `INSERT INTO projection_applied_events (
                 deployment_id, contract_address, block_hash, tx_hash, log_index,
                 block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
               ) VALUES ($1,$2,$3,$4,0,105,3,'post_revision_applied',$5,$6,'{"revision":"2"}'::jsonb,0)`,
              [ctx.deploymentId, ctx.postsAddress, h(105), txPostRev2, COMMUNITY_A, SONG_POST_A],
            );
          },
          resolutions: [
            {
              holdId: holdPostRev2.holdId,
              outcome: "applied",
              contractAddress: depLowTest.posts.address,
              txHash: txPostRev2,
              logIndex: 0,
            },
          ],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "hold_projection_not_applied",
    );

    // Unsupported hold combination rejected cleanly.
    const holdUnsupported = await recordAdverseHold(pool, {
      deploymentId: depLowTest.deploymentId,
      scopeKind: "deployment",
      reasonCode: "custom_unimplemented",
      observedBlockNumber: 105n,
      observedBlockHash: h(105),
      logIdentity: `${txUnsupported}:0`,
    });
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: 0n,
          safeBlockNumber: 105n,
          safeBlockHash: h(105),
          applyReduction: async (ctx) => {
            await ctx.client.query(
              `INSERT INTO projection_applied_events (
                 deployment_id, contract_address, block_hash, tx_hash, log_index,
                 block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
               ) VALUES ($1,$2,$3,$4,0,105,4,'community_config_updated',NULL,NULL,'{}'::jsonb,0)`,
              [ctx.deploymentId, ctx.directoryAddress, h(105), txUnsupported],
            );
          },
          resolutions: [
            {
              holdId: holdUnsupported.holdId,
              outcome: "applied",
              contractAddress: depLowTest.directory.address,
              txHash: txUnsupported,
              logIndex: 0,
            },
          ],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "unsupported_hold_resolution",
    );
    await pool.query(`DELETE FROM adverse_holds WHERE hold_id = $1`, [holdUnsupported.holdId]);

    // Refusal before reduction on delist_tip + earlier block-104 relist cannot justify still-listed community at block 106.
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: 0n,
          safeBlockNumber: 105n,
          safeBlockHash: h(105),
          resolutions: [
            {
              holdId: holdApplied.holdId,
              outcome: "applied",
              contractAddress: depLowTest.directory.address,
              txHash: txApplied,
              logIndex: 0,
            },
          ],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "hold_event_not_reduced",
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: 0n,
          safeBlockNumber: 106n,
          safeBlockHash: h(106),
          applyReduction: async (ctx) => {
            await applyCommunityListingChangeInTx(ctx, {
              blockHash: h(105),
              txHash: txApplied,
              logIndex: 0,
              blockNumber: 105n,
              communityId: COMMUNITY_A,
              listed: false,
              listingRevision: 2n,
            });
            // R4 High 3: out-of-order replay of block 104 after block 105 is rejected!
            await applyCommunityListingChangeInTx(ctx, {
              blockHash: h(104),
              txHash: txRelist104,
              logIndex: 0,
              blockNumber: 104n,
              communityId: COMMUNITY_A,
              listed: true,
              listingRevision: 3n,
            });
          },
          resolutions: [
            {
              holdId: holdApplied.holdId,
              outcome: "applied",
              contractAddress: depLowTest.directory.address,
              txHash: txApplied,
              logIndex: 0,
            },
          ],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "out_of_order_event_replay",
    );

    // Reject clearing a block-105 hold with safe block 101.
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: 0n,
          safeBlockNumber: 101n,
          safeBlockHash: h(101),
          resolutions: [{ holdId: holdOrphan.holdId, outcome: "orphaned" }],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "hold_ahead_of_safe_block",
    );

    // Failed publication rollback: resolution #1 applies cleanly, resolution #2 fails -> atomic rollback leaves community listed, served_block NULL, and all holds active.
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: 0n,
          safeBlockNumber: 105n,
          safeBlockHash: h(105),
          applyReduction: async (ctx) => {
            await applyCommunityListingChangeInTx(ctx, {
              blockHash: h(105),
              txHash: txApplied,
              logIndex: 0,
              blockNumber: 105n,
              communityId: COMMUNITY_A,
              listed: false,
              listingRevision: 2n,
            });
          },
          resolutions: [
            {
              holdId: holdApplied.holdId,
              outcome: "applied",
              contractAddress: depLowTest.directory.address,
              txHash: txApplied,
              logIndex: 0,
            },
            {
              holdId: holdUnresolved.holdId,
              outcome: "applied",
              contractAddress: depLowTest.directory.address,
              txHash: txApplied,
              logIndex: 0,
            },
          ],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "hold_log_identity_mismatch",
    );
    assert.equal((await pool.query<{ served_block: string | null }>(`SELECT served_block FROM deployments WHERE deployment_id = $1`, [depLowTest.deploymentId])).rows[0]?.served_block, null);
    assert.equal((await pool.query<{ listed_at_block: boolean }>(`SELECT listed_at_block FROM communities WHERE deployment_id = $1 AND community_id = $2`, [depLowTest.deploymentId, COMMUNITY_A])).rows[0]?.listed_at_block, true);

    // R12 High 2: Initial publication with served_block=NULL MUST detect an intermediate header gap
    // (removing block 102, which has no raw logs or configs!), keep served_block NULL, freeze under lock,
    // advance reconciliation_version, and fence pre-freeze workers!
    await pool.query(`DELETE FROM block_headers WHERE deployment_id = $1 AND block_number = 102`, [depLowTest.deploymentId]);
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: 0n,
          safeBlockNumber: 105n,
          safeBlockHash: h(105),
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "canonical_header_coverage_break",
    );
    const depAfterInitGap = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(depAfterInitGap.served_block, null, "Initial header gap must keep served_block NULL");
    assert.equal(depAfterInitGap.freeze_reason, "canonical_header_coverage_break");
    let test2FenceVer = BigInt(depAfterInitGap.reconciliation_version);
    assert.equal(test2FenceVer, 1n, "Initial header gap freeze must advance reconciliation_version");
    const preInitFreezeWorker = await commitFencedHydration(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: 0n,
      expectedBlockHash: h(105),
      expectedTxHash: txPostRev2,
      expectedLogIndex: 0,
      communityId: COMMUNITY_A,
      postId: SONG_POST_A,
      revision: 2n,
      hydrationState: "ok",
      hydrationReason: null,
    });
    assert.equal(preInitFreezeWorker.applied, false, "Worker using pre-freeze version must be fenced");

    // Restore block 102 header, unfreeze, publish initial block 98, and then advance 98 -> 105
    // (R12 Medium 4: crossing the 99 -> 100 decimal boundary must sort numerically and succeed!).
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,102,$2,$3,1766660402,TRUE)`,
      [depLowTest.deploymentId, h(102), h(101)],
    );
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [depLowTest.deploymentId]);
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      safeBlockNumber: 98n,
      safeBlockHash: h(98),
      resolutions: [],
    });
    assert.equal(
      (await pool.query<{ served_block: string | null }>(`SELECT served_block FROM deployments WHERE deployment_id = $1`, [depLowTest.deploymentId])).rows[0]?.served_block,
      "98",
    );

    // Atomic reduction advancing 98 -> 105 (spanning 99 and 100): delist + global Web2 invalidation + post rev 2 + orphan hold clear cleanly!
    const published = await publishSafeStateAndResolveHolds(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      safeBlockNumber: 105n,
      safeBlockHash: h(105),
      applyReduction: async (ctx) => {
        await applyCommunityListingChangeInTx(ctx, {
          blockHash: h(105),
          txHash: txApplied,
          logIndex: 0,
          blockNumber: 105n,
          communityId: COMMUNITY_A,
          listed: false,
          listingRevision: 2n,
        });
        await applyProofAuthorityInvalidationInTx(ctx, {
          blockHash: h(105),
          txHash: txWeb2Inv,
          logIndex: 0,
          blockNumber: 105n,
          proofType: "web2",
          verifier: VERIFIER_LOWER,
          newGeneration: 2n,
          invalidatedAtSec: 1_766_660_405,
        });
        // R6 Medium 4: ordinary verifier rotation in the SAME generation after invalidation
        // updates proof_authorities.verifier -> VERIFIER_ROTATED while still allowing the
        // original invalidation hold (txWeb2Inv) to clear via ordered rotation evidence!
        await applyProofVerifierRotationInTx(ctx, {
          blockHash: h(105),
          txHash: txWeb2Rot,
          logIndex: 0,
          blockNumber: 105n,
          proofType: "web2",
          verifier: VERIFIER_ROTATED,
        });
        const postUpdateRes = await applyPostRevisionUpdateInTx(ctx, {
          blockHash: h(105),
          txHash: txPostRev2,
          logIndex: 0,
          blockNumber: 105n,
          communityId: COMMUNITY_A,
          postId: SONG_POST_A,
          revision: 2n,
        });
        assert.equal(postUpdateRes.applied, true);
        assert.equal(postUpdateRes.displayedRev, null);
        assert.equal(postUpdateRes.recoveryState, "pending");
      },
      resolutions: [
        { holdId: holdApplied.holdId, outcome: "applied", contractAddress: depLowTest.directory.address, txHash: txApplied, logIndex: 0 },
        { holdId: holdOrphan.holdId, outcome: "orphaned" },
        { holdId: holdGlobalWeb2.holdId, outcome: "applied", contractAddress: depLowTest.directory.address, txHash: txWeb2Inv, logIndex: 0 },
        { holdId: holdPostRev2.holdId, outcome: "applied", contractAddress: depLowTest.posts.address, txHash: txPostRev2, logIndex: 0 },
      ],
    });
    assert.equal(published.resolvedCount, 4);
    assert.equal((await pool.query<{ listed_at_block: boolean }>(`SELECT listed_at_block FROM communities WHERE deployment_id = $1 AND community_id = $2`, [depLowTest.deploymentId, COMMUNITY_A])).rows[0]?.listed_at_block, false);

    // R5 Medium 5: Proof replay checks normalized verifier (identical replay is no-op; different verifier conflicts).
    let proofReplayApplied = true;
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      safeBlockNumber: 105n,
      safeBlockHash: h(105),
      applyReduction: async (ctx) => {
        const r = await applyProofAuthorityInvalidationInTx(ctx, {
          blockHash: h(105),
          txHash: txWeb2Inv,
          logIndex: 0,
          blockNumber: 105n,
          proofType: "web2",
          verifier: VERIFIER_MIXED,
          newGeneration: 2n,
          invalidatedAtSec: 1_766_660_405,
        });
        proofReplayApplied = r.applied;
      },
      resolutions: [],
    });
    assert.equal(proofReplayApplied, false, "Identical proof invalidation replay (case-normalized verifier) must be a no-op");
    assert.equal(
      (await pool.query<{ verifier: string; generation: string }>(`SELECT verifier, generation FROM proof_authorities WHERE deployment_id = $1 AND proof_type = 'web2'`, [depLowTest.deploymentId])).rows[0]?.verifier,
      VERIFIER_ROTATED,
      "Same-generation verifier rotation must remain installed after clearing invalidation hold",
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 105n,
          safeBlockHash: h(105),
          applyReduction: async (ctx) => {
            await applyProofAuthorityInvalidationInTx(ctx, {
              blockHash: h(105),
              txHash: txWeb2Inv,
              logIndex: 0,
              blockNumber: 105n,
              proofType: "web2",
              verifier: PUBLISHER_A, // conflicting verifier!
              newGeneration: 2n,
              invalidatedAtSec: 1_766_660_405,
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "conflicting_event_replay",
    );
    // Tampering proof_authorities.verifier without an ordered rotation checkpoint blocks clearing a web2_invalidated hold!
    const holdTamperedWeb2 = await recordAdverseHold(pool, {
      deploymentId: depLowTest.deploymentId,
      scopeKind: "proof_type",
      proofType: "web2",
      reasonCode: "web2_invalidated",
      observedBlockNumber: 105n,
      observedBlockHash: h(105),
      logIdentity: `${txWeb2Inv}:0`,
    });
    await pool.query(
      `UPDATE proof_authorities SET verifier = $2 WHERE deployment_id = $1 AND proof_type = 'web2'`,
      [depLowTest.deploymentId, PUBLISHER_B],
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 105n,
          safeBlockHash: h(105),
          resolutions: [
            { holdId: holdTamperedWeb2.holdId, outcome: "applied", contractAddress: depLowTest.directory.address, txHash: txWeb2Inv, logIndex: 0 },
          ],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "hold_projection_not_applied",
    );
    await pool.query(
      `UPDATE proof_authorities SET verifier = $2 WHERE deployment_id = $1 AND proof_type = 'web2'`,
      [depLowTest.deploymentId, VERIFIER_ROTATED],
    );
    // Delayed resolution of holdTamperedWeb2 succeeds once verifier matches ordered rotation evidence!
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      safeBlockNumber: 105n,
      safeBlockHash: h(105),
      resolutions: [
        { holdId: holdTamperedWeb2.holdId, outcome: "applied", contractAddress: depLowTest.directory.address, txHash: txWeb2Inv, logIndex: 0 },
      ],
    });

    // R8 Blocking 1: Restarting with identical baseline initialization after gen-2 invalidation and
    // rotation MUST NOT downgrade live proof_authorities back to gen 1; conflicting baseline must
    // fail closed; and missing live state must reconstruct via ordered replay over the baseline!
    await initializeProofAuthorityBaseline(pool, {
      deploymentId: depLowTest.deploymentId,
      proofType: "web2",
      verifier: CONTROLLER_A,
      generation: 1n,
      invalidatedAtSec: 1_766_600_000,
      blockNumber: 100n,
    });
    const liveAuthAfterRestart = (
      await pool.query<{ verifier: string; generation: string; invalidated_at: string; block_number: string }>(
        `SELECT verifier, generation, invalidated_at, block_number
           FROM proof_authorities
          WHERE deployment_id = $1 AND proof_type = 'web2'`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(liveAuthAfterRestart.verifier, VERIFIER_ROTATED, "Repeated baseline init must keep rotated verifier");
    assert.equal(liveAuthAfterRestart.generation, "2", "Repeated baseline init must keep generation 2");
    assert.equal(liveAuthAfterRestart.invalidated_at, "1766660405");
    assert.equal(liveAuthAfterRestart.block_number, "105");
    const r8CheckNowMs = NOW_MS + 10_000;
    const r8CheckNowSec = Math.floor(r8CheckNowMs / 1000);
    const liveWeb2Authority = {
      generation: BigInt(liveAuthAfterRestart.generation),
      invalidatedAtSec: Number(liveAuthAfterRestart.invalidated_at),
    };
    const r8BaseElig = {
      deployment: {
        enabled: true,
        frozen: false,
        servedBlockTsSec: r8CheckNowSec - 10,
        maxSafeAgeSeconds: 600,
        tipWatcherLastOkAtMs: r8CheckNowMs - 1_000,
        maxWatcherStaleSeconds: 30,
      },
      policyState: "ok" as const,
      listedAtBlock: true,
      currentControllerRevision: 1n,
      currentOriginRevision: 1n,
      hasCommunityOrDeploymentHold: false,
      hasCommunityHideOverride: false,
      web2Authority: liveWeb2Authority,
      hnsAuthority: { generation: 1n, invalidatedAtSec: 0 },
      hnsProof: {
        verifiedAtBlock: false,
        acceptedGeneration: 0n,
        observedAtSec: null,
        validUntilSec: null,
        boundControllerRevision: 0n,
        activeHold: false,
        registryValid: false,
      },
      nowMs: r8CheckNowMs,
    };
    assert.equal(
      evaluateCommunityEligibility({
        ...r8BaseElig,
        web2Proof: {
          verifiedAtBlock: true,
          acceptedGeneration: 1n,
          observedAtSec: 1_766_660_400,
          validUntilSec: 1_766_660_900,
          boundControllerRevision: 1n,
          boundOriginRevision: 1n,
          activeHold: false,
        },
      }).status,
      "ineligible",
      "Old gen-1 lease must stay rejected after restart baseline re-initialization",
    );
    assert.equal(
      evaluateCommunityEligibility({
        ...r8BaseElig,
        web2Proof: {
          verifiedAtBlock: true,
          acceptedGeneration: 2n,
          observedAtSec: 1_766_660_406,
          validUntilSec: 1_766_660_900,
          boundControllerRevision: 1n,
          boundOriginRevision: 1n,
          activeHold: false,
        },
      }).status,
      "eligible_https",
      "Valid gen-2 lease observed after invalidation must pass against live authority",
    );
    await assert.rejects(
      () =>
        initializeProofAuthorityBaseline(pool, {
          deploymentId: depLowTest.deploymentId,
          proofType: "web2",
          verifier: PUBLISHER_B,
          generation: 1n,
          invalidatedAtSec: 1_766_600_000,
          blockNumber: 100n,
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "conflicting_proof_baseline",
    );
    await assert.rejects(
      () =>
        initializeProofAuthorityBaseline(pool, {
          deploymentId: depLowTest.deploymentId,
          proofType: "web2",
          verifier: CONTROLLER_A,
          generation: 2n,
          invalidatedAtSec: 1_766_600_000,
          blockNumber: 100n,
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "conflicting_proof_baseline",
    );
    // Deleting missing live row and re-running identical baseline initialization restores gen 2 + rotation via ordered replay!
    await pool.query(
      `DELETE FROM proof_authorities WHERE deployment_id = $1 AND proof_type = 'web2'`,
      [depLowTest.deploymentId],
    );
    await initializeProofAuthorityBaseline(pool, {
      deploymentId: depLowTest.deploymentId,
      proofType: "web2",
      verifier: CONTROLLER_A,
      generation: 1n,
      invalidatedAtSec: 1_766_600_000,
      blockNumber: 100n,
    });
    const rebuiltAuth = (
      await pool.query<{ verifier: string; generation: string; invalidated_at: string; block_number: string }>(
        `SELECT verifier, generation, invalidated_at, block_number
           FROM proof_authorities
          WHERE deployment_id = $1 AND proof_type = 'web2'`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(rebuiltAuth.verifier, VERIFIER_ROTATED, "Missing live row must restore rotated verifier via ordered replay");
    assert.equal(rebuiltAuth.generation, "2", "Missing live row must restore generation 2 via ordered replay");
    assert.equal(rebuiltAuth.invalidated_at, "1766660405");
    assert.equal(rebuiltAuth.block_number, "105");

    // R6 High 2: Unfrozen early hydration of brand-new SONG_POST_C at scanned block 106 (ahead of served_block 105)
    // stores hydration_state='ok' verification evidence WITHOUT promoting displayed_rev or recovery_state!
    const earlySongCHydr = await commitFencedHydration(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      expectedBlockHash: h(106),
      expectedTxHash: txSongCRev1,
      expectedLogIndex: 0,
      communityId: COMMUNITY_A,
      postId: SONG_POST_C,
      revision: 1n,
      hydrationState: "ok",
      hydrationReason: null,
    });
    assert.equal(earlySongCHydr.applied, true);
    assert.equal(earlySongCHydr.displayedRev, null, "Early hydration ahead of served_block must not display post");
    assert.equal(earlySongCHydr.recoveryState, "pending");
    const earlySongCRevState = (
      await pool.query<{ hydration_state: string }>(
        `SELECT hydration_state FROM post_revisions WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND revision = 1`,
        [depLowTest.deploymentId, COMMUNITY_A, SONG_POST_C],
      )
    ).rows[0]!;
    assert.equal(earlySongCRevState.hydration_state, "ok", "Early hydration verification evidence must be persisted");

    // R5 High 3: SQL CHECK forbids recovery_state='ok' with stale displayed_rev < chain_latest_rev,
    // and delayed hydration transitions pending SONG_POST_A rev 2 -> displayed_rev=2, recovery_state='ok'!
    await expectPgErrorCode(
      () =>
        pool.query(
          `UPDATE posts SET displayed_rev = 1, recovery_state = 'ok'
            WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
          [depLowTest.deploymentId, COMMUNITY_A, SONG_POST_A],
        ),
      "23514",
    );
    const delayedHydr2 = await commitFencedHydration(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      expectedBlockHash: h(105),
      expectedTxHash: txPostRev2,
      expectedLogIndex: 0,
      communityId: COMMUNITY_A,
      postId: SONG_POST_A,
      revision: 2n,
      hydrationState: "ok",
      hydrationReason: null,
    });
    assert.equal(delayedHydr2.applied, true);
    assert.equal(delayedHydr2.displayedRev, 2n);
    assert.equal(delayedHydr2.recoveryState, "ok");
    const postARowAfterHydr2 = (
      await pool.query<{ chain_latest_rev: string; displayed_rev: string | null; recovery_state: string }>(
        `SELECT chain_latest_rev, displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
        [depLowTest.deploymentId, COMMUNITY_A, SONG_POST_A],
      )
    ).rows[0]!;
    assert.equal(postARowAfterHydr2.chain_latest_rev, "2");
    assert.equal(postARowAfterHydr2.displayed_rev, "2");
    assert.equal(postARowAfterHydr2.recovery_state, "ok");

    // R4 High 3: while safe block is 105, applying scanned block-106 relist fails with event_ahead_of_safe_block;
    // replaying old block-104 relist after committed block-105 delist fails with out_of_order_event_replay;
    // conflicting replay of block-105 delist fails; identical replay of block-105 delist is a clean no-op!
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 105n,
          safeBlockHash: h(105),
          applyReduction: async (ctx) => {
            await applyCommunityListingChangeInTx(ctx, {
              blockHash: h(106),
              txHash: txRelist106,
              logIndex: 0,
              blockNumber: 106n,
              communityId: COMMUNITY_A,
              listed: true,
              listingRevision: 4n,
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "event_ahead_of_safe_block",
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 105n,
          safeBlockHash: h(105),
          applyReduction: async (ctx) => {
            await applyCommunityListingChangeInTx(ctx, {
              blockHash: h(104),
              txHash: txRelist104,
              logIndex: 0,
              blockNumber: 104n,
              communityId: COMMUNITY_A,
              listed: true,
              listingRevision: 3n,
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "out_of_order_event_replay",
    );
    assert.equal(
      (await pool.query<{ listed_at_block: boolean }>(`SELECT listed_at_block FROM communities WHERE deployment_id = $1 AND community_id = $2`, [depLowTest.deploymentId, COMMUNITY_A])).rows[0]?.listed_at_block,
      false,
      "Rejected block-106 and block-104 listing replays must leave community delisted at served block 105",
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 105n,
          safeBlockHash: h(105),
          applyReduction: async (ctx) => {
            await applyCommunityListingChangeInTx(ctx, {
              blockHash: h(105),
              txHash: txApplied,
              logIndex: 0,
              blockNumber: 105n,
              communityId: COMMUNITY_A,
              listed: true, // conflicts with delisted!
              listingRevision: 2n,
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "conflicting_event_replay",
    );
    let identicalReplayApplied = true;
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      safeBlockNumber: 105n,
      safeBlockHash: h(105),
      applyReduction: async (ctx) => {
        const r = await applyCommunityListingChangeInTx(ctx, {
          blockHash: h(105),
          txHash: txApplied,
          logIndex: 0,
          blockNumber: 105n,
          communityId: COMMUNITY_A,
          listed: false,
          listingRevision: 2n,
        });
        identicalReplayApplied = r.applied;
      },
      resolutions: [],
    });
    assert.equal(identicalReplayApplied, false, "Identical replay must be a no-op");

    // Valid subsequent canonical relisting at block 106 allows clearing a block-105 delist hold even though final listed_at_block=TRUE!
    const holdDelist2 = await recordAdverseHold(pool, {
      deploymentId: depLowTest.deploymentId,
      scopeKind: "community",
      communityId: COMMUNITY_A,
      reasonCode: "delist_tip",
      observedBlockNumber: 105n,
      observedBlockHash: h(105),
      logIdentity: `${txDelist2}:0`,
    });
    const pub106 = await publishSafeStateAndResolveHolds(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      safeBlockNumber: 106n,
      safeBlockHash: h(106),
      applyReduction: async (ctx) => {
        await applyCommunityListingChangeInTx(ctx, {
          blockHash: h(105),
          txHash: txDelist2,
          logIndex: 0,
          blockNumber: 105n,
          communityId: COMMUNITY_A,
          listed: false,
          listingRevision: 3n,
        });
        await applyCommunityListingChangeInTx(ctx, {
          blockHash: h(106),
          txHash: txRelist106,
          logIndex: 0,
          blockNumber: 106n,
          communityId: COMMUNITY_A,
          listed: true,
          listingRevision: 4n,
        });
        // R5 High 3: immediate valid hydration (SONG_POST_B rev 2 already hydration_state='ok')
        // atomically switches displayed_rev to 2 and recovery_state to 'ok'; SONG_POST_A rev 3 (pending)
        // clears displayed_rev to NULL until delayed hydration resolves it.
        const immSongB = await applyPostRevisionUpdateInTx(ctx, {
          blockHash: h(106),
          txHash: txSongBRev2,
          logIndex: 0,
          blockNumber: 106n,
          communityId: COMMUNITY_A,
          postId: SONG_POST_B,
          revision: 2n,
        });
        assert.equal(immSongB.applied, true);
        assert.equal(immSongB.displayedRev, 2n);
        assert.equal(immSongB.recoveryState, "ok");

        // R6 High 2: Safe reduction of pre-hydrated first publication SONG_POST_C at block 106
        // now selects displayed_rev=1 and recovery_state='ok' without another fetch!
        const safeSongC = await applyPostRevisionUpdateInTx(ctx, {
          blockHash: h(106),
          txHash: txSongCRev1,
          logIndex: 0,
          blockNumber: 106n,
          communityId: COMMUNITY_A,
          postId: SONG_POST_C,
          revision: 1n,
        });
        assert.equal(safeSongC.applied, true);
        assert.equal(safeSongC.displayedRev, 1n);
        assert.equal(safeSongC.recoveryState, "ok");

        const pendSongA3 = await applyPostRevisionUpdateInTx(ctx, {
          blockHash: h(106),
          txHash: txPostRev3,
          logIndex: 0,
          blockNumber: 106n,
          communityId: COMMUNITY_A,
          postId: SONG_POST_A,
          revision: 3n,
        });
        assert.equal(pendSongA3.applied, true);
        assert.equal(pendSongA3.displayedRev, null);
        assert.equal(pendSongA3.recoveryState, "pending");
      },
      resolutions: [
        { holdId: holdDelist2.holdId, outcome: "applied", contractAddress: depLowTest.directory.address, txHash: txDelist2, logIndex: 0 },
      ],
    });
    assert.equal(pub106.resolvedCount, 1);
    assert.equal((await pool.query<{ listed_at_block: boolean }>(`SELECT listed_at_block FROM communities WHERE deployment_id = $1 AND community_id = $2`, [depLowTest.deploymentId, COMMUNITY_A])).rows[0]?.listed_at_block, true);
    const stillActive = await pool.query<{ hold_id: string }>(`SELECT hold_id FROM adverse_holds WHERE deployment_id = $1 AND cleared_at IS NULL`, [depLowTest.deploymentId]);
    assert.deepEqual(stillActive.rows.map((r) => r.hold_id), [holdUnresolved.holdId]);

    // Delayed invalid hydration of SONG_POST_A rev 3 recovers to highest validated older edition rev 2 ('recovered').
    const recoveredSongA = await commitFencedHydration(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      expectedBlockHash: h(106),
      expectedTxHash: txPostRev3,
      expectedLogIndex: 0,
      communityId: COMMUNITY_A,
      postId: SONG_POST_A,
      revision: 3n,
      hydrationState: "invalid",
      hydrationReason: "invalid_manifest",
    });
    assert.equal(recoveredSongA.applied, true);
    assert.equal(recoveredSongA.displayedRev, 2n);
    assert.equal(recoveredSongA.recoveryState, "recovered");

    // Verify eligibility denial of old rev-1 overlay for BOTH immediate (SONG_POST_B rev 2 'ok')
    // and delayed-recovered (SONG_POST_A rev 2 'recovered' under latest rev 3), plus denial of mismatched recoveryState!
    const songVisComm = evaluateCommunityEligibility({
      deployment: {
        enabled: true,
        frozen: false,
        servedBlockTsSec: Math.floor(NOW_MS / 1000) - 10,
        maxSafeAgeSeconds: 600,
        tipWatcherLastOkAtMs: NOW_MS - 1_000,
        maxWatcherStaleSeconds: 30,
      },
      policyState: "ok",
      listedAtBlock: true,
      currentControllerRevision: 1n,
      currentOriginRevision: 1n,
      hasCommunityOrDeploymentHold: false,
      hasCommunityHideOverride: false,
      web2Authority: { generation: 1n, invalidatedAtSec: 0 },
      web2Proof: {
        verifiedAtBlock: true,
        acceptedGeneration: 1n,
        observedAtSec: Math.floor(NOW_MS / 1000) - 100,
        validUntilSec: Math.floor(NOW_MS / 1000) + 1000,
        boundControllerRevision: 1n,
        boundOriginRevision: 1n,
        activeHold: false,
      },
      hnsAuthority: { generation: 1n, invalidatedAtSec: 0 },
      hnsProof: {
        verifiedAtBlock: false,
        acceptedGeneration: 0n,
        observedAtSec: null,
        validUntilSec: null,
        boundControllerRevision: 0n,
        activeHold: false,
        registryValid: false,
      },
      nowMs: NOW_MS,
    });
    const songVisBinding = {
      configurationRevision: 4n,
      configurationSha256: CONFIG_HASH_A,
      controllerRevision: 1n,
      originRevision: 1n,
      installationId: INSTALL_A,
      canonicalOrigin: "https://community-a.example.invalid",
    };
    const songVisBase = {
      deploymentId: depLowTest.deploymentId,
      communityId: COMMUNITY_A,
      postId: SONG_POST_B,
      community: songVisComm,
      liveBinding: songVisBinding,
      discoveryBinding: songVisBinding,
      activeGeneration: GEN_1,
      overlayGeneration: GEN_1,
      overlayDeploymentId: depLowTest.deploymentId,
      overlayCommunityId: COMMUNITY_A,
      overlayPostId: SONG_POST_B,
      overlayKind: "song" as const,
      overlayChainRev: 2n,
      overlayManifestSha256: ARTWORK_HASH_SONG,
      discoveryGrantExpiresAtMs: NOW_MS + 20_000,
      features: { study: true, karaoke: true, dance: false, rewards: true, live: true, videos: true },
      kind: "song" as const,
      rating: "general" as const,
      recoveryState: "ok" as const,
      hydrationState: "ok" as const,
      chainLatestRev: 2n,
      displayedRev: 2n,
      displayedManifestSha256: ARTWORK_HASH_SONG,
      visible: true,
      withdrawn: false,
      lostFiles: false,
      approvedForDisplay: true,
      catalogState: "published" as const,
      hasArtwork: false,
      artworkSha256: null,
      videoUuid: null,
      expectedBackingSong: null,
      backingSong: null,
      itemExpiresAtMs: null,
      hasPostHold: false,
      hasHideOverride: false,
      hasSuppressMediaOverride: false,
      nowMs: NOW_MS,
    };
    assert.equal(evaluatePostVisibility(songVisBase).visible, true, "Matching rev-2 overlay must display for immediate rev-2 ok song");
    assert.equal(evaluatePostVisibility({ ...songVisBase, overlayChainRev: 1n, overlayManifestSha256: MANIFEST_HASH_SONG }).visible, false, "Old rev-1 overlay must be denied once rev 2 is displayed");
    assert.equal(evaluatePostVisibility({ ...songVisBase, displayedRev: 1n, displayedManifestSha256: MANIFEST_HASH_SONG, overlayChainRev: 1n, overlayManifestSha256: MANIFEST_HASH_SONG }).visible, false, "Stale displayedRev=1 with recoveryState='ok' under chainLatestRev=2 must be denied");
    assert.equal(evaluatePostVisibility({ ...songVisBase, postId: SONG_POST_A, overlayPostId: SONG_POST_A, chainLatestRev: 3n, displayedRev: 2n, recoveryState: "recovered" }).visible, true, "Recovered rev-2 overlay must display under invalid rev 3");
    assert.equal(evaluatePostVisibility({ ...songVisBase, postId: SONG_POST_A, overlayPostId: SONG_POST_A, chainLatestRev: 3n, displayedRev: 2n, recoveryState: "recovered", overlayChainRev: 1n, overlayManifestSha256: MANIFEST_HASH_SONG }).visible, false, "Old rev-1 overlay must be denied when rev 2 is recovered");
    assert.equal(evaluatePostVisibility({ ...songVisBase, postId: SONG_POST_A, overlayPostId: SONG_POST_A, chainLatestRev: 3n, displayedRev: 2n, recoveryState: "ok" }).visible, false, "recoveryState='ok' must be denied when displayedRev < chainLatestRev");

    // R6 Blocking 1 + R7 OriginConfigured hold (unchanged origin), contiguous history (Blocking 2),
    // fenced config repair, origin-change proof invalidation, conflicting replay, R11 coverage break,
    // wrong-community, crossed-pair, and duplicate-origin rejections!
    const holdOriginCfg5 = await recordAdverseHold(pool, {
      deploymentId: depLowTest.deploymentId,
      scopeKind: "community",
      communityId: COMMUNITY_A,
      reasonCode: "origin_configured_tip",
      observedBlockNumber: 107n,
      observedBlockHash: h(107),
      logIdentity: `${txCfgRev5}:0`,
    });
    // R11 Blocking 2: Publication before reducing canonical config pair fails closed with
    // unreduced_config_log_at_safe_block BEFORE hold resolution, leaving the hold active and served_block at 106!
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 107n,
          safeBlockHash: h(107),
          resolutions: [
            { holdId: holdOriginCfg5.holdId, outcome: "applied", contractAddress: depLowTest.directory.address, txHash: txCfgRev5, logIndex: 0 },
          ],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "unreduced_config_log_at_safe_block",
    );
    assert.equal(
      (await pool.query<{ cleared_at: unknown }>(`SELECT cleared_at FROM adverse_holds WHERE hold_id = $1`, [holdOriginCfg5.holdId])).rows[0]?.cleared_at,
      null,
      "OriginConfigured hold must remain active when block 107 is rejected pre-reduction",
    );
    assert.equal(
      (await pool.query<{ served_block: string | null }>(`SELECT served_block FROM deployments WHERE deployment_id = $1`, [depLowTest.deploymentId])).rows[0]?.served_block,
      "106",
    );

    // R10 Blocking 1: Attempting first publication of block 107 while omitting canonical Directory
    // configuration pair txCfgRev5 MUST fail closed and leave served_block unchanged at 106!
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 107n,
          safeBlockHash: h(107),
          applyReduction: async (ctx) => {
            await applyPostRevisionUpdateInTx(ctx, {
              blockHash: h(107),
              txHash: txSongQRev2,
              logIndex: 0,
              blockNumber: 107n,
              communityId: COMMUNITY_A,
              postId: SONG_POST_Q,
              revision: 2n,
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "unreduced_config_log_at_safe_block",
    );
    assert.equal(
      (await pool.query<{ served_block: string | null }>(`SELECT served_block FROM deployments WHERE deployment_id = $1`, [depLowTest.deploymentId])).rows[0]?.served_block,
      "106",
      "Omitting a canonical config pair on first publication must keep served_block at 106",
    );

    // 1. Reduce SONG_POST_Q rev 2 (block 107, pending) and config rev 5 (OriginConfigured log 0, ConfigurationPublished log 1)
    //    revoking PUBLISHER_A from block 107 inclusive, clearing the real origin_configured_tip hold!
    const pub107 = await publishSafeStateAndResolveHolds(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      safeBlockNumber: 107n,
      safeBlockHash: h(107),
      applyReduction: async (ctx) => {
        const qRev2 = await applyPostRevisionUpdateInTx(ctx, {
          blockHash: h(107),
          txHash: txSongQRev2,
          logIndex: 0,
          blockNumber: 107n,
          communityId: COMMUNITY_A,
          postId: SONG_POST_Q,
          revision: 2n,
        });
        assert.equal(qRev2.displayedRev, null);
        assert.equal(qRev2.recoveryState, "pending");

        const cfg5Res = await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h(107),
          txHash: txCfgRev5,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: 107n,
          communityId: COMMUNITY_A,
          configRevision: 5n,
          publisher: PUBLISHER_B,
          controller: CONTROLLER_A,
          originUrl: "https://community-a.example.invalid",
          originSha256: originShaCommATest2,
          originRevision: 1n,
          controllerRevision: 1n,
          manifestUri: "ipfs://bafy-cfg5",
          manifestSha256: sha256Hex(cfg5Bytes),
          rawManifestBytes: cfg5Bytes,
          validationState: "ok",
          revocations: [{ publisher: PUBLISHER_A, fromBlock: 107n }],
        });
        assert.equal(cfg5Res.applied, true);
        assert.equal(cfg5Res.policyState, "ok");
      },
      resolutions: [
        { holdId: holdOriginCfg5.holdId, outcome: "applied", contractAddress: depLowTest.directory.address, txHash: txCfgRev5, logIndex: 0 },
      ],
    });
    assert.equal(pub107.resolvedCount, 1, "Paired OriginConfigured + ConfigurationPublished must clear unchanged-origin hold");
    const qAfterRevokeLatest = (
      await pool.query<{ displayed_rev: string | null; recovery_state: string }>(
        `SELECT displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
        [depLowTest.deploymentId, COMMUNITY_A, SONG_POST_Q],
      )
    ).rows[0]!;
    assert.equal(qAfterRevokeLatest.displayed_rev, "1", "Unrevoked fallback rev 1 (block 100 < 107) must be recovered");
    assert.equal(qAfterRevokeLatest.recovery_state, "recovered");

    // 2. Late worker finishes old rev-2 hydration job with 'ok' and null reason -> MUST NOT select rev 2
    //    AND publisher suppression stays derived cleanly from publisher_revocations (independent of quarantined)!
    const lateQHydr = await commitFencedHydration(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      expectedBlockHash: h(107),
      expectedTxHash: txSongQRev2,
      expectedLogIndex: 0,
      communityId: COMMUNITY_A,
      postId: SONG_POST_Q,
      revision: 2n,
      hydrationState: "ok",
      hydrationReason: null,
    });
    assert.equal(lateQHydr.applied, true);
    assert.equal(lateQHydr.displayedRev, 1n, "Late worker completion must never undo publisher revocation of rev 2");
    assert.equal(lateQHydr.recoveryState, "recovered");
    assert.equal(
      evaluatePostVisibility({ ...songVisBase, postId: SONG_POST_Q, overlayPostId: SONG_POST_Q, chainLatestRev: 2n, displayedRev: 1n, displayedManifestSha256: MANIFEST_HASH_SONG, recoveryState: "recovered", overlayChainRev: 2n, overlayManifestSha256: ARTWORK_HASH_SONG }).visible,
      false,
      "Rev-2 overlay must be denied while rev 2 publisher is revoked and rev 1 is recovered",
    );

    // R12 High 2 + R13 High 1:
    // - Stale caller hash at 108 or divergent hash at intact 107 rejects normally (NO freeze).
    // - Replaced canonical header at stored anchor 107 (hash B replacing stored A) when caller
    //   requests (107, B) MUST check stored anchor BEFORE backward_publication_rejected, freeze
    //   under lock, reset tip_watcher_state, bump reconciliation_version, and keep served_block=107!
    // - Disappeared stored anchor 107 on same-height retry (107, A) also freezes under lock!
    const h107Alt = `0x${"b".repeat(62)}07` as Hex;
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 108n,
          safeBlockHash: `0x${"f".repeat(64)}` as Hex,
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "safe_header_not_canonical",
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 107n,
          safeBlockHash: h107Alt,
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "backward_publication_rejected",
    );
    const depAfterStaleHash = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(depAfterStaleHash.served_block, "107");
    assert.equal(depAfterStaleHash.freeze_reason, null, "Stale or divergent caller hash against intact chain must not freeze");
    assert.equal(BigInt(depAfterStaleHash.reconciliation_version), test2FenceVer);

    // Replace stored canonical header at 107 (A -> B) and request (107, B) -> MUST freeze under lock & reset watcher!
    await pool.query(
      `UPDATE tip_watcher_state SET observed_tip_block = 111, observed_tip_hash = $2, covered_from_block = 98, last_ok_at = now(), last_error = NULL
        WHERE deployment_id = $1`,
      [depLowTest.deploymentId, h(111)],
    );
    await pool.query(`DELETE FROM block_headers WHERE deployment_id = $1 AND block_number = 107`, [depLowTest.deploymentId]);
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,107,$2,$3,1766660407,TRUE)`,
      [depLowTest.deploymentId, h107Alt, h(106)],
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 107n,
          safeBlockHash: h107Alt,
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "canonical_header_coverage_break",
    );
    const depAfterReplaced107 = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(depAfterReplaced107.served_block, "107");
    assert.equal(depAfterReplaced107.freeze_reason, "canonical_header_coverage_break", "Replaced stored anchor at 107 must freeze before backward check");
    assert.equal(BigInt(depAfterReplaced107.reconciliation_version), test2FenceVer + 1n);
    const watcherAfterReplaced107 = (
      await pool.query<{ last_ok_at: unknown; last_error: string | null }>(
        `SELECT last_ok_at, last_error FROM tip_watcher_state WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(watcherAfterReplaced107.last_ok_at, null, "Anchor replacement freeze must reset tip_watcher_state");
    assert.equal(watcherAfterReplaced107.last_error, "canonical_header_coverage_break");
    test2FenceVer = BigInt(depAfterReplaced107.reconciliation_version);
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [depLowTest.deploymentId]);

    await pool.query(`DELETE FROM block_headers WHERE deployment_id = $1 AND block_number = 107`, [depLowTest.deploymentId]);
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 107n,
          safeBlockHash: h(107),
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "canonical_header_coverage_break",
    );
    const depAfterMissing107 = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(depAfterMissing107.served_block, "107");
    assert.equal(depAfterMissing107.freeze_reason, "canonical_header_coverage_break", "Missing served anchor on same-height retry must freeze");
    assert.equal(BigInt(depAfterMissing107.reconciliation_version), test2FenceVer + 1n);
    assert.equal(
      (await commitFencedHydration(pool, {
        deploymentId: depLowTest.deploymentId,
        expectedReconciliationVersion: test2FenceVer,
        expectedBlockHash: h(106),
        expectedTxHash: txPostRev3,
        expectedLogIndex: 0,
        communityId: COMMUNITY_A,
        postId: SONG_POST_A,
        revision: 3n,
        hydrationState: "ok",
        hydrationReason: null,
      })).applied,
      false,
      "Old worker fence must be rejected after anchor-missing freeze",
    );
    test2FenceVer = BigInt(depAfterMissing107.reconciliation_version);
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,107,$2,$3,1766660407,TRUE)`,
      [depLowTest.deploymentId, h(107), h(106)],
    );
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [depLowTest.deploymentId]);

    // R11 Blocking 1: Missing OR mismatched intermediate header at block 108 MUST NOT hide block 108's
    // unreduced configuration when attempting to skip from 107 to 109; keeps served_block at 107 AND
    // triggers durable deployment freeze!
    await pool.query(`DELETE FROM block_headers WHERE deployment_id = $1 AND block_number = 108`, [depLowTest.deploymentId]);
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 109n,
          safeBlockHash: h(109),
          applyReduction: async (ctx) => {
            await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h(109),
              txHash: txCfgBMulti109,
              logIndex: 1,
              originLogIndex: 0,
              blockNumber: 109n,
              communityId: COMMUNITY_B,
              configRevision: 2n,
              publisher: PUBLISHER_A,
              controller: CONTROLLER_A,
              originUrl: "https://community-b.example.invalid",
              originSha256: originShaCommBTest2,
              originRevision: 1n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-b2",
              manifestSha256: sha256Hex(cfgB2Bytes),
              rawManifestBytes: null,
              validationState: "missing",
              revocations: [],
            });
            await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h(109),
              txHash: txCfgBMulti109,
              logIndex: 3,
              originLogIndex: 2,
              blockNumber: 109n,
              communityId: COMMUNITY_B,
              configRevision: 3n,
              publisher: PUBLISHER_B,
              controller: CONTROLLER_A,
              originUrl: "https://community-b.example.invalid",
              originSha256: originShaCommBTest2,
              originRevision: 1n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-b3",
              manifestSha256: sha256Hex(cfgB3Bytes),
              rawManifestBytes: cfgB3Bytes,
              validationState: "ok",
              revocations: [{ publisher: PUBLISHER_A, fromBlock: 109n }],
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "canonical_header_coverage_break",
    );
    const depAfterMissing108 = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(depAfterMissing108.served_block, "107", "Missing intermediate 108 header must keep served_block at 107");
    assert.equal(depAfterMissing108.freeze_reason, "canonical_header_coverage_break", "Missing intermediate header must trigger durable freeze");
    assert.equal(BigInt(depAfterMissing108.reconciliation_version), test2FenceVer + 1n);
    test2FenceVer = BigInt(depAfterMissing108.reconciliation_version);

    // Mismatched canonical header at block 108 also fails closed and durably freezes!
    const h108Mismatched = `0x${"9".repeat(62)}08` as Hex;
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,108,$2,$3,1766660408,TRUE)`,
      [depLowTest.deploymentId, h108Mismatched, h(107)],
    );
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [depLowTest.deploymentId]);
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 109n,
          safeBlockHash: h(109),
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "canonical_header_coverage_break",
    );
    const depAfterMismatch108 = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(depAfterMismatch108.served_block, "107");
    assert.equal(depAfterMismatch108.freeze_reason, "canonical_header_coverage_break");
    assert.equal(BigInt(depAfterMismatch108.reconciliation_version), test2FenceVer + 1n);
    test2FenceVer = BigInt(depAfterMismatch108.reconciliation_version);

    // Restore genuine canonical block 108 header and unfreeze!
    await pool.query(`DELETE FROM block_headers WHERE deployment_id = $1 AND block_number = 108`, [depLowTest.deploymentId]);
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,108,$2,$3,1766660408,TRUE)`,
      [depLowTest.deploymentId, h(108), h(107)],
    );
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [depLowTest.deploymentId]);

    // R11 High 3: Wrong-community attack at block 108 (passing COMMUNITY_B rev 2 against COMMUNITY_A's rev 6 logs)
    // MUST fail closed with config_log_payload_mismatch leaving served_block at 107!
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 108n,
          safeBlockHash: h(108),
          applyReduction: async (ctx) => {
            await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h(108),
              txHash: txCfgRev6,
              logIndex: 1,
              originLogIndex: 0,
              blockNumber: 108n,
              communityId: COMMUNITY_B,
              configRevision: 2n,
              publisher: PUBLISHER_B,
              controller: CONTROLLER_A,
              originUrl: "https://community-b.example.invalid",
              originSha256: originShaCommBTest2,
              originRevision: 1n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-cfg6",
              manifestSha256: sha256Hex(cfg6Bytes),
              rawManifestBytes: cfg6Bytes,
              validationState: "ok",
              revocations: [],
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "config_log_payload_mismatch",
    );
    assert.equal(
      (await pool.query<{ served_block: string | null }>(`SELECT served_block FROM deployments WHERE deployment_id = $1`, [depLowTest.deploymentId])).rows[0]?.served_block,
      "107",
    );

    // 3. Advancing to block 108 without reducing txCfgRev6 MUST fail closed leaving served_block at 107;
    //    applying cumulative revocation down to block 100 inclusive suppresses BOTH latest rev 2 AND fallback rev 1!
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 108n,
          safeBlockHash: h(108),
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "unreduced_config_log_at_safe_block",
    );
    assert.equal(
      (await pool.query<{ served_block: string | null }>(`SELECT served_block FROM deployments WHERE deployment_id = $1`, [depLowTest.deploymentId])).rows[0]?.served_block,
      "107",
      "Omitting txCfgRev6 at block 108 must leave served_block unchanged at 107",
    );
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      safeBlockNumber: 108n,
      safeBlockHash: h(108),
      applyReduction: async (ctx) => {
        await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h(108),
          txHash: txCfgRev6,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: 108n,
          communityId: COMMUNITY_A,
          configRevision: 6n,
          publisher: PUBLISHER_B,
          controller: CONTROLLER_A,
          originUrl: "https://community-a.example.invalid",
          originSha256: originShaCommATest2,
          originRevision: 1n,
          controllerRevision: 1n,
          manifestUri: "ipfs://bafy-cfg6",
          manifestSha256: sha256Hex(cfg6Bytes),
          rawManifestBytes: cfg6Bytes,
          validationState: "ok",
          revocations: [
            { publisher: PUBLISHER_A, fromBlock: 107n },
            { publisher: PUBLISHER_A, fromBlock: 100n },
          ],
        });
      },
      resolutions: [],
    });
    const qAfterRevokeFallback = (
      await pool.query<{ displayed_rev: string | null; recovery_state: string }>(
        `SELECT displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
        [depLowTest.deploymentId, COMMUNITY_A, SONG_POST_Q],
      )
    ).rows[0]!;
    assert.equal(qAfterRevokeFallback.displayed_rev, null, "Revoking fallback candidate publisher at block 100 must clear displayed_rev");
    assert.equal(qAfterRevokeFallback.recovery_state, "quarantined");
    const lateQFallbackHydr = await commitFencedHydration(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      expectedBlockHash: h(100),
      expectedTxHash: txPostQRev1,
      expectedLogIndex: 0,
      communityId: COMMUNITY_A,
      postId: SONG_POST_Q,
      revision: 1n,
      hydrationState: "ok",
      hydrationReason: null,
    });
    assert.equal(lateQFallbackHydr.displayedRev, null);
    assert.equal(lateQFallbackHydr.recoveryState, "quarantined");

    // R11 High 3: Crossed-pair rejection in multi-pair receipt txCfgBMulti109 (swapping rev 2's origin
    // log 0 into rev 3's config log 3 MUST fail closed with origin_log_payload_mismatch)!
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 109n,
          safeBlockHash: h(109),
          applyReduction: async (ctx) => {
            await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h(109),
              txHash: txCfgBMulti109,
              logIndex: 1,
              originLogIndex: 0,
              blockNumber: 109n,
              communityId: COMMUNITY_B,
              configRevision: 2n,
              publisher: PUBLISHER_A,
              controller: CONTROLLER_A,
              originUrl: "https://community-b.example.invalid",
              originSha256: originShaCommBTest2,
              originRevision: 1n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-b2",
              manifestSha256: sha256Hex(cfgB2Bytes),
              rawManifestBytes: null,
              validationState: "missing",
              revocations: [],
            });
            // Crossed pair: rev 3's ConfigurationPublished (log 3) paired with rev 2's OriginConfigured (log 0)!
            await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h(109),
              txHash: txCfgBMulti109,
              logIndex: 3,
              originLogIndex: 0,
              blockNumber: 109n,
              communityId: COMMUNITY_B,
              configRevision: 3n,
              publisher: PUBLISHER_B,
              controller: CONTROLLER_A,
              originUrl: "https://community-b.example.invalid",
              originSha256: originShaCommBTest2,
              originRevision: 1n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-b3",
              manifestSha256: sha256Hex(cfgB3Bytes),
              rawManifestBytes: cfgB3Bytes,
              validationState: "ok",
              revocations: [{ publisher: PUBLISHER_A, fromBlock: 109n }],
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "conflicting_event_replay",
    );
    // Also test crossed pair directly on rev 3 before rev 2 (pairing log 0 with log 3) -> origin_log_payload_mismatch!
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 109n,
          safeBlockHash: h(109),
          applyReduction: async (ctx) => {
            await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h(109),
              txHash: txCfgBMulti109,
              logIndex: 3,
              originLogIndex: 0,
              blockNumber: 109n,
              communityId: COMMUNITY_B,
              configRevision: 3n,
              publisher: PUBLISHER_B,
              controller: CONTROLLER_A,
              originUrl: "https://community-b.example.invalid",
              originSha256: originShaCommBTest2,
              originRevision: 1n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-b3",
              manifestSha256: sha256Hex(cfgB3Bytes),
              rawManifestBytes: cfgB3Bytes,
              validationState: "ok",
              revocations: [{ publisher: PUBLISHER_A, fromBlock: 109n }],
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "origin_log_payload_mismatch",
    );

    // R7 Blocking 2 + Blocking 3 on COMMUNITY_B (block 109: multi-pair receipt missing rev 2 + valid rev 3;
    // block 110: duplicate-origin rejection + genuine origin change rev 4):
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      safeBlockNumber: 109n,
      safeBlockHash: h(109),
      applyReduction: async (ctx) => {
        const b2 = await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h(109),
          txHash: txCfgBMulti109,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: 109n,
          communityId: COMMUNITY_B,
          configRevision: 2n,
          publisher: PUBLISHER_A,
          controller: CONTROLLER_A,
          originUrl: "https://community-b.example.invalid",
          originSha256: originShaCommBTest2,
          originRevision: 1n,
          controllerRevision: 1n,
          manifestUri: "ipfs://bafy-b2",
          manifestSha256: sha256Hex(cfgB2Bytes),
          rawManifestBytes: null,
          validationState: "missing",
          revocations: [],
        });
        assert.equal(b2.policyState, "pending");

        const b3 = await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h(109),
          txHash: txCfgBMulti109,
          logIndex: 3,
          originLogIndex: 2,
          blockNumber: 109n,
          communityId: COMMUNITY_B,
          configRevision: 3n,
          publisher: PUBLISHER_B,
          controller: CONTROLLER_A,
          originUrl: "https://community-b.example.invalid",
          originSha256: originShaCommBTest2,
          originRevision: 1n,
          controllerRevision: 1n,
          manifestUri: "ipfs://bafy-b3",
          manifestSha256: sha256Hex(cfgB3Bytes),
          rawManifestBytes: cfgB3Bytes,
          validationState: "ok",
          revocations: [{ publisher: PUBLISHER_A, fromBlock: 109n }],
        });
        assert.equal(b3.policyState, "pending", "Valid rev 3 must not reopen COMMUNITY_B while rev 2 is missing");
      },
      resolutions: [],
    });
    assert.equal((await pool.query<{ policy_state: string }>(`SELECT policy_state FROM communities WHERE deployment_id = $1 AND community_id = $2`, [depLowTest.deploymentId, COMMUNITY_B])).rows[0]?.policy_state, "pending");
    assert.equal((await pool.query<{ policy_state: string }>(`SELECT policy_state FROM communities WHERE deployment_id = $1 AND community_id = $2`, [depLowTest.deploymentId, COMMUNITY_A])).rows[0]?.policy_state, "ok", "Unaffected COMMUNITY_A must stay ok while COMMUNITY_B is pending");

    // Fenced repair of COMMUNITY_B rev 2 (log 1) succeeds without conflicting with immutable checkpoint and unlocks COMMUNITY_B!
    const repairB2 = await commitFencedConfigHydration(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      expectedBlockHash: h(109),
      expectedTxHash: txCfgBMulti109,
      expectedLogIndex: 1,
      communityId: COMMUNITY_B,
      configRevision: 2n,
      rawManifestBytes: cfgB2Bytes,
      validationState: "ok",
      revocations: [],
    });
    assert.equal(repairB2.applied, true);
    assert.equal(repairB2.policyState, "ok", "Contiguous verified history 1..3 unlocks COMMUNITY_B policy");
    // Identical replay of rev 2 event STILL returns applied=false cleanly after manifest repair!
    let replayB2Applied = true;
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      safeBlockNumber: 109n,
      safeBlockHash: h(109),
      applyReduction: async (ctx) => {
        replayB2Applied = (
          await applyCommunityConfigAndRevocationsInTx(ctx, {
            blockHash: h(109),
            txHash: txCfgBMulti109,
            logIndex: 1,
            originLogIndex: 0,
            blockNumber: 109n,
            communityId: COMMUNITY_B,
            configRevision: 2n,
            publisher: PUBLISHER_A,
            controller: CONTROLLER_A,
            originUrl: "https://community-b.example.invalid",
            originSha256: originShaCommBTest2,
            originRevision: 1n,
            controllerRevision: 1n,
            manifestUri: "ipfs://bafy-b2",
            manifestSha256: sha256Hex(cfgB2Bytes),
            rawManifestBytes: cfgB2Bytes,
            validationState: "ok",
            revocations: [],
          })
        ).applied;
      },
      resolutions: [],
    });
    assert.equal(replayB2Applied, false, "Hydrated retry of repaired config rev 2 must match immutable checkpoint");

    // R11 High 3: Duplicate OriginConfigured log for the same (communityId, configRevision) in one receipt
    // MUST fail closed with duplicate_origin_configured_log!
    const dupOriginB4 = encodeDirectoryConfigPairLogs({
      communityId: COMMUNITY_B,
      configRevision: 4n,
      controller: CONTROLLER_A,
      publisher: PUBLISHER_B,
      manifestSha256: sha256Hex(cfgB4Bytes),
      manifestUri: "ipfs://bafy-b4",
      originSha256: sha256Hex("https://community-b-new.example.invalid"),
      originRevision: 2n,
      controllerRevision: 1n,
    }).origin;
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES ($1,$2,$3,$4,2,110,$5,0,$6,$7::jsonb,$8,TRUE)`,
      [
        depLowTest.deploymentId,
        depLowTest.directory.address,
        h(110),
        txCfgBOrigin4,
        h(109),
        dupOriginB4.topic0,
        JSON.stringify(dupOriginB4.topicsJson),
        dupOriginB4.dataHex,
      ],
    );
    await pool.query(
      `UPDATE scan_ranges SET log_count = 20 WHERE deployment_id = $1 AND contract_address = $2 AND from_block = 98 AND to_block = 111`,
      [depLowTest.deploymentId, depLowTest.directory.address],
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 110n,
          safeBlockHash: h(110),
          applyReduction: async (ctx) => {
            await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h(110),
              txHash: txCfgBOrigin4,
              logIndex: 1,
              originLogIndex: 0,
              blockNumber: 110n,
              communityId: COMMUNITY_B,
              configRevision: 4n,
              publisher: PUBLISHER_B,
              controller: CONTROLLER_A,
              originUrl: "https://community-b-new.example.invalid",
              originSha256: sha256Hex("https://community-b-new.example.invalid"),
              originRevision: 2n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-b4",
              manifestSha256: sha256Hex(cfgB4Bytes),
              rawManifestBytes: cfgB4Bytes,
              validationState: "ok",
              revocations: [{ publisher: PUBLISHER_A, fromBlock: 109n }],
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "duplicate_origin_configured_log",
    );
    await pool.query(
      `DELETE FROM raw_logs WHERE deployment_id = $1 AND tx_hash = $2 AND log_index = 2`,
      [depLowTest.deploymentId, txCfgBOrigin4],
    );
    await pool.query(
      `UPDATE scan_ranges SET log_count = 19 WHERE deployment_id = $1 AND contract_address = $2 AND from_block = 98 AND to_block = 111`,
      [depLowTest.deploymentId, depLowTest.directory.address],
    );

    // R7 Blocking 3 + R12 Blocking 1: Changed origin on COMMUNITY_B (block 110) with UNAVAILABLE
    // manifest (originUrl=null, nonzero on-chain originSha256, validationState='missing') MUST NOT stall
    // the deployment: persists decoded digest + origin_revision=2 with origin_url=NULL and pending policy,
    // clears Web2 authority, clears holdOriginB4, and keeps COMMUNITY_A policy ok!
    const holdOriginB4 = await recordAdverseHold(pool, {
      deploymentId: depLowTest.deploymentId,
      scopeKind: "community",
      communityId: COMMUNITY_B,
      reasonCode: "origin_configured_tip",
      observedBlockNumber: 110n,
      observedBlockHash: h(110),
      logIdentity: `${txCfgBOrigin4}:0`,
    });
    const newOriginB4Url = "https://community-b-new.example.invalid";
    const newOriginB4Sha = sha256Hex(newOriginB4Url);
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      safeBlockNumber: 110n,
      safeBlockHash: h(110),
      applyReduction: async (ctx) => {
        const resB4 = await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h(110),
          txHash: txCfgBOrigin4,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: 110n,
          communityId: COMMUNITY_B,
          configRevision: 4n,
          publisher: PUBLISHER_B,
          controller: CONTROLLER_A,
          originUrl: null,
          originSha256: newOriginB4Sha,
          originRevision: 2n,
          controllerRevision: 1n,
          manifestUri: "ipfs://bafy-b4",
          manifestSha256: sha256Hex(cfgB4Bytes),
          rawManifestBytes: null,
          validationState: "missing",
          revocations: [],
        });
        assert.equal(resB4.applied, true);
        assert.equal(resB4.policyState, "pending");
      },
      resolutions: [
        { holdId: holdOriginB4.holdId, outcome: "applied", contractAddress: depLowTest.directory.address, txHash: txCfgBOrigin4, logIndex: 0 },
      ],
    });
    const commBAfterMissingOrigin = (
      await pool.query<{
        origin_url: string | null;
        origin_sha256: string | null;
        origin_revision: string;
        policy_state: string;
        web2_verified_at_block: boolean;
      }>(
        `SELECT origin_url, origin_sha256, origin_revision, policy_state, web2_verified_at_block
           FROM communities WHERE deployment_id = $1 AND community_id = $2`,
        [depLowTest.deploymentId, COMMUNITY_B],
      )
    ).rows[0]!;
    assert.equal(commBAfterMissingOrigin.origin_url, null, "Unavailable changed-origin manifest keeps origin_url NULL until repaired");
    assert.equal(commBAfterMissingOrigin.origin_sha256, newOriginB4Sha);
    assert.equal(commBAfterMissingOrigin.origin_revision, "2");
    assert.equal(commBAfterMissingOrigin.policy_state, "pending");
    assert.equal(commBAfterMissingOrigin.web2_verified_at_block, false, "Origin change must invalidate bound Web2 proof");
    assert.equal(
      (await pool.query<{ policy_state: string }>(`SELECT policy_state FROM communities WHERE deployment_id = $1 AND community_id = $2`, [depLowTest.deploymentId, COMMUNITY_A])).rows[0]?.policy_state,
      "ok",
      "Unaffected COMMUNITY_A must stay ok when COMMUNITY_B has an unavailable changed-origin manifest",
    );

    // Fenced repair without matching originUrl (omitted or wrong URL) MUST reject with origin_sha256_mismatch!
    await assert.rejects(
      () =>
        commitFencedConfigHydration(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          expectedBlockHash: h(110),
          expectedTxHash: txCfgBOrigin4,
          expectedLogIndex: 1,
          communityId: COMMUNITY_B,
          configRevision: 4n,
          rawManifestBytes: cfgB4Bytes,
          validationState: "ok",
          revocations: [{ publisher: PUBLISHER_A, fromBlock: 109n }],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "origin_sha256_mismatch",
    );
    await assert.rejects(
      () =>
        commitFencedConfigHydration(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          expectedBlockHash: h(110),
          expectedTxHash: txCfgBOrigin4,
          expectedLogIndex: 1,
          communityId: COMMUNITY_B,
          configRevision: 4n,
          originUrl: "https://community-b-wrong.example.invalid",
          rawManifestBytes: cfgB4Bytes,
          validationState: "ok",
          revocations: [{ publisher: PUBLISHER_A, fromBlock: 109n }],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "origin_sha256_mismatch",
    );
    // Genuine fenced repair with verified originUrl restores BOTH config_revisions.origin_url and communities.origin_url!
    const repairB4 = await commitFencedConfigHydration(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      expectedBlockHash: h(110),
      expectedTxHash: txCfgBOrigin4,
      expectedLogIndex: 1,
      communityId: COMMUNITY_B,
      configRevision: 4n,
      originUrl: newOriginB4Url,
      rawManifestBytes: cfgB4Bytes,
      validationState: "ok",
      revocations: [{ publisher: PUBLISHER_A, fromBlock: 109n }],
    });
    assert.equal(repairB4.applied, true);
    assert.equal(repairB4.policyState, "ok");
    const commBAfterOrigin = (
      await pool.query<{ origin_url: string | null; origin_revision: string; web2_verified_at_block: boolean }>(
        `SELECT origin_url, origin_revision, web2_verified_at_block FROM communities WHERE deployment_id = $1 AND community_id = $2`,
        [depLowTest.deploymentId, COMMUNITY_B],
      )
    ).rows[0]!;
    assert.equal(commBAfterOrigin.origin_url, newOriginB4Url, "Fenced repair must restore communities.origin_url");
    assert.equal(commBAfterOrigin.origin_revision, "2");
    assert.equal(commBAfterOrigin.web2_verified_at_block, false);

    // Replaying block 110 with the now-known originUrl matches the immutable on-chain checkpoint cleanly (no-op)!
    let replayB4Applied = true;
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      safeBlockNumber: 110n,
      safeBlockHash: h(110),
      applyReduction: async (ctx) => {
        replayB4Applied = (
          await applyCommunityConfigAndRevocationsInTx(ctx, {
            blockHash: h(110),
            txHash: txCfgBOrigin4,
            logIndex: 1,
            originLogIndex: 0,
            blockNumber: 110n,
            communityId: COMMUNITY_B,
            configRevision: 4n,
            publisher: PUBLISHER_B,
            controller: CONTROLLER_A,
            originUrl: newOriginB4Url,
            originSha256: newOriginB4Sha,
            originRevision: 2n,
            controllerRevision: 1n,
            manifestUri: "ipfs://bafy-b4",
            manifestSha256: sha256Hex(cfgB4Bytes),
            rawManifestBytes: cfgB4Bytes,
            validationState: "ok",
            revocations: [{ publisher: PUBLISHER_A, fromBlock: 109n }],
          })
        ).applied;
      },
      resolutions: [],
    });
    assert.equal(replayB4Applied, false, "Replay after origin URL hydration must match immutable checkpoint");

    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 110n,
          safeBlockHash: h(110),
          applyReduction: async (ctx) => {
            await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h(110),
              txHash: txCfgBOrigin4,
              logIndex: 1,
              originLogIndex: 0,
              blockNumber: 110n,
              communityId: COMMUNITY_B,
              configRevision: 4n,
              publisher: PUBLISHER_B,
              controller: CONTROLLER_A,
              originUrl: "https://community-b-spoofed.example.invalid",
              originSha256: sha256Hex("https://community-b-spoofed.example.invalid"),
              originRevision: 2n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-b4",
              manifestSha256: sha256Hex(cfgB4Bytes),
              rawManifestBytes: cfgB4Bytes,
              validationState: "ok",
              revocations: [{ publisher: PUBLISHER_A, fromBlock: 109n }],
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "conflicting_event_replay",
    );

    // Attempting to narrow a prior revocation (100 -> 105) at block 111 is rejected cleanly, keeping served_block at 110.
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 111n,
          safeBlockHash: h(111),
          applyReduction: async (ctx) => {
            await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h(111),
              txHash: txCfgRev7,
              logIndex: 1,
              originLogIndex: 0,
              blockNumber: 111n,
              communityId: COMMUNITY_A,
              configRevision: 7n,
              publisher: PUBLISHER_B,
              controller: CONTROLLER_A,
              originUrl: "https://community-a.example.invalid",
              originSha256: originShaCommATest2,
              originRevision: 1n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-cfg7",
              manifestSha256: sha256Hex(cfg7Bytes),
              rawManifestBytes: cfg7Bytes,
              validationState: "ok",
              revocations: [{ publisher: PUBLISHER_A, fromBlock: 105n }],
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "non_cumulative_publisher_revocations",
    );
    assert.equal(
      (await pool.query<{ served_block: string | null }>(`SELECT served_block FROM deployments WHERE deployment_id = $1`, [depLowTest.deploymentId])).rows[0]?.served_block,
      "110",
    );

    // R12 Blocking 1 (late repair after a newer revision): publish valid block 111, then at block 112
    // reduce COMMUNITY_B rev 5 (changed origin v5, manifest missing -> origin_url=NULL) followed by
    // COMMUNITY_B rev 6 (newer changed origin v6, manifest ok -> origin_url=v6). Late repair of rev 5
    // updates historical config_revisions[rev 5].origin_url = v5 and unlocks policy_state='ok' WITHOUT
    // overwriting communities.origin_url (which stays v6)!
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      safeBlockNumber: 111n,
      safeBlockHash: h(111),
      applyReduction: async (ctx) => {
        await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h(111),
          txHash: txCfgRev7,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: 111n,
          communityId: COMMUNITY_A,
          configRevision: 7n,
          publisher: PUBLISHER_B,
          controller: CONTROLLER_A,
          originUrl: "https://community-a.example.invalid",
          originSha256: originShaCommATest2,
          originRevision: 1n,
          controllerRevision: 1n,
          manifestUri: "ipfs://bafy-cfg7",
          manifestSha256: sha256Hex(cfg7Bytes),
          rawManifestBytes: cfg7Bytes,
          validationState: "ok",
          revocations: [
            { publisher: PUBLISHER_A, fromBlock: 107n },
            { publisher: PUBLISHER_A, fromBlock: 100n },
          ],
        });
      },
      resolutions: [],
    });
    const txCfgBOrigin5 = `0x${"2".repeat(63)}b` as Hex;
    const txCfgBOrigin6 = `0x${"2".repeat(63)}c` as Hex;
    const cfgB5Bytes = Buffer.from('{"cfg":"b5-origin-v5"}', "utf8");
    const cfgB6Bytes = Buffer.from('{"cfg":"b6-origin-v6"}', "utf8");
    const originB5Url = "https://community-b-v5.example.invalid";
    const originB6Url = "https://community-b-v6.example.invalid";
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,112,$2,$3,1766660412,TRUE)`,
      [depLowTest.deploymentId, h(112), h(111)],
    );
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: depLowTest.deploymentId,
      directoryAddress: depLowTest.directory.address,
      blockNumber: 112n,
      blockHash: h(112),
      parentHash: h(111),
      txHash: txCfgBOrigin5,
      txIndex: 0,
      communityId: COMMUNITY_B,
      configRevision: 5n,
      controller: CONTROLLER_A,
      publisher: PUBLISHER_B,
      manifestSha256: sha256Hex(cfgB5Bytes),
      manifestUri: "ipfs://bafy-b5",
      originSha256: sha256Hex(originB5Url),
      originRevision: 3n,
      controllerRevision: 1n,
    });
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: depLowTest.deploymentId,
      directoryAddress: depLowTest.directory.address,
      blockNumber: 112n,
      blockHash: h(112),
      parentHash: h(111),
      txHash: txCfgBOrigin6,
      txIndex: 1,
      communityId: COMMUNITY_B,
      configRevision: 6n,
      controller: CONTROLLER_A,
      publisher: PUBLISHER_B,
      manifestSha256: sha256Hex(cfgB6Bytes),
      manifestUri: "ipfs://bafy-b6",
      originSha256: sha256Hex(originB6Url),
      originRevision: 4n,
      controllerRevision: 1n,
    });
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
       VALUES
         ($1,$2,112,112,$3,$3,4,TRUE),
         ($1,$4,112,112,$3,$3,0,TRUE)`,
      [depLowTest.deploymentId, depLowTest.directory.address, h(112), depLowTest.posts.address],
    );
    await pool.query(
      `UPDATE deployments SET scanned_block = 112, scanned_block_hash = $2 WHERE deployment_id = $1`,
      [depLowTest.deploymentId, h(112)],
    );
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      safeBlockNumber: 112n,
      safeBlockHash: h(112),
      applyReduction: async (ctx) => {
        const resB5 = await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h(112),
          txHash: txCfgBOrigin5,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: 112n,
          communityId: COMMUNITY_B,
          configRevision: 5n,
          publisher: PUBLISHER_B,
          controller: CONTROLLER_A,
          originUrl: null,
          originSha256: sha256Hex(originB5Url),
          originRevision: 3n,
          controllerRevision: 1n,
          manifestUri: "ipfs://bafy-b5",
          manifestSha256: sha256Hex(cfgB5Bytes),
          rawManifestBytes: null,
          validationState: "missing",
          revocations: [],
        });
        assert.equal(resB5.policyState, "pending");
        const resB6 = await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h(112),
          txHash: txCfgBOrigin6,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: 112n,
          communityId: COMMUNITY_B,
          configRevision: 6n,
          publisher: PUBLISHER_B,
          controller: CONTROLLER_A,
          originUrl: originB6Url,
          originSha256: sha256Hex(originB6Url),
          originRevision: 4n,
          controllerRevision: 1n,
          manifestUri: "ipfs://bafy-b6",
          manifestSha256: sha256Hex(cfgB6Bytes),
          rawManifestBytes: cfgB6Bytes,
          validationState: "ok",
          revocations: [{ publisher: PUBLISHER_A, fromBlock: 109n }],
        });
        assert.equal(resB6.policyState, "pending", "COMMUNITY_B must stay pending until missing rev 5 is repaired");
      },
      resolutions: [],
    });
    const lateRepairB5 = await commitFencedConfigHydration(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      expectedBlockHash: h(112),
      expectedTxHash: txCfgBOrigin5,
      expectedLogIndex: 1,
      communityId: COMMUNITY_B,
      configRevision: 5n,
      originUrl: originB5Url,
      rawManifestBytes: cfgB5Bytes,
      validationState: "ok",
      revocations: [{ publisher: PUBLISHER_A, fromBlock: 109n }],
    });
    assert.equal(lateRepairB5.applied, true);
    assert.equal(lateRepairB5.policyState, "ok", "Repairing missing rev 5 unlocks contiguous history 1..6");
    const histB5Row = (
      await pool.query<{ origin_url: string | null; validation_state: string }>(
        `SELECT origin_url, validation_state FROM config_revisions WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 5`,
        [depLowTest.deploymentId, COMMUNITY_B],
      )
    ).rows[0]!;
    assert.equal(histB5Row.origin_url, originB5Url, "Historical rev 5 must record its repaired origin_url");
    assert.equal(histB5Row.validation_state, "ok");
    const commBAfterLateB5 = (
      await pool.query<{ origin_url: string | null; origin_revision: string; policy_state: string }>(
        `SELECT origin_url, origin_revision, policy_state FROM communities WHERE deployment_id = $1 AND community_id = $2`,
        [depLowTest.deploymentId, COMMUNITY_B],
      )
    ).rows[0]!;
    assert.equal(commBAfterLateB5.origin_url, originB6Url, "Late repair of older rev 5 must NOT overwrite newer rev 6 origin_url");
    assert.equal(commBAfterLateB5.origin_revision, "4");
    assert.equal(commBAfterLateB5.policy_state, "ok");

    // R13 High 3 (missing contract scan, divergent boundary, valid zero-log range) at empty block 113:
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,113,$2,$3,1766660413,TRUE)`,
      [depLowTest.deploymentId, h(113), h(112)],
    );
    // Insert ONLY Posts range for 113, omitting Directory range!
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
       VALUES ($1,$2,113,113,$3,$3,0,TRUE)`,
      [depLowTest.deploymentId, depLowTest.posts.address, h(113)],
    );
    await pool.query(
      `UPDATE deployments SET scanned_block = 113, scanned_block_hash = $2 WHERE deployment_id = $1`,
      [depLowTest.deploymentId, h(113)],
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 113n,
          safeBlockHash: h(113),
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "scan_range_coverage_gap",
    );
    const afterMissingDirScan = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(afterMissingDirScan.served_block, "112", "Missing Directory scan range must keep served_block at 112");
    assert.equal(afterMissingDirScan.freeze_reason, "scan_range_coverage_gap");
    assert.equal(BigInt(afterMissingDirScan.reconciliation_version), test2FenceVer + 1n);
    test2FenceVer = BigInt(afterMissingDirScan.reconciliation_version);

    // Divergent boundary hash on Directory range for 113 -> freezes under lock with scan_range_boundary_mismatch!
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
       VALUES ($1,$2,113,113,$3,$4,0,TRUE)`,
      [depLowTest.deploymentId, depLowTest.directory.address, h(113), `0x${"d".repeat(64)}`],
    );
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [depLowTest.deploymentId]);
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 113n,
          safeBlockHash: h(113),
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "scan_range_boundary_mismatch",
    );
    const afterDivBoundary = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(afterDivBoundary.served_block, "112");
    assert.equal(afterDivBoundary.freeze_reason, "scan_range_boundary_mismatch");
    assert.equal(BigInt(afterDivBoundary.reconciliation_version), test2FenceVer + 1n);
    test2FenceVer = BigInt(afterDivBoundary.reconciliation_version);

    // R14 High 1: Reject negative log_count at schema level, freeze on missing raw_log (log_count=1, 0 rows)
    // and extra raw_log (log_count=0, 1 row) before invoking callback, refuse inconsistent range on rollback,
    // and accept valid zero-log range (log_count=0, 0 rows)!
    await expectPgErrorCode(
      () =>
        pool.query(
          `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
           VALUES ($1,$2,113,113,$3,$3,-1,TRUE)`,
          [depLowTest.deploymentId, depLowTest.directory.address, h(113)],
        ),
      "23514",
    );
    // Missing raw_log: range claims log_count=1 with 0 canonical raw_logs in block 113!
    await pool.query(
      `DELETE FROM scan_ranges WHERE deployment_id = $1 AND contract_address = $2 AND from_block = 113`,
      [depLowTest.deploymentId, depLowTest.directory.address],
    );
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
       VALUES ($1,$2,113,113,$3,$3,1,TRUE)`,
      [depLowTest.deploymentId, depLowTest.directory.address, h(113)],
    );
    await pool.query(
      `UPDATE tip_watcher_state SET observed_tip_block = 113, observed_tip_hash = $2, covered_from_block = 98, last_ok_at = now(), last_error = NULL
        WHERE deployment_id = $1`,
      [depLowTest.deploymentId, h(113)],
    );
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [depLowTest.deploymentId]);
    let missingLogCbCalled = false;
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 113n,
          safeBlockHash: h(113),
          applyReduction: async () => {
            missingLogCbCalled = true;
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "scan_range_log_count_mismatch",
    );
    assert.equal(missingLogCbCalled, false, "Callback must not run when scan_range log_count disagrees with raw_logs");
    const afterMissingLogCount = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(afterMissingLogCount.served_block, "112");
    assert.equal(afterMissingLogCount.freeze_reason, "scan_range_log_count_mismatch");
    assert.equal(BigInt(afterMissingLogCount.reconciliation_version), test2FenceVer + 1n);
    const watcherAfterMissingLog = (
      await pool.query<{ last_ok_at: unknown; last_error: string | null }>(
        `SELECT last_ok_at, last_error FROM tip_watcher_state WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(watcherAfterMissingLog.last_ok_at, null);
    assert.equal(watcherAfterMissingLog.last_error, "scan_range_log_count_mismatch");
    test2FenceVer = BigInt(afterMissingLogCount.reconciliation_version);

    // Rollback must also refuse an inconsistent log_count range as proven recovery evidence!
    await assert.rejects(
      () =>
        rollbackDeploymentToAncestor(pool, {
          deploymentId: depLowTest.deploymentId,
          ancestorBlockNumber: 113n,
          ancestorBlockHash: h(113),
          freezeReason: "inconsistent_count_rollback",
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "scan_range_log_count_mismatch",
    );
    test2FenceVer = BigInt(
      (await pool.query<{ reconciliation_version: string }>(`SELECT reconciliation_version FROM deployments WHERE deployment_id = $1`, [depLowTest.deploymentId])).rows[0]!.reconciliation_version,
    );

    // Extra raw_log: range claims log_count=0 while 1 canonical raw_log exists in block 113!
    const txExtra113 = `0x${"e".repeat(62)}13` as Hex;
    await pool.query(
      `UPDATE scan_ranges SET log_count = 0 WHERE deployment_id = $1 AND contract_address = $2 AND from_block = 113`,
      [depLowTest.deploymentId, depLowTest.directory.address],
    );
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES ($1,$2,$3,$4,0,113,$5,0,$6,'[]'::jsonb,'0x',TRUE)`,
      [depLowTest.deploymentId, depLowTest.directory.address, h(113), txExtra113, h(112), `0x${"a".repeat(64)}`],
    );
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [depLowTest.deploymentId]);
    let extraLogCbCalled = false;
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 113n,
          safeBlockHash: h(113),
          applyReduction: async () => {
            extraLogCbCalled = true;
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "scan_range_log_count_mismatch",
    );
    assert.equal(extraLogCbCalled, false);
    const afterExtraLogCount = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(afterExtraLogCount.served_block, "112");
    assert.equal(afterExtraLogCount.freeze_reason, "scan_range_log_count_mismatch");
    assert.equal(BigInt(afterExtraLogCount.reconciliation_version), test2FenceVer + 1n);
    test2FenceVer = BigInt(afterExtraLogCount.reconciliation_version);
    await pool.query(`DELETE FROM raw_logs WHERE deployment_id = $1 AND tx_hash = $2`, [depLowTest.deploymentId, txExtra113]);

    // Valid zero-log Directory range [113, 113] (log_count=0, 0 rows) -> publishes cleanly!
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [depLowTest.deploymentId]);
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      safeBlockNumber: 113n,
      safeBlockHash: h(113),
      resolutions: [],
    });
    assert.equal(
      (await pool.query<{ served_block: string | null }>(`SELECT served_block FROM deployments WHERE deployment_id = $1`, [depLowTest.deploymentId])).rows[0]?.served_block,
      "113",
      "Valid zero-log scan ranges for both contracts must advance served_block cleanly",
    );

    // R14 High 2 (unproven gap above safe target through claimed scanned_block):
    // With served=113 and scanned=116, leaving an interior gap at 115 (ranges [114,114] and [116,116])
    // OR omitting trailing range [116,116] MUST freeze BEFORE callback even when publishing lower safe target 114!
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES
         ($1,114,$2,$3,1766660414,TRUE),
         ($1,115,$4,$2,1766660415,TRUE),
         ($1,116,$5,$4,1766660416,TRUE)`,
      [depLowTest.deploymentId, h(114), h(113), h(115), h(116)],
    );
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
       VALUES
         ($1,$2,114,114,$3,$3,0,TRUE),
         ($1,$2,116,116,$4,$4,0,TRUE),
         ($1,$5,114,116,$3,$4,0,TRUE)`,
      [depLowTest.deploymentId, depLowTest.directory.address, h(114), h(116), depLowTest.posts.address],
    );
    await pool.query(
      `UPDATE deployments SET scanned_block = 116, scanned_block_hash = $2 WHERE deployment_id = $1`,
      [depLowTest.deploymentId, h(116)],
    );
    await pool.query(
      `UPDATE tip_watcher_state SET observed_tip_block = 116, observed_tip_hash = $2, covered_from_block = 98, last_ok_at = now(), last_error = NULL
        WHERE deployment_id = $1`,
      [depLowTest.deploymentId, h(116)],
    );
    let gapAboveSafeCbCalled = false;
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 114n,
          safeBlockHash: h(114),
          applyReduction: async () => {
            gapAboveSafeCbCalled = true;
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "scan_range_coverage_gap",
    );
    assert.equal(gapAboveSafeCbCalled, false, "Interior gap above safe target through scanned_block must freeze before callback");
    const afterInteriorGapAboveSafe = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(afterInteriorGapAboveSafe.served_block, "113");
    assert.equal(afterInteriorGapAboveSafe.freeze_reason, "scan_range_coverage_gap");
    assert.equal(BigInt(afterInteriorGapAboveSafe.reconciliation_version), test2FenceVer + 1n);
    const watcherAfterGapAboveSafe = (
      await pool.query<{ last_ok_at: unknown; last_error: string | null }>(
        `SELECT last_ok_at, last_error FROM tip_watcher_state WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(watcherAfterGapAboveSafe.last_ok_at, null);
    assert.equal(watcherAfterGapAboveSafe.last_error, "scan_range_coverage_gap");
    test2FenceVer = BigInt(afterInteriorGapAboveSafe.reconciliation_version);

    // Also omit trailing range [116,116] while [114,115] is covered and scanned=116 -> freezes before callback!
    await pool.query(
      `DELETE FROM scan_ranges WHERE deployment_id = $1 AND from_block >= 114`,
      [depLowTest.deploymentId],
    );
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
       VALUES
         ($1,$2,114,115,$3,$4,0,TRUE),
         ($1,$5,114,115,$3,$4,0,TRUE)`,
      [depLowTest.deploymentId, depLowTest.directory.address, h(114), h(115), depLowTest.posts.address],
    );
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [depLowTest.deploymentId]);
    let tailGapCbCalled = false;
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 114n,
          safeBlockHash: h(114),
          applyReduction: async () => {
            tailGapCbCalled = true;
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "scan_range_coverage_gap",
    );
    assert.equal(tailGapCbCalled, false, "Missing trailing scanned block range must freeze before callback");
    const afterTailGapAboveSafe = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(afterTailGapAboveSafe.served_block, "113");
    assert.equal(afterTailGapAboveSafe.freeze_reason, "scan_range_coverage_gap");
    assert.equal(BigInt(afterTailGapAboveSafe.reconciliation_version), test2FenceVer + 1n);
    test2FenceVer = BigInt(afterTailGapAboveSafe.reconciliation_version);

    // R15 High 1: Prove candidate lies on the parent-linked canonical chain through scanned_block_hash
    // (including intact interval stale-caller rejection, replaced interior header inside a complete
    // zero-log range, same-height retry under a broken suffix, missing interior header above a lower
    // safe target, and positive advance on the intact interval)!
    const h115Alt = `0x${"c".repeat(62)}15` as Hex;
    const h116Alt = `0x${"c".repeat(62)}16` as Hex;
    await pool.query(`DELETE FROM scan_ranges WHERE deployment_id = $1 AND from_block >= 114`, [depLowTest.deploymentId]);
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
       VALUES
         ($1,$2,114,116,$3,$4,0,TRUE),
         ($1,$5,114,116,$3,$4,0,TRUE)`,
      [depLowTest.deploymentId, depLowTest.directory.address, h(114), h(116), depLowTest.posts.address],
    );
    await pool.query(
      `UPDATE tip_watcher_state SET observed_tip_block = 116, observed_tip_hash = $2, covered_from_block = 98, last_ok_at = now(), last_error = NULL
        WHERE deployment_id = $1`,
      [depLowTest.deploymentId, h(116)],
    );
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [depLowTest.deploymentId]);

    // (a) Intact interval [113, 116]: stale caller hash at 115 rejects normally with NO freeze!
    let stale115CbCalled = false;
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 115n,
          safeBlockHash: h115Alt,
          applyReduction: async () => {
            stale115CbCalled = true;
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "safe_header_not_canonical",
    );
    assert.equal(stale115CbCalled, false, "Stale caller hash must not invoke callback");
    const afterStale115 = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(afterStale115.served_block, "113");
    assert.equal(afterStale115.freeze_reason, null, "Stale caller hash against intact chain must not freeze");
    assert.equal(BigInt(afterStale115.reconciliation_version), test2FenceVer);
    const watcherAfterStale115 = (
      await pool.query<{ last_ok_at: unknown; last_error: string | null }>(
        `SELECT last_ok_at, last_error FROM tip_watcher_state WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.notEqual(watcherAfterStale115.last_ok_at, null, "Stale caller hash must leave watcher intact");
    assert.equal(watcherAfterStale115.last_error, null);

    // (b) Exact R15 branch-split attack: replace only canonical header 115 with h115Alt (parent h(114))
    // while canonical header 116 still names original h(115) as its parent, and request (115, h115Alt)!
    await pool.query(`DELETE FROM block_headers WHERE deployment_id = $1 AND block_number = 115`, [depLowTest.deploymentId]);
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,115,$2,$3,1766660415,TRUE)`,
      [depLowTest.deploymentId, h115Alt, h(114)],
    );
    let splitBranchCbCalled = false;
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 115n,
          safeBlockHash: h115Alt,
          applyReduction: async () => {
            splitBranchCbCalled = true;
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "canonical_header_coverage_break",
    );
    assert.equal(splitBranchCbCalled, false, "Interior branch replacement must freeze before callback");
    const afterSplit115 = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(afterSplit115.served_block, "113");
    assert.equal(afterSplit115.freeze_reason, "canonical_header_coverage_break");
    assert.equal(BigInt(afterSplit115.reconciliation_version), test2FenceVer + 1n);
    const watcherAfterSplit115 = (
      await pool.query<{ last_ok_at: unknown; last_error: string | null }>(
        `SELECT last_ok_at, last_error FROM tip_watcher_state WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(watcherAfterSplit115.last_ok_at, null);
    assert.equal(watcherAfterSplit115.last_error, "canonical_header_coverage_break");
    test2FenceVer = BigInt(afterSplit115.reconciliation_version);

    // Same-height retry at 113 (both matching hash AND divergent hash!) while suffix 115 -> 116 is broken
    // must BOTH freeze before callback rather than skipping the parent check!
    const h113Alt = `0x${"c".repeat(62)}13` as Hex;
    for (const [label, retryHash] of [
      ["matching same-height retry", h(113)],
      ["divergent same-height request", h113Alt],
    ] as const) {
      await pool.query(
        `UPDATE tip_watcher_state SET observed_tip_block = 116, observed_tip_hash = $2, covered_from_block = 98, last_ok_at = now(), last_error = NULL
          WHERE deployment_id = $1`,
        [depLowTest.deploymentId, h(116)],
      );
      await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [depLowTest.deploymentId]);
      let sameHeightBrokenCbCalled = false;
      await assert.rejects(
        () =>
          publishSafeStateAndResolveHolds(pool, {
            deploymentId: depLowTest.deploymentId,
            expectedReconciliationVersion: test2FenceVer,
            safeBlockNumber: 113n,
            safeBlockHash: retryHash,
            applyReduction: async () => {
              sameHeightBrokenCbCalled = true;
            },
            resolutions: [],
          }),
        (err: unknown) => err instanceof AggregateError && err.code === "canonical_header_coverage_break",
        `${label} with broken suffix must freeze under lock`,
      );
      assert.equal(sameHeightBrokenCbCalled, false, `${label} with broken suffix must freeze before callback`);
      const afterSameHeightBroken = (
        await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
          `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
          [depLowTest.deploymentId],
        )
      ).rows[0]!;
      assert.equal(afterSameHeightBroken.served_block, "113");
      assert.equal(afterSameHeightBroken.freeze_reason, "canonical_header_coverage_break");
      assert.equal(BigInt(afterSameHeightBroken.reconciliation_version), test2FenceVer + 1n);
      const watcherAfterSameHeightBroken = (
        await pool.query<{ last_ok_at: unknown; last_error: string | null }>(
          `SELECT last_ok_at, last_error FROM tip_watcher_state WHERE deployment_id = $1`,
          [depLowTest.deploymentId],
        )
      ).rows[0]!;
      assert.equal(watcherAfterSameHeightBroken.last_ok_at, null);
      assert.equal(watcherAfterSameHeightBroken.last_error, "canonical_header_coverage_break");
      test2FenceVer = BigInt(afterSameHeightBroken.reconciliation_version);
    }

    // (c) Missing interior header 115 above a lower safe target 114 must freeze before callback!
    await pool.query(`DELETE FROM block_headers WHERE deployment_id = $1 AND block_number = 115`, [depLowTest.deploymentId]);
    await pool.query(
      `UPDATE tip_watcher_state SET observed_tip_block = 116, observed_tip_hash = $2, covered_from_block = 98, last_ok_at = now(), last_error = NULL
        WHERE deployment_id = $1`,
      [depLowTest.deploymentId, h(116)],
    );
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [depLowTest.deploymentId]);
    let missingInterior115CbCalled = false;
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 114n,
          safeBlockHash: h(114),
          applyReduction: async () => {
            missingInterior115CbCalled = true;
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "canonical_header_coverage_break",
    );
    assert.equal(missingInterior115CbCalled, false, "Missing interior header above lower safe target must freeze before callback");
    const afterMissing115 = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(afterMissing115.served_block, "113");
    assert.equal(afterMissing115.freeze_reason, "canonical_header_coverage_break");
    assert.equal(BigInt(afterMissing115.reconciliation_version), test2FenceVer + 1n);
    const watcherAfterMissing115 = (
      await pool.query<{ last_ok_at: unknown; last_error: string | null }>(
        `SELECT last_ok_at, last_error FROM tip_watcher_state WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(watcherAfterMissing115.last_ok_at, null);
    assert.equal(watcherAfterMissing115.last_error, "canonical_header_coverage_break");
    test2FenceVer = BigInt(afterMissing115.reconciliation_version);

    // (d) Restore genuine header 115 and verify intact interval advances served_block 113 -> 114 while scanned stays 116!
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,115,$2,$3,1766660415,TRUE)`,
      [depLowTest.deploymentId, h(115), h(114)],
    );
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [depLowTest.deploymentId]);
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: test2FenceVer,
      safeBlockNumber: 114n,
      safeBlockHash: h(114),
      resolutions: [],
    });
    assert.equal(
      (await pool.query<{ served_block: string | null }>(`SELECT served_block FROM deployments WHERE deployment_id = $1`, [depLowTest.deploymentId])).rows[0]?.served_block,
      "114",
      "Intact canonical chain through scanned_block 116 must advance served_block cleanly to 114",
    );

    // R13 High 2 (divergent stored scanned_block_hash at empty scanned block 116 ahead of served 114):
    // Submitting stored hash A, replacement hash B, OR lower target 115 MUST ALL freeze under lock!
    await pool.query(`DELETE FROM block_headers WHERE deployment_id = $1 AND block_number = 116`, [depLowTest.deploymentId]);
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,116,$2,$3,1766660416,TRUE)`,
      [depLowTest.deploymentId, h116Alt, h(115)],
    );
    for (const [label, targetBlk, targetHash] of [
      ["old scanned hash A", 116n, h(116)],
      ["replacement scanned hash B", 116n, h116Alt],
      ["lower target 115 below broken scanned head", 115n, h(115)],
    ] as const) {
      await assert.rejects(
        () =>
          publishSafeStateAndResolveHolds(pool, {
            deploymentId: depLowTest.deploymentId,
            expectedReconciliationVersion: test2FenceVer,
            safeBlockNumber: targetBlk,
            safeBlockHash: targetHash,
            resolutions: [],
          }),
        (err: unknown) => err instanceof AggregateError && err.code === "canonical_header_coverage_break",
        `Broken scanned_block_hash must freeze on ${label}`,
      );
      const depAfterBrokenScan = (
        await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
          `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
          [depLowTest.deploymentId],
        )
      ).rows[0]!;
      assert.equal(depAfterBrokenScan.served_block, "114");
      assert.equal(depAfterBrokenScan.freeze_reason, "canonical_header_coverage_break");
      assert.equal(BigInt(depAfterBrokenScan.reconciliation_version), test2FenceVer + 1n);
      test2FenceVer = BigInt(depAfterBrokenScan.reconciliation_version);
      await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [depLowTest.deploymentId]);
    }
    // Restore canonical header at 116 so trailing cleanup/rollback runs cleanly against an intact anchor!
    await pool.query(`DELETE FROM block_headers WHERE deployment_id = $1 AND block_number = 116`, [depLowTest.deploymentId]);
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,116,$2,$3,1766660416,TRUE)`,
      [depLowTest.deploymentId, h(116), h(115)],
    );

    // Clean up test-2 synthetic posts, revocations, configs, sibling COMMUNITY_B, authorities, and restore COMMUNITY_A baseline.
    await withTransaction(pool, async (client) => {
      await client.query(`DELETE FROM publisher_revocations WHERE deployment_id = $1`, [depLowTest.deploymentId]);
      await client.query(`DELETE FROM post_revisions WHERE deployment_id = $1`, [depLowTest.deploymentId]);
      await client.query(`DELETE FROM posts WHERE deployment_id = $1`, [depLowTest.deploymentId]);
      await client.query(`DELETE FROM config_revisions WHERE deployment_id = $1`, [depLowTest.deploymentId]);
      await client.query(`DELETE FROM proof_authorities WHERE deployment_id = $1`, [depLowTest.deploymentId]);
      await client.query(`DELETE FROM proof_authority_baselines WHERE deployment_id = $1`, [depLowTest.deploymentId]);
      await client.query(`DELETE FROM projection_applied_events WHERE deployment_id = $1`, [depLowTest.deploymentId]);
      await client.query(`DELETE FROM raw_logs WHERE deployment_id = $1`, [depLowTest.deploymentId]);
      await client.query(`DELETE FROM scan_ranges WHERE deployment_id = $1`, [depLowTest.deploymentId]);
      await client.query(`DELETE FROM communities WHERE deployment_id = $1 AND community_id = $2`, [depLowTest.deploymentId, COMMUNITY_B]);
      await client.query(
        `UPDATE communities
            SET config_revision = 4,
                config_sha256 = $3,
                publisher = $4,
                controller = $5,
                origin_url = 'https://community-a.example.invalid',
                origin_sha256 = $6,
                origin_revision = 1,
                controller_revision = 1,
                policy_state = 'ok',
                web2_verified_at_block = TRUE
          WHERE deployment_id = $1 AND community_id = $2`,
        [depLowTest.deploymentId, COMMUNITY_A, CONFIG_HASH_A, PUBLISHER_A, CONTROLLER_A, sha256Hex("https://community-a.example.invalid")],
      );
    });

    // R14 Medium 3 (pre-start rollback): rolling back depLowTest (startBlock=98) to an ancestor at
    // block 96 (with NO header 97!) must reset scanned/reconciled/served heads to NULL while retaining
    // canonical header 96 as evidence, so subsequent recovery from 98..100 publishes cleanly without header 97!
    const h96 = `0x${"1".repeat(62)}60` as Hex;
    const h98Rec = `0x${"2".repeat(62)}62` as Hex;
    const h99Rec = `0x${"2".repeat(62)}63` as Hex;
    const h100Rec = `0x${"2".repeat(62)}64` as Hex;
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,96,$2,$3,1766660396,TRUE)`,
      [depLowTest.deploymentId, h96, `0x${"0".repeat(64)}`],
    );
    const rolledPreStart = await rollbackDeploymentToAncestor(pool, {
      deploymentId: depLowTest.deploymentId,
      ancestorBlockNumber: 96n,
      ancestorBlockHash: h96,
      freezeReason: "pre_start_reorg",
    });
    assert.equal(rolledPreStart.scannedBlock, null, "Pre-start rollback must reset scanned_block to NULL");
    assert.equal(rolledPreStart.reconciledBlock, null, "Pre-start rollback must reset reconciled_block to NULL");
    assert.equal(rolledPreStart.servedBlock, null, "Pre-start rollback must reset served_block to NULL");
    assert.equal(
      (await pool.query(`SELECT 1 FROM block_headers WHERE deployment_id = $1 AND block_number = 96 AND block_hash = $2 AND canonical = TRUE`, [depLowTest.deploymentId, h96])).rowCount,
      1,
      "Pre-start canonical ancestor header 96 must be retained as evidence",
    );
    assert.equal(
      (await pool.query(`SELECT 1 FROM block_headers WHERE deployment_id = $1 AND block_number = 97`, [depLowTest.deploymentId])).rowCount,
      0,
      "Header 97 must remain absent",
    );
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES
         ($1,98,$2,$3,1766660398,TRUE),
         ($1,99,$4,$2,1766660399,TRUE),
         ($1,100,$5,$4,1766660400,TRUE)`,
      [depLowTest.deploymentId, h98Rec, `0x${"0".repeat(64)}`, h99Rec, h100Rec],
    );
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
       VALUES
         ($1,$2,98,100,$3,$4,0,TRUE),
         ($1,$5,98,100,$3,$4,0,TRUE)`,
      [depLowTest.deploymentId, depLowTest.directory.address, h98Rec, h100Rec, depLowTest.posts.address],
    );
    await pool.query(
      `UPDATE deployments SET freeze_reason = NULL, scanned_block = 100, scanned_block_hash = $2 WHERE deployment_id = $1`,
      [depLowTest.deploymentId, h100Rec],
    );
    // Also verify initial publication (served_block=NULL) catches a broken header link ABOVE safeBlockNumber
    // (block 99 replaced breaking 99 -> 100 while requesting initial safe target 98)!
    const h99Broken = `0x${"2".repeat(62)}f9` as Hex;
    await pool.query(`DELETE FROM block_headers WHERE deployment_id = $1 AND block_number = 99`, [depLowTest.deploymentId]);
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,99,$2,$3,1766660399,TRUE)`,
      [depLowTest.deploymentId, h99Broken, h98Rec],
    );
    await pool.query(
      `UPDATE tip_watcher_state SET observed_tip_block = 100, observed_tip_hash = $2, covered_from_block = 98, last_ok_at = now(), last_error = NULL
        WHERE deployment_id = $1`,
      [depLowTest.deploymentId, h100Rec],
    );
    let initSuffixBrokenCbCalled = false;
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: rolledPreStart.reconciliationVersion,
          safeBlockNumber: 98n,
          safeBlockHash: h98Rec,
          applyReduction: async () => {
            initSuffixBrokenCbCalled = true;
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "canonical_header_coverage_break",
    );
    assert.equal(initSuffixBrokenCbCalled, false, "Initial publication with broken suffix above safe target must freeze before callback");
    const afterInitSuffixBroken = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(afterInitSuffixBroken.served_block, null);
    assert.equal(afterInitSuffixBroken.freeze_reason, "canonical_header_coverage_break");
    assert.equal(BigInt(afterInitSuffixBroken.reconciliation_version), rolledPreStart.reconciliationVersion + 1n);
    const watcherAfterInitSuffixBroken = (
      await pool.query<{ last_ok_at: unknown; last_error: string | null }>(
        `SELECT last_ok_at, last_error FROM tip_watcher_state WHERE deployment_id = $1`,
        [depLowTest.deploymentId],
      )
    ).rows[0]!;
    assert.equal(watcherAfterInitSuffixBroken.last_ok_at, null);
    assert.equal(watcherAfterInitSuffixBroken.last_error, "canonical_header_coverage_break");
    const postInitSuffixVer = BigInt(afterInitSuffixBroken.reconciliation_version);

    // Restore genuine header 99, unfreeze, and complete recovery publication 98..100 without header 97!
    await pool.query(`DELETE FROM block_headers WHERE deployment_id = $1 AND block_number = 99`, [depLowTest.deploymentId]);
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,99,$2,$3,1766660399,TRUE)`,
      [depLowTest.deploymentId, h99Rec, h98Rec],
    );
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [depLowTest.deploymentId]);
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: depLowTest.deploymentId,
      expectedReconciliationVersion: postInitSuffixVer,
      safeBlockNumber: 100n,
      safeBlockHash: h100Rec,
      resolutions: [],
    });
    assert.equal(
      (await pool.query<{ served_block: string | null }>(`SELECT served_block FROM deployments WHERE deployment_id = $1`, [depLowTest.deploymentId])).rows[0]?.served_block,
      "100",
      "Recovery from 98..100 after pre-start rollback to 96 must succeed without header 97",
    );
    test2FenceVer = postInitSuffixVer;

    // Reject a late lower canonical head (99 after 100) and wrong expectedReconciliationVersion!
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer,
          safeBlockNumber: 99n,
          safeBlockHash: h99Rec,
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "backward_publication_rejected",
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: depLowTest.deploymentId,
          expectedReconciliationVersion: test2FenceVer + 99n,
          safeBlockNumber: 100n,
          safeBlockHash: h100Rec,
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "reconciliation_version_mismatch",
    );

    // Returning branch can reinsert cleared orphan hold cleanly via partial unique index.
    const reinserted = await recordAdverseHold(pool, {
      deploymentId: depLowTest.deploymentId,
      scopeKind: "proof_type",
      proofType: "web2",
      reasonCode: "web2_invalidated",
      observedBlockNumber: 105n,
      observedBlockHash: orphanH105,
      logIdentity: "orphan:0",
    });
    assert.equal(reinserted.created, true);
    assert.notEqual(reinserted.holdId, holdOrphan.holdId);

    // Moderation overrides + feed_snapshot_items constraint checks.
    await recordModerationOverride(pool, {
      deploymentId: depLowTest.deploymentId,
      scopeKind: "post",
      communityId: COMMUNITY_A,
      targetId: SONG_POST_A,
      action: "hide",
      reasonCode: "policy_takedown",
    });
    await recordModerationOverride(pool, {
      deploymentId: depLowTest.deploymentId,
      scopeKind: "post",
      communityId: COMMUNITY_A,
      targetId: SONG_POST_A,
      action: "suppress_media",
      reasonCode: "media_takedown",
    });
    await expectPgErrorCode(
      () =>
        recordModerationOverride(pool, {
          deploymentId: depLowTest.deploymentId,
          scopeKind: "post",
          communityId: COMMUNITY_A,
          targetId: SONG_POST_A,
          action: "hide",
          reasonCode: "dup",
        }),
      "23505",
    );

    const snapId = randomUUID();
    await pool.query(
      `INSERT INTO feed_snapshots (snapshot_id, deployment_id, endpoint, filters_hash, block_hash, projection_version, created_at_ms, expires_at_ms)
       VALUES ($1,$2,'/v1/communities','none',$3,1,$4,$5)`,
      [snapId, depLowTest.deploymentId, h(105), NOW_MS, NOW_MS + 30_000],
    );
    await pool.query(
      `INSERT INTO feed_snapshot_items (snapshot_id, ordinal, item_kind, community_id, post_id, displayed_rev, manifest_sha256, live_version, sort_ts_ms)
       VALUES ($1, 0, 'community', $2, NULL, NULL, NULL, NULL, NULL)`,
      [snapId, COMMUNITY_A],
    );
    await expectPgErrorCode(
      () =>
        pool.query(
          `INSERT INTO feed_snapshot_items (snapshot_id, ordinal, item_kind, community_id, post_id, displayed_rev, manifest_sha256, live_version, sort_ts_ms)
           VALUES ($1, 1, 'community', $2, $3, NULL, NULL, NULL, NULL)`,
          [snapId, COMMUNITY_A, SONG_POST_A],
        ),
      "23514",
    );
  });

  await t.test("3. Discovery fencing: resync_required, global watermarks, snapshot clears, attempt vs gen retirement, mixed-ID isolation, direct rebind, ended Live", async () => {
    const makeBinding = (dep: AdmittedDeploymentConfig, recVer = 0n, cfgHash = CONFIG_HASH_A): ExpectedDiscoveryBinding => ({
      deploymentId: dep.deploymentId,
      reconciliationVersion: recVer,
      chainId: dep.chainId,
      isTestnet: dep.isTestnet,
      directoryAddress: dep.directory.address,
      postsAddress: dep.posts.address,
      communityId: COMMUNITY_A,
      installationId: INSTALL_A,
      configurationRevision: 4n,
      configurationSha256: cfgHash,
      controllerRevision: 1n,
      originRevision: 1n,
      canonicalOrigin: "https://community-a.example.invalid",
    });

    const wireBindingOf = (b: ExpectedDiscoveryBinding) => ({
      chainId: b.chainId,
      directoryAddress: b.directoryAddress,
      postsAddress: b.postsAddress,
      communityId: b.communityId,
      installationId: b.installationId,
      configurationRevision: b.configurationRevision.toString(),
      configurationSha256: b.configurationSha256,
      controllerRevision: b.controllerRevision.toString(),
      originRevision: b.originRevision.toString(),
      canonicalOrigin: b.canonicalOrigin,
    });

    const features = { study: true, karaoke: true, dance: false, rewards: true, live: true, videos: true };
    const display = {
      name: "Example Community A",
      description: "Public songs released by this community.",
      lang: "en",
      dir: "ltr",
      avatarUrl: "/api/public/community/avatar.jpg",
      coverUrl: null,
      reportUrl: "https://community-a.example.invalid/report",
    };

    const recVer6343 = BigInt(
      (await pool.query<{ reconciliation_version: string }>(`SELECT reconciliation_version FROM deployments WHERE deployment_id = $1`, [dep6343.deploymentId])).rows[0]!.reconciliation_version,
    );
    const recVer4326 = BigInt(
      (await pool.query<{ reconciliation_version: string }>(`SELECT reconciliation_version FROM deployments WHERE deployment_id = $1`, [dep4326Test.deploymentId])).rows[0]!.reconciliation_version,
    );
    const b6343 = makeBinding(dep6343, recVer6343);
    const b4326 = makeBinding(dep4326Test, recVer4326);

    const makeSongWire = (postId: Hex, songKey: Hex, expiresAtMs: number | null = null, visible = true) => ({
      postId,
      songKey,
      kind: "song" as const,
      chainRevision: "1",
      manifestSha256: MANIFEST_HASH_SONG,
      visible,
      withdrawn: !visible,
      lostFiles: false,
      catalogState: "published" as const,
      titleOverride: null,
      artistOverride: "Ensemble One",
      hasArtwork: true,
      artworkSha256: ARTWORK_HASH_SONG,
      approvedForDisplay: visible,
      activities: { study: true, karaoke: true, dance: false },
      expiresAtMs,
    });
    const makeVideoWire = (postId: Hex, videoUuid: string | null) => ({
      postId,
      kind: "video" as const,
      chainRevision: "1",
      manifestSha256: MANIFEST_HASH_VIDEO,
      visible: true,
      withdrawn: false,
      lostFiles: false,
      approvedForDisplay: true,
      videoUuid,
      expiresAtMs: null,
    });

    const songKeyB = songKeyOf({ chainId: 6343, posts: dep6343.posts.address, communityId: COMMUNITY_A, postId: SONG_POST_B });
    const songKeyC = songKeyOf({ chainId: 6343, posts: dep6343.posts.address, communityId: COMMUNITY_A, postId: SONG_POST_C });

    const liveCardWire = {
      postId: LIVE_POST_A,
      slug: "live-1766659800-a1b2c3d4",
      title: "Evening Session",
      authorId: AUTHOR_A,
      state: "live",
      postPath: "/posts/live-1766659800-a1b2c3d4/",
      interrupted: false,
      startedAtMs: NOW_MS - 600_000,
      endedAtMs: null,
      replayUntilMs: NOW_MS + 259_200_000,
      replayLostAtMs: null,
      replayState: null,
    };
    const openDrawWire = {
      postId: SONG_POST_A,
      songKey: EXPECTED_SONG_KEY_A,
      activity: "karaoke",
      mode: "quicknet-6343",
      practiceOnly: true,
      opensAtMs: NOW_MS - 3_600_000,
      cutoffAtMs: NOW_MS + 3_600_000,
    };

    const baseDelta = {
      schema: "pirate.community-discovery/1",
      mode: "delta",
      binding: wireBindingOf(b6343),
      generation: GEN_1,
      since: "1",
      seq: "1",
      headSeq: "1",
      compactionFloorSeq: "0",
      responseVersion: "1",
      hasMore: false,
      issuedAtMs: NOW_MS,
      expiresAtMs: NOW_MS + 30_000,
      features,
      communityDisplay: display,
      events: [],
      livePostsComplete: true,
      livePosts: [],
      openDrawsComplete: true,
      openDraws: [],
    };

    // Wire rejections including future Live startedAtMs and old ended Live card without retention deadline (R2 Finding 9).
    assert.throws(
      () => validateDiscoveryResponse(encodeWire({ ...baseDelta, generation: "00000000-0000-1000-8000-000000000001" }), { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 }),
      (err: unknown) => err instanceof AggregateError && err.code === "invalid_uuid_v4",
    );
    assert.throws(
      () => validateDiscoveryResponse(encodeWire({ ...baseDelta, issuedAtMs: NOW_MS + 1000 }), { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 }),
      (err: unknown) => err instanceof AggregateError && err.code === "discovery_future_issued_at",
    );
    assert.throws(
      () => validateDiscoveryResponse(encodeWire({ ...baseDelta, livePostsComplete: false, livePosts: "bad" }), { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 }),
      (err: unknown) => err instanceof AggregateError && err.code === "invalid_live_posts",
    );
    assert.throws(
      () => validateDiscoveryResponse(encodeWire({ ...baseDelta, openDrawsComplete: false, openDraws: { bad: true } }), { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 }),
      (err: unknown) => err instanceof AggregateError && err.code === "invalid_open_draws",
    );
    assert.throws(
      () => validateDiscoveryResponse(encodeWire({ ...baseDelta, headSeq: "5", hasMore: true, events: [] }), { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 }),
      (err: unknown) => err instanceof AggregateError && err.code === "empty_nonterminal_delta_page",
    );
    assert.throws(
      () =>
        validateDiscoveryResponse(
          encodeWire({ ...baseDelta, livePosts: [{ ...liveCardWire, startedAtMs: NOW_MS + 5_000 }] }),
          { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
        ),
      (err: unknown) => err instanceof AggregateError && err.code === "future_live_started_at",
    );
    // R2 Finding 9: ended Live card with both replayUntilMs=null and replayLostAtMs=null is omitted across repeated polls.
    const oldEndedNoDeadline = {
      ...liveCardWire,
      postId: LIVE_POST_ENDED,
      slug: "live-ended-unbounded",
      postPath: "/posts/live-ended-unbounded/",
      state: "ended",
      startedAtMs: NOW_MS - 900_000_000,
      endedAtMs: NOW_MS - 890_000_000,
      replayUntilMs: null,
      replayLostAtMs: null,
      replayState: "available",
    };
    const parsedEnded1 = validateDiscoveryResponse(
      encodeWire({ ...baseDelta, livePosts: [oldEndedNoDeadline] }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    );
    const parsedEnded2 = validateDiscoveryResponse(
      encodeWire({ ...baseDelta, responseVersion: "2", issuedAtMs: NOW_MS + 10_000, expiresAtMs: NOW_MS + 40_000, livePosts: [oldEndedNoDeadline] }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 10_000, expectedOffset: 0 },
    );
    assert.equal(parsedEnded1.livePosts.length, 0);
    assert.equal(parsedEnded2.livePosts.length, 0);

    // Stage 2-page snapshot on 6343 (baseSeq=4821, headSeq=4822, v9001 & v9002).
    const p0 = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_1,
        snapshotId: "snap-4821",
        baseSeq: "4821",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9001",
        offset: 0,
        totalCount: 3,
        issuedAtMs: NOW_MS - 3000,
        expiresAtMs: NOW_MS + 27_000,
        complete: false,
        nextCursor: "cur-2",
        features: null,
        communityDisplay: null,
        posts: [
          makeSongWire(SONG_POST_B, songKeyB),
          makeSongWire(SONG_POST_A, EXPECTED_SONG_KEY_A, NOW_MS + 20_000),
        ],
        livePostsComplete: false,
        livePosts: [],
        openDrawsComplete: false,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS - 2000, expectedOffset: 0 },
    );
    assert.equal(p0.mode, "snapshot");
    const { attemptId } = await stageDiscoverySnapshotPage(pool, p0);

    // Changed totalCount, reversed page order, conflicting kinds sharing postId rejected.
    const badTotal = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_1,
        snapshotId: "snap-4821",
        baseSeq: "4821",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9002",
        offset: 2,
        totalCount: 4,
        issuedAtMs: NOW_MS - 2500,
        expiresAtMs: NOW_MS + 27_500,
        complete: false,
        nextCursor: "cur-3",
        features: null,
        communityDisplay: null,
        posts: [makeVideoWire(EXPECTED_VIDEO_ID_A, VIDEO_UUID_A)],
        livePostsComplete: false,
        livePosts: [],
        openDrawsComplete: false,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS - 1500, expectedOffset: 2 },
    );
    assert.equal(badTotal.mode, "snapshot");
    await assert.rejects(() => stageDiscoverySnapshotPage(pool, badTotal), (e: unknown) => e instanceof AggregateError && e.code === "snapshot_total_count_changed");

    const reversedOrder = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_1,
        snapshotId: "snap-4821",
        baseSeq: "4821",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9002",
        offset: 2,
        totalCount: 3,
        issuedAtMs: NOW_MS - 2500,
        expiresAtMs: NOW_MS + 27_500,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [makeSongWire(SONG_POST_B, songKeyB)],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS - 1500, expectedOffset: 2 },
    );
    assert.equal(reversedOrder.mode, "snapshot");
    await assert.rejects(() => stageDiscoverySnapshotPage(pool, reversedOrder), (e: unknown) => e instanceof AggregateError && e.code === "snapshot_cross_page_order_violation");

    const conflictingKind = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_1,
        snapshotId: "snap-4821",
        baseSeq: "4821",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9002",
        offset: 2,
        totalCount: 3,
        issuedAtMs: NOW_MS - 2500,
        expiresAtMs: NOW_MS + 27_500,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [makeVideoWire(SONG_POST_A, null)],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS - 1500, expectedOffset: 2 },
    );
    assert.equal(conflictingKind.mode, "snapshot");
    await assert.rejects(() => stageDiscoverySnapshotPage(pool, conflictingKind), (e: unknown) => e instanceof AggregateError && e.code === "duplicate_snapshot_post_id");

    // Valid terminal page 1 (v9002) + duplicate terminal rejected.
    const p1 = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_1,
        snapshotId: "snap-4821",
        baseSeq: "4821",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9002",
        offset: 2,
        totalCount: 3,
        issuedAtMs: NOW_MS - 2000,
        expiresAtMs: NOW_MS + 28_000,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [makeVideoWire(EXPECTED_VIDEO_ID_A, VIDEO_UUID_A)],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS - 1500, expectedOffset: 2 },
    );
    assert.equal(p1.mode, "snapshot");
    await stageDiscoverySnapshotPage(pool, p1);
    const p1Dup = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_1,
        snapshotId: "snap-4821",
        baseSeq: "4821",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9003",
        offset: 2,
        totalCount: 3,
        issuedAtMs: NOW_MS - 1900,
        expiresAtMs: NOW_MS + 28_100,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [makeVideoWire(EXPECTED_VIDEO_ID_A, VIDEO_UUID_A)],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS - 1400, expectedOffset: 2 },
    );
    assert.equal(p1Dup.mode, "snapshot");
    await assert.rejects(() => stageDiscoverySnapshotPage(pool, p1Dup), (e: unknown) => e instanceof AggregateError && e.code === "duplicate_terminal_snapshot_page");

    // Regressed headSeq (4821 < 4822) catch-up rejected; valid catch-up (v9003, seq 4822) promotes Live + openDraw.
    const regressedCatchup = validateDiscoveryResponse(
      encodeWire({ ...baseDelta, since: "4821", seq: "4821", headSeq: "4821", compactionFloorSeq: "4000", responseVersion: "9003", issuedAtMs: NOW_MS - 1000, expiresAtMs: NOW_MS + 29_000 }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await assert.rejects(() => commitSnapshotAttemptWithDeltaChain(pool, { attemptId, deltaPages: [regressedCatchup], nowMs: NOW_MS }), (e: unknown) => e instanceof AggregateError && e.code === "delta_head_regressed");

    const goodCatchup = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "4821",
        seq: "4822",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9003",
        issuedAtMs: NOW_MS - 500,
        expiresAtMs: NOW_MS + 29_500,
        events: [{ seq: "4822", type: "post_removed", kind: "song", postId: SONG_POST_B, reasonCode: "withdrawn" }],
        livePostsComplete: true,
        livePosts: [liveCardWire],
        openDrawsComplete: true,
        openDraws: [openDrawWire],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await commitSnapshotAttemptWithDeltaChain(pool, { attemptId, deltaPages: [goodCatchup], nowMs: NOW_MS });

    assert.equal((await pool.query(`SELECT 1 FROM community_live_cards WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 1);
    const drawBefore = await pool.query<{ grant_expires_at_ms: string }>(`SELECT grant_expires_at_ms FROM community_open_draws WHERE deployment_id = $1`, [dep6343.deploymentId]);
    assert.equal(drawBefore.rowCount, 1);
    assert.equal(Number(drawBefore.rows[0]!.grant_expires_at_ms), NOW_MS + 20_000);

    // R4 Blocking 1: SONG_POST_B was removed at seq=4822 -> a snapshot at baseSeq=4822 containing positive SONG_POST_B
    // MUST be rejected immediately with conflicting_snapshot_post without restoring SONG_POST_B!
    const restoringSnapAt4822 = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_1,
        snapshotId: "snap-restore-b-4822",
        baseSeq: "4822",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9004",
        offset: 0,
        totalCount: 1,
        issuedAtMs: NOW_MS - 450,
        expiresAtMs: NOW_MS + 29_550,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [makeSongWire(SONG_POST_B, songKeyB)],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS - 420, expectedOffset: 0 },
    );
    assert.equal(restoringSnapAt4822.mode, "snapshot");
    await assert.rejects(
      () => stageDiscoverySnapshotPage(pool, restoringSnapAt4822),
      (err: unknown) => err instanceof AggregateError && err.code === "conflicting_snapshot_post",
    );
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_B])).rowCount, 0);

    // Re-sync cleanly at seq 4822 (v9005 snap + v9006 catch-up) with Live + openDraw populated, then test R2 Finding 5 dynamic clears!
    const resync4822Snap = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_1,
        snapshotId: "snap-resync-4822",
        baseSeq: "4822",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9005",
        offset: 0,
        totalCount: 2,
        issuedAtMs: NOW_MS - 410,
        expiresAtMs: NOW_MS + 29_590,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [
          makeSongWire(SONG_POST_A, EXPECTED_SONG_KEY_A, NOW_MS + 20_000),
          makeVideoWire(EXPECTED_VIDEO_ID_A, VIDEO_UUID_A),
        ],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS - 405, expectedOffset: 0 },
    );
    assert.equal(resync4822Snap.mode, "snapshot");
    const { attemptId: resync4822Att } = await stageDiscoverySnapshotPage(pool, resync4822Snap);
    const resync4822Catchup = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "4822",
        seq: "4822",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9006",
        issuedAtMs: NOW_MS - 400,
        expiresAtMs: NOW_MS + 29_600,
        livePostsComplete: true,
        livePosts: [liveCardWire],
        openDrawsComplete: true,
        openDraws: [openDrawWire],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS - 395, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await commitSnapshotAttemptWithDeltaChain(pool, { attemptId: resync4822Att, deltaPages: [resync4822Catchup], nowMs: NOW_MS - 395 });
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_B])).rowCount, 0, "Suppression of SONG_POST_B must persist across resync at 4822");

    // R2 Finding 5: BOTH Live and openDraws are populated -> stage fresh matching terminal snapshot (v9007) reporting
    // openDrawsComplete=true, openDraws=[] and livePostsComplete=false, livePosts=[] with NO tail response.
    const clearingSnap = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_1,
        snapshotId: "snap-clear-dynamic",
        baseSeq: "4822",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9007",
        offset: 0,
        totalCount: 2,
        issuedAtMs: NOW_MS - 350,
        expiresAtMs: NOW_MS + 29_650,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [
          makeSongWire(SONG_POST_A, EXPECTED_SONG_KEY_A, NOW_MS + 20_000),
          makeSongWire(SONG_POST_C, songKeyC),
        ],
        livePostsComplete: false,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS - 300, expectedOffset: 0 },
    );
    assert.equal(clearingSnap.mode, "snapshot");
    await stageDiscoverySnapshotPage(pool, clearingSnap);
    assert.equal((await pool.query(`SELECT 1 FROM community_live_cards WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0, "Snapshot incomplete Live must clear immediately");
    assert.equal((await pool.query(`SELECT 1 FROM community_open_draws WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0, "Snapshot empty held openDraws must clear immediately");
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_C])).rowCount, 0, "Snapshot positives stay behind catch-up");

    // Re-populate Live & openDraws at v9008 (seq 4822) so we can test R2 Finding 2 interleaving!
    const repopDelta = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "4822",
        seq: "4822",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9008",
        issuedAtMs: NOW_MS - 200,
        expiresAtMs: NOW_MS + 29_800,
        livePostsComplete: true,
        livePosts: [liveCardWire],
        openDrawsComplete: true,
        openDraws: [openDrawWire],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS - 100, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await applyDiscoveryDeltaChain(pool, { deltaPages: [repopDelta], nowMs: NOW_MS - 100 });
    assert.equal((await pool.query(`SELECT 1 FROM community_live_cards WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 1);
    assert.equal((await pool.query(`SELECT 1 FROM community_open_draws WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 1);

    // R2 Finding 2 exact interleaving:
    // Active is committed at seq=4822, v=9008.
    // Partial delta v=9010 announces head=5023 (200 events, hasMore=true) and clears Live + openDraws immediately.
    const events200 = [
      { seq: "4823", type: "post_removed", kind: "video", postId: EXPECTED_VIDEO_ID_A, reasonCode: "withdrawn" },
      { seq: "4824", type: "post_upsert", ...makeSongWire(SONG_POST_C, songKeyC) },
      // R4 Blocking 1 valid higher-sequence restoration of SONG_POST_B (removed at 4822, restored at 4825).
      { seq: "4825", type: "post_upsert", ...makeSongWire(SONG_POST_B, songKeyB) },
      ...Array.from({ length: 197 }, (_, i) => ({
        seq: String(4826 + i),
        type: "meta_replaced",
        features,
        communityDisplay: display,
      })),
    ];
    const partialV9010 = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "4822",
        seq: "5022",
        headSeq: "5023",
        compactionFloorSeq: "4000",
        responseVersion: "9010",
        hasMore: true,
        issuedAtMs: NOW_MS,
        expiresAtMs: NOW_MS + 30_000,
        features: null,
        communityDisplay: null,
        events: events200,
        livePostsComplete: false,
        livePosts: [],
        openDrawsComplete: false,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    const step1 = await stageDiscoveryDeltaPage(pool, { page: partialV9010, nowMs: NOW_MS });
    assert.equal(step1.committed, false);
    assert.equal((await pool.query(`SELECT 1 FROM community_live_cards WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM community_open_draws WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);

    // Delayed caught-up v=9009 at seq=4822 WITHOUT chainId tries to reopen Live + openDraws -> rejected against global watermark v=9010!
    const delayedV9009 = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "4822",
        seq: "4822",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9009",
        hasMore: false,
        issuedAtMs: NOW_MS,
        expiresAtMs: NOW_MS + 30_000,
        livePostsComplete: true,
        livePosts: [liveCardWire],
        openDrawsComplete: true,
        openDraws: [openDrawWire],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await assert.rejects(
      () => stageDiscoveryDeltaPage(pool, { page: delayedV9009, nowMs: NOW_MS }),
      (err: unknown) => err instanceof AggregateError && err.code === "stale_response_version",
    );
    assert.equal((await pool.query(`SELECT 1 FROM community_live_cards WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM community_open_draws WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);

    // Old first snapshot page (v=9007) with negative flag suppressing SONG_POST_A rejected BEFORE any mutation!
    const staleSnapV9007 = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_1,
        snapshotId: "snap-stale-old",
        baseSeq: "4822",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9007",
        offset: 0,
        totalCount: 1,
        issuedAtMs: NOW_MS,
        expiresAtMs: NOW_MS + 30_000,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [makeSongWire(SONG_POST_A, EXPECTED_SONG_KEY_A, null, false)],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    );
    assert.equal(staleSnapV9007.mode, "snapshot");
    await assert.rejects(
      () => stageDiscoverySnapshotPage(pool, staleSnapV9007),
      (err: unknown) => err instanceof AggregateError && err.code === "stale_response_version",
    );
    assert.equal(
      (await pool.query<{ visible: boolean }>(`SELECT visible FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_A])).rows[0]?.visible,
      true,
    );

    // Complete the 201-event chain with page 2 (v=9011, seq=5023), publishing SONG_POST_C.
    const page2V9011 = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "5022",
        seq: "5023",
        headSeq: "5023",
        compactionFloorSeq: "4000",
        responseVersion: "9011",
        hasMore: false,
        events: [{ seq: "5023", type: "meta_replaced", features, communityDisplay: display }],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    const step2 = await stageDiscoveryDeltaPage(pool, { page: page2V9011, chainId: step1.chainId, nowMs: NOW_MS });
    assert.equal(step2.committed, true);
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_C])).rowCount, 1);
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_B])).rowCount, 1, "Valid higher-sequence upsert at 4825 restores SONG_POST_B");

    // R5 High 2: Identical historical edit-then-remove retry from committed 5023 must NOT force resync!
    // Partial page observes positive edit of A at 5024 + removal of A at 5025 (head 5026);
    // retry replays identical 5024 + 5025 + meta_replaced at 5026 -> commits cleanly with A removed and B/C intact.
    const editedSongAWire = { ...makeSongWire(SONG_POST_A, EXPECTED_SONG_KEY_A), titleOverride: "Edited Title Before Removal" };
    const editThenRemoveP1 = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "5023",
        seq: "5025",
        headSeq: "5026",
        compactionFloorSeq: "4000",
        responseVersion: "9012",
        hasMore: true,
        features: null,
        communityDisplay: null,
        events: [
          { seq: "5024", type: "post_upsert", ...editedSongAWire },
          { seq: "5025", type: "post_removed", kind: "song", postId: SONG_POST_A, reasonCode: "withdrawn" },
        ],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await stageDiscoveryDeltaPage(pool, { page: editThenRemoveP1, nowMs: NOW_MS });
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_A])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_B])).rowCount, 1);
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_C])).rowCount, 1);

    const editThenRemoveRetry = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "5023",
        seq: "5026",
        headSeq: "5026",
        compactionFloorSeq: "4000",
        responseVersion: "9013",
        hasMore: false,
        events: [
          { seq: "5024", type: "post_upsert", ...editedSongAWire },
          { seq: "5025", type: "post_removed", kind: "song", postId: SONG_POST_A, reasonCode: "withdrawn" },
          { seq: "5026", type: "meta_replaced", features, communityDisplay: display },
        ],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    const editRemoveRes = await stageDiscoveryDeltaPage(pool, { page: editThenRemoveRetry, nowMs: NOW_MS });
    assert.equal(editRemoveRes.committed, true, "Identical edit-then-remove retry must commit without forcing resync");
    assert.equal((await pool.query<{ resync_required: boolean }>(`SELECT resync_required FROM community_discovery_state WHERE deployment_id = $1`, [dep6343.deploymentId])).rows[0]?.resync_required, false);
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_A])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_B])).rowCount, 1);
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_C])).rowCount, 1);

    // Explicit higher-sequence upsert restores SONG_POST_A at 5027.
    const restoreAAt5027 = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "5026",
        seq: "5027",
        headSeq: "5027",
        compactionFloorSeq: "4000",
        responseVersion: "9014",
        hasMore: false,
        events: [{ seq: "5027", type: "post_upsert", ...makeSongWire(SONG_POST_A, EXPECTED_SONG_KEY_A) }],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await applyDiscoveryDeltaChain(pool, { deltaPages: [restoreAAt5027], nowMs: NOW_MS });
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_A])).rowCount, 1);

    // R3 Blocking 1 + Medium 5: Identical remove-then-restore replay at 5028/5029 + abandoned chain payload cleanup!
    const interruptedP1 = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "5027",
        seq: "5028",
        headSeq: "5029",
        compactionFloorSeq: "4000",
        responseVersion: "9015",
        hasMore: true,
        features: null,
        communityDisplay: null,
        events: [{ seq: "5028", type: "post_removed", kind: "song", postId: SONG_POST_A, reasonCode: "withdrawn" }],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    const abandonedStep = await stageDiscoveryDeltaPage(pool, { page: interruptedP1, nowMs: NOW_MS });
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_A])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM staged_delta_events WHERE chain_id = $1`, [abandonedStep.chainId])).rowCount, 1);

    const retryFullV9016 = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "5027",
        seq: "5029",
        headSeq: "5029",
        compactionFloorSeq: "4000",
        responseVersion: "9016",
        hasMore: false,
        events: [
          { seq: "5028", type: "post_removed", kind: "song", postId: SONG_POST_A, reasonCode: "withdrawn" },
          { seq: "5029", type: "post_upsert", ...makeSongWire(SONG_POST_A, EXPECTED_SONG_KEY_A) },
        ],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    const retryRes = await stageDiscoveryDeltaPage(pool, { page: retryFullV9016, nowMs: NOW_MS });
    assert.equal(retryRes.committed, true);
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_A])).rowCount, 1);
    assert.equal((await pool.query(`SELECT 1 FROM staged_delta_events WHERE chain_id = $1`, [abandonedStep.chainId])).rowCount, 0);

    // R3 Blocking 1: Conflicting replay at same sequence 5030 rejected without renewal and forces resync!
    const withdrawAt5030 = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "5029",
        seq: "5030",
        headSeq: "5031",
        compactionFloorSeq: "4000",
        responseVersion: "9017",
        hasMore: true,
        features: null,
        communityDisplay: null,
        events: [{ seq: "5030", type: "post_removed", kind: "song", postId: SONG_POST_A, reasonCode: "withdrawn" }],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 10, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await stageDiscoveryDeltaPage(pool, { page: withdrawAt5030, nowMs: NOW_MS + 10 });
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_A])).rowCount, 0);

    const conflictingRetry5030 = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "5029",
        seq: "5031",
        headSeq: "5031",
        compactionFloorSeq: "4000",
        responseVersion: "9018",
        hasMore: false,
        issuedAtMs: NOW_MS + 20,
        expiresAtMs: NOW_MS + 30_020,
        events: [
          { seq: "5030", type: "post_upsert", ...makeSongWire(SONG_POST_A, EXPECTED_SONG_KEY_A) },
          { seq: "5031", type: "meta_replaced", features, communityDisplay: display },
        ],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 20, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await assert.rejects(
      () => stageDiscoveryDeltaPage(pool, { page: conflictingRetry5030, nowMs: NOW_MS + 20 }),
      (err: unknown) => err instanceof AggregateError && err.code === "conflicting_delta_event",
    );
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_A])).rowCount, 0);
    assert.equal((await pool.query<{ resync_required: boolean }>(`SELECT resync_required FROM community_discovery_state WHERE deployment_id = $1`, [dep6343.deploymentId])).rows[0]?.resync_required, true);

    // R5 Blocking 1 + R4 cleanup coverage: stage TWO snapshot attempts at baseSeq=5031 (where event 5031 was never observed)
    // containing BOTH withdrawn SONG_POST_A and unaffected SONG_POST_C, verify BOTH have staged payloads, promote the newer
    // attempt with an empty catch-up carrying A's openDraw:
    // - Both attempts' staged payloads are purged;
    // - Unaffected SONG_POST_C is promoted;
    // - Missing event 5031 does NOT restore SONG_POST_A or its openDraw, and tombstone restored_at_seq remains NULL!
    const supSnap1 = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_1,
        snapshotId: "snap-superseded-1",
        baseSeq: "5031",
        headSeq: "5031",
        compactionFloorSeq: "4000",
        responseVersion: "9019",
        offset: 0,
        totalCount: 2,
        issuedAtMs: NOW_MS + 25,
        expiresAtMs: NOW_MS + 30_025,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [
          makeSongWire(SONG_POST_A, EXPECTED_SONG_KEY_A),
          makeSongWire(SONG_POST_C, songKeyC),
        ],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 25, expectedOffset: 0 },
    );
    assert.equal(supSnap1.mode, "snapshot");
    const { attemptId: supAtt1 } = await stageDiscoverySnapshotPage(pool, supSnap1);

    const resyncGen1Snap = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_1,
        snapshotId: "snap-gen1-resync",
        baseSeq: "5031",
        headSeq: "5031",
        compactionFloorSeq: "4000",
        responseVersion: "9020",
        offset: 0,
        totalCount: 2,
        issuedAtMs: NOW_MS + 30,
        expiresAtMs: NOW_MS + 30_030,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [
          makeSongWire(SONG_POST_A, EXPECTED_SONG_KEY_A),
          makeSongWire(SONG_POST_C, songKeyC),
        ],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 30, expectedOffset: 0 },
    );
    assert.equal(resyncGen1Snap.mode, "snapshot");
    const { attemptId: resyncGen1Att } = await stageDiscoverySnapshotPage(pool, resyncGen1Snap);
    assert.equal((await pool.query(`SELECT 1 FROM staged_local_overlays WHERE attempt_id = $1`, [supAtt1])).rowCount, 2);
    assert.equal((await pool.query(`SELECT 1 FROM staged_local_overlays WHERE attempt_id = $1`, [resyncGen1Att])).rowCount, 2);

    const resyncGen1Catchup = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "5031",
        seq: "5031",
        headSeq: "5031",
        compactionFloorSeq: "4000",
        responseVersion: "9021",
        issuedAtMs: NOW_MS + 40,
        expiresAtMs: NOW_MS + 30_040,
        livePostsComplete: true,
        livePosts: [liveCardWire],
        openDrawsComplete: true,
        openDraws: [openDrawWire],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 40, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await commitSnapshotAttemptWithDeltaChain(pool, { attemptId: resyncGen1Att, deltaPages: [resyncGen1Catchup], nowMs: NOW_MS + 40 });
    assert.equal((await pool.query(`SELECT 1 FROM staged_local_overlays WHERE attempt_id = $1`, [supAtt1])).rowCount, 0, "Superseded attempt 1 payload must be purged on newer attempt promotion");
    assert.equal((await pool.query(`SELECT 1 FROM staged_local_overlays WHERE attempt_id = $1`, [resyncGen1Att])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_C])).rowCount, 1, "Unaffected post C must recover on snapshot resync");
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_A])).rowCount, 0, "Missing event 5031 must leave withdrawn post A hidden");
    assert.equal((await pool.query(`SELECT 1 FROM community_open_draws WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_A])).rowCount, 0, "Dependent draw for suppressed post A must also stay hidden");
    const tombA = (
      await pool.query<{ removed_at_seq: string; restored_at_seq: string | null }>(
        `SELECT removed_at_seq, restored_at_seq FROM discovery_post_tombstones
          WHERE deployment_id = $1 AND community_id = $2 AND generation = $3 AND post_id = $4`,
        [dep6343.deploymentId, COMMUNITY_A, GEN_1, SONG_POST_A],
      )
    ).rows[0]!;
    assert.equal(tombA.removed_at_seq, "5030");
    assert.equal(tombA.restored_at_seq, null, "Snapshot must never infer restored_at_seq");

    // Explicit verified higher-sequence positive post_upsert at 5032 restores SONG_POST_A and its draw!
    const explicitRestore5032 = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "5031",
        seq: "5032",
        headSeq: "5032",
        compactionFloorSeq: "4000",
        responseVersion: "9022",
        issuedAtMs: NOW_MS + 42,
        expiresAtMs: NOW_MS + 30_042,
        events: [{ seq: "5032", type: "post_upsert", ...makeSongWire(SONG_POST_A, EXPECTED_SONG_KEY_A) }],
        livePostsComplete: true,
        livePosts: [liveCardWire],
        openDrawsComplete: true,
        openDraws: [openDrawWire],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 42, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await applyDiscoveryDeltaChain(pool, { deltaPages: [explicitRestore5032], nowMs: NOW_MS + 42 });
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_A])).rowCount, 1);
    assert.equal((await pool.query(`SELECT 1 FROM community_open_draws WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_A])).rowCount, 1);
    assert.equal(
      (await pool.query<{ restored_at_seq: string | null }>(`SELECT restored_at_seq FROM discovery_post_tombstones WHERE deployment_id = $1 AND community_id = $2 AND generation = $3 AND post_id = $4`, [dep6343.deploymentId, COMMUNITY_A, GEN_1, SONG_POST_A])).rows[0]?.restored_at_seq,
      "5032",
    );

    // Ordinary timeout recovery + repeated ended Live card without deadlines.
    await pool.query(
      `UPDATE community_discovery_state SET grant_expires_at_ms = $2 WHERE deployment_id = $1 AND community_id = $3`,
      [dep6343.deploymentId, NOW_MS - 1_000, COMMUNITY_A],
    );
    const timeoutRecoverDelta = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "5032",
        seq: "5032",
        headSeq: "5032",
        compactionFloorSeq: "4000",
        responseVersion: "9023",
        issuedAtMs: NOW_MS + 45,
        expiresAtMs: NOW_MS + 30_045,
        livePostsComplete: true,
        livePosts: [oldEndedNoDeadline],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 45, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await applyDiscoveryDeltaChain(pool, { deltaPages: [timeoutRecoverDelta], nowMs: NOW_MS + 45 });
    assert.equal((await pool.query(`SELECT 1 FROM community_live_cards WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);
    const repeatEndedPoll = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "5032",
        seq: "5032",
        headSeq: "5032",
        compactionFloorSeq: "4000",
        responseVersion: "9024",
        issuedAtMs: NOW_MS + 50,
        expiresAtMs: NOW_MS + 30_050,
        livePostsComplete: true,
        livePosts: [oldEndedNoDeadline],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 50, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await applyDiscoveryDeltaChain(pool, { deltaPages: [repeatEndedPoll], nowMs: NOW_MS + 50 });
    assert.equal((await pool.query(`SELECT 1 FROM community_live_cards WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);

    // Forced resync via invalidateCommunityDiscovery blocks late steady delta and pre-invalidation catch-up.
    const preInvSnap = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_1,
        snapshotId: "snap-pre-invalidation",
        baseSeq: "5032",
        headSeq: "5032",
        compactionFloorSeq: "4000",
        responseVersion: "9025",
        offset: 0,
        totalCount: 1,
        issuedAtMs: NOW_MS + 60,
        expiresAtMs: NOW_MS + 30_060,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [makeSongWire(SONG_POST_A, EXPECTED_SONG_KEY_A)],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 60, expectedOffset: 0 },
    );
    assert.equal(preInvSnap.mode, "snapshot");
    const { attemptId: preInvAttemptId } = await stageDiscoverySnapshotPage(pool, preInvSnap);
    assert.equal(
      (await invalidateCommunityDiscovery(pool, { deploymentId: dep6343.deploymentId, communityId: COMMUNITY_A, expectedGeneration: GEN_1, reason: "http_409_compacted" })).invalidated,
      true,
    );
    const lateSteadyDelta = validateDiscoveryResponse(
      encodeWire({ ...baseDelta, since: "5032", seq: "5032", headSeq: "5032", compactionFloorSeq: "4000", responseVersion: "9026", issuedAtMs: NOW_MS + 70, expiresAtMs: NOW_MS + 30_070, livePostsComplete: true, livePosts: [liveCardWire] }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 70, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await assert.rejects(() => applyDiscoveryDeltaChain(pool, { deltaPages: [lateSteadyDelta], nowMs: NOW_MS + 70 }), (e: unknown) => e instanceof AggregateError && e.code === "discovery_resync_required");
    const preInvCatchup = validateDiscoveryResponse(
      encodeWire({ ...baseDelta, since: "5032", seq: "5032", headSeq: "5032", compactionFloorSeq: "4000", responseVersion: "9027", issuedAtMs: NOW_MS + 80, expiresAtMs: NOW_MS + 30_080 }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 80, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await assert.rejects(() => commitSnapshotAttemptWithDeltaChain(pool, { attemptId: preInvAttemptId, deltaPages: [preInvCatchup], nowMs: NOW_MS + 80 }), (e: unknown) => e instanceof AggregateError && e.code === "snapshot_attempt_retired");

    // Re-populate GEN_1 cleanly (with overlays, author, Live, openDraw, resync_required=FALSE).
    const gen1ActiveSnap = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_1,
        snapshotId: "snap-gen1-active-before-rot",
        baseSeq: "5032",
        headSeq: "5032",
        compactionFloorSeq: "4000",
        responseVersion: "9028",
        offset: 0,
        totalCount: 1,
        issuedAtMs: NOW_MS + 85,
        expiresAtMs: NOW_MS + 30_085,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [makeSongWire(SONG_POST_A, EXPECTED_SONG_KEY_A)],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 85, expectedOffset: 0 },
    );
    assert.equal(gen1ActiveSnap.mode, "snapshot");
    const { attemptId: gen1ActAtt } = await stageDiscoverySnapshotPage(pool, gen1ActiveSnap);
    const gen1ActCatchup = validateDiscoveryResponse(
      encodeWire({ ...baseDelta, since: "5032", seq: "5032", headSeq: "5032", compactionFloorSeq: "4000", responseVersion: "9029", issuedAtMs: NOW_MS + 90, expiresAtMs: NOW_MS + 30_090, livePostsComplete: true, livePosts: [liveCardWire], openDrawsComplete: true, openDraws: [openDrawWire] }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 90, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await commitSnapshotAttemptWithDeltaChain(pool, { attemptId: gen1ActAtt, deltaPages: [gen1ActCatchup], nowMs: NOW_MS + 90 });
    await pool.query(
      `INSERT INTO community_authors (deployment_id, community_id, author_id, bound_generation, display_name, expires_at_ms)
       VALUES ($1,$2,$3,$4,'GEN1 Author',$5)`,
      [dep6343.deploymentId, COMMUNITY_A, AUTHOR_A, GEN_1, NOW_MS + 500_000],
    );

    // R3 High 3 + R4 High 4: Direct overlapping rotation A (GEN_1) -> B (GEN_2) -> C (GEN_3) with NO preceding 409!
    // 1. Stage terminal B (GEN_2) snapshot -> immediately revokes A and sets pending_generation = GEN_2.
    const gen2TerminalSnap = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_2,
        snapshotId: "snap-gen2-term",
        baseSeq: "1",
        headSeq: "1",
        compactionFloorSeq: "0",
        responseVersion: "1",
        offset: 0,
        totalCount: 1,
        issuedAtMs: NOW_MS + 100,
        expiresAtMs: NOW_MS + 30_100,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [makeSongWire(SONG_POST_A, EXPECTED_SONG_KEY_A)],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 100, expectedOffset: 0 },
    );
    assert.equal(gen2TerminalSnap.mode, "snapshot");
    const { attemptId: gen2Attempt } = await stageDiscoverySnapshotPage(pool, gen2TerminalSnap);
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM community_live_cards WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM community_open_draws WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM community_authors WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);
    const stalledGen1Delta = validateDiscoveryResponse(
      encodeWire({ ...baseDelta, generation: GEN_1, since: "5032", seq: "5032", headSeq: "5032", compactionFloorSeq: "4000", responseVersion: "9030", issuedAtMs: NOW_MS + 110, expiresAtMs: NOW_MS + 30_110, livePostsComplete: true, livePosts: [liveCardWire] }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 110, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await assert.rejects(() => applyDiscoveryDeltaChain(pool, { deltaPages: [stalledGen1Delta], nowMs: NOW_MS + 110 }), (e: unknown) => e instanceof AggregateError && e.code === "discovery_resync_required");

    // 2. BEFORE B's catch-up commits, newer C (GEN_3) snapshot page 0 arrives -> fences B and sets pending_generation = GEN_3!
    const gen3Expiring0 = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_3,
        snapshotId: "snap-gen3-expired",
        baseSeq: "1",
        headSeq: "1",
        compactionFloorSeq: "0",
        responseVersion: "1",
        offset: 0,
        totalCount: 2,
        issuedAtMs: NOW_MS + 150,
        expiresAtMs: NOW_MS + 30_150,
        complete: false,
        nextCursor: "c1",
        features: null,
        communityDisplay: null,
        posts: [makeSongWire(SONG_POST_B, songKeyB)],
        livePostsComplete: false,
        livePosts: [],
        openDrawsComplete: false,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 150, expectedOffset: 0 },
    );
    assert.equal(gen3Expiring0.mode, "snapshot");
    const { attemptId: expiredGen3Attempt } = await stageDiscoverySnapshotPage(pool, gen3Expiring0);

    // 3. Delayed B (GEN_2) catch-up MUST fail with snapshot_attempt_retired and MUST NOT retire C (GEN_3)!
    const delayedGen2Catchup = validateDiscoveryResponse(
      encodeWire({ ...baseDelta, generation: GEN_2, since: "1", seq: "1", headSeq: "1", compactionFloorSeq: "0", responseVersion: "2", issuedAtMs: NOW_MS + 160, expiresAtMs: NOW_MS + 30_160 }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 160, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await assert.rejects(
      () => commitSnapshotAttemptWithDeltaChain(pool, { attemptId: gen2Attempt, deltaPages: [delayedGen2Catchup], nowMs: NOW_MS + 160 }),
      (err: unknown) => err instanceof AggregateError && err.code === "snapshot_attempt_retired",
    );

    // 4. First C (GEN_3) snapshot expires after 60 s -> retry with a fresh C snapshot ID SUCCEEDS, and then late A & B are retired!
    const gen3Expiring1 = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_3,
        snapshotId: "snap-gen3-expired",
        baseSeq: "1",
        headSeq: "1",
        compactionFloorSeq: "0",
        responseVersion: "2",
        offset: 1,
        totalCount: 2,
        issuedAtMs: NOW_MS + 61_000,
        expiresAtMs: NOW_MS + 91_000,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [makeSongWire(SONG_POST_A, EXPECTED_SONG_KEY_A)],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 62_000, expectedOffset: 1 },
    );
    assert.equal(gen3Expiring1.mode, "snapshot");
    await assert.rejects(() => stageDiscoverySnapshotPage(pool, gen3Expiring1), (e: unknown) => e instanceof AggregateError && e.code === "snapshot_expired");
    assert.equal((await pool.query(`SELECT 1 FROM staged_local_overlays WHERE attempt_id = $1`, [expiredGen3Attempt])).rowCount, 0);

    const gen3RetrySnap = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_3,
        snapshotId: "snap-gen3-fresh",
        baseSeq: "1",
        headSeq: "1",
        compactionFloorSeq: "0",
        responseVersion: "3",
        offset: 0,
        totalCount: 1,
        issuedAtMs: NOW_MS + 62_500,
        expiresAtMs: NOW_MS + 92_500,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [makeSongWire(SONG_POST_A, EXPECTED_SONG_KEY_A)],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 62_500, expectedOffset: 0 },
    );
    assert.equal(gen3RetrySnap.mode, "snapshot");
    const { attemptId: gen3FreshAttempt } = await stageDiscoverySnapshotPage(pool, gen3RetrySnap);
    const gen3FreshCatchup = validateDiscoveryResponse(
      encodeWire({ ...baseDelta, generation: GEN_3, since: "1", seq: "1", headSeq: "1", compactionFloorSeq: "0", responseVersion: "4", issuedAtMs: NOW_MS + 63_000, expiresAtMs: NOW_MS + 93_000 }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 63_000, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await commitSnapshotAttemptWithDeltaChain(pool, { attemptId: gen3FreshAttempt, deltaPages: [gen3FreshCatchup], nowMs: NOW_MS + 63_000 });

    // Late GEN_1 and GEN_2 deltas both fail with stale_generation WITHOUT wiping GEN_3!
    const lateGen1Delta = validateDiscoveryResponse(
      encodeWire({ ...baseDelta, generation: GEN_1, since: "5032", seq: "5032", headSeq: "5032", compactionFloorSeq: "4000", responseVersion: "9099", issuedAtMs: NOW_MS + 63_500, expiresAtMs: NOW_MS + 93_500 }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 63_500, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await assert.rejects(() => applyDiscoveryDeltaChain(pool, { deltaPages: [lateGen1Delta], nowMs: NOW_MS + 63_500 }), (e: unknown) => e instanceof AggregateError && e.code === "stale_generation");
    const lateGen2Delta = validateDiscoveryResponse(
      encodeWire({ ...baseDelta, generation: GEN_2, since: "1", seq: "1", headSeq: "1", compactionFloorSeq: "0", responseVersion: "9", issuedAtMs: NOW_MS + 63_600, expiresAtMs: NOW_MS + 93_600 }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 63_600, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await assert.rejects(() => applyDiscoveryDeltaChain(pool, { deltaPages: [lateGen2Delta], nowMs: NOW_MS + 63_600 }), (e: unknown) => e instanceof AggregateError && e.code === "stale_generation");
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 1);

    // Direct SAME-GENERATION rebind on GEN_3 (CONFIG_HASH_A -> CONFIG_HASH_B, NO intervening failed poll) purges stale same-generation author!
    await pool.query(
      `INSERT INTO community_authors (deployment_id, community_id, author_id, bound_generation, display_name, expires_at_ms)
       VALUES ($1,$2,$3,$4,'Pre-Rebind Author',$5)`,
      [dep6343.deploymentId, COMMUNITY_A, AUTHOR_A, GEN_3, NOW_MS + 500_000],
    );
    await pool.query(
      `UPDATE communities SET config_sha256 = $3 WHERE deployment_id = $1 AND community_id = $2`,
      [dep6343.deploymentId, COMMUNITY_A, CONFIG_HASH_B],
    );
    const b6343B = makeBinding(dep6343, recVer6343, CONFIG_HASH_B);
    const directRebindSnap = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343B),
        generation: GEN_3,
        snapshotId: "snap-direct-rebind",
        baseSeq: "2",
        headSeq: "2",
        compactionFloorSeq: "0",
        responseVersion: "5",
        offset: 0,
        totalCount: 1,
        issuedAtMs: NOW_MS + 64_000,
        expiresAtMs: NOW_MS + 94_000,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [makeSongWire(SONG_POST_A, EXPECTED_SONG_KEY_A)],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343B, receivedAtMs: NOW_MS + 64_000, expectedOffset: 0 },
    );
    assert.equal(directRebindSnap.mode, "snapshot");
    const { attemptId: directRebindAtt } = await stageDiscoverySnapshotPage(pool, directRebindSnap);
    assert.equal((await pool.query(`SELECT 1 FROM community_authors WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);
    const directRebindCatchup = validateDiscoveryResponse(
      encodeWire({ ...baseDelta, binding: wireBindingOf(b6343B), generation: GEN_3, since: "2", seq: "2", headSeq: "2", compactionFloorSeq: "0", responseVersion: "6", issuedAtMs: NOW_MS + 64_500, expiresAtMs: NOW_MS + 94_500 }),
      { expectedBinding: b6343B, receivedAtMs: NOW_MS + 64_500, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await commitSnapshotAttemptWithDeltaChain(pool, { attemptId: directRebindAtt, deltaPages: [directRebindCatchup], nowMs: NOW_MS + 64_500 });

    // Mixed-deployment ID WITH a changed binding on 6343 MUST NOT retire 4326's valid snapshot attempt!
    const songKey4326 = songKeyOf({ chainId: 4326, posts: dep4326Test.posts.address, communityId: COMMUNITY_A, postId: SONG_POST_A });
    const snap4326 = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b4326),
        generation: GEN_2,
        snapshotId: "snap-4326",
        baseSeq: "10",
        headSeq: "10",
        compactionFloorSeq: "0",
        responseVersion: "1",
        offset: 0,
        totalCount: 1,
        issuedAtMs: NOW_MS,
        expiresAtMs: NOW_MS + 30_000,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [makeSongWire(SONG_POST_A, songKey4326)],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b4326, receivedAtMs: NOW_MS, expectedOffset: 0 },
    );
    assert.equal(snap4326.mode, "snapshot");
    const { attemptId: att4326 } = await stageDiscoverySnapshotPage(pool, snap4326);
    const stale6343Delta = validateDiscoveryResponse(
      encodeWire({ ...baseDelta, binding: wireBindingOf(b6343B), generation: GEN_3, since: "2", seq: "2", headSeq: "2", compactionFloorSeq: "0", responseVersion: "7", issuedAtMs: NOW_MS + 65_000, expiresAtMs: NOW_MS + 95_000 }),
      { expectedBinding: b6343B, receivedAtMs: NOW_MS + 65_000, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await pool.query(`UPDATE communities SET config_sha256 = $3 WHERE deployment_id = $1 AND community_id = $2`, [dep6343.deploymentId, COMMUNITY_A, CONFIG_HASH_C]);
    await assert.rejects(() => stageDiscoveryDeltaPage(pool, { page: stale6343Delta, attemptId: att4326, nowMs: NOW_MS + 65_000 }), (e: unknown) => e instanceof AggregateError && e.code === "attempt_binding_mismatch");
    const catchup4326 = validateDiscoveryResponse(
      encodeWire({ ...baseDelta, binding: wireBindingOf(b4326), generation: GEN_2, since: "10", seq: "10", headSeq: "10", compactionFloorSeq: "0", responseVersion: "2", issuedAtMs: NOW_MS, expiresAtMs: NOW_MS + 30_000 }),
      { expectedBinding: b4326, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await commitSnapshotAttemptWithDeltaChain(pool, { attemptId: att4326, deltaPages: [catchup4326], nowMs: NOW_MS });
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1`, [dep4326Test.deploymentId])).rowCount, 1);
  });

  await t.test("4. Proof bounds, verified-binding read gates, strict video/Live/draw checks, and freeze-first reorg rollback", async () => {
    const nowSec = Math.floor(NOW_MS / 1000);
    const depFresh = {
      enabled: true,
      frozen: false,
      servedBlockTsSec: nowSec - 15,
      maxSafeAgeSeconds: 600,
      tipWatcherLastOkAtMs: NOW_MS - 5_000,
      maxWatcherStaleSeconds: 30,
    };

    const validWeb2 = {
      verifiedAtBlock: true,
      acceptedGeneration: 1n,
      observedAtSec: nowSec - 100,
      validUntilSec: nowSec + 1000,
      boundControllerRevision: 1n,
      boundOriginRevision: 1n,
      activeHold: false,
    };
    const validHns = {
      verifiedAtBlock: true,
      acceptedGeneration: 1n,
      observedAtSec: nowSec - 100,
      validUntilSec: nowSec + 1,
      boundControllerRevision: 1n,
      activeHold: false,
      registryValid: true,
    };
    const baseCommInput = {
      deployment: depFresh,
      policyState: "ok" as const,
      listedAtBlock: true,
      currentControllerRevision: 1n,
      currentOriginRevision: 1n,
      hasCommunityOrDeploymentHold: false,
      hasCommunityHideOverride: false,
      web2Authority: { generation: 1n, invalidatedAtSec: 0 },
      web2Proof: validWeb2,
      hnsAuthority: { generation: 1n, invalidatedAtSec: 0 },
      hnsProof: validHns,
      nowMs: NOW_MS,
    };

    assert.equal(evaluateCommunityEligibility({ ...baseCommInput, web2Authority: { generation: 0n, invalidatedAtSec: 0 }, web2Proof: { ...validWeb2, acceptedGeneration: 0n }, hnsProof: { ...validHns, verifiedAtBlock: false } }).status, "ineligible");
    assert.equal(evaluateCommunityEligibility({ ...baseCommInput, web2Authority: { generation: 2n, invalidatedAtSec: nowSec - 100 }, web2Proof: { ...validWeb2, acceptedGeneration: 2n, observedAtSec: nowSec - 100 }, hnsProof: { ...validHns, verifiedAtBlock: false } }).status, "ineligible");
    assert.equal(evaluateCommunityEligibility({ ...baseCommInput, web2Authority: { generation: 2n, invalidatedAtSec: nowSec - 101 }, web2Proof: { ...validWeb2, acceptedGeneration: 2n, observedAtSec: nowSec - 100 }, hnsProof: { ...validHns, verifiedAtBlock: false } }).status, "eligible_https");
    assert.equal(evaluateCommunityEligibility({ ...baseCommInput, web2Proof: { ...validWeb2, observedAtSec: nowSec - 10, validUntilSec: nowSec - 10 + MAX_WEB2_PROOF_AGE_SEC + 1 }, hnsProof: { ...validHns, observedAtSec: nowSec + 1, validUntilSec: nowSec + MAX_HNS_PROOF_AGE_SEC } }).status, "ineligible");

    const dualBadge = evaluateCommunityEligibility(baseCommInput);
    assert.equal(dualBadge.status, "eligible_https");
    assert.equal(dualBadge.deadlineMs, (nowSec + 1) * 1000);
    assert.ok(dualBadge.httpsDeadlineMs! > dualBadge.deadlineMs!);
    const afterHnsExpiry = evaluateCommunityEligibility({ ...baseCommInput, nowMs: (nowSec + 1) * 1000 });
    assert.equal(afterHnsExpiry.status, "eligible_https");
    assert.equal(afterHnsExpiry.hnsValid, false);
    const afterWeb2Expiry = evaluateCommunityEligibility({ ...baseCommInput, web2Proof: { ...validWeb2, validUntilSec: nowSec }, hnsProof: { ...validHns, validUntilSec: nowSec + 500 } });
    assert.equal(afterWeb2Expiry.status, "bare_directory_only");

    const liveBinding = {
      configurationRevision: 4n,
      configurationSha256: CONFIG_HASH_A,
      controllerRevision: 1n,
      originRevision: 1n,
      installationId: INSTALL_A,
      canonicalOrigin: "https://community-a.example.invalid",
    };
    const staleBinding = { ...liveBinding, configurationSha256: CONFIG_HASH_B };
    const featuresOn = { study: true, karaoke: true, dance: true, rewards: true, live: true, videos: true };
    const expectedBackingRef = {
      postId: SONG_POST_A,
      revision: 1n,
      manifestSha256: MANIFEST_HASH_SONG,
      audioSha256: AUDIO_HASH_SONG,
    };
    const backingSong = {
      deploymentId: dep6343.deploymentId,
      communityId: COMMUNITY_A,
      ...expectedBackingRef,
      rating: "general" as const,
      approvedForDisplay: true,
      visible: true,
      deadlineMs: NOW_MS + 1_000,
    };
    const baseVideoInput = {
      deploymentId: dep6343.deploymentId,
      communityId: COMMUNITY_A,
      postId: EXPECTED_VIDEO_ID_A,
      community: dualBadge,
      liveBinding,
      discoveryBinding: liveBinding,
      activeGeneration: GEN_1,
      overlayGeneration: GEN_1,
      overlayDeploymentId: dep6343.deploymentId,
      overlayCommunityId: COMMUNITY_A,
      overlayPostId: EXPECTED_VIDEO_ID_A,
      overlayKind: "video" as const,
      overlayChainRev: 1n,
      overlayManifestSha256: MANIFEST_HASH_VIDEO,
      discoveryGrantExpiresAtMs: NOW_MS + 20_000,
      features: featuresOn,
      kind: "video" as const,
      rating: null,
      recoveryState: "ok" as const,
      hydrationState: "ok" as const,
      chainLatestRev: 1n,
      displayedRev: 1n,
      displayedManifestSha256: MANIFEST_HASH_VIDEO,
      visible: true,
      withdrawn: false,
      lostFiles: false,
      approvedForDisplay: true,
      catalogState: null,
      hasArtwork: false,
      artworkSha256: null,
      videoUuid: VIDEO_UUID_A,
      expectedBackingSong: expectedBackingRef,
      backingSong,
      itemExpiresAtMs: null,
      hasPostHold: false,
      hasHideOverride: false,
      hasSuppressMediaOverride: false,
      nowMs: NOW_MS,
    };
    const okVideo = evaluatePostVisibility(baseVideoInput);
    assert.equal(okVideo.visible, true);
    assert.equal(okVideo.deadlineMs, NOW_MS + 1_000);
    // R2 Finding 7: mismatched live vs bound discovery binding fails read decisions for posts, Live, and authors!
    assert.equal(evaluatePostVisibility({ ...baseVideoInput, discoveryBinding: staleBinding }).visible, false);
    assert.equal(evaluatePostVisibility({ ...baseVideoInput, chainLatestRev: 2n }).visible, false);
    assert.equal(evaluatePostVisibility({ ...baseVideoInput, displayedRev: 2n, overlayChainRev: 2n, chainLatestRev: 2n }).visible, false);
    assert.equal(evaluatePostVisibility({ ...baseVideoInput, rating: "adult" }).visible, false);
    assert.equal(evaluatePostVisibility({ ...baseVideoInput, videoUuid: VIDEO_UUID_OTHER }).visible, false);
    assert.equal(evaluatePostVisibility({ ...baseVideoInput, backingSong: { ...backingSong, revision: 2n } }).visible, false);
    assert.equal(evaluatePostVisibility({ ...baseVideoInput, features: { ...featuresOn, videos: false } }).visible, false);

    // Author visibility decision & binding check.
    const linkCtx = {
      deploymentId: dep6343.deploymentId,
      canonicalOrigin: "https://community-a.example.invalid",
      httpsVerified: true,
      chainId: 6343,
      postsAddress: dep6343.posts.address,
      communityId: COMMUNITY_A,
      features: featuresOn,
    };
    const authorOk = evaluateAuthorVisibility({
      deploymentId: dep6343.deploymentId,
      communityId: COMMUNITY_A,
      authorId: AUTHOR_A,
      community: dualBadge,
      liveBinding,
      discoveryBinding: liveBinding,
      activeGeneration: GEN_1,
      authorGeneration: GEN_1,
      discoveryGrantExpiresAtMs: NOW_MS + 20_000,
      authorExpiresAtMs: NOW_MS + 10_000,
      hasAuthorHideOverride: false,
      nowMs: NOW_MS,
    });
    assert.equal(authorOk.visible, true);
    assert.equal(buildAuthorUrl(linkCtx, AUTHOR_A, authorOk, NOW_MS), `https://community-a.example.invalid/#profile-${AUTHOR_A}`);
    assert.equal(
      evaluateAuthorVisibility({
        deploymentId: dep6343.deploymentId,
        communityId: COMMUNITY_A,
        authorId: AUTHOR_A,
        community: dualBadge,
        liveBinding,
        discoveryBinding: staleBinding,
        activeGeneration: GEN_1,
        authorGeneration: GEN_1,
        discoveryGrantExpiresAtMs: NOW_MS + 20_000,
        authorExpiresAtMs: NOW_MS + 10_000,
        hasAuthorHideOverride: false,
        nowMs: NOW_MS,
      }).visible,
      false,
    );

    // Live visibility: replay loss, stale binding, future startedAtMs, and ended card with null retention deadlines (R2 Finding 9).
    const livePath = "/posts/live-1766659800-a1b2c3d4/";
    const liveInput = {
      deploymentId: dep6343.deploymentId,
      communityId: COMMUNITY_A,
      postId: LIVE_POST_A,
      postPath: livePath,
      community: dualBadge,
      liveBinding,
      discoveryBinding: liveBinding,
      activeGeneration: GEN_1,
      cardGeneration: GEN_1,
      features: featuresOn,
      grantExpiresAtMs: NOW_MS + 20_000,
      state: "ended" as const,
      startedAtMs: NOW_MS - 600_000,
      replayState: "available" as const,
      replayUntilMs: NOW_MS + 100_000,
      replayLostAtMs: NOW_MS + 5_000,
      hasLiveHideOverride: false,
      nowMs: NOW_MS,
    };
    const liveActive = evaluateLiveVisibility(liveInput);
    assert.equal(liveActive.visible, true);
    assert.equal(buildLiveUrl(linkCtx, LIVE_POST_A, livePath, liveActive, NOW_MS), `https://community-a.example.invalid${livePath}`);
    assert.equal(evaluateLiveVisibility({ ...liveInput, nowMs: NOW_MS + 5_000 }).visible, false);
    assert.equal(buildLiveUrl(linkCtx, LIVE_POST_A, livePath, liveActive, NOW_MS + 5_000), null);
    assert.equal(evaluateLiveVisibility({ ...liveInput, discoveryBinding: staleBinding }).visible, false);
    assert.equal(evaluateLiveVisibility({ ...liveInput, startedAtMs: NOW_MS + 1 }).visible, false);
    assert.equal(evaluateLiveVisibility({ ...liveInput, replayUntilMs: null, replayLostAtMs: null }).visible, false);
    assert.equal(buildVideoUrl(linkCtx, EXPECTED_VIDEO_ID_A, VIDEO_UUID_A, okVideo, NOW_MS), `https://community-a.example.invalid/#video-${VIDEO_UUID_A}`);
    assert.equal(buildVideoUrl(linkCtx, SONG_POST_A, VIDEO_UUID_A, okVideo, NOW_MS), null);

    // Draw cutoff vs ordinary Karaoke survival.
    const songDec = evaluatePostVisibility({
      ...baseVideoInput,
      postId: SONG_POST_A,
      kind: "song",
      rating: "general",
      displayedManifestSha256: MANIFEST_HASH_SONG,
      overlayPostId: SONG_POST_A,
      overlayKind: "song",
      overlayManifestSha256: MANIFEST_HASH_SONG,
      catalogState: "published",
      videoUuid: null,
      expectedBackingSong: null,
      backingSong: null,
    });
    assert.equal(buildSongUrl(linkCtx, SONG_POST_A, songDec, NOW_MS), `https://community-a.example.invalid/#song-${SONG_POST_A}`);
    const drawBase = {
      deploymentId: dep6343.deploymentId,
      chainId: 6343,
      isTestnet: true,
      postsAddress: dep6343.posts.address,
      communityId: COMMUNITY_A,
      postId: SONG_POST_A,
      songDecision: songDec,
      catalogState: "published" as const,
      karaokeActivity: true,
      features: featuresOn,
      activeGeneration: GEN_1,
      drawGeneration: GEN_1,
      drawSongKey: EXPECTED_SONG_KEY_A,
      mode: "quicknet-6343",
      practiceOnly: true,
      opensAtMs: NOW_MS - 10_000,
      cutoffAtMs: NOW_MS + 1_000,
      grantExpiresAtMs: NOW_MS + 20_000,
      nowMs: NOW_MS,
    };
    const openDraw = evaluateOpenDrawVisibility(drawBase);
    assert.equal(openDraw.visible, true);
    const urlsClosed = buildPracticeUrls(linkCtx, {
      postId: SONG_POST_A,
      songDecision: songDec,
      catalogState: "published",
      activities: { study: true, karaoke: true, dance: true },
      drawDecision: openDraw,
      nowMs: NOW_MS + 1_000,
    });
    assert.equal(urlsClosed.karaokeUrl, `https://community-a.example.invalid/?sing=${SONG_POST_A}`);
    assert.equal(urlsClosed.rewardPillUrl, null);

    // R2 Finding 8: Freeze-first rollback, boundary & overlap verification, no-ranges unproven rewind, and missing rewind header!
    const dirStartBlk = Number(dep6343.directory.deploymentBlock); // 35319754
    const baseB = Number(dep6343.posts.deploymentBlock); // 35320117
    const hDirStart = `0x${"3".repeat(62)}ff` as Hex;
    const hb = (offset: number) => `0x${"3".repeat(62)}${offset.toString(16).padStart(2, "0")}` as Hex;

    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp)
       VALUES ($1,$2,$3,$4,$5)`,
      [dep6343.deploymentId, dirStartBlk, hDirStart, `0x${"0".repeat(64)}`, 1_766_659_500],
    );
    for (let i = 0; i <= 8; i++) {
      await pool.query(
        `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp)
         VALUES ($1,$2,$3,$4,$5)`,
        [dep6343.deploymentId, baseB + i, hb(i), i === 0 ? hDirStart : hb(i - 1), 1_766_660_000 + i],
      );
    }

    // 8a. Missing ranges MUST be treated as unproven (rewinds scanned/reconciled/served to NULL, never trusting ancestor)!
    await pool.query(`DELETE FROM scan_ranges WHERE deployment_id = $1`, [dep6343.deploymentId]);
    await pool.query(
      `UPDATE deployments
          SET freeze_reason = NULL,
              scanned_block = $2, scanned_block_hash = $3,
              reconciled_block = $4, reconciled_block_hash = $5, reconciled_block_ts = 1766660005,
              served_block = $6, served_block_hash = $7, served_block_ts = 1766660003
        WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 8), hb(8), String(baseB + 5), hb(5), String(baseB + 3), hb(3)],
    );
    const rolledNoRanges = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 6),
      ancestorBlockHash: hb(6),
      freezeReason: "no_ranges_reorg",
    });
    assert.equal(rolledNoRanges.scannedBlock, null, "No scan_ranges means unproven coverage -> NULL");
    assert.equal(rolledNoRanges.reconciledBlock, null);
    assert.equal(rolledNoRanges.servedBlock, null);

    // R12 High 2 + R13 High 4 (post-rewind-to-NULL initial coverage from admittedStart):
    // Keep an unrelated earlier canonical header (block 98, predating dirStartBlk = 35319754),
    // provide matching Directory zero-log scan_ranges [dirStartBlk, dirStartBlk+3], PROVE successful
    // initial publication of dirStartBlk+3 despite unrelated block 98, then reset served/reconciled
    // to NULL and remove dirStartBlk+1 (intermediate) and dirStartBlk (first) separately to verify
    // BOTH freeze for the genuine coverage break rather than being masked by unrelated block 98!
    const hUnrelated98 = `0x${"3".repeat(61)}e98` as Hex;
    const hd = (offset: number) => `0x${"3".repeat(61)}d${offset.toString(16).padStart(2, "0")}` as Hex;
    // Re-mark admittedStart header canonical after rolledNoRanges demoted unproven headers >= earliestStart.
    await pool.query(
      `UPDATE block_headers SET canonical = TRUE WHERE deployment_id = $1 AND block_hash = $2`,
      [dep6343.deploymentId, hDirStart],
    );
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES
         ($1,98,$9,$10,1766650098,TRUE),
         ($1,$2,$3,$4,1766659501,TRUE),
         ($1,$5,$6,$3,1766659502,TRUE),
         ($1,$7,$8,$6,1766659503,TRUE)`,
      [
        dep6343.deploymentId,
        String(dirStartBlk + 1),
        hd(1),
        hDirStart,
        String(dirStartBlk + 2),
        hd(2),
        String(dirStartBlk + 3),
        hd(3),
        hUnrelated98,
        `0x${"0".repeat(64)}`,
      ],
    );
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
       VALUES ($1,$2,$3,$4,$5,$6,0,TRUE)`,
      [dep6343.deploymentId, dep6343.directory.address, String(dirStartBlk), String(dirStartBlk + 3), hDirStart, hd(3)],
    );
    await pool.query(
      `UPDATE deployments SET freeze_reason = NULL, scanned_block = $2, scanned_block_hash = $3 WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(dirStartBlk + 3), hd(3)],
    );
    const verBeforeNullGap = rolledNoRanges.reconciliationVersion;
    // Full interval [dirStartBlk, dirStartBlk+3] + valid Directory zero-log range MUST publish cleanly even with unrelated block 98!
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: verBeforeNullGap,
      safeBlockNumber: BigInt(dirStartBlk + 3),
      safeBlockHash: hd(3),
      resolutions: [],
    });
    assert.equal(
      (await pool.query<{ served_block: string | null }>(`SELECT served_block FROM deployments WHERE deployment_id = $1`, [dep6343.deploymentId])).rows[0]?.served_block,
      String(dirStartBlk + 3),
      "Unrelated earlier canonical header must not block initial publication from admittedStart",
    );

    // Reset served/reconciled back to NULL (keeping unrelated block 98 and valid Directory range) and test intermediate gap!
    await pool.query(
      `UPDATE deployments
          SET served_block = NULL, served_block_hash = NULL, served_block_ts = NULL,
              reconciled_block = NULL, reconciled_block_hash = NULL, reconciled_block_ts = NULL
        WHERE deployment_id = $1`,
      [dep6343.deploymentId],
    );
    await pool.query(
      `DELETE FROM block_headers WHERE deployment_id = $1 AND block_number = $2`,
      [dep6343.deploymentId, String(dirStartBlk + 1)],
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: verBeforeNullGap,
          safeBlockNumber: BigInt(dirStartBlk + 3),
          safeBlockHash: hd(3),
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "canonical_header_coverage_break",
    );
    const afterNullGap = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [dep6343.deploymentId],
      )
    ).rows[0]!;
    assert.equal(afterNullGap.served_block, null);
    assert.equal(afterNullGap.freeze_reason, "canonical_header_coverage_break");
    assert.equal(BigInt(afterNullGap.reconciliation_version), verBeforeNullGap + 1n);

    // Restore dirStartBlk+1, remove dirStartBlk (first header at admittedStart itself!) while served_block=NULL!
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,$2,$3,$4,1766659501,TRUE)`,
      [dep6343.deploymentId, String(dirStartBlk + 1), hd(1), hDirStart],
    );
    await pool.query(
      `DELETE FROM block_headers WHERE deployment_id = $1 AND block_number = $2`,
      [dep6343.deploymentId, String(dirStartBlk)],
    );
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [dep6343.deploymentId]);
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: verBeforeNullGap + 1n,
          safeBlockNumber: BigInt(dirStartBlk + 3),
          safeBlockHash: hd(3),
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "canonical_header_coverage_break",
    );
    const afterMissingStart = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [dep6343.deploymentId],
      )
    ).rows[0]!;
    assert.equal(afterMissingStart.served_block, null);
    assert.equal(afterMissingStart.freeze_reason, "canonical_header_coverage_break");
    assert.equal(BigInt(afterMissingStart.reconciliation_version), verBeforeNullGap + 2n);

    // Restore dirStartBlk and remove unrelated block 98, temporary dirStartBlk+1..3 headers, and temp scan_ranges before 8b.
    await pool.query(`DELETE FROM scan_ranges WHERE deployment_id = $1`, [dep6343.deploymentId]);
    await pool.query(
      `DELETE FROM block_headers WHERE deployment_id = $1 AND block_number IN (98,$2,$3,$4)`,
      [dep6343.deploymentId, String(dirStartBlk + 1), String(dirStartBlk + 2), String(dirStartBlk + 3)],
    );
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,$2,$3,$4,1766659500,TRUE)`,
      [dep6343.deploymentId, String(dirStartBlk), hDirStart, `0x${"0".repeat(64)}`],
    );

    // 8b. Divergent boundary hash on a canonical range fails AND leaves the deployment durably frozen!
    await pool.query(`UPDATE block_headers SET canonical = TRUE WHERE deployment_id = $1`, [dep6343.deploymentId]);
    await pool.query(
      `UPDATE deployments
          SET freeze_reason = NULL,
              scanned_block = $2, scanned_block_hash = $3,
              reconciled_block = $4, reconciled_block_hash = $5, reconciled_block_ts = 1766660005,
              served_block = $6, served_block_hash = $7, served_block_ts = 1766660003
        WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 8), hb(8), String(baseB + 5), hb(5), String(baseB + 3), hb(3)],
    );
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count)
       VALUES ($1,$2,$3,$4,$5,$6,0)`,
      [dep6343.deploymentId, dep6343.directory.address, String(dirStartBlk), String(baseB + 4), hDirStart, `0x${"d".repeat(64)}`], // wrong to_block_hash!
    );
    await assert.rejects(
      () =>
        rollbackDeploymentToAncestor(pool, {
          deploymentId: dep6343.deploymentId,
          ancestorBlockNumber: BigInt(baseB + 6),
          ancestorBlockHash: hb(6),
          freezeReason: "divergent_boundary_reorg",
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "scan_range_boundary_mismatch",
    );
    assert.equal(
      (await pool.query<{ freeze_reason: string | null }>(`SELECT freeze_reason FROM deployments WHERE deployment_id = $1`, [dep6343.deploymentId])).rows[0]?.freeze_reason,
      "divergent_boundary_reorg",
      "Deployment must stay durably frozen when boundary verification fails",
    );

    // 8b2. Overlapping canonical scan ranges fail AND leave the deployment durably frozen!
    await pool.query(`DELETE FROM scan_ranges WHERE deployment_id = $1`, [dep6343.deploymentId]);
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [dep6343.deploymentId]);
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count)
       VALUES
         ($1,$2,$3,$4,$5,$6,0),
         ($1,$2,$7,$8,$9,$10,0)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        String(dirStartBlk),
        String(baseB + 4),
        hDirStart,
        hb(4),
        String(baseB + 2),
        String(baseB + 6),
        hb(2),
        hb(6),
      ],
    );
    await assert.rejects(
      () =>
        rollbackDeploymentToAncestor(pool, {
          deploymentId: dep6343.deploymentId,
          ancestorBlockNumber: BigInt(baseB + 6),
          ancestorBlockHash: hb(6),
          freezeReason: "overlapping_range_reorg",
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "scan_range_overlap_detected",
    );
    assert.equal(
      (await pool.query<{ freeze_reason: string | null }>(`SELECT freeze_reason FROM deployments WHERE deployment_id = $1`, [dep6343.deploymentId])).rows[0]?.freeze_reason,
      "overlapping_range_reorg",
      "Deployment must stay durably frozen when overlapping ranges are detected",
    );

    // 8c + R3 High 4: Missing rewind target header fails, leaves previously serving deployment durably frozen,
    // AND advances the worker reconciliation_version fence in Phase 1 so an outstanding pre-freeze worker CANNOT write!
    await pool.query(`DELETE FROM scan_ranges WHERE deployment_id = $1`, [dep6343.deploymentId]);
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count)
       VALUES
         ($1,$2,$3,$4,$5,$6,0),
         ($1,$7,$8,$4,$9,$6,0)`,
      [dep6343.deploymentId, dep6343.directory.address, String(dirStartBlk), String(baseB + 6), hDirStart, hb(6), dep6343.posts.address, String(baseB), hb(0)],
    );
    await pool.query(
      `UPDATE deployments
          SET freeze_reason = NULL,
              scanned_block = $2, scanned_block_hash = $3,
              reconciled_block = $4, reconciled_block_hash = $5, reconciled_block_ts = 1766660005,
              served_block = $6, served_block_hash = $7, served_block_ts = 1766660003
        WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 8), hb(8), String(baseB + 5), hb(5), String(baseB + 3), hb(3)],
    );
    const txOrphanPost = `0x${"f".repeat(63)}1` as Hex;
    // Seed verified rev-1 community & config history + pending revision at baseB + 7 (above intended ancestor baseB + 6)
    // on BOTH 6343 and 4326 BEFORE the failed rollback (re-establishing rev 1 after the empty no-ranges rewind above).
    for (const [dep, blk, blkHash] of [
      [dep6343, baseB + 7, hb(7)],
      [dep4326Test, baseB + 7, hb(7)],
    ] as const) {
      const originShaA = sha256Hex("https://community-a.example.invalid");
      await pool.query(
        `UPDATE communities
            SET config_revision = 1,
                config_sha256 = $3,
                publisher = $4,
                controller = $5,
                origin_url = 'https://community-a.example.invalid',
                origin_sha256 = $6,
                origin_revision = 1,
                controller_revision = 1,
                policy_state = 'ok'
          WHERE deployment_id = $1 AND community_id = $2`,
        [dep.deploymentId, COMMUNITY_A, CONFIG_HASH_A, PUBLISHER_A, CONTROLLER_A, originShaA],
      );
      await pool.query(
        `INSERT INTO config_revisions (
           deployment_id, community_id, config_revision, block_number, block_hash, tx_hash,
           tx_index, log_index, publisher, controller, origin_url, origin_sha256,
           origin_revision, controller_revision, manifest_uri, manifest_sha256,
           raw_manifest_bytes, validation_state
         ) VALUES ($1,$2,1,$3,$4,$5,0,0,$6,$7,'https://community-a.example.invalid',$8,1,1,'ipfs://bafy1',$9,'\\x7b7d','ok')`,
        [dep.deploymentId, COMMUNITY_A, String(baseB), hb(0), txOrphanPost, PUBLISHER_A, CONTROLLER_A, originShaA, CONFIG_HASH_A],
      );
      await pool.query(
        `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex)
         VALUES ($1,$2,$3,$4,0,$5,$6,0,$7,'[]'::jsonb,'0x')`,
        [dep.deploymentId, dep.posts.address, blkHash, txOrphanPost, String(blk), hb(6), `0x${"a".repeat(64)}`],
      );
      const sk = songKeyOf({ chainId: dep.chainId, posts: dep.posts.address, communityId: COMMUNITY_A, postId: SONG_POST_A });
      await withTransaction(pool, async (client) => {
        await client.query(
          `INSERT INTO posts (
             deployment_id, community_id, post_id, song_key, author_id, kind,
             chain_latest_rev, displayed_rev, recovery_state, first_block_number,
             first_tx_index, first_log_index, first_block_ts
           ) VALUES ($1,$2,$3,$4,$5,'song',1,NULL,'pending',$6,0,0,1766660007)`,
          [dep.deploymentId, COMMUNITY_A, SONG_POST_A, sk, AUTHOR_A, String(blk)],
        );
        await client.query(
          `INSERT INTO post_revisions (
             deployment_id, community_id, post_id, revision, config_revision, block_number,
             block_hash, tx_hash, tx_index, log_index, manifest_uri, manifest_sha256,
             hydration_state
           ) VALUES ($1,$2,$3,1,1,$4,$5,$6,0,0,'ipfs://bafy-post',$7,'pending')`,
          [dep.deploymentId, COMMUNITY_A, SONG_POST_A, String(blk), blkHash, txOrphanPost, MANIFEST_HASH_SONG],
        );
      });
    }
    const preFailRow = (
      await pool.query<{ reconciliation_version: string; projection_version: string }>(
        `SELECT reconciliation_version, projection_version FROM deployments WHERE deployment_id = $1`,
        [dep6343.deploymentId],
      )
    ).rows[0]!;
    const preFailVer = BigInt(preFailRow.reconciliation_version);
    const preFailProjVer = BigInt(preFailRow.projection_version);
    // Delete header at served_block (baseB + 3) so Phase 2 rewind lookup fails!
    await pool.query(`DELETE FROM block_headers WHERE deployment_id = $1 AND block_number = $2`, [dep6343.deploymentId, String(baseB + 3)]);
    await assert.rejects(
      () =>
        rollbackDeploymentToAncestor(pool, {
          deploymentId: dep6343.deploymentId,
          ancestorBlockNumber: BigInt(baseB + 6),
          ancestorBlockHash: hb(6),
          freezeReason: "missing_header_reorg",
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "rollback_target_header_missing",
    );
    const depAfterFail = await pool.query<{ freeze_reason: string | null; reconciliation_version: string; projection_version: string }>(
      `SELECT freeze_reason, reconciliation_version, projection_version FROM deployments WHERE deployment_id = $1`,
      [dep6343.deploymentId],
    );
    assert.equal(depAfterFail.rows[0]?.freeze_reason, "missing_header_reorg");
    assert.equal(BigInt(depAfterFail.rows[0]!.reconciliation_version), preFailVer + 1n, "Phase 1 durable freeze must advance reconciliation_version");
    assert.equal(BigInt(depAfterFail.rows[0]!.projection_version), preFailProjVer, "R4 Medium 5: failed rollback must NOT advance projection_version while pointers stayed unchanged");
    // Pre-freeze worker using preFailVer MUST be rejected even though Phase 2 rolled back and left block baseB+7 canonical!
    const preFreezeWorker = await commitFencedHydration(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: preFailVer,
      expectedBlockHash: hb(7),
      expectedTxHash: txOrphanPost,
      expectedLogIndex: 0,
      communityId: COMMUNITY_A,
      postId: SONG_POST_A,
      revision: 1n,
      hydrationState: "ok",
      hydrationReason: null,
    });
    assert.equal(preFreezeWorker.applied, false, "Pre-freeze worker must not write after durable freeze failure");
    const revStillPending = await pool.query<{ hydration_state: string }>(
      `SELECT hydration_state FROM post_revisions WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND revision = 1`,
      [dep6343.deploymentId, COMMUNITY_A, SONG_POST_A],
    );
    assert.equal(revStillPending.rows[0]?.hydration_state, "pending");

    // Restore missing header and run full valid lagging-head rollback + orphan hydration + same-height replacement + crossing range!
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp)
       VALUES ($1,$2,$3,$4,1766660003)`,
      [dep6343.deploymentId, String(baseB + 3), hb(3), hb(2)],
    );
    await pool.query(`DELETE FROM scan_ranges WHERE deployment_id = $1`, [dep6343.deploymentId]);
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count)
       VALUES
         ($1,$2,$3,$4,$5,$6,0),
         ($1,$2,$7,$8,$9,$10,0),
         ($1,$11,$12,$4,$13,$6,0),
         ($1,$11,$7,$8,$9,$10,1)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        String(dirStartBlk),
        String(baseB + 6),
        hDirStart,
        hb(6),
        String(baseB + 7),
        String(baseB + 8),
        hb(7),
        hb(8),
        dep6343.posts.address,
        String(baseB),
        hb(0),
      ],
    );
    await pool.query(
      `UPDATE deployments
          SET freeze_reason = NULL,
              scanned_block = $2, scanned_block_hash = $3,
              reconciled_block = $4, reconciled_block_hash = $5, reconciled_block_ts = 1766660005,
              served_block = $6, served_block_hash = $7, served_block_ts = 1766660003
        WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 8), hb(8), String(baseB + 5), hb(5), String(baseB + 3), hb(3)],
    );
    await pool.query(
      `INSERT INTO proof_authorities (deployment_id, proof_type, verifier, generation, invalidated_at, block_number)
       VALUES ($1,'web2',$2,2,1766660000,$3)`,
      [dep6343.deploymentId, CONTROLLER_A, String(baseB + 7)],
    );

    const preSuccessRow = (
      await pool.query<{ reconciliation_version: string; projection_version: string }>(
        `SELECT reconciliation_version, projection_version FROM deployments WHERE deployment_id = $1`,
        [dep6343.deploymentId],
      )
    ).rows[0]!;
    const rolled = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 6),
      ancestorBlockHash: hb(6),
      freezeReason: "reorg_detected",
    });
    assert.equal(rolled.reconciliationVersion, BigInt(preSuccessRow.reconciliation_version) + 1n);
    assert.equal(rolled.projectionVersion, BigInt(preSuccessRow.projection_version) + 1n, "R4 Medium 5: successful rollback advances projection_version atomically with served_block pointer");
    assert.equal(rolled.scannedBlock, BigInt(baseB + 6));
    assert.equal(rolled.reconciledBlock, BigInt(baseB + 5));
    assert.equal(rolled.servedBlock, BigInt(baseB + 3));
    assert.equal((await pool.query(`SELECT 1 FROM posts WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM proof_authorities WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM posts WHERE deployment_id = $1`, [dep4326Test.deploymentId])).rowCount, 1);

    // Orphan write with NEW reconciliationVersion rejected; same-height replacement succeeds.
    assert.equal(
      (await commitFencedHydration(pool, {
        deploymentId: dep6343.deploymentId,
        expectedReconciliationVersion: rolled.reconciliationVersion,
        expectedBlockHash: hb(7),
        expectedTxHash: txOrphanPost,
        expectedLogIndex: 0,
        communityId: COMMUNITY_A,
        postId: SONG_POST_A,
        revision: 1n,
        hydrationState: "ok",
        hydrationReason: null,
      })).applied,
      false,
    );

    const h7New = `0x${"4".repeat(62)}07` as Hex;
    const txNew = `0x${"f".repeat(63)}2` as Hex;
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,$2,$3,$4,1766660008,TRUE)`,
      [dep6343.deploymentId, String(baseB + 7), h7New, hb(6)],
    );
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES ($1,$2,$3,$4,0,$5,$6,0,$7,'[]'::jsonb,'0x',TRUE)`,
      [dep6343.deploymentId, dep6343.posts.address, h7New, txNew, String(baseB + 7), hb(6), `0x${"a".repeat(64)}`],
    );
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO posts (
           deployment_id, community_id, post_id, song_key, author_id, kind,
           chain_latest_rev, displayed_rev, recovery_state, first_block_number,
           first_tx_index, first_log_index, first_block_ts
         ) VALUES ($1,$2,$3,$4,$5,'song',1,NULL,'pending',$6,0,0,1766660008)`,
        [dep6343.deploymentId, COMMUNITY_A, SONG_POST_A, EXPECTED_SONG_KEY_A, AUTHOR_A, String(baseB + 7)],
      );
      await client.query(
        `INSERT INTO post_revisions (
           deployment_id, community_id, post_id, revision, config_revision, block_number,
           block_hash, tx_hash, tx_index, log_index, manifest_uri, manifest_sha256,
           hydration_state
         ) VALUES ($1,$2,$3,1,1,$4,$5,$6,0,0,'ipfs://bafy-new',$7,'pending')`,
        [dep6343.deploymentId, COMMUNITY_A, SONG_POST_A, String(baseB + 7), h7New, txNew, MANIFEST_HASH_SONG],
      );
    });
    // R6 High 2: While frozen AND served_block (baseB+3) < baseB+7, replacement hydration stores
    // verification evidence ('ok') in post_revisions without selecting displayed_rev ahead of safe publication!
    const replacedHydr = await commitFencedHydration(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolled.reconciliationVersion,
      expectedBlockHash: h7New,
      expectedTxHash: txNew,
      expectedLogIndex: 0,
      communityId: COMMUNITY_A,
      postId: SONG_POST_A,
      revision: 1n,
      hydrationState: "ok",
      hydrationReason: null,
    });
    assert.equal(replacedHydr.applied, true);
    assert.equal(replacedHydr.displayedRev, null, "Frozen/unpublished block baseB+7 must not become displayed");
    assert.equal(replacedHydr.recoveryState, "pending");
    assert.equal(
      (await pool.query<{ hydration_state: string }>(`SELECT hydration_state FROM post_revisions WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND revision = 1`, [dep6343.deploymentId, COMMUNITY_A, SONG_POST_A])).rows[0]?.hydration_state,
      "ok",
    );

    // R5 High 4 + R6 High 3 + R6 Medium 4:
    // Verify rollback restores:
    // - surviving community listing (delist rev 3) so a different replacement event at rev 4 applies cleanly;
    // - surviving proof authority including ordered same-generation verifier rotation (VERIFIER_ROTATED at baseB+5);
    // - surviving verified song revision 2 (SONG_POST_B) returning immediately to displayed_rev=2, recovery_state='ok'
    //   without another worker fetch when orphaned rev 3 at baseB+6 is rewound!
    const txDelist3B = `0x${"d".repeat(63)}3` as Hex;
    const txRelist4B = `0x${"d".repeat(63)}4` as Hex;
    const h6Replacement = `0x${"4".repeat(62)}06` as Hex;
    const txReplacement4B = `0x${"d".repeat(63)}5` as Hex;
    const txWeb2InvB5 = `0x${"d".repeat(63)}6` as Hex;
    const txWeb2RotB5 = `0x${"d".repeat(63)}7` as Hex;
    const txWeb2RotB6 = `0x${"d".repeat(63)}8` as Hex;
    const txSongB4Rev1 = `0x${"e".repeat(63)}1` as Hex;
    const txSongB4Rev2 = `0x${"e".repeat(63)}2` as Hex;
    const txSongB4Rev3 = `0x${"e".repeat(63)}3` as Hex;
    await pool.query(`DELETE FROM scan_ranges WHERE deployment_id = $1`, [dep6343.deploymentId]);
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count)
       VALUES
         ($1,$2,$3,$4,$5,$6,3),
         ($1,$2,$7,$7,$8,$8,2),
         ($1,$9,$10,$4,$11,$6,2),
         ($1,$9,$7,$7,$8,$8,1)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        String(dirStartBlk),
        String(baseB + 5),
        hDirStart,
        hb(5),
        String(baseB + 6),
        hb(6),
        dep6343.posts.address,
        String(baseB),
        hb(0),
      ],
    );
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES
         ($1,$11,$12,$13,0,$14,$15,0,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$2,$3,$4,0,$5,$6,0,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$2,$3,$16,0,$5,$6,1,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$2,$3,$17,0,$5,$6,2,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$11,$3,$18,0,$5,$6,3,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$2,$8,$9,0,$10,$3,0,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$2,$8,$19,0,$10,$3,1,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$11,$8,$20,0,$10,$3,2,$7,'[]'::jsonb,'0x',TRUE)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        hb(5),
        txDelist3B,
        String(baseB + 5),
        hb(4),
        `0x${"a".repeat(64)}`,
        hb(6),
        txRelist4B,
        String(baseB + 6),
        dep6343.posts.address,
        hb(3),
        txSongB4Rev1,
        String(baseB + 3),
        hb(2),
        txWeb2InvB5,
        txWeb2RotB5,
        txSongB4Rev2,
        txWeb2RotB6,
        txSongB4Rev3,
      ],
    );
    const skBTest4 = songKeyOf({ chainId: 6343, posts: dep6343.posts.address, communityId: COMMUNITY_A, postId: SONG_POST_B });
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO posts (
           deployment_id, community_id, post_id, song_key, author_id, kind,
           chain_latest_rev, displayed_rev, recovery_state, first_block_number,
           first_tx_index, first_log_index, first_block_ts
         ) VALUES ($1,$2,$3,$4,$5,'song',1,1,'ok',$6,0,0,1766660003)`,
        [dep6343.deploymentId, COMMUNITY_A, SONG_POST_B, skBTest4, AUTHOR_A, String(baseB + 3)],
      );
      await client.query(
        `INSERT INTO post_revisions (
           deployment_id, community_id, post_id, revision, config_revision, block_number,
           block_hash, tx_hash, tx_index, log_index, manifest_uri, manifest_sha256, hydration_state
         ) VALUES
           ($1,$2,$3,1,1,$4,$5,$6,0,0,'ipfs://bafy-4b1',$7,'ok'),
           ($1,$2,$3,2,1,$8,$9,$10,3,0,'ipfs://bafy-4b2',$11,'ok'),
           ($1,$2,$3,3,1,$12,$13,$14,2,0,'ipfs://bafy-4b3',$15,'pending')`,
        [
          dep6343.deploymentId,
          COMMUNITY_A,
          SONG_POST_B,
          String(baseB + 3),
          hb(3),
          txSongB4Rev1,
          MANIFEST_HASH_SONG,
          String(baseB + 5),
          hb(5),
          txSongB4Rev2,
          ARTWORK_HASH_SONG,
          String(baseB + 6),
          hb(6),
          txSongB4Rev3,
          AUDIO_HASH_SONG,
        ],
      );
      await client.query(
        `INSERT INTO projection_applied_events (
           deployment_id, contract_address, block_hash, tx_hash, log_index,
           block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
         ) VALUES ($1,$2,$3,$4,0,$5,0,'post_revision_applied',$6,$7,'{"revision":"1"}'::jsonb,$8)`,
        [
          dep6343.deploymentId,
          dep6343.posts.address,
          hb(3),
          txSongB4Rev1,
          String(baseB + 3),
          COMMUNITY_A,
          SONG_POST_B,
          rolled.reconciliationVersion.toString(),
        ],
      );
    });
    await pool.query(
      `UPDATE deployments
          SET freeze_reason = NULL,
              scanned_block = $2, scanned_block_hash = $3,
              reconciled_block = $4, reconciled_block_hash = $5, reconciled_block_ts = 1766660004,
              served_block = $4, served_block_hash = $5, served_block_ts = 1766660004
        WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 6), hb(6), String(baseB + 4), hb(4)],
    );
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolled.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 5),
      safeBlockHash: hb(5),
      applyReduction: async (ctx) => {
        await applyCommunityListingChangeInTx(ctx, {
          blockHash: hb(5),
          txHash: txDelist3B,
          logIndex: 0,
          blockNumber: BigInt(baseB + 5),
          communityId: COMMUNITY_A,
          listed: false,
          listingRevision: 3n,
        });
        await applyProofAuthorityInvalidationInTx(ctx, {
          blockHash: hb(5),
          txHash: txWeb2InvB5,
          logIndex: 0,
          blockNumber: BigInt(baseB + 5),
          proofType: "web2",
          verifier: VERIFIER_LOWER,
          newGeneration: 2n,
          invalidatedAtSec: 1_766_660_005,
        });
        await applyProofVerifierRotationInTx(ctx, {
          blockHash: hb(5),
          txHash: txWeb2RotB5,
          logIndex: 0,
          blockNumber: BigInt(baseB + 5),
          proofType: "web2",
          verifier: VERIFIER_ROTATED,
        });
        const songB2 = await applyPostRevisionUpdateInTx(ctx, {
          blockHash: hb(5),
          txHash: txSongB4Rev2,
          logIndex: 0,
          blockNumber: BigInt(baseB + 5),
          communityId: COMMUNITY_A,
          postId: SONG_POST_B,
          revision: 2n,
        });
        assert.equal(songB2.displayedRev, 2n);
        assert.equal(songB2.recoveryState, "ok");
      },
      resolutions: [],
    });
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolled.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 6),
      safeBlockHash: hb(6),
      applyReduction: async (ctx) => {
        await applyCommunityListingChangeInTx(ctx, {
          blockHash: hb(6),
          txHash: txRelist4B,
          logIndex: 0,
          blockNumber: BigInt(baseB + 6),
          communityId: COMMUNITY_A,
          listed: true,
          listingRevision: 4n,
        });
        await applyProofVerifierRotationInTx(ctx, {
          blockHash: hb(6),
          txHash: txWeb2RotB6,
          logIndex: 0,
          blockNumber: BigInt(baseB + 6),
          proofType: "web2",
          verifier: PUBLISHER_B,
        });
        const songB3 = await applyPostRevisionUpdateInTx(ctx, {
          blockHash: hb(6),
          txHash: txSongB4Rev3,
          logIndex: 0,
          blockNumber: BigInt(baseB + 6),
          communityId: COMMUNITY_A,
          postId: SONG_POST_B,
          revision: 3n,
        });
        assert.equal(songB3.displayedRev, null);
        assert.equal(songB3.recoveryState, "pending");
      },
      resolutions: [],
    });
    const commBeforeRewind = (
      await pool.query<{ listed_at_block: boolean; listing_revision: string }>(
        `SELECT listed_at_block, listing_revision FROM communities WHERE deployment_id = $1 AND community_id = $2`,
        [dep6343.deploymentId, COMMUNITY_A],
      )
    ).rows[0]!;
    assert.equal(commBeforeRewind.listed_at_block, true);
    assert.equal(commBeforeRewind.listing_revision, "4");

    const rolledListing = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 5),
      ancestorBlockHash: hb(5),
      freezeReason: "orphaned_relist_reorg",
    });
    assert.equal(rolledListing.servedBlock, BigInt(baseB + 5));
    const commAfterRewind = (
      await pool.query<{ listed_at_block: boolean; listing_revision: string }>(
        `SELECT listed_at_block, listing_revision FROM communities WHERE deployment_id = $1 AND community_id = $2`,
        [dep6343.deploymentId, COMMUNITY_A],
      )
    ).rows[0]!;
    assert.equal(commAfterRewind.listed_at_block, false, "Rollback must restore surviving delist state");
    assert.equal(commAfterRewind.listing_revision, "3", "Rollback must restore surviving listing_revision=3");
    const authAfterRewind = (
      await pool.query<{ verifier: string; generation: string; block_number: string }>(
        `SELECT verifier, generation, block_number FROM proof_authorities WHERE deployment_id = $1 AND proof_type = 'web2'`,
        [dep6343.deploymentId],
      )
    ).rows[0]!;
    assert.equal(authAfterRewind.verifier, VERIFIER_ROTATED, "R6 Medium 4: rollback must preserve surviving ordered verifier rotation at baseB+5");
    assert.equal(authAfterRewind.generation, "2");
    assert.equal(authAfterRewind.block_number, String(baseB + 5));
    const songBAfterRewind = (
      await pool.query<{ chain_latest_rev: string; displayed_rev: string | null; recovery_state: string }>(
        `SELECT chain_latest_rev, displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
        [dep6343.deploymentId, COMMUNITY_A, SONG_POST_B],
      )
    ).rows[0]!;
    assert.equal(songBAfterRewind.chain_latest_rev, "2", "R6 High 3: rewinding rev 3 must restore surviving applied rev 2");
    assert.equal(songBAfterRewind.displayed_rev, "2", "R6 High 3: verified rev 2 must immediately return to displayed without another fetch");
    assert.equal(songBAfterRewind.recovery_state, "ok");

    // Resume on a replacement canonical block baseB+6 with a different canonical log at the same listing_revision=4!
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,$2,$3,$4,1766660006,TRUE)`,
      [dep6343.deploymentId, String(baseB + 6), h6Replacement, hb(5)],
    );
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES ($1,$2,$3,$4,0,$5,$6,0,$7,'[]'::jsonb,'0x',TRUE)`,
      [dep6343.deploymentId, dep6343.directory.address, h6Replacement, txReplacement4B, String(baseB + 6), hb(5), `0x${"a".repeat(64)}`],
    );
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
       VALUES
         ($1,$2,$3,$3,$4,$4,1,TRUE),
         ($1,$5,$3,$3,$4,$4,0,TRUE)`,
      [dep6343.deploymentId, dep6343.directory.address, String(baseB + 6), h6Replacement, dep6343.posts.address],
    );
    await pool.query(
      `UPDATE deployments
          SET freeze_reason = NULL,
              scanned_block = $2, scanned_block_hash = $3
        WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 6), h6Replacement],
    );
    let survivingReplayApplied = true;
    let replacementRev4Applied = false;
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledListing.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 6),
      safeBlockHash: h6Replacement,
      applyReduction: async (ctx) => {
        survivingReplayApplied = (
          await applyCommunityListingChangeInTx(ctx, {
            blockHash: hb(5),
            txHash: txDelist3B,
            logIndex: 0,
            blockNumber: BigInt(baseB + 5),
            communityId: COMMUNITY_A,
            listed: false,
            listingRevision: 3n,
          })
        ).applied;
        replacementRev4Applied = (
          await applyCommunityListingChangeInTx(ctx, {
            blockHash: h6Replacement,
            txHash: txReplacement4B,
            logIndex: 0,
            blockNumber: BigInt(baseB + 6),
            communityId: COMMUNITY_A,
            listed: true,
            listingRevision: 4n,
          })
        ).applied;
      },
      resolutions: [],
    });
    assert.equal(survivingReplayApplied, false, "Surviving block baseB+5 delist replay must be a clean no-op");
    assert.equal(replacementRev4Applied, true, "Different canonical event at replacement revision 4 must apply cleanly after rollback");
    const commAfterReplacement = (
      await pool.query<{ listed_at_block: boolean; listing_revision: string }>(
        `SELECT listed_at_block, listing_revision FROM communities WHERE deployment_id = $1 AND community_id = $2`,
        [dep6343.deploymentId, COMMUNITY_A],
      )
    ).rows[0]!;
    assert.equal(commAfterReplacement.listed_at_block, true);
    assert.equal(commAfterReplacement.listing_revision, "4");

    // R6 High 3 (lagging served head): when nextServed (baseB+4) < nextScanned (baseB+5),
    // rollback MUST reselect against surviving applied rev 1 at baseB+3, NOT advance to scanned rev 2 at baseB+5!
    await pool.query(
      `UPDATE deployments
          SET freeze_reason = NULL,
              scanned_block = $2, scanned_block_hash = $3,
              reconciled_block = $4, reconciled_block_hash = $5, reconciled_block_ts = 1766660004,
              served_block = $4, served_block_hash = $5, served_block_ts = 1766660004
        WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 6), h6Replacement, String(baseB + 4), hb(4)],
    );
    await pool.query(`DELETE FROM scan_ranges WHERE deployment_id = $1`, [dep6343.deploymentId]);
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count)
       VALUES
         ($1,$2,$3,$4,$5,$6,3),
         ($1,$7,$8,$4,$9,$6,2)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        String(dirStartBlk),
        String(baseB + 5),
        hDirStart,
        hb(5),
        dep6343.posts.address,
        String(baseB),
        hb(0),
      ],
    );
    // R15 High 1 (rollback retained-head chain check): breaking the parent link between retained
    // served head (baseB+4) and retained scanned/ancestor head (baseB+5) MUST reject rollback
    // with rollback_header_chain_broken, leaving Phase 1 freeze committed and heads unchanged!
    const preBrokenRollbackRow = (
      await pool.query<{ reconciliation_version: string; projection_version: string }>(
        `SELECT reconciliation_version, projection_version FROM deployments WHERE deployment_id = $1`,
        [dep6343.deploymentId],
      )
    ).rows[0]!;
    await pool.query(
      `UPDATE block_headers SET parent_hash = $2
        WHERE deployment_id = $1 AND block_number = $3 AND block_hash = $4 AND canonical = TRUE`,
      [dep6343.deploymentId, `0x${"f".repeat(64)}`, String(baseB + 5), hb(5)],
    );
    await assert.rejects(
      () =>
        rollbackDeploymentToAncestor(pool, {
          deploymentId: dep6343.deploymentId,
          ancestorBlockNumber: BigInt(baseB + 5),
          ancestorBlockHash: hb(5),
          freezeReason: "broken_retained_path_reorg",
        }),
      (err: unknown) =>
        err instanceof AggregateError &&
        err.code === "rollback_header_chain_broken" &&
        err.message.includes("between retained head"),
    );
    const afterBrokenRollback = (
      await pool.query<{
        freeze_reason: string | null;
        scanned_block: string | null;
        served_block: string | null;
        reconciliation_version: string;
        projection_version: string;
      }>(
        `SELECT freeze_reason, scanned_block, served_block, reconciliation_version, projection_version
           FROM deployments WHERE deployment_id = $1`,
        [dep6343.deploymentId],
      )
    ).rows[0]!;
    assert.equal(afterBrokenRollback.freeze_reason, "broken_retained_path_reorg");
    assert.equal(afterBrokenRollback.scanned_block, String(baseB + 6), "Failed rollback must not commit split scanned_block");
    assert.equal(afterBrokenRollback.served_block, String(baseB + 4), "Failed rollback must not commit split served_block");
    assert.equal(BigInt(afterBrokenRollback.reconciliation_version), BigInt(preBrokenRollbackRow.reconciliation_version) + 1n);
    assert.equal(afterBrokenRollback.projection_version, preBrokenRollbackRow.projection_version);
    await pool.query(
      `UPDATE block_headers SET parent_hash = $2
        WHERE deployment_id = $1 AND block_number = $3 AND block_hash = $4 AND canonical = TRUE`,
      [dep6343.deploymentId, hb(4), String(baseB + 5), hb(5)],
    );

    const rolledLagging = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 5),
      ancestorBlockHash: hb(5),
      freezeReason: "lagging_served_reorg",
    });
    assert.equal(rolledLagging.scannedBlock, BigInt(baseB + 5));
    assert.equal(rolledLagging.servedBlock, BigInt(baseB + 4));
    assert.equal(
      (await pool.query(`SELECT 1 FROM post_revisions WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3 AND revision = 2`, [dep6343.deploymentId, COMMUNITY_A, SONG_POST_B])).rowCount,
      1,
      "Scanned rev 2 at baseB+5 <= nextScanned remains in post_revisions",
    );
    const songBLagging = (
      await pool.query<{ chain_latest_rev: string; displayed_rev: string | null; recovery_state: string }>(
        `SELECT chain_latest_rev, displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
        [dep6343.deploymentId, COMMUNITY_A, SONG_POST_B],
      )
    ).rows[0]!;
    assert.equal(songBLagging.chain_latest_rev, "1", "Lagging served head rollback must not advance chain_latest_rev to unapplied scanned rev 2");
    assert.equal(songBLagging.displayed_rev, "1");
    assert.equal(songBLagging.recovery_state, "ok");

    // Crossing-range rollback rewinds to proven contiguous coverage baseB+2.
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,$2,$3,$4,1766660006,TRUE)
       ON CONFLICT (deployment_id, block_hash) DO UPDATE SET canonical = TRUE`,
      [dep6343.deploymentId, String(baseB + 6), h6Replacement, hb(5)],
    );
    await pool.query(`DELETE FROM scan_ranges WHERE deployment_id = $1`, [dep6343.deploymentId]);
    // Asymmetric splits across Directory ([baseB+3..baseB+6]) vs Posts ([baseB+3..baseB+4], [baseB+5..baseB+6]):
    // Fork at ancestor baseB+4 clamps common cursor to baseB+2 AND aligns Posts' surviving [baseB+3..baseB+4]
    // cleanly so reopening with a brand-new unsplit Posts [baseB+3..baseB+4] never overlaps (PR2-R3 #2)!
    const posts34LogCount = Number(
      (
        await pool.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM raw_logs
            WHERE deployment_id = $1 AND contract_address = $2 AND canonical = TRUE
              AND block_number BETWEEN $3 AND $4`,
          [dep6343.deploymentId, dep6343.posts.address, String(baseB + 3), String(baseB + 4)],
        )
      ).rows[0]!.cnt,
    );
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count)
       VALUES
         ($1,$2,$3,$4,$5,$6,0),
         ($1,$2,$7,$8,$9,$10,3),
         ($1,$11,$12,$4,$13,$6,0),
         ($1,$11,$7,$14,$9,$15,$18),
         ($1,$11,$16,$8,$17,$10,1)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        String(dirStartBlk),
        String(baseB + 2),
        hDirStart,
        hb(2),
        String(baseB + 3),
        String(baseB + 6),
        hb(3),
        h6Replacement,
        dep6343.posts.address,
        String(baseB),
        hb(0),
        String(baseB + 4),
        hb(4),
        String(baseB + 5),
        hb(5),
        posts34LogCount,
      ],
    );
    const rolledCrossing = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 4),
      ancestorBlockHash: hb(4),
      freezeReason: "crossing_range_reorg",
    });
    assert.equal(rolledCrossing.scannedBlock, BigInt(baseB + 2));
    assert.equal(rolledCrossing.reconciledBlock, BigInt(baseB + 2));
    assert.equal(rolledCrossing.servedBlock, BigInt(baseB + 2));
    const survivingAboveClamped = await pool.query(
      `SELECT 1 FROM scan_ranges
        WHERE deployment_id = $1 AND canonical = TRUE AND to_block > $2`,
      [dep6343.deploymentId, String(baseB + 2)],
    );
    assert.equal(survivingAboveClamped.rowCount, 0, "Rollback must align all contracts' canonical scan_ranges to common cursor");

    // Reopen through a complete replacement scan + publication with DIFFERENT splits after the fork!
    const h3ForkB = `0x${"3".repeat(62)}fb` as Hex;
    const h4ForkB = `0x${"4".repeat(62)}fb` as Hex;
    await commitScannedBlockBatch(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledCrossing.reconciliationVersion,
      allowWhileFrozen: true,
      headers: [
        { blockNumber: BigInt(baseB + 3), blockHash: h3ForkB, parentHash: hb(2), blockTimestampSec: 1766660003 },
        { blockNumber: BigInt(baseB + 4), blockHash: h4ForkB, parentHash: h3ForkB, blockTimestampSec: 1766660004 },
      ],
      rawLogs: [],
      scanRanges: [
        // Directory split into 2 single-block ranges while Posts uses 1 unsplit 2-block range!
        { contractAddress: dep6343.directory.address, fromBlock: BigInt(baseB + 3), toBlock: BigInt(baseB + 3), fromBlockHash: h3ForkB, toBlockHash: h3ForkB, logCount: 0 },
        { contractAddress: dep6343.directory.address, fromBlock: BigInt(baseB + 4), toBlock: BigInt(baseB + 4), fromBlockHash: h4ForkB, toBlockHash: h4ForkB, logCount: 0 },
        { contractAddress: dep6343.posts.address, fromBlock: BigInt(baseB + 3), toBlock: BigInt(baseB + 4), fromBlockHash: h3ForkB, toBlockHash: h4ForkB, logCount: 0 },
      ],
    });
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledCrossing.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 4),
      safeBlockHash: h4ForkB,
      allowWhileFrozen: true,
      clearFreezeOnPublish: true,
      applyReduction: async () => {},
      resolutions: [],
    });
    const afterAsymReopen = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null }>(
        `SELECT served_block::text AS served_block, freeze_reason FROM deployments WHERE deployment_id = $1`,
        [dep6343.deploymentId],
      )
    ).rows[0]!;
    assert.equal(afterAsymReopen.served_block, String(baseB + 4));
    assert.equal(afterAsymReopen.freeze_reason, null, "Asymmetric split recovery must publish and unfreeze cleanly");

    // R7 Blocking 1 + Blocking 3 + High 4 + High 5 + High 6:
    // Dedicated end-to-end rollback recovery checks on dep6343 at heights baseB..baseB+6:
    // 1) FK-safe deletion order when BOTH a brand-new post and a successor reference orphaned config rev 2;
    // 2) Rewinding an origin-changing config rev 2 (without a post change) restores complete rev-1 binding tuple & withholds proofs;
    // 3) Rewinding ONLY a revoking config rev 2 AFTER late hydration (reason=null) immediately restores SONG_POST_B rev 2
    //    while preserving SONG_POST_C's independent quarantined=TRUE;
    // 4) Proof authority baseline replay: rewinding first invalidation restores all 4 fields (gen 1 + rotation) AND
    //    rewinding first rotation preserves baseline so replacement events apply cleanly;
    // 5) Lagging rewind with NO applied revisions clamps chain_latest_rev to MIN(revision)=1 so rev 1 then rev 2 publish in order!
    const h5R7 = `0x${"5".repeat(62)}05` as Hex;
    const h6R7 = `0x${"5".repeat(62)}06` as Hex;
    const h6R7b = `0x${"6".repeat(62)}06` as Hex;
    const h5R7b = `0x${"6".repeat(62)}05` as Hex;
    const h4R7b = `0x${"6".repeat(62)}04` as Hex;
    const txR7Cfg2 = `0x${"a".repeat(63)}1` as Hex;
    const txR7NewPost = `0x${"a".repeat(63)}2` as Hex;
    const txR7SuccPost = `0x${"a".repeat(63)}3` as Hex;
    const txR7BasePost = `0x${"a".repeat(63)}4` as Hex;
    const txR7Cfg2Orig = `0x${"a".repeat(63)}5` as Hex;
    const txR7IndepQ = `0x${"a".repeat(63)}6` as Hex;
    const txR7SongBRev2 = `0x${"a".repeat(63)}7` as Hex;
    const txR7Cfg2Revoke = `0x${"a".repeat(63)}8` as Hex;
    const txR7HnsRot4 = `0x${"a".repeat(63)}9` as Hex;
    const txR7HnsInv5 = `0x${"a".repeat(63)}a` as Hex;
    const txR7HnsInv5b = `0x${"a".repeat(63)}b` as Hex;
    const txR7HnsRot4b = `0x${"a".repeat(63)}c` as Hex;
    const txR7Lag1 = `0x${"a".repeat(63)}d` as Hex;
    const txR7Lag2 = `0x${"a".repeat(63)}e` as Hex;
    const txR7Lag3 = `0x${"a".repeat(63)}f` as Hex;

    // Reset clean canonical chain baseB..baseB+6 for R7 rollback suite.
    await pool.query(`UPDATE block_headers SET canonical = FALSE WHERE deployment_id = $1 AND block_number > $2`, [dep6343.deploymentId, String(baseB + 2)]);
    await pool.query(
      `UPDATE block_headers SET canonical = TRUE
        WHERE deployment_id = $1 AND block_hash IN ($2, $3)`,
      [dep6343.deploymentId, hb(3), hb(4)],
    );
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES
         ($1,$2,$3,$4,1766660005,TRUE),
         ($1,$5,$6,$3,1766660006,TRUE)`,
      [dep6343.deploymentId, String(baseB + 5), h5R7, hb(4), String(baseB + 6), h6R7],
    );
    await resetDeploymentProjectionForFixture(pool, dep6343.deploymentId);
    const r7Cfg1Bytes = Buffer.from('{"cfg":"r7-1"}', "utf8");
    const r7Cfg2Bytes = Buffer.from('{"cfg":"r7-2"}', "utf8");
    const r7Cfg2OrigBytes = Buffer.from('{"cfg":"r7-2-orig"}', "utf8");
    const r7Cfg2RevBytes = Buffer.from('{"cfg":"r7-2-rev"}', "utf8");
    const r7Cfg1Sha = sha256Hex(r7Cfg1Bytes);
    await pool.query(
      `UPDATE communities
          SET config_revision = 1,
              config_sha256 = $3,
              publisher = $4,
              controller = $5,
              origin_url = 'https://community-a.example.invalid',
              origin_sha256 = $6,
              origin_revision = 1,
              controller_revision = 1,
              policy_state = 'ok',
              web2_verified_at_block = TRUE,
              hns_verified_at_block = TRUE
        WHERE deployment_id = $1 AND community_id = $2`,
      [dep6343.deploymentId, COMMUNITY_A, r7Cfg1Sha, PUBLISHER_A, CONTROLLER_A, sha256Hex("https://community-a.example.invalid")],
    );
    await pool.query(
      `INSERT INTO config_revisions (
         deployment_id, community_id, config_revision, block_number, block_hash, tx_hash,
         tx_index, log_index, publisher, controller, origin_url, origin_sha256,
         origin_revision, controller_revision, manifest_uri, manifest_sha256,
         raw_manifest_bytes, validation_state
       ) VALUES ($1,$2,1,$3,$4,$5,0,0,$6,$7,'https://community-a.example.invalid',$8,1,1,'ipfs://bafy-r7-1',$9,$10,'ok')`,
      [dep6343.deploymentId, COMMUNITY_A, String(baseB), hb(0), txOrphanPost, PUBLISHER_A, CONTROLLER_A, sha256Hex("https://community-a.example.invalid"), r7Cfg1Sha, r7Cfg1Bytes],
    );
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count)
       VALUES
         ($1,$2,$3,$4,$5,$6,0),
         ($1,$2,$7,$7,$8,$8,2),
         ($1,$9,$10,$4,$11,$6,1),
         ($1,$9,$7,$7,$8,$8,2)`,
      [dep6343.deploymentId, dep6343.directory.address, String(dirStartBlk), String(baseB + 5), hDirStart, h5R7, String(baseB + 6), h6R7, dep6343.posts.address, String(baseB), hb(0)],
    );
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES
         ($1,$2,$3,$4,0,$5,$6,0,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$2,$8,$9,0,$10,$11,1,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$2,$8,$12,0,$10,$11,2,$7,'[]'::jsonb,'0x',TRUE)`,
      [
        dep6343.deploymentId,
        dep6343.posts.address,
        hb(3),
        txR7BasePost,
        String(baseB + 3),
        hb(2),
        `0x${"a".repeat(64)}`,
        h6R7,
        txR7NewPost,
        String(baseB + 6),
        h5R7,
        txR7SuccPost,
      ],
    );
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: dep6343.deploymentId,
      directoryAddress: dep6343.directory.address,
      blockNumber: BigInt(baseB + 6),
      blockHash: h6R7,
      parentHash: h5R7,
      txHash: txR7Cfg2,
      txIndex: 0,
      communityId: COMMUNITY_A,
      configRevision: 2n,
      controller: CONTROLLER_A,
      publisher: PUBLISHER_B,
      manifestSha256: sha256Hex(r7Cfg2Bytes),
      manifestUri: "ipfs://bafy-r7-2",
      originSha256: sha256Hex("https://community-a-v2.example.invalid"),
      originRevision: 2n,
      controllerRevision: 1n,
    });
    const skR7B = songKeyOf({ chainId: 6343, posts: dep6343.posts.address, communityId: COMMUNITY_A, postId: SONG_POST_B });
    const skR7Q = songKeyOf({ chainId: 6343, posts: dep6343.posts.address, communityId: COMMUNITY_A, postId: SONG_POST_Q });
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO posts (
           deployment_id, community_id, post_id, song_key, author_id, kind,
           chain_latest_rev, displayed_rev, recovery_state, first_block_number,
           first_tx_index, first_log_index, first_block_ts
         ) VALUES ($1,$2,$3,$4,$5,'song',1,1,'ok',$6,0,0,1766660003)`,
        [dep6343.deploymentId, COMMUNITY_A, SONG_POST_B, skR7B, AUTHOR_A, String(baseB + 3)],
      );
      await client.query(
        `INSERT INTO post_revisions (
           deployment_id, community_id, post_id, revision, config_revision, block_number,
           block_hash, tx_hash, tx_index, log_index, manifest_uri, manifest_sha256, hydration_state
         ) VALUES ($1,$2,$3,1,1,$4,$5,$6,0,0,'ipfs://bafy-r7b1',$7,'ok')`,
        [dep6343.deploymentId, COMMUNITY_A, SONG_POST_B, String(baseB + 3), hb(3), txR7BasePost, MANIFEST_HASH_SONG],
      );
      await client.query(
        `INSERT INTO projection_applied_events (
           deployment_id, contract_address, block_hash, tx_hash, log_index,
           block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
         ) VALUES ($1,$2,$3,$4,0,$5,0,'post_revision_applied',$6,$7,'{"revision":"1"}'::jsonb,$8)`,
        [dep6343.deploymentId, dep6343.posts.address, hb(3), txR7BasePost, String(baseB + 3), COMMUNITY_A, SONG_POST_B, rolledCrossing.reconciliationVersion.toString()],
      );
    });
    await pool.query(
      `UPDATE deployments
          SET freeze_reason = NULL,
              scanned_block = $2, scanned_block_hash = $3,
              reconciled_block = $4, reconciled_block_hash = $5, reconciled_block_ts = 1766660005,
              served_block = $4, served_block_hash = $5, served_block_ts = 1766660005
        WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 6), h6R7, String(baseB + 5), h5R7],
    );

    // Publish config rev 2 + brand-new post SONG_POST_Q under config rev 2 + successor rev 2 of SONG_POST_B under config rev 2!
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledCrossing.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 6),
      safeBlockHash: h6R7,
      applyReduction: async (ctx) => {
        await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h6R7,
          txHash: txR7Cfg2,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: BigInt(baseB + 6),
          communityId: COMMUNITY_A,
          configRevision: 2n,
          publisher: PUBLISHER_B,
          controller: CONTROLLER_A,
          originUrl: "https://community-a-v2.example.invalid",
          originSha256: sha256Hex("https://community-a-v2.example.invalid"),
          originRevision: 2n,
          controllerRevision: 1n,
          manifestUri: "ipfs://bafy-r7-2",
          manifestSha256: sha256Hex(r7Cfg2Bytes),
          rawManifestBytes: r7Cfg2Bytes,
          validationState: "ok",
          revocations: [],
        });
        await ctx.client.query(
          `INSERT INTO posts (
             deployment_id, community_id, post_id, song_key, author_id, kind,
             chain_latest_rev, displayed_rev, recovery_state, first_block_number,
             first_tx_index, first_log_index, first_block_ts
           ) VALUES ($1,$2,$3,$4,$5,'song',1,NULL,'pending',$6,1,0,1766660006)`,
          [dep6343.deploymentId, COMMUNITY_A, SONG_POST_Q, skR7Q, AUTHOR_A, String(baseB + 6)],
        );
        await ctx.client.query(
          `INSERT INTO post_revisions (
             deployment_id, community_id, post_id, revision, config_revision, block_number,
             block_hash, tx_hash, tx_index, log_index, manifest_uri, manifest_sha256, hydration_state
           ) VALUES
             ($1,$2,$3,1,2,$4,$5,$6,1,0,'ipfs://bafy-r7q1',$7,'ok'),
             ($1,$2,$8,2,2,$4,$5,$9,2,0,'ipfs://bafy-r7b2',$10,'ok')`,
          [dep6343.deploymentId, COMMUNITY_A, SONG_POST_Q, String(baseB + 6), h6R7, txR7NewPost, MANIFEST_HASH_SONG, SONG_POST_B, txR7SuccPost, ARTWORK_HASH_SONG],
        );
        await applyPostRevisionUpdateInTx(ctx, {
          blockHash: h6R7,
          txHash: txR7NewPost,
          logIndex: 0,
          blockNumber: BigInt(baseB + 6),
          communityId: COMMUNITY_A,
          postId: SONG_POST_Q,
          revision: 1n,
        });
        await applyPostRevisionUpdateInTx(ctx, {
          blockHash: h6R7,
          txHash: txR7SuccPost,
          logIndex: 0,
          blockNumber: BigInt(baseB + 6),
          communityId: COMMUNITY_A,
          postId: SONG_POST_B,
          revision: 2n,
        });
      },
      resolutions: [],
    });

    // R7 Blocking 1: Rewinding block baseB+6 MUST NOT fail with FK 23503!
    const rolledFkSafe = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 5),
      ancestorBlockHash: h5R7,
      freezeReason: "r7_fk_order_reorg",
    });
    assert.equal((await pool.query(`SELECT 1 FROM posts WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_Q])).rowCount, 0, "Orphaned new post referencing config rev 2 must be deleted");
    assert.equal((await pool.query(`SELECT 1 FROM config_revisions WHERE deployment_id = $1 AND config_revision = 2`, [dep6343.deploymentId])).rowCount, 0, "Orphaned config rev 2 must be deleted cleanly");
    const r7BPostAfterFk = (await pool.query<{ chain_latest_rev: string; displayed_rev: string | null; recovery_state: string }>(`SELECT chain_latest_rev, displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_B])).rows[0]!;
    assert.equal(r7BPostAfterFk.chain_latest_rev, "1");
    assert.equal(r7BPostAfterFk.displayed_rev, "1");
    assert.equal(r7BPostAfterFk.recovery_state, "ok");

    // R7 Blocking 3: Rewind an origin-changing config rev 2 WITHOUT any post change -> restores COMPLETE rev-1 binding tuple & withholds proofs!
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,$2,$3,$4,1766660006,TRUE)`,
      [dep6343.deploymentId, String(baseB + 6), h6R7b, h5R7],
    );
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: dep6343.deploymentId,
      directoryAddress: dep6343.directory.address,
      blockNumber: BigInt(baseB + 6),
      blockHash: h6R7b,
      parentHash: h5R7,
      txHash: txR7Cfg2Orig,
      txIndex: 0,
      communityId: COMMUNITY_A,
      configRevision: 2n,
      controller: CONTROLLER_A,
      publisher: PUBLISHER_B,
      manifestSha256: sha256Hex(r7Cfg2OrigBytes),
      manifestUri: "ipfs://bafy-r7-orig",
      originSha256: sha256Hex("https://community-a-shifted.example.invalid"),
      originRevision: 2n,
      controllerRevision: 1n,
    });
    await pool.query(
      `UPDATE communities SET web2_verified_at_block = TRUE, hns_verified_at_block = TRUE WHERE deployment_id = $1 AND community_id = $2`,
      [dep6343.deploymentId, COMMUNITY_A],
    );
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
       VALUES
         ($1,$2,$3,$3,$4,$4,2,TRUE),
         ($1,$5,$3,$3,$4,$4,0,TRUE)`,
      [dep6343.deploymentId, dep6343.directory.address, String(baseB + 6), h6R7b, dep6343.posts.address],
    );
    await pool.query(
      `UPDATE deployments SET freeze_reason = NULL, scanned_block = $2, scanned_block_hash = $3 WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 6), h6R7b],
    );
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledFkSafe.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 6),
      safeBlockHash: h6R7b,
      applyReduction: async (ctx) => {
        await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h6R7b,
          txHash: txR7Cfg2Orig,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: BigInt(baseB + 6),
          communityId: COMMUNITY_A,
          configRevision: 2n,
          publisher: PUBLISHER_B,
          controller: CONTROLLER_A,
          originUrl: "https://community-a-shifted.example.invalid",
          originSha256: sha256Hex("https://community-a-shifted.example.invalid"),
          originRevision: 2n,
          controllerRevision: 1n,
          manifestUri: "ipfs://bafy-r7-orig",
          manifestSha256: sha256Hex(r7Cfg2OrigBytes),
          rawManifestBytes: r7Cfg2OrigBytes,
          validationState: "ok",
          revocations: [],
        });
      },
      resolutions: [],
    });
    const rolledOrigOnly = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 5),
      ancestorBlockHash: h5R7,
      freezeReason: "r7_origin_only_reorg",
    });
    const commRestored = (
      await pool.query<{
        config_revision: string;
        config_sha256: string;
        publisher: string;
        controller: string;
        origin_url: string;
        origin_sha256: string;
        origin_revision: string;
        controller_revision: string;
        policy_state: string;
        web2_verified_at_block: boolean;
        hns_verified_at_block: boolean;
      }>(
        `SELECT config_revision, config_sha256, publisher, controller, origin_url, origin_sha256,
                origin_revision, controller_revision, policy_state, web2_verified_at_block, hns_verified_at_block
           FROM communities WHERE deployment_id = $1 AND community_id = $2`,
        [dep6343.deploymentId, COMMUNITY_A],
      )
    ).rows[0]!;
    assert.equal(commRestored.config_revision, "1");
    assert.equal(commRestored.config_sha256, r7Cfg1Sha, "Rollback must restore rev-1 config_sha256");
    assert.equal(commRestored.publisher, PUBLISHER_A, "Rollback must restore rev-1 publisher");
    assert.equal(commRestored.controller, CONTROLLER_A);
    assert.equal(commRestored.origin_url, "https://community-a.example.invalid", "Rollback must restore rev-1 origin_url");
    assert.equal(commRestored.origin_sha256, sha256Hex("https://community-a.example.invalid"));
    assert.equal(commRestored.origin_revision, "1", "Rollback must restore rev-1 origin_revision");
    assert.equal(commRestored.controller_revision, "1");
    assert.equal(commRestored.policy_state, "ok");
    assert.equal(commRestored.web2_verified_at_block, false, "Rollback of binding must withhold unverified Web2 proof");
    assert.equal(commRestored.hns_verified_at_block, false, "Rollback of binding must withhold unverified HNS proof");
    // Prove a genuine rev-1 discovery response passes live binding check against the restored tuple!
    const r7Rev1Binding: ExpectedDiscoveryBinding = {
      deploymentId: dep6343.deploymentId,
      reconciliationVersion: rolledOrigOnly.reconciliationVersion,
      chainId: dep6343.chainId,
      isTestnet: dep6343.isTestnet,
      directoryAddress: dep6343.directory.address,
      postsAddress: dep6343.posts.address,
      communityId: COMMUNITY_A,
      installationId: INSTALL_A,
      configurationRevision: 1n,
      configurationSha256: r7Cfg1Sha,
      controllerRevision: 1n,
      originRevision: 1n,
      canonicalOrigin: "https://community-a.example.invalid",
    };
    const r7Rev1Snap = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: {
          chainId: r7Rev1Binding.chainId,
          directoryAddress: r7Rev1Binding.directoryAddress,
          postsAddress: r7Rev1Binding.postsAddress,
          communityId: r7Rev1Binding.communityId,
          installationId: r7Rev1Binding.installationId,
          configurationRevision: "1",
          configurationSha256: r7Cfg1Sha,
          controllerRevision: "1",
          originRevision: "1",
          canonicalOrigin: r7Rev1Binding.canonicalOrigin,
        },
        generation: "e6a77a31-6c7a-4d6b-9f51-2e7c4e3d4fa0",
        snapshotId: "snap-r7-restored-rev1",
        baseSeq: "1",
        headSeq: "1",
        compactionFloorSeq: "0",
        responseVersion: "1",
        offset: 0,
        totalCount: 0,
        issuedAtMs: NOW_MS + 100_000,
        expiresAtMs: NOW_MS + 130_000,
        complete: true,
        nextCursor: null,
        features: { study: true, karaoke: true, dance: false, rewards: false, live: false, videos: false },
        communityDisplay: {
          name: "Restored Rev 1",
          description: "",
          lang: "en",
          dir: "ltr",
          avatarUrl: null,
          coverUrl: null,
          reportUrl: null,
        },
        posts: [],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: r7Rev1Binding, receivedAtMs: NOW_MS + 100_000, expectedOffset: 0 },
    );
    assert.equal(r7Rev1Snap.mode, "snapshot");
    const r7RestoredAtt = await stageDiscoverySnapshotPage(pool, r7Rev1Snap);
    assert.ok(r7RestoredAtt.attemptId.length > 0, "Genuine rev-1 discovery response must match restored community binding");

    // R7 High 4: Rewind ONLY the revoking config rev 2 AFTER late hydration (reason=null) -> immediately restores SONG_POST_B rev 2
    // while preserving SONG_POST_C's independent quarantined=TRUE!
    const h6R7c = `0x${"7".repeat(62)}06` as Hex;
    const skR7C = songKeyOf({ chainId: 6343, posts: dep6343.posts.address, communityId: COMMUNITY_A, postId: SONG_POST_C });
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,$2,$3,$4,1766660006,TRUE)`,
      [dep6343.deploymentId, String(baseB + 6), h6R7c, h5R7],
    );
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES
         ($1,$2,$3,$4,0,$5,$6,0,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$2,$3,$8,0,$5,$6,1,$7,'[]'::jsonb,'0x',TRUE)`,
      [
        dep6343.deploymentId,
        dep6343.posts.address,
        h5R7,
        txR7SongBRev2,
        String(baseB + 5),
        hb(4),
        `0x${"a".repeat(64)}`,
        txR7IndepQ,
      ],
    );
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: dep6343.deploymentId,
      directoryAddress: dep6343.directory.address,
      blockNumber: BigInt(baseB + 6),
      blockHash: h6R7c,
      parentHash: h5R7,
      txHash: txR7Cfg2Revoke,
      txIndex: 0,
      communityId: COMMUNITY_A,
      configRevision: 2n,
      controller: CONTROLLER_A,
      publisher: PUBLISHER_B,
      manifestSha256: sha256Hex(r7Cfg2RevBytes),
      manifestUri: "ipfs://bafy-r7-rev",
      originSha256: sha256Hex("https://community-a.example.invalid"),
      originRevision: 1n,
      controllerRevision: 1n,
    });
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO posts (
           deployment_id, community_id, post_id, song_key, author_id, kind,
           chain_latest_rev, displayed_rev, recovery_state, first_block_number,
           first_tx_index, first_log_index, first_block_ts
         ) VALUES ($1,$2,$3,$4,$5,'song',1,NULL,'quarantined',$6,1,0,1766660005)`,
        [dep6343.deploymentId, COMMUNITY_A, SONG_POST_C, skR7C, AUTHOR_A, String(baseB + 5)],
      );
      await client.query(
        `INSERT INTO post_revisions (
           deployment_id, community_id, post_id, revision, config_revision, block_number,
           block_hash, tx_hash, tx_index, log_index, manifest_uri, manifest_sha256,
           quarantined, hydration_state, hydration_reason
         ) VALUES
           ($1,$2,$3,2,1,$4,$5,$6,0,0,'ipfs://bafy-r7b2p',$7,FALSE,'pending',NULL),
           ($1,$2,$8,1,1,$4,$5,$9,1,0,'ipfs://bafy-r7c1q',$7,TRUE,'ok','content_quarantine')`,
        [dep6343.deploymentId, COMMUNITY_A, SONG_POST_B, String(baseB + 5), h5R7, txR7SongBRev2, ARTWORK_HASH_SONG, SONG_POST_C, txR7IndepQ],
      );
      await client.query(
        `INSERT INTO projection_applied_events (
           deployment_id, contract_address, block_hash, tx_hash, log_index,
           block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
         ) VALUES ($1,$2,$3,$4,0,$5,1,'post_revision_applied',$6,$7,'{"revision":"1"}'::jsonb,$8)`,
        [dep6343.deploymentId, dep6343.posts.address, h5R7, txR7IndepQ, String(baseB + 5), COMMUNITY_A, SONG_POST_C, rolledOrigOnly.reconciliationVersion.toString()],
      );
    });
    await pool.query(
      `UPDATE scan_ranges SET log_count = 3
        WHERE deployment_id = $1 AND contract_address = $2 AND from_block = $3 AND to_block = $4 AND canonical = TRUE`,
      [dep6343.deploymentId, dep6343.posts.address, String(baseB), String(baseB + 5)],
    );
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
       VALUES
         ($1,$2,$3,$3,$4,$4,2,TRUE),
         ($1,$5,$3,$3,$4,$4,0,TRUE)`,
      [dep6343.deploymentId, dep6343.directory.address, String(baseB + 6), h6R7c, dep6343.posts.address],
    );
    await pool.query(
      `UPDATE deployments SET freeze_reason = NULL, scanned_block = $2, scanned_block_hash = $3 WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 6), h6R7c],
    );
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledOrigOnly.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 5),
      safeBlockHash: h5R7,
      applyReduction: async (ctx) => {
        await applyPostRevisionUpdateInTx(ctx, {
          blockHash: h5R7,
          txHash: txR7SongBRev2,
          logIndex: 0,
          blockNumber: BigInt(baseB + 5),
          communityId: COMMUNITY_A,
          postId: SONG_POST_B,
          revision: 2n,
        });
      },
      resolutions: [],
    });
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledOrigOnly.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 6),
      safeBlockHash: h6R7c,
      applyReduction: async (ctx) => {
        await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h6R7c,
          txHash: txR7Cfg2Revoke,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: BigInt(baseB + 6),
          communityId: COMMUNITY_A,
          configRevision: 2n,
          publisher: PUBLISHER_B,
          controller: CONTROLLER_A,
          originUrl: "https://community-a.example.invalid",
          originSha256: sha256Hex("https://community-a.example.invalid"),
          originRevision: 1n,
          controllerRevision: 1n,
          manifestUri: "ipfs://bafy-r7-rev",
          manifestSha256: sha256Hex(r7Cfg2RevBytes),
          rawManifestBytes: r7Cfg2RevBytes,
          validationState: "ok",
          revocations: [{ publisher: PUBLISHER_A, fromBlock: BigInt(baseB + 5) }],
        });
      },
      resolutions: [],
    });
    // Late hydration completes SONG_POST_B rev 2 with hydrationReason=null while revoked -> stays recovered to rev 1!
    const lateR7Hydr = await commitFencedHydration(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledOrigOnly.reconciliationVersion,
      expectedBlockHash: h5R7,
      expectedTxHash: txR7SongBRev2,
      expectedLogIndex: 0,
      communityId: COMMUNITY_A,
      postId: SONG_POST_B,
      revision: 2n,
      hydrationState: "ok",
      hydrationReason: null,
    });
    assert.equal(lateR7Hydr.displayedRev, 1n);
    assert.equal(lateR7Hydr.recoveryState, "recovered");

    // R9 Blocking 1: Retrying commitFencedConfigHydration on already-verified r7Cfg2RevBytes CANNOT
    // erase or narrow the revocation introduced by revision 2 (including via an invalid detour);
    // only an identical retry succeeds and SONG_POST_B stays recovered on rev 1 until genuine rewind!
    await assert.rejects(
      () =>
        commitFencedConfigHydration(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: rolledOrigOnly.reconciliationVersion,
          expectedBlockHash: h6R7c,
          expectedTxHash: txR7Cfg2Revoke,
          expectedLogIndex: 1,
          communityId: COMMUNITY_A,
          configRevision: 2n,
          rawManifestBytes: r7Cfg2RevBytes,
          validationState: "ok",
          revocations: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "conflicting_config_revocations",
    );
    await assert.rejects(
      () =>
        commitFencedConfigHydration(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: rolledOrigOnly.reconciliationVersion,
          expectedBlockHash: h6R7c,
          expectedTxHash: txR7Cfg2Revoke,
          expectedLogIndex: 1,
          communityId: COMMUNITY_A,
          configRevision: 2n,
          rawManifestBytes: r7Cfg2RevBytes,
          validationState: "ok",
          revocations: [{ publisher: PUBLISHER_A, fromBlock: BigInt(baseB + 6) }],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "conflicting_config_revocations",
    );
    // An invalid completion against an already-verified config row must NEVER downgrade it to invalid/pending!
    const invalidDetour = await commitFencedConfigHydration(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledOrigOnly.reconciliationVersion,
      expectedBlockHash: h6R7c,
      expectedTxHash: txR7Cfg2Revoke,
      expectedLogIndex: 1,
      communityId: COMMUNITY_A,
      configRevision: 2n,
      rawManifestBytes: Buffer.from("corrupted-retry-bytes", "utf8"),
      validationState: "invalid",
      revocations: [],
    });
    assert.equal(invalidDetour.applied, false);
    assert.equal(invalidDetour.policyState, "ok");
    await assert.rejects(
      () =>
        commitFencedConfigHydration(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: rolledOrigOnly.reconciliationVersion,
          expectedBlockHash: h6R7c,
          expectedTxHash: txR7Cfg2Revoke,
          expectedLogIndex: 1,
          communityId: COMMUNITY_A,
          configRevision: 2n,
          rawManifestBytes: r7Cfg2RevBytes,
          validationState: "ok",
          revocations: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "conflicting_config_revocations",
    );
    const identicalCfgRetry = await commitFencedConfigHydration(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledOrigOnly.reconciliationVersion,
      expectedBlockHash: h6R7c,
      expectedTxHash: txR7Cfg2Revoke,
      expectedLogIndex: 1,
      communityId: COMMUNITY_A,
      configRevision: 2n,
      rawManifestBytes: r7Cfg2RevBytes,
      validationState: "ok",
      revocations: [{ publisher: PUBLISHER_A, fromBlock: BigInt(baseB + 5) }],
    });
    assert.equal(identicalCfgRetry.applied, true);
    assert.equal(identicalCfgRetry.policyState, "ok");
    const songBStillRevoked = (await pool.query<{ displayed_rev: string | null; recovery_state: string }>(`SELECT displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_B])).rows[0]!;
    assert.equal(songBStillRevoked.displayed_rev, "1", "Retrying verified rev 2 must keep revoked song on rev 1");
    assert.equal(songBStillRevoked.recovery_state, "recovered");

    // Rewind ONLY the revoking config rev 2 (block baseB+6 -> baseB+5)!
    const rolledRevokeOnly = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 5),
      ancestorBlockHash: h5R7,
      freezeReason: "r7_revoke_only_reorg",
    });
    const songBAfterUnrevoke = (await pool.query<{ displayed_rev: string | null; recovery_state: string }>(`SELECT displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_B])).rows[0]!;
    assert.equal(songBAfterUnrevoke.displayed_rev, "2", "R7 High 4: rewinding revoking config after late hydration must immediately restore verified rev 2");
    assert.equal(songBAfterUnrevoke.recovery_state, "ok");
    const songCStillQ = (await pool.query<{ displayed_rev: string | null; recovery_state: string }>(`SELECT displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_C])).rows[0]!;
    assert.equal(songCStillQ.displayed_rev, null, "R7 High 4: independent content quarantine must be preserved across config rewind");
    assert.equal(songCStillQ.recovery_state, "quarantined");

    // R7 High 5: Proof authority baseline replay — BOTH rewinding first invalidation (gen 2 -> gen 1 + rotation)
    // AND rewinding first rotation (no surviving checkpoints -> preserves baseline so replacement succeeds)!
    await pool.query(`DELETE FROM scan_ranges WHERE deployment_id = $1`, [dep6343.deploymentId]);
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count)
       VALUES
         ($1,$2,$3,$4,$5,$6,0),
         ($1,$2,$7,$7,$8,$8,1),
         ($1,$2,$9,$9,$10,$10,1),
         ($1,$11,$12,$4,$13,$6,1),
         ($1,$11,$7,$7,$8,$8,0),
         ($1,$11,$9,$9,$10,$10,2)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        String(dirStartBlk),
        String(baseB + 3),
        hDirStart,
        hb(3),
        String(baseB + 4),
        hb(4),
        String(baseB + 5),
        h5R7,
        dep6343.posts.address,
        String(baseB),
        hb(0),
      ],
    );
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES
         ($1,$2,$3,$4,0,$5,$6,0,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$2,$8,$9,0,$10,$3,0,$7,'[]'::jsonb,'0x',TRUE)`,
      [dep6343.deploymentId, dep6343.directory.address, hb(4), txR7HnsRot4, String(baseB + 4), hb(3), `0x${"a".repeat(64)}`, h5R7, txR7HnsInv5, String(baseB + 5)],
    );
    await pool.query(
      `UPDATE deployments
          SET freeze_reason = NULL,
              scanned_block = $2, scanned_block_hash = $3,
              reconciled_block = $4, reconciled_block_hash = $5, reconciled_block_ts = 1766660003,
              served_block = $4, served_block_hash = $5, served_block_ts = 1766660003
        WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 5), h5R7, String(baseB + 3), hb(3)],
    );
    await initializeProofAuthorityBaseline(pool, {
      deploymentId: dep6343.deploymentId,
      proofType: "hns",
      verifier: VERIFIER_LOWER,
      generation: 1n,
      invalidatedAtSec: 0,
      blockNumber: BigInt(baseB),
    });
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledRevokeOnly.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 4),
      safeBlockHash: hb(4),
      applyReduction: async (ctx) => {
        await applyProofVerifierRotationInTx(ctx, {
          blockHash: hb(4),
          txHash: txR7HnsRot4,
          logIndex: 0,
          blockNumber: BigInt(baseB + 4),
          proofType: "hns",
          verifier: VERIFIER_ROTATED,
        });
      },
      resolutions: [],
    });
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledRevokeOnly.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 5),
      safeBlockHash: h5R7,
      applyReduction: async (ctx) => {
        await applyProofAuthorityInvalidationInTx(ctx, {
          blockHash: h5R7,
          txHash: txR7HnsInv5,
          logIndex: 0,
          blockNumber: BigInt(baseB + 5),
          proofType: "hns",
          verifier: PUBLISHER_B,
          newGeneration: 2n,
          invalidatedAtSec: 1_766_660_005,
        });
      },
      resolutions: [],
    });
    // Case 5A: Rewind first invalidation (baseB+5 -> baseB+4) -> restores ALL FOUR fields (VERIFIER_ROTATED, gen=1, invalidated_at=0, baseB+4)!
    const rolledHnsInv = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 4),
      ancestorBlockHash: hb(4),
      freezeReason: "r7_hns_inv_reorg",
    });
    const hnsAfterInvRewind = (
      await pool.query<{ verifier: string; generation: string; invalidated_at: string; block_number: string }>(
        `SELECT verifier, generation, invalidated_at, block_number FROM proof_authorities WHERE deployment_id = $1 AND proof_type = 'hns'`,
        [dep6343.deploymentId],
      )
    ).rows[0]!;
    assert.equal(hnsAfterInvRewind.verifier, VERIFIER_ROTATED);
    assert.equal(hnsAfterInvRewind.generation, "1", "Rewinding first invalidation must restore generation 1");
    assert.equal(hnsAfterInvRewind.invalidated_at, "0", "Rewinding first invalidation must restore invalidated_at=0");
    assert.equal(hnsAfterInvRewind.block_number, String(baseB + 4));

    // Replacement gen-2 invalidation at replacement baseB+5 succeeds cleanly!
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,$2,$3,$4,1766660005,TRUE)`,
      [dep6343.deploymentId, String(baseB + 5), h5R7b, hb(4)],
    );
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES ($1,$2,$3,$4,0,$5,$6,0,$7,'[]'::jsonb,'0x',TRUE)`,
      [dep6343.deploymentId, dep6343.directory.address, h5R7b, txR7HnsInv5b, String(baseB + 5), hb(4), `0x${"a".repeat(64)}`],
    );
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
       VALUES
         ($1,$2,$3,$3,$4,$4,1,TRUE),
         ($1,$5,$3,$3,$4,$4,0,TRUE)`,
      [dep6343.deploymentId, dep6343.directory.address, String(baseB + 5), h5R7b, dep6343.posts.address],
    );
    await pool.query(
      `UPDATE deployments SET freeze_reason = NULL, scanned_block = $2, scanned_block_hash = $3 WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 5), h5R7b],
    );
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledHnsInv.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 5),
      safeBlockHash: h5R7b,
      applyReduction: async (ctx) => {
        const rep = await applyProofAuthorityInvalidationInTx(ctx, {
          blockHash: h5R7b,
          txHash: txR7HnsInv5b,
          logIndex: 0,
          blockNumber: BigInt(baseB + 5),
          proofType: "hns",
          verifier: CONTROLLER_A,
          newGeneration: 2n,
          invalidatedAtSec: 1_766_660_005,
        });
        assert.equal(rep.applied, true);
      },
      resolutions: [],
    });

    // Case 5B: Rewind past first rotation (to baseB+3, zero surviving checkpoints!) -> preserves baseline so replacement rotation succeeds!
    const rolledHnsRot = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 3),
      ancestorBlockHash: hb(3),
      freezeReason: "r7_hns_rot_reorg",
    });
    const hnsAfterRotRewind = (
      await pool.query<{ verifier: string; generation: string; invalidated_at: string; block_number: string }>(
        `SELECT verifier, generation, invalidated_at, block_number FROM proof_authorities WHERE deployment_id = $1 AND proof_type = 'hns'`,
        [dep6343.deploymentId],
      )
    ).rows[0]!;
    assert.equal(hnsAfterRotRewind.verifier, VERIFIER_LOWER, "Rewinding first rotation must preserve baseline verifier");
    assert.equal(hnsAfterRotRewind.generation, "1");
    assert.equal(hnsAfterRotRewind.invalidated_at, "0");
    assert.equal(hnsAfterRotRewind.block_number, String(baseB));

    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES
         ($1,$2,$3,$4,1766660004,TRUE),
         ($1,$5,$6,$3,1766660005,TRUE),
         ($1,$7,$8,$6,1766660006,TRUE)`,
      [dep6343.deploymentId, String(baseB + 4), h4R7b, hb(3), String(baseB + 5), `0x${"8".repeat(62)}05`, String(baseB + 6), `0x${"8".repeat(62)}06`],
    );
    const h5Lag = `0x${"8".repeat(62)}05` as Hex;
    const h6Lag = `0x${"8".repeat(62)}06` as Hex;
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES
         ($1,$2,$3,$4,0,$5,$6,0,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$8,$3,$9,0,$5,$6,1,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$8,$10,$11,0,$12,$3,0,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$8,$13,$14,0,$15,$10,0,$7,'[]'::jsonb,'0x',TRUE)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        h4R7b,
        txR7HnsRot4b,
        String(baseB + 4),
        hb(3),
        `0x${"a".repeat(64)}`,
        dep6343.posts.address,
        txR7Lag1,
        h5Lag,
        txR7Lag2,
        String(baseB + 5),
        h6Lag,
        txR7Lag3,
        String(baseB + 6),
      ],
    );
    // R7 High 6: Lagging rewind with NO applied revisions (served=baseB+3, scanned revs 1 at baseB+4, 2 at baseB+5, orphaned 3 at baseB+6)!
    await pool.query(`DELETE FROM scan_ranges WHERE deployment_id = $1`, [dep6343.deploymentId]);
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count)
       VALUES
         ($1,$2,$3,$4,$5,$6,0),
         ($1,$2,$7,$8,$9,$10,1),
         ($1,$11,$12,$4,$13,$6,1),
         ($1,$11,$7,$8,$9,$10,2)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        String(dirStartBlk),
        String(baseB + 3),
        hDirStart,
        hb(3),
        String(baseB + 4),
        String(baseB + 5),
        h4R7b,
        h5Lag,
        dep6343.posts.address,
        String(baseB),
        hb(0),
      ],
    );
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO posts (
           deployment_id, community_id, post_id, song_key, author_id, kind,
           chain_latest_rev, displayed_rev, recovery_state, first_block_number,
           first_tx_index, first_log_index, first_block_ts
         ) VALUES ($1,$2,$3,$4,$5,'song',1,NULL,'pending',$6,1,0,1766660004)`,
        [dep6343.deploymentId, COMMUNITY_A, SONG_POST_Q, skR7Q, AUTHOR_A, String(baseB + 4)],
      );
      await client.query(
        `INSERT INTO post_revisions (
           deployment_id, community_id, post_id, revision, config_revision, block_number,
           block_hash, tx_hash, tx_index, log_index, manifest_uri, manifest_sha256, hydration_state
         ) VALUES
           ($1,$2,$3,1,1,$4,$5,$6,1,0,'ipfs://bafy-lag1',$7,'ok'),
           ($1,$2,$3,2,1,$8,$9,$10,0,0,'ipfs://bafy-lag2',$11,'ok'),
           ($1,$2,$3,3,1,$12,$13,$14,0,0,'ipfs://bafy-lag3',$15,'pending')`,
        [
          dep6343.deploymentId,
          COMMUNITY_A,
          SONG_POST_Q,
          String(baseB + 4),
          h4R7b,
          txR7Lag1,
          MANIFEST_HASH_SONG,
          String(baseB + 5),
          h5Lag,
          txR7Lag2,
          ARTWORK_HASH_SONG,
          String(baseB + 6),
          h6Lag,
          txR7Lag3,
          AUDIO_HASH_SONG,
        ],
      );
    });
    await pool.query(
      `UPDATE deployments
          SET freeze_reason = NULL,
              scanned_block = $2, scanned_block_hash = $3,
              reconciled_block = $4, reconciled_block_hash = $5, reconciled_block_ts = 1766660003,
              served_block = $4, served_block_hash = $5, served_block_ts = 1766660003
        WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 6), h6Lag, String(baseB + 3), hb(3)],
    );
    const rolledLagNoApplied = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 5),
      ancestorBlockHash: h5Lag,
      freezeReason: "r7_lag_no_applied_reorg",
    });
    assert.equal(rolledLagNoApplied.scannedBlock, BigInt(baseB + 5));
    assert.equal(rolledLagNoApplied.servedBlock, BigInt(baseB + 3));
    const qAfterLagRewind = (
      await pool.query<{ chain_latest_rev: string; displayed_rev: string | null; recovery_state: string }>(
        `SELECT chain_latest_rev, displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`,
        [dep6343.deploymentId, SONG_POST_Q],
      )
    ).rows[0]!;
    assert.equal(qAfterLagRewind.chain_latest_rev, "1", "R7 High 6: lagging rewind with no applied revision must retain first pending revision 1");
    assert.equal(qAfterLagRewind.displayed_rev, null);
    assert.equal(qAfterLagRewind.recovery_state, "pending");

    // Unfreeze and prove BOTH replacement HNS rotation at baseB+4 AND first safe publication of rev 1 then rev 2 succeed in order!
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [dep6343.deploymentId]);
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledLagNoApplied.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 4),
      safeBlockHash: h4R7b,
      applyReduction: async (ctx) => {
        const rotRes = await applyProofVerifierRotationInTx(ctx, {
          blockHash: h4R7b,
          txHash: txR7HnsRot4b,
          logIndex: 0,
          blockNumber: BigInt(baseB + 4),
          proofType: "hns",
          verifier: VERIFIER_ROTATED,
        });
        assert.equal(rotRes.applied, true, "Replacement rotation over preserved baseline must succeed");
        const pub1 = await applyPostRevisionUpdateInTx(ctx, {
          blockHash: h4R7b,
          txHash: txR7Lag1,
          logIndex: 0,
          blockNumber: BigInt(baseB + 4),
          communityId: COMMUNITY_A,
          postId: SONG_POST_Q,
          revision: 1n,
        });
        assert.equal(pub1.applied, true);
        assert.equal(pub1.displayedRev, 1n);
        assert.equal(pub1.recoveryState, "ok");
      },
      resolutions: [],
    });
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledLagNoApplied.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 5),
      safeBlockHash: h5Lag,
      applyReduction: async (ctx) => {
        const pub2 = await applyPostRevisionUpdateInTx(ctx, {
          blockHash: h5Lag,
          txHash: txR7Lag2,
          logIndex: 0,
          blockNumber: BigInt(baseB + 5),
          communityId: COMMUNITY_A,
          postId: SONG_POST_Q,
          revision: 2n,
        });
        assert.equal(pub2.applied, true);
        assert.equal(pub2.displayedRev, 2n);
        assert.equal(pub2.recoveryState, "ok");
      },
      resolutions: [],
    });

    // R8 High 3 + R9 Blocking 1 & High 3:
    // Same-block lagging rewind (served=baseB+4 at canonical h4R7b, scanned=baseB+5 at h5R8Lag)
    // retaining config rev 2 (revokes PUBLISHER_A), dependent scanned post (published by PUBLISHER_B),
    // and cumulative config rev 3 (revokes PUBLISHER_A + PUBLISHER_B):
    // - Rejects omitted/narrowed same-revision revocations on retained rev 2 (preserving evidence);
    // - Rejects partial block publication omitting same-block canonical rev 3;
    // - Rejects altered immutable fields on retained rev 3 and non-cumulative rev 3;
    // - Complete atomic replay publishes rev 2 (without rev 3 leaking into prior checks), displays
    //   dependent post intermediately, applies rev 3, and leaves post withheld (quarantined) after commit;
    // - Second replay of all three events is an exact no-op.
    const SONG_POST_LAG_DEP = `0x${"d".repeat(63)}1` as Hex;
    const skR8LagDep = songKeyOf({ chainId: 6343, posts: dep6343.posts.address, communityId: COMMUNITY_A, postId: SONG_POST_LAG_DEP });
    const h5R8Lag = `0x${"9".repeat(61)}105` as Hex;
    const h6R8Lag = `0x${"9".repeat(61)}106` as Hex;
    const txR8LagCfg2 = `0x${"9".repeat(61)}a01` as Hex;
    const txR8LagPostDep = `0x${"9".repeat(61)}a02` as Hex;
    const txR8LagCfg3 = `0x${"9".repeat(61)}a03` as Hex;
    const r8Cfg1Bytes = Buffer.from('{"cfg":"r8-1"}', "utf8");
    const r8Cfg2Bytes = Buffer.from('{"cfg":"r8-2"}', "utf8");
    const r8Cfg3Bytes = Buffer.from('{"cfg":"r8-3"}', "utf8");
    const r8Cfg1Sha = sha256Hex(r8Cfg1Bytes);
    const originShaCommA = sha256Hex("https://community-a.example.invalid");

    await pool.query(`UPDATE block_headers SET canonical = FALSE WHERE deployment_id = $1 AND block_number > $2`, [dep6343.deploymentId, String(baseB + 4)]);
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES
         ($1,$2,$3,$4,1766660005,TRUE),
         ($1,$5,$6,$3,1766660006,TRUE)`,
      [dep6343.deploymentId, String(baseB + 5), h5R8Lag, h4R7b, String(baseB + 6), h6R8Lag],
    );
    await resetDeploymentProjectionForFixture(pool, dep6343.deploymentId);
    await pool.query(
      `UPDATE communities
          SET config_revision = 1,
              config_sha256 = $3,
              publisher = $4,
              controller = $5,
              origin_url = 'https://community-a.example.invalid',
              origin_sha256 = $6,
              origin_revision = 1,
              controller_revision = 1,
              listed_at_block = FALSE,
              listing_revision = 0,
              policy_state = 'ok'
        WHERE deployment_id = $1 AND community_id = $2`,
      [dep6343.deploymentId, COMMUNITY_A, r8Cfg1Sha, PUBLISHER_A, CONTROLLER_A, originShaCommA],
    );
    await pool.query(
      `INSERT INTO config_revisions (
         deployment_id, community_id, config_revision, block_number, block_hash, tx_hash,
         tx_index, log_index, publisher, controller, origin_url, origin_sha256,
         origin_revision, controller_revision, manifest_uri, manifest_sha256,
         raw_manifest_bytes, validation_state
       ) VALUES ($1,$2,1,$3,$4,$5,0,0,$6,$7,'https://community-a.example.invalid',$8,1,1,'ipfs://bafy-r8-1',$9,$10,'ok')`,
      [dep6343.deploymentId, COMMUNITY_A, String(baseB), hb(0), txOrphanPost, PUBLISHER_A, CONTROLLER_A, originShaCommA, r8Cfg1Sha, r8Cfg1Bytes],
    );
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES ($1,$2,$3,$4,0,$5,$6,1,$7,'[]'::jsonb,'0x',TRUE)`,
      [
        dep6343.deploymentId,
        dep6343.posts.address,
        h5R8Lag,
        txR8LagPostDep,
        String(baseB + 5),
        h4R7b,
        `0x${"a".repeat(64)}`,
      ],
    );
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: dep6343.deploymentId,
      directoryAddress: dep6343.directory.address,
      blockNumber: BigInt(baseB + 5),
      blockHash: h5R8Lag,
      parentHash: h4R7b,
      txHash: txR8LagCfg2,
      txIndex: 0,
      communityId: COMMUNITY_A,
      configRevision: 2n,
      controller: CONTROLLER_A,
      publisher: PUBLISHER_B,
      manifestSha256: sha256Hex(r8Cfg2Bytes),
      manifestUri: "ipfs://bafy-r8-2",
      originSha256: originShaCommA,
      originRevision: 1n,
      controllerRevision: 1n,
    });
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: dep6343.deploymentId,
      directoryAddress: dep6343.directory.address,
      blockNumber: BigInt(baseB + 5),
      blockHash: h5R8Lag,
      parentHash: h4R7b,
      txHash: txR8LagCfg3,
      txIndex: 2,
      communityId: COMMUNITY_A,
      configRevision: 3n,
      controller: CONTROLLER_A,
      publisher: PUBLISHER_C,
      manifestSha256: sha256Hex(r8Cfg3Bytes),
      manifestUri: "ipfs://bafy-r8-3",
      originSha256: originShaCommA,
      originRevision: 1n,
      controllerRevision: 1n,
    });
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count)
       VALUES
         ($1,$2,$3,$4,$5,$6,4),
         ($1,$2,$10,$10,$11,$11,0),
         ($1,$7,$8,$4,$9,$6,1),
         ($1,$7,$10,$10,$11,$11,0)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        String(dirStartBlk),
        String(baseB + 5),
        hDirStart,
        h5R8Lag,
        dep6343.posts.address,
        String(baseB),
        hb(0),
        String(baseB + 6),
        h6R8Lag,
      ],
    );
    await pool.query(
      `UPDATE deployments
          SET freeze_reason = NULL,
              scanned_block = $2, scanned_block_hash = $3,
              reconciled_block = $4, reconciled_block_hash = $5, reconciled_block_ts = 1766660004,
              served_block = $4, served_block_hash = $5, served_block_ts = 1766660004
        WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 6), h6R8Lag, String(baseB + 4), h4R7b],
    );
    // Publish full block baseB+5 (config rev 2 -> dependent post -> cumulative config rev 3).
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledLagNoApplied.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 5),
      safeBlockHash: h5R8Lag,
      applyReduction: async (ctx) => {
        await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h5R8Lag,
          txHash: txR8LagCfg2,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: BigInt(baseB + 5),
          communityId: COMMUNITY_A,
          configRevision: 2n,
          publisher: PUBLISHER_B,
          controller: CONTROLLER_A,
          originUrl: "https://community-a.example.invalid",
          originSha256: originShaCommA,
          originRevision: 1n,
          controllerRevision: 1n,
          manifestUri: "ipfs://bafy-r8-2",
          manifestSha256: sha256Hex(r8Cfg2Bytes),
          rawManifestBytes: r8Cfg2Bytes,
          validationState: "ok",
          revocations: [{ publisher: PUBLISHER_A, fromBlock: BigInt(baseB + 5) }],
        });
        await ctx.client.query(
          `INSERT INTO posts (
             deployment_id, community_id, post_id, song_key, author_id, kind,
             chain_latest_rev, displayed_rev, recovery_state, first_block_number,
             first_tx_index, first_log_index, first_block_ts
           ) VALUES ($1,$2,$3,$4,$5,'song',1,NULL,'pending',$6,1,0,1766660005)`,
          [dep6343.deploymentId, COMMUNITY_A, SONG_POST_LAG_DEP, skR8LagDep, AUTHOR_A, String(baseB + 5)],
        );
        await ctx.client.query(
          `INSERT INTO post_revisions (
             deployment_id, community_id, post_id, revision, config_revision, block_number,
             block_hash, tx_hash, tx_index, log_index, manifest_uri, manifest_sha256, hydration_state
           ) VALUES ($1,$2,$3,1,2,$4,$5,$6,1,0,'ipfs://bafy-r8-lagdep',$7,'ok')`,
          [dep6343.deploymentId, COMMUNITY_A, SONG_POST_LAG_DEP, String(baseB + 5), h5R8Lag, txR8LagPostDep, MANIFEST_HASH_SONG],
        );
        await applyPostRevisionUpdateInTx(ctx, {
          blockHash: h5R8Lag,
          txHash: txR8LagPostDep,
          logIndex: 0,
          blockNumber: BigInt(baseB + 5),
          communityId: COMMUNITY_A,
          postId: SONG_POST_LAG_DEP,
          revision: 1n,
        });
        await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h5R8Lag,
          txHash: txR8LagCfg3,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: BigInt(baseB + 5),
          communityId: COMMUNITY_A,
          configRevision: 3n,
          publisher: PUBLISHER_C,
          controller: CONTROLLER_A,
          originUrl: "https://community-a.example.invalid",
          originSha256: originShaCommA,
          originRevision: 1n,
          controllerRevision: 1n,
          manifestUri: "ipfs://bafy-r8-3",
          manifestSha256: sha256Hex(r8Cfg3Bytes),
          rawManifestBytes: r8Cfg3Bytes,
          validationState: "ok",
          revocations: [
            { publisher: PUBLISHER_A, fromBlock: BigInt(baseB + 5) },
            { publisher: PUBLISHER_B, fromBlock: BigInt(baseB + 5) },
          ],
        });
      },
      resolutions: [],
    });
    // R10 High 3 + PR2 Finding 15: TWO invalid worker completions on verified nonempty rev 2 BEFORE
    // simulated rewind must be refused (applied=false), preserving authenticated bytes, validation_state='ok',
    // and verified_revocations_json!
    for (const corruptPayload of ["corrupt-cfg2-bytes-1", "corrupt-cfg2-bytes-2"]) {
      const invRes = await commitFencedConfigHydration(pool, {
        deploymentId: dep6343.deploymentId,
        expectedReconciliationVersion: rolledLagNoApplied.reconciliationVersion,
        expectedBlockHash: h5R8Lag,
        expectedTxHash: txR8LagCfg2,
        expectedLogIndex: 1,
        communityId: COMMUNITY_A,
        configRevision: 2n,
        rawManifestBytes: Buffer.from(corruptPayload, "utf8"),
        validationState: "invalid",
        revocations: [],
      });
      assert.equal(invRes.applied, false);
      assert.equal(invRes.policyState, "ok");
    }
    const cfg2BytesAfterTwoInvalids = (
      await pool.query<{ raw_manifest_bytes: Buffer }>(
        `SELECT raw_manifest_bytes FROM config_revisions WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 2`,
        [dep6343.deploymentId, COMMUNITY_A],
      )
    ).rows[0]!.raw_manifest_bytes;
    assert.equal(
      sha256Hex(cfg2BytesAfterTwoInvalids),
      sha256Hex(r8Cfg2Bytes),
      "Repeated invalid completions must not overwrite authenticated manifest bytes",
    );

    // Simulate lagging served head at baseB+4 (h4R7b) while scanned_block is at baseB+6, then rewind to baseB+5!
    await pool.query(
      `UPDATE deployments
          SET scanned_block = $2, scanned_block_hash = $3,
              reconciled_block = $4, reconciled_block_hash = $5, reconciled_block_ts = 1766660004,
              served_block = $4, served_block_hash = $5, served_block_ts = 1766660004
        WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 6), h6R8Lag, String(baseB + 4), h4R7b],
    );
    const rolledR8Lag = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 5),
      ancestorBlockHash: h5R8Lag,
      freezeReason: "r8_lag_cfg_reorg",
    });
    assert.equal(rolledR8Lag.scannedBlock, BigInt(baseB + 5));
    assert.equal(rolledR8Lag.servedBlock, BigInt(baseB + 4));
    assert.equal((await pool.query(`SELECT 1 FROM config_revisions WHERE deployment_id = $1 AND config_revision IN (2, 3)`, [dep6343.deploymentId])).rowCount, 2, "Retained scanned configs at baseB+5 must survive lagging rewind");
    assert.equal((await pool.query<{ config_revision: string }>(`SELECT config_revision FROM communities WHERE deployment_id = $1 AND community_id = $2`, [dep6343.deploymentId, COMMUNITY_A])).rows[0]?.config_revision, "1");
    const lagDepAfterRewind = (await pool.query<{ chain_latest_rev: string; displayed_rev: string | null; recovery_state: string }>(`SELECT chain_latest_rev, displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_LAG_DEP])).rows[0]!;
    assert.equal(lagDepAfterRewind.chain_latest_rev, "1");
    assert.equal(lagDepAfterRewind.displayed_rev, null);
    assert.equal(lagDepAfterRewind.recovery_state, "pending");

    // Unfreeze and verify rejected replays BEFORE genuine complete commit of baseB+5:
    // (a) Omitted same-revision revocation on retained rev 2 -> conflicting_config_revocations!
    // (b) Narrowed same-revision revocation on retained rev 2 -> conflicting_config_revocations!
    // (c) Skipping predecessor rev 2 by replaying only genuine rev 3 -> config_revision_gap (served_block stays baseB+4)!
    // (d) Partial publication of baseB+5 omitting same-block canonical rev 3 -> unreduced_config_log_at_safe_block (served_block stays baseB+4)!
    // (e) Altered manifestUri vs decoded canonical log -> config_log_payload_mismatch, AND tampered retained config_revisions -> conflicting_config_revision!
    // (f) Metadata-only replay of a retained row whose stored bytes are corrupt must NOT keep policy ok!
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [dep6343.deploymentId]);
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: rolledR8Lag.reconciliationVersion,
          safeBlockNumber: BigInt(baseB + 5),
          safeBlockHash: h5R8Lag,
          applyReduction: async (ctx) => {
            await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h5R8Lag,
              txHash: txR8LagCfg2,
              logIndex: 1,
              originLogIndex: 0,
              blockNumber: BigInt(baseB + 5),
              communityId: COMMUNITY_A,
              configRevision: 2n,
              publisher: PUBLISHER_B,
              controller: CONTROLLER_A,
              originUrl: "https://community-a.example.invalid",
              originSha256: originShaCommA,
              originRevision: 1n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-r8-2",
              manifestSha256: sha256Hex(r8Cfg2Bytes),
              rawManifestBytes: r8Cfg2Bytes,
              validationState: "ok",
              revocations: [],
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "conflicting_config_revocations",
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: rolledR8Lag.reconciliationVersion,
          safeBlockNumber: BigInt(baseB + 5),
          safeBlockHash: h5R8Lag,
          applyReduction: async (ctx) => {
            await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h5R8Lag,
              txHash: txR8LagCfg2,
              logIndex: 1,
              originLogIndex: 0,
              blockNumber: BigInt(baseB + 5),
              communityId: COMMUNITY_A,
              configRevision: 2n,
              publisher: PUBLISHER_B,
              controller: CONTROLLER_A,
              originUrl: "https://community-a.example.invalid",
              originSha256: originShaCommA,
              originRevision: 1n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-r8-2",
              manifestSha256: sha256Hex(r8Cfg2Bytes),
              rawManifestBytes: r8Cfg2Bytes,
              validationState: "ok",
              revocations: [{ publisher: PUBLISHER_A, fromBlock: BigInt(baseB + 6) }],
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "conflicting_config_revocations",
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: rolledR8Lag.reconciliationVersion,
          safeBlockNumber: BigInt(baseB + 5),
          safeBlockHash: h5R8Lag,
          applyReduction: async (ctx) => {
            await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h5R8Lag,
              txHash: txR8LagCfg3,
              logIndex: 1,
              originLogIndex: 0,
              blockNumber: BigInt(baseB + 5),
              communityId: COMMUNITY_A,
              configRevision: 3n,
              publisher: PUBLISHER_C,
              controller: CONTROLLER_A,
              originUrl: "https://community-a.example.invalid",
              originSha256: originShaCommA,
              originRevision: 1n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-r8-3",
              manifestSha256: sha256Hex(r8Cfg3Bytes),
              rawManifestBytes: r8Cfg3Bytes,
              validationState: "ok",
              revocations: [
                { publisher: PUBLISHER_A, fromBlock: BigInt(baseB + 5) },
                { publisher: PUBLISHER_B, fromBlock: BigInt(baseB + 5) },
              ],
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "config_revision_gap",
    );
    assert.equal(
      (await pool.query<{ served_block: string | null }>(`SELECT served_block FROM deployments WHERE deployment_id = $1`, [dep6343.deploymentId])).rows[0]?.served_block,
      String(baseB + 4),
      "Skipping retained predecessor rev 2 must keep served_block unchanged at baseB+4",
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: rolledR8Lag.reconciliationVersion,
          safeBlockNumber: BigInt(baseB + 5),
          safeBlockHash: h5R8Lag,
          applyReduction: async (ctx) => {
            await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h5R8Lag,
              txHash: txR8LagCfg2,
              logIndex: 1,
              originLogIndex: 0,
              blockNumber: BigInt(baseB + 5),
              communityId: COMMUNITY_A,
              configRevision: 2n,
              publisher: PUBLISHER_B,
              controller: CONTROLLER_A,
              originUrl: "https://community-a.example.invalid",
              originSha256: originShaCommA,
              originRevision: 1n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-r8-2",
              manifestSha256: sha256Hex(r8Cfg2Bytes),
              rawManifestBytes: r8Cfg2Bytes,
              validationState: "ok",
              revocations: [{ publisher: PUBLISHER_A, fromBlock: BigInt(baseB + 5) }],
            });
            await applyPostRevisionUpdateInTx(ctx, {
              blockHash: h5R8Lag,
              txHash: txR8LagPostDep,
              logIndex: 0,
              blockNumber: BigInt(baseB + 5),
              communityId: COMMUNITY_A,
              postId: SONG_POST_LAG_DEP,
              revision: 1n,
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "unreduced_config_log_at_safe_block",
    );
    assert.equal(
      (await pool.query<{ served_block: string | null }>(`SELECT served_block FROM deployments WHERE deployment_id = $1`, [dep6343.deploymentId])).rows[0]?.served_block,
      String(baseB + 4),
      "Omitting same-block rev 3 must keep served_block unchanged at baseB+4",
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: rolledR8Lag.reconciliationVersion,
          safeBlockNumber: BigInt(baseB + 5),
          safeBlockHash: h5R8Lag,
          applyReduction: async (ctx) => {
            await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h5R8Lag,
              txHash: txR8LagCfg2,
              logIndex: 1,
              originLogIndex: 0,
              blockNumber: BigInt(baseB + 5),
              communityId: COMMUNITY_A,
              configRevision: 2n,
              publisher: PUBLISHER_B,
              controller: CONTROLLER_A,
              originUrl: "https://community-a.example.invalid",
              originSha256: originShaCommA,
              originRevision: 1n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-r8-2",
              manifestSha256: sha256Hex(r8Cfg2Bytes),
              rawManifestBytes: r8Cfg2Bytes,
              validationState: "ok",
              revocations: [{ publisher: PUBLISHER_A, fromBlock: BigInt(baseB + 5) }],
            });
            await applyPostRevisionUpdateInTx(ctx, {
              blockHash: h5R8Lag,
              txHash: txR8LagPostDep,
              logIndex: 0,
              blockNumber: BigInt(baseB + 5),
              communityId: COMMUNITY_A,
              postId: SONG_POST_LAG_DEP,
              revision: 1n,
            });
            await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h5R8Lag,
              txHash: txR8LagCfg3,
              logIndex: 1,
              originLogIndex: 0,
              blockNumber: BigInt(baseB + 5),
              communityId: COMMUNITY_A,
              configRevision: 3n,
              publisher: PUBLISHER_C,
              controller: CONTROLLER_A,
              originUrl: "https://community-a.example.invalid",
              originSha256: originShaCommA,
              originRevision: 1n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-r8-3-altered",
              manifestSha256: sha256Hex(r8Cfg3Bytes),
              rawManifestBytes: r8Cfg3Bytes,
              validationState: "ok",
              revocations: [
                { publisher: PUBLISHER_A, fromBlock: BigInt(baseB + 5) },
                { publisher: PUBLISHER_B, fromBlock: BigInt(baseB + 5) },
              ],
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "config_log_payload_mismatch",
    );
    // Also verify conflicting_config_revision when a retained config_revisions row conflicts with the canonical log!
    await pool.query(
      `UPDATE config_revisions SET manifest_uri = 'ipfs://bafy-r8-3-tampered'
        WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 3`,
      [dep6343.deploymentId, COMMUNITY_A],
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: rolledR8Lag.reconciliationVersion,
          safeBlockNumber: BigInt(baseB + 5),
          safeBlockHash: h5R8Lag,
          applyReduction: async (ctx) => {
            await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h5R8Lag,
              txHash: txR8LagCfg2,
              logIndex: 1,
              originLogIndex: 0,
              blockNumber: BigInt(baseB + 5),
              communityId: COMMUNITY_A,
              configRevision: 2n,
              publisher: PUBLISHER_B,
              controller: CONTROLLER_A,
              originUrl: "https://community-a.example.invalid",
              originSha256: originShaCommA,
              originRevision: 1n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-r8-2",
              manifestSha256: sha256Hex(r8Cfg2Bytes),
              rawManifestBytes: r8Cfg2Bytes,
              validationState: "ok",
              revocations: [{ publisher: PUBLISHER_A, fromBlock: BigInt(baseB + 5) }],
            });
            await applyPostRevisionUpdateInTx(ctx, {
              blockHash: h5R8Lag,
              txHash: txR8LagPostDep,
              logIndex: 0,
              blockNumber: BigInt(baseB + 5),
              communityId: COMMUNITY_A,
              postId: SONG_POST_LAG_DEP,
              revision: 1n,
            });
            await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h5R8Lag,
              txHash: txR8LagCfg3,
              logIndex: 1,
              originLogIndex: 0,
              blockNumber: BigInt(baseB + 5),
              communityId: COMMUNITY_A,
              configRevision: 3n,
              publisher: PUBLISHER_C,
              controller: CONTROLLER_A,
              originUrl: "https://community-a.example.invalid",
              originSha256: originShaCommA,
              originRevision: 1n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-r8-3",
              manifestSha256: sha256Hex(r8Cfg3Bytes),
              rawManifestBytes: r8Cfg3Bytes,
              validationState: "ok",
              revocations: [
                { publisher: PUBLISHER_A, fromBlock: BigInt(baseB + 5) },
                { publisher: PUBLISHER_B, fromBlock: BigInt(baseB + 5) },
              ],
            });
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "conflicting_config_revision",
    );
    await pool.query(
      `UPDATE config_revisions SET manifest_uri = 'ipfs://bafy-r8-3'
        WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 3`,
      [dep6343.deploymentId, COMMUNITY_A],
    );

    // R10 High 3: Even if retained rev 2 holds corrupt raw_manifest_bytes, metadata-only reuse MUST
    // downgrade validation_state to 'missing' (policy pending) rather than trusting corrupt bytes, AND
    // subsequent authentic 'ok' replay MUST overwrite the corrupt bytes with freshly authenticated bytes!
    await pool.query(
      `UPDATE config_revisions
          SET raw_manifest_bytes = $3,
              validation_state = 'ok'
        WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 2`,
      [dep6343.deploymentId, COMMUNITY_A, Buffer.from("corrupt-retained-bytes", "utf8")],
    );
    let metaPolicyOnCorrupt: string | null = null;
    let metaValStateOnCorrupt: string | null = null;
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: rolledR8Lag.reconciliationVersion,
          safeBlockNumber: BigInt(baseB + 5),
          safeBlockHash: h5R8Lag,
          applyReduction: async (ctx) => {
            const metaRes = await applyCommunityConfigAndRevocationsInTx(ctx, {
              blockHash: h5R8Lag,
              txHash: txR8LagCfg2,
              logIndex: 1,
              originLogIndex: 0,
              blockNumber: BigInt(baseB + 5),
              communityId: COMMUNITY_A,
              configRevision: 2n,
              publisher: PUBLISHER_B,
              controller: CONTROLLER_A,
              originUrl: "https://community-a.example.invalid",
              originSha256: originShaCommA,
              originRevision: 1n,
              controllerRevision: 1n,
              manifestUri: "ipfs://bafy-r8-2",
              manifestSha256: sha256Hex(r8Cfg2Bytes),
              rawManifestBytes: null,
              validationState: "missing",
              revocations: [],
            });
            metaPolicyOnCorrupt = metaRes.policyState;
            metaValStateOnCorrupt = (
              await ctx.client.query<{ validation_state: string }>(
                `SELECT validation_state FROM config_revisions WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 2`,
                [dep6343.deploymentId, COMMUNITY_A],
              )
            ).rows[0]!.validation_state;
          },
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "unreduced_config_log_at_safe_block",
    );
    assert.equal(metaPolicyOnCorrupt, "pending", "Metadata-only reuse with corrupt retained bytes must keep policy pending");
    assert.equal(metaValStateOnCorrupt, "missing", "Metadata-only reuse with corrupt retained bytes must downgrade validation_state to missing");

    // Complete genuine replay of block baseB+5 (rev 2 replaces corrupt bytes with freshly authenticated r8Cfg2Bytes ->
    // intermediate display of post -> cumulative rev 3 -> post withheld)!
    let lagReplay1Cfg2Applied = false;
    let lagReplay1PostApplied = false;
    let lagReplay1Cfg3Applied = false;
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledR8Lag.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 5),
      safeBlockHash: h5R8Lag,
      applyReduction: async (ctx) => {
        const cfg2Replay = await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h5R8Lag,
          txHash: txR8LagCfg2,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: BigInt(baseB + 5),
          communityId: COMMUNITY_A,
          configRevision: 2n,
          publisher: PUBLISHER_B,
          controller: CONTROLLER_A,
          originUrl: "https://community-a.example.invalid",
          originSha256: originShaCommA,
          originRevision: 1n,
          controllerRevision: 1n,
          manifestUri: "ipfs://bafy-r8-2",
          manifestSha256: sha256Hex(r8Cfg2Bytes),
          rawManifestBytes: r8Cfg2Bytes,
          validationState: "ok",
          revocations: [{ publisher: PUBLISHER_A, fromBlock: BigInt(baseB + 5) }],
        });
        lagReplay1Cfg2Applied = cfg2Replay.applied;
        assert.equal(cfg2Replay.policyState, "ok");
        const depPostReplay = await applyPostRevisionUpdateInTx(ctx, {
          blockHash: h5R8Lag,
          txHash: txR8LagPostDep,
          logIndex: 0,
          blockNumber: BigInt(baseB + 5),
          communityId: COMMUNITY_A,
          postId: SONG_POST_LAG_DEP,
          revision: 1n,
        });
        lagReplay1PostApplied = depPostReplay.applied;
        assert.equal(depPostReplay.displayedRev, 1n, "Intermediate display before same-block rev 3 must not leak unapplied rev 3");
        assert.equal(depPostReplay.recoveryState, "ok");
        const cfg3Replay = await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h5R8Lag,
          txHash: txR8LagCfg3,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: BigInt(baseB + 5),
          communityId: COMMUNITY_A,
          configRevision: 3n,
          publisher: PUBLISHER_C,
          controller: CONTROLLER_A,
          originUrl: "https://community-a.example.invalid",
          originSha256: originShaCommA,
          originRevision: 1n,
          controllerRevision: 1n,
          manifestUri: "ipfs://bafy-r8-3",
          manifestSha256: sha256Hex(r8Cfg3Bytes),
          rawManifestBytes: r8Cfg3Bytes,
          validationState: "ok",
          revocations: [
            { publisher: PUBLISHER_A, fromBlock: BigInt(baseB + 5) },
            { publisher: PUBLISHER_B, fromBlock: BigInt(baseB + 5) },
          ],
        });
        lagReplay1Cfg3Applied = cfg3Replay.applied;
        assert.equal(cfg3Replay.policyState, "ok");
      },
      resolutions: [],
    });
    assert.equal(lagReplay1Cfg2Applied, true, "First replay of retained config rev 2 must succeed");
    assert.equal(lagReplay1PostApplied, true, "First replay of dependent scanned post must succeed");
    assert.equal(lagReplay1Cfg3Applied, true, "First replay of retained config rev 3 must succeed");
    const cfg2PersistedAfterReplay = (
      await pool.query<{ raw_manifest_bytes: Buffer; validation_state: string }>(
        `SELECT raw_manifest_bytes, validation_state FROM config_revisions WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 2`,
        [dep6343.deploymentId, COMMUNITY_A],
      )
    ).rows[0]!;
    assert.equal(cfg2PersistedAfterReplay.validation_state, "ok");
    assert.equal(
      sha256Hex(cfg2PersistedAfterReplay.raw_manifest_bytes),
      sha256Hex(r8Cfg2Bytes),
      "Successful retained replay must persist freshly authenticated bytes replacing corrupt bytes",
    );
    const lagDepAfterFullCommit = (
      await pool.query<{ displayed_rev: string | null; recovery_state: string }>(
        `SELECT displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`,
        [dep6343.deploymentId, SONG_POST_LAG_DEP],
      )
    ).rows[0]!;
    assert.equal(lagDepAfterFullCommit.displayed_rev, null, "Same-block cumulative rev 3 revoking PUBLISHER_B must withhold dependent post after commit");
    assert.equal(lagDepAfterFullCommit.recovery_state, "quarantined");

    let lagReplay2Cfg2Applied = true;
    let lagReplay2PostApplied = true;
    let lagReplay2Cfg3Applied = true;
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledR8Lag.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 5),
      safeBlockHash: h5R8Lag,
      applyReduction: async (ctx) => {
        lagReplay2Cfg2Applied = (
          await applyCommunityConfigAndRevocationsInTx(ctx, {
            blockHash: h5R8Lag,
            txHash: txR8LagCfg2,
            logIndex: 1,
            originLogIndex: 0,
            blockNumber: BigInt(baseB + 5),
            communityId: COMMUNITY_A,
            configRevision: 2n,
            publisher: PUBLISHER_B,
            controller: CONTROLLER_A,
            originUrl: "https://community-a.example.invalid",
            originSha256: originShaCommA,
            originRevision: 1n,
            controllerRevision: 1n,
            manifestUri: "ipfs://bafy-r8-2",
            manifestSha256: sha256Hex(r8Cfg2Bytes),
            rawManifestBytes: r8Cfg2Bytes,
            validationState: "ok",
            revocations: [{ publisher: PUBLISHER_A, fromBlock: BigInt(baseB + 5) }],
          })
        ).applied;
        lagReplay2PostApplied = (
          await applyPostRevisionUpdateInTx(ctx, {
            blockHash: h5R8Lag,
            txHash: txR8LagPostDep,
            logIndex: 0,
            blockNumber: BigInt(baseB + 5),
            communityId: COMMUNITY_A,
            postId: SONG_POST_LAG_DEP,
            revision: 1n,
          })
        ).applied;
        lagReplay2Cfg3Applied = (
          await applyCommunityConfigAndRevocationsInTx(ctx, {
            blockHash: h5R8Lag,
            txHash: txR8LagCfg3,
            logIndex: 1,
            originLogIndex: 0,
            blockNumber: BigInt(baseB + 5),
            communityId: COMMUNITY_A,
            configRevision: 3n,
            publisher: PUBLISHER_C,
            controller: CONTROLLER_A,
            originUrl: "https://community-a.example.invalid",
            originSha256: originShaCommA,
            originRevision: 1n,
            controllerRevision: 1n,
            manifestUri: "ipfs://bafy-r8-3",
            manifestSha256: sha256Hex(r8Cfg3Bytes),
            rawManifestBytes: r8Cfg3Bytes,
            validationState: "ok",
            revocations: [
              { publisher: PUBLISHER_A, fromBlock: BigInt(baseB + 5) },
              { publisher: PUBLISHER_B, fromBlock: BigInt(baseB + 5) },
            ],
          })
        ).applied;
      },
      resolutions: [],
    });
    assert.equal(lagReplay2Cfg2Applied, false, "Second replay of retained config rev 2 must be an exact no-op");
    assert.equal(lagReplay2PostApplied, false, "Second replay of dependent post must be an exact no-op");
    assert.equal(lagReplay2Cfg3Applied, false, "Second replay of retained config rev 3 must be an exact no-op");

    // R8 High 4: Configuration repair during a freeze must defer cleanly in BOTH directions
    // (missing -> ok AND ok -> invalid) using the new reconciliationVersion after rollback,
    // and apply atomically with communities.policy_state and post editions upon retry after unfreeze!
    const h4R8Frz = `0x${"9".repeat(61)}204` as Hex;
    const h5R8Frz1 = `0x${"9".repeat(61)}205` as Hex;
    const h5R8Frz2 = `0x${"9".repeat(61)}305` as Hex;
    const txR8FrzPost = `0x${"9".repeat(61)}b01` as Hex;
    const txR8FrzCfg2 = `0x${"9".repeat(61)}b02` as Hex;
    const r8FrzCfg2Bytes = Buffer.from('{"cfg":"r8-frz-2"}', "utf8");
    const r8FrzCfg2Sha = sha256Hex(r8FrzCfg2Bytes);

    await pool.query(`UPDATE block_headers SET canonical = FALSE WHERE deployment_id = $1 AND block_number > $2`, [dep6343.deploymentId, String(baseB + 3)]);
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES
         ($1,$2,$3,$4,1766660004,TRUE),
         ($1,$5,$6,$3,1766660005,TRUE)`,
      [dep6343.deploymentId, String(baseB + 4), h4R8Frz, hb(3), String(baseB + 5), h5R8Frz1],
    );
    await resetDeploymentProjectionForFixture(pool, dep6343.deploymentId);
    await pool.query(
      `UPDATE communities
          SET config_revision = 1,
              config_sha256 = $3,
              publisher = $4,
              controller = $5,
              origin_url = 'https://community-a.example.invalid',
              origin_sha256 = $6,
              origin_revision = 1,
              controller_revision = 1,
              listed_at_block = FALSE,
              listing_revision = 0,
              policy_state = 'ok'
        WHERE deployment_id = $1 AND community_id = $2`,
      [dep6343.deploymentId, COMMUNITY_A, r8Cfg1Sha, PUBLISHER_A, CONTROLLER_A, originShaCommA],
    );
    await pool.query(
      `INSERT INTO config_revisions (
         deployment_id, community_id, config_revision, block_number, block_hash, tx_hash,
         tx_index, log_index, publisher, controller, origin_url, origin_sha256,
         origin_revision, controller_revision, manifest_uri, manifest_sha256,
         raw_manifest_bytes, validation_state
       ) VALUES ($1,$2,1,$3,$4,$5,0,0,$6,$7,'https://community-a.example.invalid',$8,1,1,'ipfs://bafy-r8-1',$9,$10,'ok')`,
      [dep6343.deploymentId, COMMUNITY_A, String(baseB), hb(0), txOrphanPost, PUBLISHER_A, CONTROLLER_A, originShaCommA, r8Cfg1Sha, r8Cfg1Bytes],
    );
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES ($1,$2,$3,$4,0,$5,$6,0,$7,'[]'::jsonb,'0x',TRUE)`,
      [
        dep6343.deploymentId,
        dep6343.posts.address,
        hb(3),
        txR8FrzPost,
        String(baseB + 3),
        hb(2),
        `0x${"a".repeat(64)}`,
      ],
    );
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: dep6343.deploymentId,
      directoryAddress: dep6343.directory.address,
      blockNumber: BigInt(baseB + 4),
      blockHash: h4R8Frz,
      parentHash: hb(3),
      txHash: txR8FrzCfg2,
      txIndex: 0,
      communityId: COMMUNITY_A,
      configRevision: 2n,
      controller: CONTROLLER_A,
      publisher: PUBLISHER_A,
      manifestSha256: r8FrzCfg2Sha,
      manifestUri: "ipfs://bafy-r8-frz2",
      originSha256: originShaCommA,
      originRevision: 1n,
      controllerRevision: 1n,
    });
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count)
       VALUES
         ($1,$2,$3,$4,$5,$6,2),
         ($1,$2,$10,$10,$11,$11,0),
         ($1,$7,$8,$4,$9,$6,1),
         ($1,$7,$10,$10,$11,$11,0)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        String(dirStartBlk),
        String(baseB + 4),
        hDirStart,
        h4R8Frz,
        dep6343.posts.address,
        String(baseB),
        hb(0),
        String(baseB + 5),
        h5R8Frz1,
      ],
    );
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO posts (
           deployment_id, community_id, post_id, song_key, author_id, kind,
           chain_latest_rev, displayed_rev, recovery_state, first_block_number,
           first_tx_index, first_log_index, first_block_ts
         ) VALUES ($1,$2,$3,$4,$5,'song',1,1,'ok',$6,0,0,1766660003)`,
        [dep6343.deploymentId, COMMUNITY_A, SONG_POST_B, skR7B, AUTHOR_A, String(baseB + 3)],
      );
      await client.query(
        `INSERT INTO post_revisions (
           deployment_id, community_id, post_id, revision, config_revision, block_number,
           block_hash, tx_hash, tx_index, log_index, manifest_uri, manifest_sha256, hydration_state
         ) VALUES ($1,$2,$3,1,1,$4,$5,$6,0,0,'ipfs://bafy-r8-frzb1',$7,'ok')`,
        [dep6343.deploymentId, COMMUNITY_A, SONG_POST_B, String(baseB + 3), hb(3), txR8FrzPost, MANIFEST_HASH_SONG],
      );
      await client.query(
        `INSERT INTO projection_applied_events (
           deployment_id, contract_address, block_hash, tx_hash, log_index,
           block_number, tx_index, event_kind, community_id, target_id, effect_json, reconciliation_version
         ) VALUES ($1,$2,$3,$4,0,$5,0,'post_revision_applied',$6,$7,'{"revision":"1"}'::jsonb,$8)`,
        [dep6343.deploymentId, dep6343.posts.address, hb(3), txR8FrzPost, String(baseB + 3), COMMUNITY_A, SONG_POST_B, rolledR8Lag.reconciliationVersion.toString()],
      );
    });
    await pool.query(
      `UPDATE deployments
          SET freeze_reason = NULL,
              scanned_block = $2, scanned_block_hash = $3,
              reconciled_block = $4, reconciled_block_hash = $5, reconciled_block_ts = 1766660003,
              served_block = $4, served_block_hash = $5, served_block_ts = 1766660003
        WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 5), h5R8Frz1, String(baseB + 3), hb(3)],
    );
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledR8Lag.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 4),
      safeBlockHash: h4R8Frz,
      applyReduction: async (ctx) => {
        const res = await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h4R8Frz,
          txHash: txR8FrzCfg2,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: BigInt(baseB + 4),
          communityId: COMMUNITY_A,
          configRevision: 2n,
          publisher: PUBLISHER_A,
          controller: CONTROLLER_A,
          originUrl: "https://community-a.example.invalid",
          originSha256: originShaCommA,
          originRevision: 1n,
          controllerRevision: 1n,
          manifestUri: "ipfs://bafy-r8-frz2",
          manifestSha256: r8FrzCfg2Sha,
          rawManifestBytes: null,
          validationState: "missing",
          revocations: [],
        });
        assert.equal(res.policyState, "pending");
      },
      resolutions: [],
    });
    // Direction 1 (missing -> ok): roll back baseB+5 -> baseB+4 so deployment is frozen with a new reconciliationVersion!
    const rolledR8Freeze1 = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 4),
      ancestorBlockHash: h4R8Frz,
      freezeReason: "r8_freeze_repair_dir1",
    });
    const frozenDir1 = await commitFencedConfigHydration(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledR8Freeze1.reconciliationVersion,
      expectedBlockHash: h4R8Frz,
      expectedTxHash: txR8FrzCfg2,
      expectedLogIndex: 1,
      communityId: COMMUNITY_A,
      configRevision: 2n,
      rawManifestBytes: r8FrzCfg2Bytes,
      validationState: "ok",
      revocations: [],
    });
    assert.equal(frozenDir1.applied, false, "Config repair missing->ok while frozen must defer");
    assert.equal(frozenDir1.policyState, null);
    assert.equal(
      (await pool.query<{ validation_state: string }>(`SELECT validation_state FROM config_revisions WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 2`, [dep6343.deploymentId, COMMUNITY_A])).rows[0]?.validation_state,
      "missing",
    );
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [dep6343.deploymentId]);
    const resumedDir1 = await commitFencedConfigHydration(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledR8Freeze1.reconciliationVersion,
      expectedBlockHash: h4R8Frz,
      expectedTxHash: txR8FrzCfg2,
      expectedLogIndex: 1,
      communityId: COMMUNITY_A,
      configRevision: 2n,
      rawManifestBytes: r8FrzCfg2Bytes,
      validationState: "ok",
      revocations: [],
    });
    assert.equal(resumedDir1.applied, true, "Retry after unfreeze must commit missing->ok repair");
    assert.equal(resumedDir1.policyState, "ok");
    const postAfterDir1 = (await pool.query<{ displayed_rev: string | null; recovery_state: string }>(`SELECT displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_B])).rows[0]!;
    assert.equal(postAfterDir1.displayed_rev, "1");
    assert.equal(postAfterDir1.recovery_state, "ok");

    // Direction 2 (already-verified ok row refuses invalid downgrade both while frozen and after unfreeze):
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,$2,$3,$4,1766660005,TRUE)`,
      [dep6343.deploymentId, String(baseB + 5), h5R8Frz2, h4R8Frz],
    );
    await pool.query(
      `UPDATE deployments SET scanned_block = $2, scanned_block_hash = $3 WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 5), h5R8Frz2],
    );
    const rolledR8Freeze2 = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 4),
      ancestorBlockHash: h4R8Frz,
      freezeReason: "r8_freeze_repair_dir2",
    });
    const frozenDir2 = await commitFencedConfigHydration(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledR8Freeze2.reconciliationVersion,
      expectedBlockHash: h4R8Frz,
      expectedTxHash: txR8FrzCfg2,
      expectedLogIndex: 1,
      communityId: COMMUNITY_A,
      configRevision: 2n,
      rawManifestBytes: Buffer.from("invalid-config-body", "utf8"),
      validationState: "invalid",
      revocations: [],
    });
    assert.equal(frozenDir2.applied, false, "Config repair ok->invalid while frozen must defer");
    assert.equal(frozenDir2.policyState, null);
    assert.equal(
      (await pool.query<{ validation_state: string }>(`SELECT validation_state FROM config_revisions WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 2`, [dep6343.deploymentId, COMMUNITY_A])).rows[0]?.validation_state,
      "ok",
    );
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [dep6343.deploymentId]);
    const resumedDir2 = await commitFencedConfigHydration(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledR8Freeze2.reconciliationVersion,
      expectedBlockHash: h4R8Frz,
      expectedTxHash: txR8FrzCfg2,
      expectedLogIndex: 1,
      communityId: COMMUNITY_A,
      configRevision: 2n,
      rawManifestBytes: Buffer.from("invalid-config-body", "utf8"),
      validationState: "invalid",
      revocations: [],
    });
    assert.equal(resumedDir2.applied, false, "Already-verified ok config row must NEVER be downgraded to invalid");
    assert.equal(resumedDir2.policyState, "ok");
    const postAfterDir2 = (await pool.query<{ displayed_rev: string | null; recovery_state: string }>(`SELECT displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_B])).rows[0]!;
    assert.equal(postAfterDir2.displayed_rev, "1");
    assert.equal(postAfterDir2.recovery_state, "ok");

    // R10 High 2a: Repeating invalid completion a SECOND time on a verified EMPTY revocation set must
    // keep validation_state='ok', preserve verified_revocations_json = [] and authenticated bytes, and reject invented revocations!
    const secondInvalidEmpty = await commitFencedConfigHydration(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledR8Freeze2.reconciliationVersion,
      expectedBlockHash: h4R8Frz,
      expectedTxHash: txR8FrzCfg2,
      expectedLogIndex: 1,
      communityId: COMMUNITY_A,
      configRevision: 2n,
      rawManifestBytes: Buffer.from("invalid-config-body-second", "utf8"),
      validationState: "invalid",
      revocations: [],
    });
    assert.equal(secondInvalidEmpty.applied, false);
    assert.equal(secondInvalidEmpty.policyState, "ok");
    await assert.rejects(
      () =>
        commitFencedConfigHydration(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: rolledR8Freeze2.reconciliationVersion,
          expectedBlockHash: h4R8Frz,
          expectedTxHash: txR8FrzCfg2,
          expectedLogIndex: 1,
          communityId: COMMUNITY_A,
          configRevision: 2n,
          rawManifestBytes: r8FrzCfg2Bytes,
          validationState: "ok",
          revocations: [{ publisher: PUBLISHER_A, fromBlock: BigInt(baseB) }],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "conflicting_config_revocations",
    );
    const restoredEmpty = await commitFencedConfigHydration(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledR8Freeze2.reconciliationVersion,
      expectedBlockHash: h4R8Frz,
      expectedTxHash: txR8FrzCfg2,
      expectedLogIndex: 1,
      communityId: COMMUNITY_A,
      configRevision: 2n,
      rawManifestBytes: r8FrzCfg2Bytes,
      validationState: "ok",
      revocations: [],
    });
    assert.equal(restoredEmpty.applied, true);
    assert.equal(restoredEmpty.policyState, "ok");
    const postAfterRestoredEmpty = (await pool.query<{ displayed_rev: string | null; recovery_state: string }>(`SELECT displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_B])).rows[0]!;
    assert.equal(postAfterRestoredEmpty.displayed_rev, "1", "Preserved empty revocation set must keep valid song displayed");
    assert.equal(postAfterRestoredEmpty.recovery_state, "ok");

    // R10 High 2b + R11 Minor 4: Digest-matching bytes stored BEFORE first successful validation (validationState='invalid')
    // must leave verified_revocations_json NULL, must NEVER persist parsed_manifest_json from an invalid fetch,
    // and MUST NOT falsely bind an empty set against the first valid nonempty repair!
    const h5R8Frz3 = `0x${"9".repeat(61)}355` as Hex;
    const txR8FrzCfg3 = `0x${"9".repeat(61)}b03` as Hex;
    const r8FrzCfg3Bytes = Buffer.from('{"cfg":"r8-frz-3-prevalidated"}', "utf8");
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,$2,$3,$4,1766660005,TRUE)`,
      [dep6343.deploymentId, String(baseB + 5), h5R8Frz3, h4R8Frz],
    );
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: dep6343.deploymentId,
      directoryAddress: dep6343.directory.address,
      blockNumber: BigInt(baseB + 5),
      blockHash: h5R8Frz3,
      parentHash: h4R8Frz,
      txHash: txR8FrzCfg3,
      txIndex: 0,
      communityId: COMMUNITY_A,
      configRevision: 3n,
      controller: CONTROLLER_A,
      publisher: PUBLISHER_B,
      manifestSha256: sha256Hex(r8FrzCfg3Bytes),
      manifestUri: "ipfs://bafy-r8-frz3",
      originSha256: originShaCommA,
      originRevision: 1n,
      controllerRevision: 1n,
    });
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
       VALUES
         ($1,$2,$3,$3,$4,$4,2,TRUE),
         ($1,$5,$3,$3,$4,$4,0,TRUE)`,
      [dep6343.deploymentId, dep6343.directory.address, String(baseB + 5), h5R8Frz3, dep6343.posts.address],
    );
    await pool.query(
      `UPDATE deployments SET scanned_block = $2, scanned_block_hash = $3 WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 5), h5R8Frz3],
    );
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledR8Freeze2.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 5),
      safeBlockHash: h5R8Frz3,
      applyReduction: async (ctx) => {
        const preInvalid = await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h5R8Frz3,
          txHash: txR8FrzCfg3,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: BigInt(baseB + 5),
          communityId: COMMUNITY_A,
          configRevision: 3n,
          publisher: PUBLISHER_B,
          controller: CONTROLLER_A,
          originUrl: "https://community-a.example.invalid",
          originSha256: originShaCommA,
          originRevision: 1n,
          controllerRevision: 1n,
          manifestUri: "ipfs://bafy-r8-frz3",
          manifestSha256: sha256Hex(r8FrzCfg3Bytes),
          rawManifestBytes: r8FrzCfg3Bytes,
          validationState: "invalid",
          revocations: [],
        });
        assert.equal(preInvalid.policyState, "pending");
      },
      resolutions: [],
    });
    assert.equal(
      (await pool.query<{ verified_revocations_json: unknown }>(`SELECT verified_revocations_json FROM config_revisions WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 3`, [dep6343.deploymentId, COMMUNITY_A])).rows[0]?.verified_revocations_json,
      null,
      "Unvalidated digest-matching bytes must leave verified_revocations_json NULL",
    );
    // R11 Minor 4: Invalid worker result supplying parsedManifestJson must NOT persist unauthenticated JSON!
    const invalidWithParsedJson = await commitFencedConfigHydration(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledR8Freeze2.reconciliationVersion,
      expectedBlockHash: h5R8Frz3,
      expectedTxHash: txR8FrzCfg3,
      expectedLogIndex: 1,
      communityId: COMMUNITY_A,
      configRevision: 3n,
      rawManifestBytes: Buffer.from("invalid-unauthenticated-body", "utf8"),
      parsedManifestJson: { unauthenticated: true },
      validationState: "invalid",
      revocations: [],
    });
    assert.equal(invalidWithParsedJson.applied, true);
    assert.equal(
      (await pool.query<{ parsed_manifest_json: unknown }>(`SELECT parsed_manifest_json FROM config_revisions WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 3`, [dep6343.deploymentId, COMMUNITY_A])).rows[0]?.parsed_manifest_json,
      null,
      "Invalid fetch must never retain parsed_manifest_json",
    );
    const firstNonemptyRepair = await commitFencedConfigHydration(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledR8Freeze2.reconciliationVersion,
      expectedBlockHash: h5R8Frz3,
      expectedTxHash: txR8FrzCfg3,
      expectedLogIndex: 1,
      communityId: COMMUNITY_A,
      configRevision: 3n,
      rawManifestBytes: r8FrzCfg3Bytes,
      validationState: "ok",
      revocations: [{ publisher: PUBLISHER_A, fromBlock: BigInt(baseB + 4) }],
    });
    assert.equal(firstNonemptyRepair.applied, true, "First valid nonempty repair over unvalidated matching bytes must succeed");
    assert.equal(firstNonemptyRepair.policyState, "ok");
    assert.equal(
      (await pool.query<{ parsed_manifest_json: unknown }>(`SELECT parsed_manifest_json FROM config_revisions WHERE deployment_id = $1 AND community_id = $2 AND config_revision = 3`, [dep6343.deploymentId, COMMUNITY_A])).rows[0]?.parsed_manifest_json,
      null,
      "Valid repair omitting parsedManifestJson must leave parsed_manifest_json NULL",
    );
    await assert.rejects(
      () =>
        commitFencedConfigHydration(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: rolledR8Freeze2.reconciliationVersion,
          expectedBlockHash: h5R8Frz3,
          expectedTxHash: txR8FrzCfg3,
          expectedLogIndex: 1,
          communityId: COMMUNITY_A,
          configRevision: 3n,
          rawManifestBytes: r8FrzCfg3Bytes,
          validationState: "ok",
          revocations: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "conflicting_config_revocations",
    );

    // R8 High 5: Controller-change listing clears must participate in ordered rollback listing recovery!
    // 5A: Relist at baseB+3, controller-changing config at baseB+4 -> rewind baseB+4 restores listed_at_block=true!
    // 5B: Replacement controller-changing config at baseB+4 + relist at baseB+5 -> rewind baseB+5 restores
    //     listed_at_block=false (due to surviving controller bump), and a later explicit relist succeeds!
    const h4R8CtrlA = `0x${"9".repeat(61)}404` as Hex;
    const h4R8CtrlB = `0x${"9".repeat(61)}504` as Hex;
    const h5R8CtrlA = `0x${"9".repeat(61)}505` as Hex;
    const h5R8CtrlB = `0x${"9".repeat(61)}605` as Hex;
    const txR8Relist2 = `0x${"9".repeat(61)}c01` as Hex;
    const txR8CtrlCfg2A = `0x${"9".repeat(61)}c02` as Hex;
    const txR8CtrlCfg2B = `0x${"9".repeat(61)}c03` as Hex;
    const txR8Relist3A = `0x${"9".repeat(61)}c04` as Hex;
    const txR8Relist3B = `0x${"9".repeat(61)}c05` as Hex;
    const txR8ConcPost = `0x${"9".repeat(61)}c06` as Hex;
    const txR8ConcCfg3 = `0x${"9".repeat(61)}c07` as Hex;
    const r8CtrlCfg2Bytes = Buffer.from('{"cfg":"r8-ctrl-2"}', "utf8");
    const r8ConcCfg3Bytes = Buffer.from('{"cfg":"r8-conc-3"}', "utf8");

    await pool.query(`UPDATE block_headers SET canonical = FALSE WHERE deployment_id = $1 AND block_number > $2`, [dep6343.deploymentId, String(baseB + 3)]);
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,$2,$3,$4,1766660004,TRUE)`,
      [dep6343.deploymentId, String(baseB + 4), h4R8CtrlA, hb(3)],
    );
    await resetDeploymentProjectionForFixture(pool, dep6343.deploymentId);
    await pool.query(
      `UPDATE communities
          SET config_revision = 1,
              config_sha256 = $3,
              publisher = $4,
              controller = $5,
              origin_url = 'https://community-a.example.invalid',
              origin_sha256 = $6,
              origin_revision = 1,
              controller_revision = 1,
              listed_at_block = FALSE,
              listing_revision = 0,
              policy_state = 'ok'
        WHERE deployment_id = $1 AND community_id = $2`,
      [dep6343.deploymentId, COMMUNITY_A, r8Cfg1Sha, PUBLISHER_A, CONTROLLER_A, originShaCommA],
    );
    await pool.query(
      `INSERT INTO config_revisions (
         deployment_id, community_id, config_revision, block_number, block_hash, tx_hash,
         tx_index, log_index, publisher, controller, origin_url, origin_sha256,
         origin_revision, controller_revision, manifest_uri, manifest_sha256,
         raw_manifest_bytes, validation_state
       ) VALUES ($1,$2,1,$3,$4,$5,0,0,$6,$7,'https://community-a.example.invalid',$8,1,1,'ipfs://bafy-r8-1',$9,$10,'ok')`,
      [dep6343.deploymentId, COMMUNITY_A, String(baseB), hb(0), txOrphanPost, PUBLISHER_A, CONTROLLER_A, originShaCommA, r8Cfg1Sha, r8Cfg1Bytes],
    );
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES ($1,$2,$3,$4,0,$5,$6,0,$7,'[]'::jsonb,'0x',TRUE)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        hb(3),
        txR8Relist2,
        String(baseB + 3),
        hb(2),
        `0x${"a".repeat(64)}`,
      ],
    );
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: dep6343.deploymentId,
      directoryAddress: dep6343.directory.address,
      blockNumber: BigInt(baseB + 4),
      blockHash: h4R8CtrlA,
      parentHash: hb(3),
      txHash: txR8CtrlCfg2A,
      txIndex: 0,
      communityId: COMMUNITY_A,
      configRevision: 2n,
      controller: PUBLISHER_B,
      publisher: PUBLISHER_A,
      manifestSha256: sha256Hex(r8CtrlCfg2Bytes),
      manifestUri: "ipfs://bafy-r8-ctrl2a",
      originSha256: originShaCommA,
      originRevision: 1n,
      controllerRevision: 2n,
    });
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count)
       VALUES
         ($1,$2,$3,$4,$5,$6,1),
         ($1,$2,$7,$7,$8,$8,2),
         ($1,$9,$10,$4,$11,$6,0),
         ($1,$9,$7,$7,$8,$8,0)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        String(dirStartBlk),
        String(baseB + 3),
        hDirStart,
        hb(3),
        String(baseB + 4),
        h4R8CtrlA,
        dep6343.posts.address,
        String(baseB),
        hb(0),
      ],
    );
    await pool.query(
      `UPDATE deployments
          SET freeze_reason = NULL,
              scanned_block = $2, scanned_block_hash = $3,
              reconciled_block = $4, reconciled_block_hash = $5, reconciled_block_ts = 1766660002,
              served_block = $4, served_block_hash = $5, served_block_ts = 1766660002
        WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 4), h4R8CtrlA, String(baseB + 2), hb(2)],
    );
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledR8Freeze2.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 3),
      safeBlockHash: hb(3),
      applyReduction: async (ctx) => {
        await applyCommunityListingChangeInTx(ctx, {
          blockHash: hb(3),
          txHash: txR8Relist2,
          logIndex: 0,
          blockNumber: BigInt(baseB + 3),
          communityId: COMMUNITY_A,
          listed: true,
          listingRevision: 2n,
        });
      },
      resolutions: [],
    });
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledR8Freeze2.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 4),
      safeBlockHash: h4R8CtrlA,
      applyReduction: async (ctx) => {
        await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h4R8CtrlA,
          txHash: txR8CtrlCfg2A,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: BigInt(baseB + 4),
          communityId: COMMUNITY_A,
          configRevision: 2n,
          publisher: PUBLISHER_A,
          controller: PUBLISHER_B,
          originUrl: "https://community-a.example.invalid",
          originSha256: originShaCommA,
          originRevision: 1n,
          controllerRevision: 2n,
          manifestUri: "ipfs://bafy-r8-ctrl2a",
          manifestSha256: sha256Hex(r8CtrlCfg2Bytes),
          rawManifestBytes: r8CtrlCfg2Bytes,
          validationState: "ok",
          revocations: [],
        });
      },
      resolutions: [],
    });
    const commAfterCtrlBump = (
      await pool.query<{ listed_at_block: boolean; listing_revision: string; controller: string; controller_revision: string }>(
        `SELECT listed_at_block, listing_revision, controller, controller_revision FROM communities WHERE deployment_id = $1 AND community_id = $2`,
        [dep6343.deploymentId, COMMUNITY_A],
      )
    ).rows[0]!;
    assert.equal(commAfterCtrlBump.listed_at_block, false, "Controller bump must clear listing in forward reduction");
    assert.equal(commAfterCtrlBump.listing_revision, "2");
    assert.equal(commAfterCtrlBump.controller, PUBLISHER_B);
    assert.equal(commAfterCtrlBump.controller_revision, "2");

    // 5A: Rewind ONLY the controller-changing config at baseB+4 -> restores surviving relist at baseB+3!
    const rolledR8Ctrl1 = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 3),
      ancestorBlockHash: hb(3),
      freezeReason: "r8_ctrl_rewind_reorg",
    });
    const commAfterCtrlRewind = (
      await pool.query<{ listed_at_block: boolean; listing_revision: string; controller: string; controller_revision: string }>(
        `SELECT listed_at_block, listing_revision, controller, controller_revision FROM communities WHERE deployment_id = $1 AND community_id = $2`,
        [dep6343.deploymentId, COMMUNITY_A],
      )
    ).rows[0]!;
    assert.equal(commAfterCtrlRewind.listed_at_block, true, "Rewinding controller-changing config must restore surviving relist");
    assert.equal(commAfterCtrlRewind.listing_revision, "2");
    assert.equal(commAfterCtrlRewind.controller, CONTROLLER_A);
    assert.equal(commAfterCtrlRewind.controller_revision, "1");

    // 5B: Apply replacement controller-changing config at baseB+4 + explicit relist rev 3 at baseB+5,
    // then rewind baseB+5 -> surviving controller bump at baseB+4 must keep community unlisted until explicit relist!
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES
         ($1,$2,$3,$4,1766660004,TRUE),
         ($1,$5,$6,$3,1766660005,TRUE)`,
      [dep6343.deploymentId, String(baseB + 4), h4R8CtrlB, hb(3), String(baseB + 5), h5R8CtrlA],
    );
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES ($1,$2,$3,$4,0,$5,$6,0,$7,'[]'::jsonb,'0x',TRUE)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        h5R8CtrlA,
        txR8Relist3A,
        String(baseB + 5),
        h4R8CtrlB,
        `0x${"a".repeat(64)}`,
      ],
    );
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: dep6343.deploymentId,
      directoryAddress: dep6343.directory.address,
      blockNumber: BigInt(baseB + 4),
      blockHash: h4R8CtrlB,
      parentHash: hb(3),
      txHash: txR8CtrlCfg2B,
      txIndex: 0,
      communityId: COMMUNITY_A,
      configRevision: 2n,
      controller: PUBLISHER_B,
      publisher: PUBLISHER_A,
      manifestSha256: sha256Hex(r8CtrlCfg2Bytes),
      manifestUri: "ipfs://bafy-r8-ctrl2b",
      originSha256: originShaCommA,
      originRevision: 1n,
      controllerRevision: 2n,
    });
    await pool.query(`DELETE FROM scan_ranges WHERE deployment_id = $1`, [dep6343.deploymentId]);
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count)
       VALUES
         ($1,$2,$3,$4,$5,$6,1),
         ($1,$2,$7,$7,$8,$8,2),
         ($1,$2,$9,$9,$10,$10,1),
         ($1,$11,$12,$4,$13,$6,0),
         ($1,$11,$7,$7,$8,$8,0),
         ($1,$11,$9,$9,$10,$10,0)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        String(dirStartBlk),
        String(baseB + 3),
        hDirStart,
        hb(3),
        String(baseB + 4),
        h4R8CtrlB,
        String(baseB + 5),
        h5R8CtrlA,
        dep6343.posts.address,
        String(baseB),
        hb(0),
      ],
    );
    await pool.query(
      `UPDATE deployments SET freeze_reason = NULL, scanned_block = $2, scanned_block_hash = $3 WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 5), h5R8CtrlA],
    );
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledR8Ctrl1.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 4),
      safeBlockHash: h4R8CtrlB,
      applyReduction: async (ctx) => {
        await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h4R8CtrlB,
          txHash: txR8CtrlCfg2B,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: BigInt(baseB + 4),
          communityId: COMMUNITY_A,
          configRevision: 2n,
          publisher: PUBLISHER_A,
          controller: PUBLISHER_B,
          originUrl: "https://community-a.example.invalid",
          originSha256: originShaCommA,
          originRevision: 1n,
          controllerRevision: 2n,
          manifestUri: "ipfs://bafy-r8-ctrl2b",
          manifestSha256: sha256Hex(r8CtrlCfg2Bytes),
          rawManifestBytes: r8CtrlCfg2Bytes,
          validationState: "ok",
          revocations: [],
        });
      },
      resolutions: [],
    });
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledR8Ctrl1.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 5),
      safeBlockHash: h5R8CtrlA,
      applyReduction: async (ctx) => {
        await applyCommunityListingChangeInTx(ctx, {
          blockHash: h5R8CtrlA,
          txHash: txR8Relist3A,
          logIndex: 0,
          blockNumber: BigInt(baseB + 5),
          communityId: COMMUNITY_A,
          listed: true,
          listingRevision: 3n,
        });
      },
      resolutions: [],
    });
    const rolledR8Ctrl2 = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 4),
      ancestorBlockHash: h4R8CtrlB,
      freezeReason: "r8_relist_after_ctrl_reorg",
    });
    const commAfterRelistRewind = (
      await pool.query<{ listed_at_block: boolean; listing_revision: string; controller_revision: string }>(
        `SELECT listed_at_block, listing_revision, controller_revision FROM communities WHERE deployment_id = $1 AND community_id = $2`,
        [dep6343.deploymentId, COMMUNITY_A],
      )
    ).rows[0]!;
    assert.equal(commAfterRelistRewind.listed_at_block, false, "Surviving controller bump at baseB+4 must keep community unlisted after rewinding baseB+5 relist");
    assert.equal(commAfterRelistRewind.listing_revision, "2");
    assert.equal(commAfterRelistRewind.controller_revision, "2");

    // Later explicit relist at replacement baseB+5 succeeds cleanly AND seeds the concurrent hydration test!
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,$2,$3,$4,1766660005,TRUE)`,
      [dep6343.deploymentId, String(baseB + 5), h5R8CtrlB, h4R8CtrlB],
    );
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES
         ($1,$2,$3,$4,0,$5,$6,0,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$8,$3,$9,0,$5,$6,1,$7,'[]'::jsonb,'0x',TRUE)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        h5R8CtrlB,
        txR8Relist3B,
        String(baseB + 5),
        h4R8CtrlB,
        `0x${"a".repeat(64)}`,
        dep6343.posts.address,
        txR8ConcPost,
      ],
    );
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: dep6343.deploymentId,
      directoryAddress: dep6343.directory.address,
      blockNumber: BigInt(baseB + 5),
      blockHash: h5R8CtrlB,
      parentHash: h4R8CtrlB,
      txHash: txR8ConcCfg3,
      txIndex: 2,
      communityId: COMMUNITY_A,
      configRevision: 3n,
      controller: PUBLISHER_B,
      publisher: PUBLISHER_A,
      manifestSha256: sha256Hex(r8ConcCfg3Bytes),
      manifestUri: "ipfs://bafy-r8-conc3",
      originSha256: originShaCommA,
      originRevision: 1n,
      controllerRevision: 2n,
    });
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count, canonical)
       VALUES
         ($1,$2,$3,$3,$4,$4,3,TRUE),
         ($1,$5,$3,$3,$4,$4,1,TRUE)`,
      [dep6343.deploymentId, dep6343.directory.address, String(baseB + 5), h5R8CtrlB, dep6343.posts.address],
    );
    await pool.query(
      `UPDATE deployments SET freeze_reason = NULL, scanned_block = $2, scanned_block_hash = $3 WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 5), h5R8CtrlB],
    );
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: rolledR8Ctrl2.reconciliationVersion,
      safeBlockNumber: BigInt(baseB + 5),
      safeBlockHash: h5R8CtrlB,
      applyReduction: async (ctx) => {
        const relist3Res = await applyCommunityListingChangeInTx(ctx, {
          blockHash: h5R8CtrlB,
          txHash: txR8Relist3B,
          logIndex: 0,
          blockNumber: BigInt(baseB + 5),
          communityId: COMMUNITY_A,
          listed: true,
          listingRevision: 3n,
        });
        assert.equal(relist3Res.applied, true);
        await ctx.client.query(
          `INSERT INTO posts (
             deployment_id, community_id, post_id, song_key, author_id, kind,
             chain_latest_rev, displayed_rev, recovery_state, first_block_number,
             first_tx_index, first_log_index, first_block_ts
           ) VALUES ($1,$2,$3,$4,$5,'song',1,NULL,'pending',$6,1,0,1766660005)`,
          [dep6343.deploymentId, COMMUNITY_A, SONG_POST_B, skR7B, AUTHOR_A, String(baseB + 5)],
        );
        await ctx.client.query(
          `INSERT INTO post_revisions (
             deployment_id, community_id, post_id, revision, config_revision, block_number,
             block_hash, tx_hash, tx_index, log_index, manifest_uri, manifest_sha256, hydration_state
           ) VALUES ($1,$2,$3,1,2,$4,$5,$6,1,0,'ipfs://bafy-r8-concpost',$7,'pending')`,
          [dep6343.deploymentId, COMMUNITY_A, SONG_POST_B, String(baseB + 5), h5R8CtrlB, txR8ConcPost, MANIFEST_HASH_SONG],
        );
        await applyPostRevisionUpdateInTx(ctx, {
          blockHash: h5R8CtrlB,
          txHash: txR8ConcPost,
          logIndex: 0,
          blockNumber: BigInt(baseB + 5),
          communityId: COMMUNITY_A,
          postId: SONG_POST_B,
          revision: 1n,
        });
        await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h5R8CtrlB,
          txHash: txR8ConcCfg3,
          logIndex: 1,
          originLogIndex: 0,
          blockNumber: BigInt(baseB + 5),
          communityId: COMMUNITY_A,
          configRevision: 3n,
          publisher: PUBLISHER_A,
          controller: PUBLISHER_B,
          originUrl: "https://community-a.example.invalid",
          originSha256: originShaCommA,
          originRevision: 1n,
          controllerRevision: 2n,
          manifestUri: "ipfs://bafy-r8-conc3",
          manifestSha256: sha256Hex(r8ConcCfg3Bytes),
          rawManifestBytes: null,
          validationState: "missing",
          revocations: [],
        });
      },
      resolutions: [],
    });
    const commAfterExplicitRelist = (
      await pool.query<{ listed_at_block: boolean; listing_revision: string; policy_state: string }>(
        `SELECT listed_at_block, listing_revision, policy_state FROM communities WHERE deployment_id = $1 AND community_id = $2`,
        [dep6343.deploymentId, COMMUNITY_A],
      )
    ).rows[0]!;
    assert.equal(commAfterExplicitRelist.listed_at_block, true);
    assert.equal(commAfterExplicitRelist.listing_revision, "3");
    assert.equal(commAfterExplicitRelist.policy_state, "pending");

    // R8 Medium 6: Overlapping concurrent commitFencedConfigHydration + commitFencedHydration on the
    // SAME community across two pool connections must NEVER deadlock (communities locked before posts)!
    const barrierClient = await pool.connect();
    let barrierTxOpen = false;
    try {
      await barrierClient.query("BEGIN");
      barrierTxOpen = true;
      await barrierClient.query(
        `SELECT 1 FROM communities WHERE deployment_id = $1 AND community_id = $2 FOR UPDATE`,
        [dep6343.deploymentId, COMMUNITY_A],
      );
      const cfgHydrPromise = commitFencedConfigHydration(pool, {
        deploymentId: dep6343.deploymentId,
        expectedReconciliationVersion: rolledR8Ctrl2.reconciliationVersion,
        expectedBlockHash: h5R8CtrlB,
        expectedTxHash: txR8ConcCfg3,
        expectedLogIndex: 1,
        communityId: COMMUNITY_A,
        configRevision: 3n,
        rawManifestBytes: r8ConcCfg3Bytes,
        validationState: "ok",
        revocations: [],
      });
      const postHydrPromise = commitFencedHydration(pool, {
        deploymentId: dep6343.deploymentId,
        expectedReconciliationVersion: rolledR8Ctrl2.reconciliationVersion,
        expectedBlockHash: h5R8CtrlB,
        expectedTxHash: txR8ConcPost,
        expectedLogIndex: 0,
        communityId: COMMUNITY_A,
        postId: SONG_POST_B,
        revision: 1n,
        hydrationState: "ok",
        hydrationReason: null,
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      await barrierClient.query("COMMIT");
      barrierTxOpen = false;
      const [cfgConcRes, postConcRes] = await Promise.all([cfgHydrPromise, postHydrPromise]);
      assert.equal(cfgConcRes.applied, true);
      assert.equal(postConcRes.applied, true);
    } finally {
      if (barrierTxOpen) {
        await barrierClient.query("ROLLBACK").catch(() => {});
      }
      barrierClient.release();
    }

    for (let wave = 0; wave < 5; wave++) {
      const [cfgWave, postWave] = await Promise.all([
        commitFencedConfigHydration(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: rolledR8Ctrl2.reconciliationVersion,
          expectedBlockHash: h5R8CtrlB,
          expectedTxHash: txR8ConcCfg3,
          expectedLogIndex: 1,
          communityId: COMMUNITY_A,
          configRevision: 3n,
          rawManifestBytes: r8ConcCfg3Bytes,
          validationState: "ok",
          revocations: [],
        }),
        commitFencedHydration(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: rolledR8Ctrl2.reconciliationVersion,
          expectedBlockHash: h5R8CtrlB,
          expectedTxHash: txR8ConcPost,
          expectedLogIndex: 0,
          communityId: COMMUNITY_A,
          postId: SONG_POST_B,
          revision: 1n,
          hydrationState: "ok",
          hydrationReason: null,
        }),
      ]);
      assert.equal(cfgWave.applied, true);
      assert.equal(postWave.applied, true);
    }
    const finalConcComm = (
      await pool.query<{ policy_state: string }>(
        `SELECT policy_state FROM communities WHERE deployment_id = $1 AND community_id = $2`,
        [dep6343.deploymentId, COMMUNITY_A],
      )
    ).rows[0]!;
    const finalConcPost = (
      await pool.query<{ displayed_rev: string | null; recovery_state: string }>(
        `SELECT displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND post_id = $2`,
        [dep6343.deploymentId, SONG_POST_B],
      )
    ).rows[0]!;
    assert.equal(finalConcComm.policy_state, "ok");
    assert.equal(finalConcPost.displayed_rev, "1");
    assert.equal(finalConcPost.recovery_state, "ok");

    // R12 High 3: Lock-held freeze verification across two connections using deterministic
    // pg_blocking_pids synchronization:
    // (3A) A queued worker (both commitFencedConfigHydration and commitFencedHydration) waiting
    //      behind publishSafeStateAndResolveHolds MUST NOT slip through with the old fence when a
    //      coverage break triggers a freeze under the held deployments FOR UPDATE lock!
    // (3B) A competing rollbackDeploymentToAncestor waiting behind publishSafeStateAndResolveHolds
    //      MUST run cleanly AFTER the lock-held freeze commits without being overwritten or
    //      invalidated with reconciliation_version_mismatch!
    const waitForBlockedByPid = async (blockerPid: number, minCount = 1): Promise<readonly number[]> => {
      for (let attempt = 0; attempt < 60; attempt++) {
        const res = await pool.query<{ pid: number }>(
          `SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`,
          [blockerPid],
        );
        if (res.rows.length >= minCount) return res.rows.map((r) => r.pid);
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      return [];
    };

    const h6R12Lock = `0x${"9".repeat(61)}706` as Hex;
    const h7R12Lock = `0x${"9".repeat(61)}707` as Hex;
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES ($1,$2,$3,$4,1766660007,TRUE)`,
      [dep6343.deploymentId, String(baseB + 7), h7R12Lock, h6R12Lock],
    );
    await pool.query(
      `UPDATE deployments SET freeze_reason = NULL, scanned_block = $2, scanned_block_hash = $3 WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 7), h7R12Lock],
    );
    const lockPreVer = rolledR8Ctrl2.reconciliationVersion;

    // 3A: Queued config + post workers waiting behind lock-held coverage freeze
    const lockBarrierA = await pool.connect();
    let lockBarrierAOpen = false;
    try {
      await lockBarrierA.query("BEGIN");
      lockBarrierAOpen = true;
      const barrierAPid = (await lockBarrierA.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid;
      await lockBarrierA.query(
        `UPDATE tip_watcher_state SET last_error = last_error WHERE deployment_id = $1`,
        [dep6343.deploymentId],
      );
      const freezePubPromise = publishSafeStateAndResolveHolds(pool, {
        deploymentId: dep6343.deploymentId,
        expectedReconciliationVersion: lockPreVer,
        safeBlockNumber: BigInt(baseB + 7),
        safeBlockHash: h7R12Lock,
        resolutions: [],
      });
      const pubPids = await waitForBlockedByPid(barrierAPid, 1);
      assert.ok(pubPids.length >= 1, "publishSafeStateAndResolveHolds must acquire deployments FOR UPDATE and pause on tip_watcher_state");
      const pubPid = pubPids[0]!;

      const queuedCfgWorker = commitFencedConfigHydration(pool, {
        deploymentId: dep6343.deploymentId,
        expectedReconciliationVersion: lockPreVer,
        expectedBlockHash: h5R8CtrlB,
        expectedTxHash: txR8ConcCfg3,
        expectedLogIndex: 1,
        communityId: COMMUNITY_A,
        configRevision: 3n,
        rawManifestBytes: r8ConcCfg3Bytes,
        validationState: "ok",
        revocations: [],
      });
      const queuedPostWorker = commitFencedHydration(pool, {
        deploymentId: dep6343.deploymentId,
        expectedReconciliationVersion: lockPreVer,
        expectedBlockHash: h5R8CtrlB,
        expectedTxHash: txR8ConcPost,
        expectedLogIndex: 0,
        communityId: COMMUNITY_A,
        postId: SONG_POST_B,
        revision: 1n,
        hydrationState: "ok",
        hydrationReason: null,
      });
      const workerBlockedPids = await waitForBlockedByPid(pubPid, 2);
      assert.ok(workerBlockedPids.length >= 2, "Both queued workers must wait on deployments lock held by publishSafeStateAndResolveHolds");

      await lockBarrierA.query("COMMIT");
      lockBarrierAOpen = false;
      await assert.rejects(
        () => freezePubPromise,
        (err: unknown) => err instanceof AggregateError && err.code === "canonical_header_coverage_break",
      );
      const [queuedCfgRes, queuedPostRes] = await Promise.all([queuedCfgWorker, queuedPostWorker]);
      assert.equal(queuedCfgRes.applied, false, "Queued config worker must see lock-held freeze and fence increment");
      assert.equal(queuedPostRes.applied, false, "Queued post worker must see lock-held freeze and fence increment");
    } finally {
      if (lockBarrierAOpen) {
        await lockBarrierA.query("ROLLBACK").catch(() => {});
      }
      lockBarrierA.release();
    }
    const afterLockA = (
      await pool.query<{ served_block: string | null; freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT served_block, freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [dep6343.deploymentId],
      )
    ).rows[0]!;
    assert.equal(afterLockA.served_block, String(baseB + 5));
    assert.equal(afterLockA.freeze_reason, "canonical_header_coverage_break");
    assert.equal(BigInt(afterLockA.reconciliation_version), lockPreVer + 1n);

    // 3B: Competing rollbackDeploymentToAncestor waiting behind lock-held coverage freeze
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [dep6343.deploymentId]);
    const lockBarrierB = await pool.connect();
    let lockBarrierBOpen = false;
    let competingRollbackVer = 0n;
    try {
      await lockBarrierB.query("BEGIN");
      lockBarrierBOpen = true;
      const barrierBPid = (await lockBarrierB.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid;
      await lockBarrierB.query(
        `UPDATE tip_watcher_state SET last_error = last_error WHERE deployment_id = $1`,
        [dep6343.deploymentId],
      );
      const freezePubPromiseB = publishSafeStateAndResolveHolds(pool, {
        deploymentId: dep6343.deploymentId,
        expectedReconciliationVersion: lockPreVer + 1n,
        safeBlockNumber: BigInt(baseB + 7),
        safeBlockHash: h7R12Lock,
        resolutions: [],
      });
      const pubPidsB = await waitForBlockedByPid(barrierBPid, 1);
      assert.ok(pubPidsB.length >= 1, "publishSafeStateAndResolveHolds must pause on tip_watcher_state while holding deployments lock");
      const pubPidB = pubPidsB[0]!;

      const competingRollbackPromise = rollbackDeploymentToAncestor(pool, {
        deploymentId: dep6343.deploymentId,
        ancestorBlockNumber: BigInt(baseB + 5),
        ancestorBlockHash: h5R8CtrlB,
        freezeReason: "competing_reorg_recovery",
      });
      const rollbackBlockedPids = await waitForBlockedByPid(pubPidB, 1);
      assert.ok(rollbackBlockedPids.length >= 1, "Competing rollback must queue behind deployments lock held by publishSafeStateAndResolveHolds");

      await lockBarrierB.query("COMMIT");
      lockBarrierBOpen = false;
      await assert.rejects(
        () => freezePubPromiseB,
        (err: unknown) => err instanceof AggregateError && err.code === "canonical_header_coverage_break",
      );
      const competingRollbackRes = await competingRollbackPromise;
      competingRollbackVer = competingRollbackRes.reconciliationVersion;
      assert.equal(competingRollbackRes.reconciliationVersion, lockPreVer + 3n, "Competing rollback must run cleanly after lock-held freeze (+1 freeze, +1 rollback)");
      assert.equal(competingRollbackRes.servedBlock, BigInt(baseB + 5));
    } finally {
      if (lockBarrierBOpen) {
        await lockBarrierB.query("ROLLBACK").catch(() => {});
      }
      lockBarrierB.release();
    }
    const afterLockB = (
      await pool.query<{ freeze_reason: string | null; reconciliation_version: string }>(
        `SELECT freeze_reason, reconciliation_version FROM deployments WHERE deployment_id = $1`,
        [dep6343.deploymentId],
      )
    ).rows[0]!;
    assert.equal(afterLockB.freeze_reason, "competing_reorg_recovery", "Lock-held coverage freeze must not overwrite later competing recovery freeze_reason");
    assert.equal(BigInt(afterLockB.reconciliation_version), competingRollbackVer);

    // R12 Fixture Note: Complete CommunityDirectoryV3 controller-transfer receipt matching
    // CommunityDirectoryV3.sol:462-486 (same receipt emits ListingChanged(listingRevision=3, listed=false)
    // at log 0, OriginConfigured(originRevision=2, controllerRevision=2) at log 1, and
    // ConfigurationPublished(configRevision=2) at log 2), followed by explicit relist at revision 4,
    // verifying two-step rollback back to baseB+4 and baseB+3!
    const h4R12Full = `0x${"9".repeat(61)}804` as Hex;
    const h5R12Full = `0x${"9".repeat(61)}805` as Hex;
    const txR12Relist2 = `0x${"9".repeat(61)}d01` as Hex;
    const txR12CtrlFull = `0x${"9".repeat(61)}d02` as Hex;
    const txR12Relist4 = `0x${"9".repeat(61)}d03` as Hex;
    const r12CtrlFullBytes = Buffer.from('{"cfg":"r12-ctrl-full-2"}', "utf8");

    await pool.query(`UPDATE block_headers SET canonical = FALSE WHERE deployment_id = $1 AND block_number > $2`, [dep6343.deploymentId, String(baseB + 3)]);
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp, canonical)
       VALUES
         ($1,$2,$3,$4,1766660004,TRUE),
         ($1,$5,$6,$3,1766660005,TRUE)`,
      [dep6343.deploymentId, String(baseB + 4), h4R12Full, hb(3), String(baseB + 5), h5R12Full],
    );
    await resetDeploymentProjectionForFixture(pool, dep6343.deploymentId);
    await pool.query(
      `UPDATE communities
          SET config_revision = 1,
              config_sha256 = $3,
              publisher = $4,
              controller = $5,
              origin_url = 'https://community-a.example.invalid',
              origin_sha256 = $6,
              origin_revision = 1,
              controller_revision = 1,
              listed_at_block = FALSE,
              listing_revision = 0,
              policy_state = 'ok'
        WHERE deployment_id = $1 AND community_id = $2`,
      [dep6343.deploymentId, COMMUNITY_A, r8Cfg1Sha, PUBLISHER_A, CONTROLLER_A, originShaCommA],
    );
    await pool.query(
      `INSERT INTO config_revisions (
         deployment_id, community_id, config_revision, block_number, block_hash, tx_hash,
         tx_index, log_index, publisher, controller, origin_url, origin_sha256,
         origin_revision, controller_revision, manifest_uri, manifest_sha256,
         raw_manifest_bytes, validation_state
       ) VALUES ($1,$2,1,$3,$4,$5,0,0,$6,$7,'https://community-a.example.invalid',$8,1,1,'ipfs://bafy-r8-1',$9,$10,'ok')`,
      [dep6343.deploymentId, COMMUNITY_A, String(baseB), hb(0), txOrphanPost, PUBLISHER_A, CONTROLLER_A, originShaCommA, r8Cfg1Sha, r8Cfg1Bytes],
    );
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex, canonical)
       VALUES
         ($1,$2,$3,$4,0,$5,$6,0,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$2,$8,$9,0,$10,$3,0,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$2,$11,$12,0,$13,$8,0,$7,'[]'::jsonb,'0x',TRUE)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        hb(3),
        txR12Relist2,
        String(baseB + 3),
        hb(2),
        `0x${"a".repeat(64)}`,
        h4R12Full,
        txR12CtrlFull,
        String(baseB + 4),
        h5R12Full,
        txR12Relist4,
        String(baseB + 5),
      ],
    );
    await insertEncodedDirectoryConfigPair(pool, {
      deploymentId: dep6343.deploymentId,
      directoryAddress: dep6343.directory.address,
      blockNumber: BigInt(baseB + 4),
      blockHash: h4R12Full,
      parentHash: hb(3),
      txHash: txR12CtrlFull,
      txIndex: 0,
      originLogIndex: 1,
      configLogIndex: 2,
      communityId: COMMUNITY_A,
      configRevision: 2n,
      controller: PUBLISHER_B,
      publisher: PUBLISHER_A,
      manifestSha256: sha256Hex(r12CtrlFullBytes),
      manifestUri: "ipfs://bafy-r12-ctrlfull2",
      originSha256: originShaCommA,
      originRevision: 2n,
      controllerRevision: 2n,
    });
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count)
       VALUES
         ($1,$2,$3,$4,$5,$6,1),
         ($1,$2,$7,$7,$8,$8,3),
         ($1,$2,$9,$9,$10,$10,1),
         ($1,$11,$12,$4,$13,$6,0),
         ($1,$11,$7,$7,$8,$8,0),
         ($1,$11,$9,$9,$10,$10,0)`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        String(dirStartBlk),
        String(baseB + 3),
        hDirStart,
        hb(3),
        String(baseB + 4),
        h4R12Full,
        String(baseB + 5),
        h5R12Full,
        dep6343.posts.address,
        String(baseB),
        hb(0),
      ],
    );
    await pool.query(
      `UPDATE deployments
          SET freeze_reason = NULL,
              scanned_block = $2, scanned_block_hash = $3,
              reconciled_block = $4, reconciled_block_hash = $5, reconciled_block_ts = 1766660002,
              served_block = $4, served_block_hash = $5, served_block_ts = 1766660002
        WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 5), h5R12Full, String(baseB + 2), hb(2)],
    );
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: competingRollbackVer,
      safeBlockNumber: BigInt(baseB + 3),
      safeBlockHash: hb(3),
      applyReduction: async (ctx) => {
        await applyCommunityListingChangeInTx(ctx, {
          blockHash: hb(3),
          txHash: txR12Relist2,
          logIndex: 0,
          blockNumber: BigInt(baseB + 3),
          communityId: COMMUNITY_A,
          listed: true,
          listingRevision: 2n,
        });
      },
      resolutions: [],
    });
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: competingRollbackVer,
      safeBlockNumber: BigInt(baseB + 4),
      safeBlockHash: h4R12Full,
      applyReduction: async (ctx) => {
        await applyCommunityListingChangeInTx(ctx, {
          blockHash: h4R12Full,
          txHash: txR12CtrlFull,
          logIndex: 0,
          blockNumber: BigInt(baseB + 4),
          communityId: COMMUNITY_A,
          listed: false,
          listingRevision: 3n,
        });
        await applyCommunityConfigAndRevocationsInTx(ctx, {
          blockHash: h4R12Full,
          txHash: txR12CtrlFull,
          logIndex: 2,
          originLogIndex: 1,
          blockNumber: BigInt(baseB + 4),
          communityId: COMMUNITY_A,
          configRevision: 2n,
          publisher: PUBLISHER_A,
          controller: PUBLISHER_B,
          originUrl: "https://community-a.example.invalid",
          originSha256: originShaCommA,
          originRevision: 2n,
          controllerRevision: 2n,
          manifestUri: "ipfs://bafy-r12-ctrlfull2",
          manifestSha256: sha256Hex(r12CtrlFullBytes),
          rawManifestBytes: r12CtrlFullBytes,
          validationState: "ok",
          revocations: [],
        });
      },
      resolutions: [],
    });
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: competingRollbackVer,
      safeBlockNumber: BigInt(baseB + 5),
      safeBlockHash: h5R12Full,
      applyReduction: async (ctx) => {
        await applyCommunityListingChangeInTx(ctx, {
          blockHash: h5R12Full,
          txHash: txR12Relist4,
          logIndex: 0,
          blockNumber: BigInt(baseB + 5),
          communityId: COMMUNITY_A,
          listed: true,
          listingRevision: 4n,
        });
      },
      resolutions: [],
    });
    const fullCtrlAfterRelist4 = (
      await pool.query<{ listed_at_block: boolean; listing_revision: string; origin_revision: string; controller_revision: string; controller: string }>(
        `SELECT listed_at_block, listing_revision, origin_revision, controller_revision, controller
           FROM communities WHERE deployment_id = $1 AND community_id = $2`,
        [dep6343.deploymentId, COMMUNITY_A],
      )
    ).rows[0]!;
    assert.equal(fullCtrlAfterRelist4.listed_at_block, true);
    assert.equal(fullCtrlAfterRelist4.listing_revision, "4");
    assert.equal(fullCtrlAfterRelist4.origin_revision, "2");
    assert.equal(fullCtrlAfterRelist4.controller_revision, "2");
    assert.equal(fullCtrlAfterRelist4.controller, PUBLISHER_B);

    // Step 1 rollback (baseB+5 -> baseB+4): restores controller-transfer delist at listing_revision=3, origin_revision=2!
    await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 4),
      ancestorBlockHash: h4R12Full,
      freezeReason: "r12_ctrl_full_rewind_1",
    });
    const fullCtrlRewind1 = (
      await pool.query<{ listed_at_block: boolean; listing_revision: string; origin_revision: string; controller_revision: string; controller: string }>(
        `SELECT listed_at_block, listing_revision, origin_revision, controller_revision, controller
           FROM communities WHERE deployment_id = $1 AND community_id = $2`,
        [dep6343.deploymentId, COMMUNITY_A],
      )
    ).rows[0]!;
    assert.equal(fullCtrlRewind1.listed_at_block, false);
    assert.equal(fullCtrlRewind1.listing_revision, "3");
    assert.equal(fullCtrlRewind1.origin_revision, "2");
    assert.equal(fullCtrlRewind1.controller_revision, "2");
    assert.equal(fullCtrlRewind1.controller, PUBLISHER_B);

    // Step 2 rollback (baseB+4 -> baseB+3): restores pre-transfer relist at listing_revision=2, origin_revision=1, CONTROLLER_A!
    await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 3),
      ancestorBlockHash: hb(3),
      freezeReason: "r12_ctrl_full_rewind_2",
    });
    const fullCtrlRewind2 = (
      await pool.query<{ listed_at_block: boolean; listing_revision: string; origin_revision: string; controller_revision: string; controller: string }>(
        `SELECT listed_at_block, listing_revision, origin_revision, controller_revision, controller
           FROM communities WHERE deployment_id = $1 AND community_id = $2`,
        [dep6343.deploymentId, COMMUNITY_A],
      )
    ).rows[0]!;
    assert.equal(fullCtrlRewind2.listed_at_block, true);
    assert.equal(fullCtrlRewind2.listing_revision, "2");
    assert.equal(fullCtrlRewind2.origin_revision, "1");
    assert.equal(fullCtrlRewind2.controller_revision, "1");
    assert.equal(fullCtrlRewind2.controller, CONTROLLER_A);
  });
});
