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
  applyCommunityListingChangeInTx,
  applyDiscoveryDeltaChain,
  applyPostRevisionUpdateInTx,
  applyProofAuthorityInvalidationInTx,
  commitFencedHydration,
  commitSnapshotAttemptWithDeltaChain,
  invalidateCommunityDiscovery,
  publishSafeStateAndResolveHolds,
  recordAdverseHold,
  recordModerationOverride,
  rollbackDeploymentToAncestor,
  stageDiscoveryDeltaPage,
  stageDiscoverySnapshotPage,
  withTransaction,
} from "../packages/db/store.ts";
import {
  buildSimulated4326Deployment,
  openIsolatedTestDatabase,
} from "./fixtures/isolated-deployments.ts";

const COMMUNITY_A = `0x${"1".repeat(64)}` as Hex;
const INSTALL_A = `0x${"2".repeat(64)}` as Hex;
const CONFIG_HASH_A = `0x${"3".repeat(64)}` as Hex;
const CONFIG_HASH_B = `0x${"4".repeat(64)}` as Hex;
const CONFIG_HASH_C = `0x${"5".repeat(64)}` as Hex;
const SONG_POST_A = `0x${"a".repeat(64)}` as Hex;
const SONG_POST_B = `0x${"6".repeat(64)}` as Hex;
const SONG_POST_C = `0x${"b".repeat(64)}` as Hex;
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
    // Seed existing listed community on both deployments before testing delisting holds (R2 Finding 3).
    for (const dep of [dep6343, dep4326Test]) {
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
          [dep6343.deploymentId, `0x${"7".repeat(64)}`],
        ),
      "23514",
    );
    await expectPgErrorCode(
      () =>
        pool.query(
          `UPDATE deployments SET scanned_block = 100, scanned_block_hash = NULL WHERE deployment_id = $1`,
          [dep6343.deploymentId],
        ),
      "23514",
    );
    await expectPgErrorCode(
      () =>
        recordAdverseHold(pool, {
          deploymentId: dep6343.deploymentId,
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
          [dep6343.deploymentId, COMMUNITY_A, SONG_POST_A, wrongSha],
        ),
      "23503",
    );

    const h = (n: number) => `0x${"1".repeat(62)}${n.toString(16).padStart(2, "0")}` as Hex;
    const orphanH105 = `0x${"e".repeat(64)}` as Hex;
    for (let b = 100; b <= 106; b++) {
      await pool.query(
        `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp)
         VALUES ($1,$2,$3,$4,$5)`,
        [dep6343.deploymentId, b, h(b), b === 100 ? `0x${"0".repeat(64)}` : h(b - 1), 1_766_660_300 + b],
      );
    }
    await pool.query(
      `UPDATE deployments SET scanned_block = 106, scanned_block_hash = $2 WHERE deployment_id = $1`,
      [dep6343.deploymentId, h(106)],
    );
    const txApplied = `0x${"9".repeat(64)}` as Hex;
    const txDelist2 = `0x${"8".repeat(64)}` as Hex;
    const txRelist104 = `0x${"6".repeat(64)}` as Hex;
    const txRelist106 = `0x${"7".repeat(64)}` as Hex;
    const txWeb2Inv = `0x${"5".repeat(64)}` as Hex;
    const txPostRev2 = `0x${"4".repeat(64)}` as Hex;
    const txUnsupported = `0x${"3".repeat(64)}` as Hex;
    const txPostRev3 = `0x${"2".repeat(64)}` as Hex;
    const txSongBRev2 = `0x${"1".repeat(64)}` as Hex;
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex)
       VALUES
         ($1,$2,$3,$4,0,104,$5,0,$6,'[]'::jsonb,'0x'),
         ($1,$2,$7,$8,0,105,$3,0,$6,'[]'::jsonb,'0x'),
         ($1,$2,$7,$9,0,105,$3,1,$6,'[]'::jsonb,'0x'),
         ($1,$2,$7,$10,0,105,$3,2,$6,'[]'::jsonb,'0x'),
         ($1,$11,$7,$12,0,105,$3,3,$6,'[]'::jsonb,'0x'),
         ($1,$2,$7,$13,0,105,$3,4,$6,'[]'::jsonb,'0x'),
         ($1,$2,$14,$15,0,106,$7,0,$6,'[]'::jsonb,'0x'),
         ($1,$11,$14,$16,0,106,$7,1,$6,'[]'::jsonb,'0x'),
         ($1,$11,$14,$17,0,106,$7,2,$6,'[]'::jsonb,'0x')`,
      [
        dep6343.deploymentId,
        dep6343.directory.address,
        h(104),
        txRelist104,
        h(103),
        `0x${"a".repeat(64)}`,
        h(105),
        txApplied,
        txDelist2,
        txWeb2Inv,
        dep6343.posts.address,
        txPostRev2,
        txUnsupported,
        h(106),
        txRelist106,
        txPostRev3,
        txSongBRev2,
      ],
    );

    // Seed an existing proof_authorities row (gen 1 at block 100) and existing songs:
    // - SONG_POST_A: rev 1 ok + rev 2 pending (block 105) + rev 3 pending (block 106) for delayed hydration & recovery tests
    // - SONG_POST_B: rev 1 ok + rev 2 already hydrated ok (block 106) for immediate hydration display switch test
    await pool.query(
      `INSERT INTO proof_authorities (deployment_id, proof_type, verifier, generation, invalidated_at, block_number)
       VALUES ($1,'web2',$2,1,1766600000,100)`,
      [dep6343.deploymentId, CONTROLLER_A],
    );
    await pool.query(
      `INSERT INTO config_revisions (
         deployment_id, community_id, config_revision, block_number, block_hash, tx_hash,
         tx_index, log_index, publisher, controller, origin_url, origin_sha256,
         manifest_uri, manifest_sha256, raw_manifest_bytes, validation_state
       ) VALUES ($1,$2,1,100,$3,$4,0,0,$5,$6,'https://community-a.example.invalid',$7,'ipfs://bafy0',$8,'\\x7b7d','ok')`,
      [dep6343.deploymentId, COMMUNITY_A, h(100), txRelist104, PUBLISHER_A, CONTROLLER_A, sha256Hex("https://community-a.example.invalid"), CONFIG_HASH_A],
    );
    const songKeyBTest2 = songKeyOf({ chainId: 6343, posts: dep6343.posts.address, communityId: COMMUNITY_A, postId: SONG_POST_B });
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO posts (
           deployment_id, community_id, post_id, song_key, author_id, kind,
           chain_latest_rev, displayed_rev, recovery_state, first_block_number,
           first_tx_index, first_log_index, first_block_ts
         ) VALUES
           ($1,$2,$3,$4,$5,'song',1,1,'ok',100,0,0,1766660400),
           ($1,$2,$6,$7,$5,'song',1,1,'ok',100,0,1,1766660400)`,
        [dep6343.deploymentId, COMMUNITY_A, SONG_POST_A, EXPECTED_SONG_KEY_A, AUTHOR_A, SONG_POST_B, songKeyBTest2],
      );
      await client.query(
        `INSERT INTO post_revisions (
           deployment_id, community_id, post_id, revision, config_revision, block_number,
           block_hash, tx_hash, tx_index, log_index, manifest_uri, manifest_sha256, hydration_state
         ) VALUES
           ($1,$2,$3,1,1,100,$4,$5,0,0,'ipfs://bafy-r1',$6,'ok'),
           ($1,$2,$3,2,1,105,$7,$8,3,0,'ipfs://bafy-r2',$9,'pending'),
           ($1,$2,$3,3,1,106,$10,$11,1,0,'ipfs://bafy-r3',$12,'pending'),
           ($1,$2,$13,1,1,100,$4,$5,0,1,'ipfs://bafy-b1',$6,'ok'),
           ($1,$2,$13,2,1,106,$10,$14,2,0,'ipfs://bafy-b2',$9,'ok')`,
        [
          dep6343.deploymentId,
          COMMUNITY_A,
          SONG_POST_A,
          h(100),
          txRelist104,
          MANIFEST_HASH_SONG,
          h(105),
          txPostRev2,
          ARTWORK_HASH_SONG,
          h(106),
          txPostRev3,
          AUDIO_HASH_SONG,
          SONG_POST_B,
          txSongBRev2,
        ],
      );
    });

    const holdApplied = await recordAdverseHold(pool, {
      deploymentId: dep6343.deploymentId,
      scopeKind: "community",
      communityId: COMMUNITY_A,
      reasonCode: "delist_tip",
      observedBlockNumber: 105n,
      observedBlockHash: h(105),
      logIdentity: `${txApplied}:0`,
    });
    const holdDup = await recordAdverseHold(pool, {
      deploymentId: dep6343.deploymentId,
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
      deploymentId: dep6343.deploymentId,
      scopeKind: "proof_type",
      proofType: "web2",
      reasonCode: "web2_invalidated",
      observedBlockNumber: 105n,
      observedBlockHash: orphanH105,
      logIdentity: "orphan:0",
    });
    const holdGlobalWeb2 = await recordAdverseHold(pool, {
      deploymentId: dep6343.deploymentId,
      scopeKind: "proof_type",
      proofType: "web2",
      reasonCode: "web2_invalidated",
      observedBlockNumber: 105n,
      observedBlockHash: h(105),
      logIdentity: `${txWeb2Inv}:0`,
    });
    const holdPostRev2 = await recordAdverseHold(pool, {
      deploymentId: dep6343.deploymentId,
      scopeKind: "post",
      communityId: COMMUNITY_A,
      targetId: SONG_POST_A,
      reasonCode: "post_update_tip",
      observedBlockNumber: 105n,
      observedBlockHash: h(105),
      logIdentity: `${txPostRev2}:0`,
    });
    const holdUnresolved = await recordAdverseHold(pool, {
      deploymentId: dep6343.deploymentId,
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
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: 0n,
          safeBlockNumber: 105n,
          safeBlockHash: h(105),
          resolutions: [
            {
              holdId: holdGlobalWeb2.holdId,
              outcome: "applied",
              contractAddress: dep6343.directory.address,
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
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: 0n,
          safeBlockNumber: 105n,
          safeBlockHash: h(105),
          resolutions: [
            {
              holdId: holdPostRev2.holdId,
              outcome: "applied",
              contractAddress: dep6343.posts.address,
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
          deploymentId: dep6343.deploymentId,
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
              contractAddress: dep6343.directory.address,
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
          deploymentId: dep6343.deploymentId,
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
              contractAddress: dep6343.posts.address,
              txHash: txPostRev2,
              logIndex: 0,
            },
          ],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "hold_projection_not_applied",
    );

    // Unsupported hold combination rejected cleanly.
    const holdUnsupported = await recordAdverseHold(pool, {
      deploymentId: dep6343.deploymentId,
      scopeKind: "deployment",
      reasonCode: "custom_unimplemented",
      observedBlockNumber: 105n,
      observedBlockHash: h(105),
      logIdentity: `${txUnsupported}:0`,
    });
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: dep6343.deploymentId,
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
              contractAddress: dep6343.directory.address,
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
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: 0n,
          safeBlockNumber: 105n,
          safeBlockHash: h(105),
          resolutions: [
            {
              holdId: holdApplied.holdId,
              outcome: "applied",
              contractAddress: dep6343.directory.address,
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
          deploymentId: dep6343.deploymentId,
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
              contractAddress: dep6343.directory.address,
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
          deploymentId: dep6343.deploymentId,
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
          deploymentId: dep6343.deploymentId,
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
              contractAddress: dep6343.directory.address,
              txHash: txApplied,
              logIndex: 0,
            },
            {
              holdId: holdUnresolved.holdId,
              outcome: "applied",
              contractAddress: dep6343.directory.address,
              txHash: txApplied,
              logIndex: 0,
            },
          ],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "hold_log_identity_mismatch",
    );
    assert.equal((await pool.query<{ served_block: string | null }>(`SELECT served_block FROM deployments WHERE deployment_id = $1`, [dep6343.deploymentId])).rows[0]?.served_block, null);
    assert.equal((await pool.query<{ listed_at_block: boolean }>(`SELECT listed_at_block FROM communities WHERE deployment_id = $1 AND community_id = $2`, [dep6343.deploymentId, COMMUNITY_A])).rows[0]?.listed_at_block, true);

    // Atomic reduction at block 105: delist + global Web2 invalidation + post rev 2 + orphan hold clear cleanly!
    const published = await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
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
        { holdId: holdApplied.holdId, outcome: "applied", contractAddress: dep6343.directory.address, txHash: txApplied, logIndex: 0 },
        { holdId: holdOrphan.holdId, outcome: "orphaned" },
        { holdId: holdGlobalWeb2.holdId, outcome: "applied", contractAddress: dep6343.directory.address, txHash: txWeb2Inv, logIndex: 0 },
        { holdId: holdPostRev2.holdId, outcome: "applied", contractAddress: dep6343.posts.address, txHash: txPostRev2, logIndex: 0 },
      ],
    });
    assert.equal(published.resolvedCount, 4);
    assert.equal((await pool.query<{ listed_at_block: boolean }>(`SELECT listed_at_block FROM communities WHERE deployment_id = $1 AND community_id = $2`, [dep6343.deploymentId, COMMUNITY_A])).rows[0]?.listed_at_block, false);

    // R5 Medium 5: Proof replay checks normalized verifier (identical replay is no-op; different verifier conflicts).
    let proofReplayApplied = true;
    await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: 0n,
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
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: 0n,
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

    // R5 High 3: SQL CHECK forbids recovery_state='ok' with stale displayed_rev < chain_latest_rev,
    // and delayed hydration transitions pending SONG_POST_A rev 2 -> displayed_rev=2, recovery_state='ok'!
    await expectPgErrorCode(
      () =>
        pool.query(
          `UPDATE posts SET displayed_rev = 1, recovery_state = 'ok'
            WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
          [dep6343.deploymentId, COMMUNITY_A, SONG_POST_A],
        ),
      "23514",
    );
    const delayedHydr2 = await commitFencedHydration(pool, {
      deploymentId: dep6343.deploymentId,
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
    assert.equal(delayedHydr2.applied, true);
    assert.equal(delayedHydr2.displayedRev, 2n);
    assert.equal(delayedHydr2.recoveryState, "ok");
    const postARowAfterHydr2 = (
      await pool.query<{ chain_latest_rev: string; displayed_rev: string | null; recovery_state: string }>(
        `SELECT chain_latest_rev, displayed_rev, recovery_state FROM posts WHERE deployment_id = $1 AND community_id = $2 AND post_id = $3`,
        [dep6343.deploymentId, COMMUNITY_A, SONG_POST_A],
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
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: 0n,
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
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: 0n,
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
      (await pool.query<{ listed_at_block: boolean }>(`SELECT listed_at_block FROM communities WHERE deployment_id = $1 AND community_id = $2`, [dep6343.deploymentId, COMMUNITY_A])).rows[0]?.listed_at_block,
      false,
      "Rejected block-106 and block-104 listing replays must leave community delisted at served block 105",
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: dep6343.deploymentId,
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
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: 0n,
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
      deploymentId: dep6343.deploymentId,
      scopeKind: "community",
      communityId: COMMUNITY_A,
      reasonCode: "delist_tip",
      observedBlockNumber: 105n,
      observedBlockHash: h(105),
      logIdentity: `${txDelist2}:0`,
    });
    const pub106 = await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: 0n,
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
        { holdId: holdDelist2.holdId, outcome: "applied", contractAddress: dep6343.directory.address, txHash: txDelist2, logIndex: 0 },
      ],
    });
    assert.equal(pub106.resolvedCount, 1);
    assert.equal((await pool.query<{ listed_at_block: boolean }>(`SELECT listed_at_block FROM communities WHERE deployment_id = $1 AND community_id = $2`, [dep6343.deploymentId, COMMUNITY_A])).rows[0]?.listed_at_block, true);
    const stillActive = await pool.query<{ hold_id: string }>(`SELECT hold_id FROM adverse_holds WHERE deployment_id = $1 AND cleared_at IS NULL`, [dep6343.deploymentId]);
    assert.deepEqual(stillActive.rows.map((r) => r.hold_id), [holdUnresolved.holdId]);

    // Delayed invalid hydration of SONG_POST_A rev 3 recovers to highest validated older edition rev 2 ('recovered').
    const recoveredSongA = await commitFencedHydration(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: 0n,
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
      deploymentId: dep6343.deploymentId,
      communityId: COMMUNITY_A,
      postId: SONG_POST_B,
      community: songVisComm,
      liveBinding: songVisBinding,
      discoveryBinding: songVisBinding,
      activeGeneration: GEN_1,
      overlayGeneration: GEN_1,
      overlayDeploymentId: dep6343.deploymentId,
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

    // Clean up test-2 synthetic post & config_revision so Test 4 starts from a clean post table on 6343.
    await withTransaction(pool, async (client) => {
      await client.query(`DELETE FROM post_revisions WHERE deployment_id = $1`, [dep6343.deploymentId]);
      await client.query(`DELETE FROM posts WHERE deployment_id = $1`, [dep6343.deploymentId]);
      await client.query(`DELETE FROM config_revisions WHERE deployment_id = $1`, [dep6343.deploymentId]);
      await client.query(`DELETE FROM proof_authorities WHERE deployment_id = $1`, [dep6343.deploymentId]);
    });

    // Reject a late lower canonical head (101 after 106) and wrong expectedReconciliationVersion!
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: 0n,
          safeBlockNumber: 101n,
          safeBlockHash: h(101),
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "backward_publication_rejected",
    );
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: dep6343.deploymentId,
          expectedReconciliationVersion: 99n,
          safeBlockNumber: 106n,
          safeBlockHash: h(106),
          resolutions: [],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "reconciliation_version_mismatch",
    );

    // Returning branch can reinsert cleared orphan hold cleanly via partial unique index.
    const reinserted = await recordAdverseHold(pool, {
      deploymentId: dep6343.deploymentId,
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
      deploymentId: dep6343.deploymentId,
      scopeKind: "post",
      communityId: COMMUNITY_A,
      targetId: SONG_POST_A,
      action: "hide",
      reasonCode: "policy_takedown",
    });
    await recordModerationOverride(pool, {
      deploymentId: dep6343.deploymentId,
      scopeKind: "post",
      communityId: COMMUNITY_A,
      targetId: SONG_POST_A,
      action: "suppress_media",
      reasonCode: "media_takedown",
    });
    await expectPgErrorCode(
      () =>
        recordModerationOverride(pool, {
          deploymentId: dep6343.deploymentId,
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
      [snapId, dep6343.deploymentId, h(105), NOW_MS, NOW_MS + 30_000],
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

    const b6343 = makeBinding(dep6343);
    const b4326 = makeBinding(dep4326Test);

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
    const b6343B = makeBinding(dep6343, 0n, CONFIG_HASH_B);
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
    // Seed pending revision at baseB + 7 (above intended ancestor baseB + 6) on BOTH 6343 and 4326 BEFORE the failed rollback.
    for (const [dep, blk, blkHash] of [
      [dep6343, baseB + 7, hb(7)],
      [dep4326Test, baseB + 7, hb(7)],
    ] as const) {
      await pool.query(
        `INSERT INTO config_revisions (
           deployment_id, community_id, config_revision, block_number, block_hash, tx_hash,
           tx_index, log_index, publisher, controller, origin_url, origin_sha256,
           manifest_uri, manifest_sha256, raw_manifest_bytes, validation_state
         ) VALUES ($1,$2,1,$3,$4,$5,0,0,$6,$7,'https://community-a.example.invalid',$8,'ipfs://bafy1',$9,'\\x7b7d','ok')`,
        [dep.deploymentId, COMMUNITY_A, String(baseB), hb(0), txOrphanPost, PUBLISHER_A, CONTROLLER_A, sha256Hex("https://community-a.example.invalid"), CONFIG_HASH_A],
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
    assert.equal(replacedHydr.displayedRev, 1n);
    assert.equal(replacedHydr.recoveryState, "ok");

    // R5 High 4: Orphaned relist rollback restores surviving delist & revision so a different canonical event
    // at the same listing_revision (4) succeeds cleanly after recovery!
    const txDelist3B = `0x${"d".repeat(63)}3` as Hex;
    const txRelist4B = `0x${"d".repeat(63)}4` as Hex;
    const h6Replacement = `0x${"4".repeat(62)}06` as Hex;
    const txReplacement4B = `0x${"d".repeat(63)}5` as Hex;
    await pool.query(`DELETE FROM scan_ranges WHERE deployment_id = $1`, [dep6343.deploymentId]);
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count)
       VALUES
         ($1,$2,$3,$4,$5,$6,1),
         ($1,$2,$7,$7,$8,$8,1),
         ($1,$9,$10,$4,$11,$6,0),
         ($1,$9,$7,$7,$8,$8,0)`,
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
         ($1,$2,$3,$4,0,$5,$6,0,$7,'[]'::jsonb,'0x',TRUE),
         ($1,$2,$8,$9,0,$10,$3,0,$7,'[]'::jsonb,'0x',TRUE)`,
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
      ],
    );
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

    // Crossing-range rollback rewinds to proven contiguous coverage baseB+2.
    await pool.query(`DELETE FROM scan_ranges WHERE deployment_id = $1`, [dep6343.deploymentId]);
    await pool.query(
      `INSERT INTO scan_ranges (deployment_id, contract_address, from_block, to_block, from_block_hash, to_block_hash, log_count)
       VALUES
         ($1,$2,$3,$4,$5,$6,0),
         ($1,$2,$7,$8,$9,$10,0),
         ($1,$11,$12,$4,$13,$6,0),
         ($1,$11,$7,$8,$9,$10,0)`,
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
  });
});
