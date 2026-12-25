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
  buildLiveUrl,
  buildPracticeUrls,
  buildSongUrl,
  buildVideoUrl,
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
  applyDiscoveryDeltaChain,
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
const AUTHOR_A = `0x${"5".repeat(64)}` as Hex;
const CONTROLLER_A = `0x${"9".repeat(40)}` as Address;
const PUBLISHER_A = `0x${"8".repeat(40)}` as Address;

const NOW_MS = 1_766_660_405_000;
const GEN_1 = "b9f44d0e-3f47-4a38-8d2e-9b4f1b0a1c7d";
const GEN_2 = "c8e55e1f-4a58-4b49-9e3f-0c5a2c1b2d8e";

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
  // Blocking 5: refuse unqualified DB targets and missing opt-in; prove per-run schema cleanup preserves public tables.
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

  // Verify pool search_path is locked to the unique schema and closing a separate isolated schema removes only itself.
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
    // Medium 12: escaped duplicate keys, invalid UTF-8 bytes, malformed escapes, and pre-parsed objects fail with AggregateError.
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

    // Medium 13: exact pirate-operators/packages/community/public-report.ts parity fixtures.
    assert.equal(
      normalizePublicReportUrl("https://Community-A.Example.Invalid/report/abuse"),
      "https://community-a.example.invalid/report/abuse",
    );
    assert.equal(
      normalizePublicReportUrl("https://Example.Invalid"),
      "https://example.invalid/",
    );
    assert.equal(
      normalizePublicReportUrl("https://example.invalid:443/report"),
      "https://example.invalid/report",
    );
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

    // Community egress origin requires canonical lowercase HTTPS on default port 443.
    assert.equal(
      requireCanonicalHttpsOrigin("https://community-a.example.invalid"),
      "https://community-a.example.invalid",
    );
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

    // High 10: production registry rejects enabled 4326, misclassified isTestnet/networkLabel, and relaxed freshness ceilings.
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
    assert.throws(
      () =>
        parseDeploymentRegistry(
          encodeWire({
            schema: rawObj.schema,
            deployments: [{ ...rawObj.deployments[0], maxSafeBlockAgeSeconds: 601 }],
          }),
        ),
      (err: unknown) => err instanceof AggregateError && err.code === "invalid_integer",
    );
    assert.throws(
      () =>
        parseDeploymentRegistry(
          encodeWire({
            schema: rawObj.schema,
            deployments: [{ ...rawObj.deployments[0], maxWatcherStaleSeconds: 31 }],
          }),
        ),
      (err: unknown) => err instanceof AggregateError && err.code === "invalid_integer",
    );
    assert.throws(
      () =>
        parseDeploymentRegistry(
          encodeWire({
            schema: rawObj.schema,
            deployments: [{ ...rawObj.deployments[0], maxLocalGrantAgeSeconds: 31 }],
          }),
        ),
      (err: unknown) => err instanceof AggregateError && err.code === "invalid_integer",
    );

    // Frozen SPEC.md cryptographic derivations + startup pin check.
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

    // Readmitting with conflicting immutable pins freezes the deployment.
    await admitDeployment(pool, dep6343);
    await admitDeployment(pool, dep4326Test);
    const drifted: AdmittedDeploymentConfig = {
      ...dep6343,
      posts: { ...dep6343.posts, address: CONTROLLER_A },
    };
    await assert.rejects(
      () => admitDeployment(pool, drifted),
      (err: unknown) => err instanceof AggregateError && err.code === "deployment_pin_mismatch",
    );
    const frozen = await pool.query<{ freeze_reason: string | null }>(
      `SELECT freeze_reason FROM deployments WHERE deployment_id = $1`,
      [dep6343.deploymentId],
    );
    assert.equal(frozen.rows[0]?.freeze_reason, "deployment_pin_mismatch");
    await pool.query(`UPDATE deployments SET freeze_reason = NULL WHERE deployment_id = $1`, [dep6343.deploymentId]);
  });

  await t.test("2. SQL constraints, exact per-hold canonical resolution, failed publication rollback, and blob digest FK", async () => {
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
    for (let b = 100; b <= 105; b++) {
      await pool.query(
        `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp)
         VALUES ($1,$2,$3,$4,$5)`,
        [dep6343.deploymentId, b, h(b), b === 100 ? `0x${"0".repeat(64)}` : h(b - 1), 1_766_660_300 + b],
      );
    }
    await pool.query(
      `UPDATE deployments SET scanned_block = 105, scanned_block_hash = $2 WHERE deployment_id = $1`,
      [dep6343.deploymentId, h(105)],
    );
    const txApplied = `0x${"9".repeat(64)}` as Hex;
    await pool.query(
      `INSERT INTO raw_logs (deployment_id, contract_address, block_hash, tx_hash, log_index, block_number, parent_hash, tx_index, topic0, topics_json, data_hex)
       VALUES ($1,$2,$3,$4,0,105,$5,0,$6,'[]'::jsonb,'0x')`,
      [dep6343.deploymentId, dep6343.directory.address, h(105), txApplied, h(104), `0x${"a".repeat(64)}`],
    );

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

    // Reject clearing a block-105 hold with safe block 101.
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: dep6343.deploymentId,
          safeBlockNumber: 101n,
          safeBlockHash: h(101),
          resolutions: [{ holdId: holdOrphan.holdId, outcome: "orphaned" }],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "hold_ahead_of_safe_block",
    );

    // Blocking 3 failed publication: resolution #1 is valid, resolution #2 uses wrong log_identity -> atomic rollback leaves served_block AND hold #1 untouched!
    await assert.rejects(
      () =>
        publishSafeStateAndResolveHolds(pool, {
          deploymentId: dep6343.deploymentId,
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
            {
              holdId: holdUnresolved.holdId,
              outcome: "applied",
              contractAddress: dep6343.directory.address,
              txHash: txApplied, // does not match unresolved:1!
              logIndex: 0,
            },
          ],
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "hold_log_identity_mismatch",
    );
    const depAfterFail = await pool.query<{ served_block: string | null }>(
      `SELECT served_block FROM deployments WHERE deployment_id = $1`,
      [dep6343.deploymentId],
    );
    assert.equal(depAfterFail.rows[0]?.served_block, null, "Failed publication must roll back served_block");
    const activeAfterFail = await pool.query(
      `SELECT 1 FROM adverse_holds WHERE deployment_id = $1 AND cleared_at IS NULL`,
      [dep6343.deploymentId],
    );
    assert.equal(activeAfterFail.rowCount, 3, "Failed publication must leave all holds active");

    // Mixed outcomes at block 105: applied + orphaned clear cleanly while unresolved stays active.
    const published = await publishSafeStateAndResolveHolds(pool, {
      deploymentId: dep6343.deploymentId,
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
        { holdId: holdOrphan.holdId, outcome: "orphaned" },
      ],
    });
    assert.equal(published.resolvedCount, 2);

    const stillActive = await pool.query<{ hold_id: string }>(
      `SELECT hold_id FROM adverse_holds WHERE deployment_id = $1 AND cleared_at IS NULL`,
      [dep6343.deploymentId],
    );
    assert.deepEqual(
      stillActive.rows.map((r) => r.hold_id),
      [holdUnresolved.holdId],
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

  await t.test("3. Snapshot paging/races, 201-event immediate-negative deltas, rotation, rebinding, and cross-deployment isolation", async () => {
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

    const makeSongWire = (postId: Hex, songKey: Hex, expiresAtMs: number | null = null) => ({
      postId,
      songKey,
      kind: "song" as const,
      chainRevision: "1",
      manifestSha256: MANIFEST_HASH_SONG,
      visible: true,
      withdrawn: false,
      lostFiles: false,
      catalogState: "published" as const,
      titleOverride: null,
      artistOverride: "Ensemble One",
      hasArtwork: true,
      artworkSha256: ARTWORK_HASH_SONG,
      approvedForDisplay: true,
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

    // Medium 12 & High 6/7 wire rejections: non-v4 generation, future issuedAtMs, wrong array types when complete=false, empty non-terminal snapshot & delta.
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
          encodeWire({
            schema: "pirate.community-discovery/1",
            mode: "snapshot",
            binding: wireBindingOf(b6343),
            generation: GEN_1,
            snapshotId: "snap-empty-nonterm",
            baseSeq: "1",
            headSeq: "1",
            compactionFloorSeq: "0",
            responseVersion: "1",
            offset: 0,
            totalCount: 1,
            issuedAtMs: NOW_MS,
            expiresAtMs: NOW_MS + 30_000,
            complete: false,
            nextCursor: "c1",
            features: null,
            communityDisplay: null,
            posts: [],
            livePostsComplete: false,
            livePosts: [],
            openDrawsComplete: false,
            openDraws: [],
          }),
          { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
        ),
      (err: unknown) => err instanceof AggregateError && err.code === "empty_nonterminal_snapshot_page",
    );

    // High 7: Snapshot consistency checks (changed totalCount, reversed page boundaries, conflicting kinds sharing postId, expiry, duplicate terminal).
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

    // 7a. Changed totalCount rejected.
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
    await assert.rejects(
      () => stageDiscoverySnapshotPage(pool, badTotal),
      (err: unknown) => err instanceof AggregateError && err.code === "snapshot_total_count_changed",
    );

    // 7b. Reversed cross-page boundary order rejected (song:0x66... < last key song:0xaa...).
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
    await assert.rejects(
      () => stageDiscoverySnapshotPage(pool, reversedOrder),
      (err: unknown) => err instanceof AggregateError && err.code === "snapshot_cross_page_order_violation",
    );

    // 7c. Conflicting kinds sharing the exact same postId across pages (song:SONG_POST_A on page 0, video:SONG_POST_A on page 1) rejected!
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
    await assert.rejects(
      () => stageDiscoverySnapshotPage(pool, conflictingKind),
      (err: unknown) => err instanceof AggregateError && err.code === "duplicate_snapshot_post_id",
    );

    // 7d. Valid terminal page 1 + reject duplicate terminal page.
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
    await assert.rejects(
      () => stageDiscoverySnapshotPage(pool, p1),
      (err: unknown) => err instanceof AggregateError && err.code === "duplicate_terminal_snapshot_page",
    );

    // 7e. Expired 60-second snapshot window rejected and retires only its own rows.
    const expiringSnap0 = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_1,
        snapshotId: "snap-expiring",
        baseSeq: "4821",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9001",
        offset: 0,
        totalCount: 2,
        issuedAtMs: NOW_MS - 3000,
        expiresAtMs: NOW_MS + 27_000,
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
      { expectedBinding: b6343, receivedAtMs: NOW_MS - 2000, expectedOffset: 0 },
    );
    assert.equal(expiringSnap0.mode, "snapshot");
    const { attemptId: expAttemptId } = await stageDiscoverySnapshotPage(pool, expiringSnap0);
    const expiringSnap1 = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_1,
        snapshotId: "snap-expiring",
        baseSeq: "4821",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9002",
        offset: 1,
        totalCount: 2,
        issuedAtMs: NOW_MS + 59_000,
        expiresAtMs: NOW_MS + 89_000,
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
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 60_000, expectedOffset: 1 },
    );
    assert.equal(expiringSnap1.mode, "snapshot");
    await assert.rejects(
      () => stageDiscoverySnapshotPage(pool, expiringSnap1),
      (err: unknown) => err instanceof AggregateError && err.code === "snapshot_expired",
    );
    assert.equal((await pool.query(`SELECT 1 FROM staged_local_overlays WHERE attempt_id = $1`, [expAttemptId])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM staged_local_overlays WHERE attempt_id = $1`, [attemptId])).rowCount, 3, "Other attempt's staged rows must stay intact");

    // Blocking 1 case A: empty catch-up claiming headSeq 4821 (< snapshot headSeq 4822) rejected.
    const regressedCatchup = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "4821",
        seq: "4821",
        headSeq: "4821",
        compactionFloorSeq: "4000",
        responseVersion: "9003",
        issuedAtMs: NOW_MS - 1000,
        expiresAtMs: NOW_MS + 29_000,
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await assert.rejects(
      () => commitSnapshotAttemptWithDeltaChain(pool, { attemptId, deltaPages: [regressedCatchup], nowMs: NOW_MS }),
      (err: unknown) => err instanceof AggregateError && err.code === "delta_head_regressed",
    );

    // Real catch-up reaching headSeq 4822 withdraws SONG_POST_B and publishes Live + openDraw.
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
        events: [
          { seq: "4822", type: "post_removed", kind: "song", postId: SONG_POST_B, reasonCode: "withdrawn" },
        ],
        livePostsComplete: true,
        livePosts: [
          {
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
          },
        ],
        openDrawsComplete: true,
        openDraws: [
          {
            postId: SONG_POST_A,
            songKey: EXPECTED_SONG_KEY_A,
            activity: "karaoke",
            mode: "quicknet-6343",
            practiceOnly: true,
            opensAtMs: NOW_MS - 3_600_000,
            cutoffAtMs: NOW_MS + 3_600_000,
          },
        ],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await commitSnapshotAttemptWithDeltaChain(pool, { attemptId, deltaPages: [goodCatchup], nowMs: NOW_MS });

    // Medium 14 & High 11: verify Live + openDraw ARE present before clearing, and draw grant is capped by song expiry.
    assert.equal((await pool.query(`SELECT 1 FROM community_live_cards WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 1);
    const drawBefore = await pool.query<{ grant_expires_at_ms: string }>(
      `SELECT grant_expires_at_ms FROM community_open_draws WHERE deployment_id = $1`,
      [dep6343.deploymentId],
    );
    assert.equal(drawBefore.rowCount, 1);
    assert.equal(Number(drawBefore.rows[0]!.grant_expires_at_ms), NOW_MS + 20_000);

    // High 6: 201-event multi-page delta via stageDiscoveryDeltaPage:
    // Page 1 (200 events, hasMore=true) removes EXPECTED_VIDEO_ID_A, adds positive SONG_POST_C, and sends incomplete Live/openDraws.
    // BEFORE page 2 arrives: negative evidence (video removed, Live & draws cleared) is ALREADY applied,
    // while positive SONG_POST_C is NOT YET published and active_seq/grant_expires_at_ms have NOT advanced!
    const events200 = [
      { seq: "4823", type: "post_removed", kind: "video", postId: EXPECTED_VIDEO_ID_A, reasonCode: "withdrawn" },
      { seq: "4824", type: "post_upsert", ...makeSongWire(SONG_POST_C, songKeyC) },
      ...Array.from({ length: 198 }, (_, i) => ({
        seq: String(4825 + i),
        type: "meta_replaced",
        features,
        communityDisplay: display,
      })),
    ];
    const dPage1 = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "4822",
        seq: "5022",
        headSeq: "5023",
        compactionFloorSeq: "4000",
        responseVersion: "9004",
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

    const grantBeforePage1 = Number(
      (await pool.query<{ grant_expires_at_ms: string }>(`SELECT grant_expires_at_ms FROM community_discovery_state WHERE deployment_id = $1`, [dep6343.deploymentId])).rows[0]!.grant_expires_at_ms,
    );
    const step1 = await stageDiscoveryDeltaPage(pool, { page: dPage1, nowMs: NOW_MS });
    assert.equal(step1.committed, false);
    assert.equal(
      (await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, EXPECTED_VIDEO_ID_A])).rowCount,
      0,
      "Immediate removal on non-terminal delta page must apply immediately",
    );
    assert.equal(
      (await pool.query(`SELECT 1 FROM community_live_cards WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount,
      0,
      "Incomplete Live set on non-terminal delta page must clear immediately",
    );
    assert.equal(
      (await pool.query(`SELECT 1 FROM community_open_draws WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount,
      0,
      "Incomplete openDraws set on non-terminal delta page must clear immediately",
    );
    assert.equal(
      (await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_C])).rowCount,
      0,
      "Positive upsert on non-terminal delta page must NOT publish before tail",
    );
    const stateMidChain = await pool.query<{ active_seq: string; grant_expires_at_ms: string }>(
      `SELECT active_seq, grant_expires_at_ms FROM community_discovery_state WHERE deployment_id = $1`,
      [dep6343.deploymentId],
    );
    assert.equal(stateMidChain.rows[0]!.active_seq, "4822");
    assert.equal(Number(stateMidChain.rows[0]!.grant_expires_at_ms), grantBeforePage1);

    // High 6: gap and repeat continuations against step1.chainId are rejected.
    const gapPage = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "5023",
        seq: "5024",
        headSeq: "5024",
        compactionFloorSeq: "4000",
        responseVersion: "9005",
        hasMore: false,
        events: [{ seq: "5024", type: "meta_replaced", features, communityDisplay: display }],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await assert.rejects(
      () => stageDiscoveryDeltaPage(pool, { page: gapPage, chainId: step1.chainId, nowMs: NOW_MS }),
      (err: unknown) => err instanceof AggregateError && err.code === "delta_chain_gap",
    );
    const repeatPage = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "4822",
        seq: "5022",
        headSeq: "5023",
        compactionFloorSeq: "4000",
        responseVersion: "9005",
        hasMore: true,
        features: null,
        communityDisplay: null,
        events: events200,
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await assert.rejects(
      () => stageDiscoveryDeltaPage(pool, { page: repeatPage, chainId: step1.chainId, nowMs: NOW_MS }),
      (err: unknown) => err instanceof AggregateError && err.code === "delta_chain_gap",
    );

    // Caught-up tail page 2 (event 201) commits and publishes SONG_POST_C.
    const dPage2 = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "5022",
        seq: "5023",
        headSeq: "5023",
        compactionFloorSeq: "4000",
        responseVersion: "9005",
        hasMore: false,
        events: [{ seq: "5023", type: "meta_replaced", features, communityDisplay: display }],
        livePostsComplete: false,
        livePosts: [],
        openDrawsComplete: false,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    const step2 = await stageDiscoveryDeltaPage(pool, { page: dPage2, chainId: step1.chainId, nowMs: NOW_MS });
    assert.equal(step2.committed, true);
    assert.equal(
      (await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1 AND post_id = $2`, [dep6343.deploymentId, SONG_POST_C])).rowCount,
      1,
      "Positive upsert must publish once caught-up tail commits",
    );

    // Blocking 1 case B: delayed snapshot attempt at responseVersion 9004 cannot replace already-accepted 9005.
    const delayedSnap = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_1,
        snapshotId: "snap-delayed",
        baseSeq: "5023",
        headSeq: "5023",
        compactionFloorSeq: "4000",
        responseVersion: "9003",
        offset: 0,
        totalCount: 0,
        issuedAtMs: NOW_MS,
        expiresAtMs: NOW_MS + 30_000,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    );
    assert.equal(delayedSnap.mode, "snapshot");
    const { attemptId: delayedAttempt } = await stageDiscoverySnapshotPage(pool, delayedSnap);
    const staleCatchup = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "5023",
        seq: "5023",
        headSeq: "5023",
        compactionFloorSeq: "4000",
        responseVersion: "9004",
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await assert.rejects(
      () => commitSnapshotAttemptWithDeltaChain(pool, { attemptId: delayedAttempt, deltaPages: [staleCatchup], nowMs: NOW_MS }),
      (err: unknown) => err instanceof AggregateError && err.code === "stale_response_version",
    );

    // High 6: mid-run compaction revokes active state and retires open delta chain.
    const compactPage1 = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "5023",
        seq: "5024",
        headSeq: "5030",
        compactionFloorSeq: "4000",
        responseVersion: "9006",
        hasMore: true,
        features: null,
        communityDisplay: null,
        events: [{ seq: "5024", type: "meta_replaced", features, communityDisplay: display }],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    const compactStep1 = await stageDiscoveryDeltaPage(pool, { page: compactPage1, nowMs: NOW_MS });
    const compactedPage2 = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        since: "5028",
        seq: "5030",
        headSeq: "5030",
        compactionFloorSeq: "5028", // compacted past 5024!
        responseVersion: "9007",
        hasMore: false,
        events: [
          { seq: "5029", type: "meta_replaced", features, communityDisplay: display },
          { seq: "5030", type: "meta_replaced", features, communityDisplay: display },
        ],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await assert.rejects(
      () => stageDiscoveryDeltaPage(pool, { page: compactedPage2, chainId: compactStep1.chainId, nowMs: NOW_MS }),
      (err: unknown) => err instanceof AggregateError && err.code === "discovery_resync_required",
    );
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);

    // Blocking 1 rotated generation: GEN_1 -> GEN_2 replaces overlays & old authors, retires GEN_1, and late GEN_1 delta/snapshot cannot wipe GEN_2!
    await pool.query(
      `INSERT INTO community_authors (deployment_id, community_id, author_id, bound_generation, display_name)
       VALUES ($1,$2,$3,$4,'Old Author')`,
      [dep6343.deploymentId, COMMUNITY_A, AUTHOR_A, GEN_1],
    );
    const gen2Snap = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_2,
        snapshotId: "snap-gen2",
        baseSeq: "1",
        headSeq: "1",
        compactionFloorSeq: "0",
        responseVersion: "1", // resets cleanly on new generation!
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
    assert.equal(gen2Snap.mode, "snapshot");
    const { attemptId: gen2Attempt } = await stageDiscoverySnapshotPage(pool, gen2Snap);
    const gen2Catchup = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        generation: GEN_2,
        since: "1",
        seq: "1",
        headSeq: "1",
        compactionFloorSeq: "0",
        responseVersion: "2",
        issuedAtMs: NOW_MS + 200,
        expiresAtMs: NOW_MS + 30_200,
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 200, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await commitSnapshotAttemptWithDeltaChain(pool, { attemptId: gen2Attempt, deltaPages: [gen2Catchup], nowMs: NOW_MS + 200 });

    assert.equal((await pool.query(`SELECT 1 FROM community_authors WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0, "Old-generation authors must be purged on rotation");
    // Late GEN_1 delta must fail with stale_generation WITHOUT revoking GEN_2!
    const lateGen1Delta = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        generation: GEN_1,
        since: "5023",
        seq: "5023",
        headSeq: "5023",
        compactionFloorSeq: "4000",
        responseVersion: "9099",
        issuedAtMs: NOW_MS + 300,
        expiresAtMs: NOW_MS + 30_300,
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 300, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await assert.rejects(
      () => applyDiscoveryDeltaChain(pool, { deltaPages: [lateGen1Delta], nowMs: NOW_MS + 300 }),
      (err: unknown) => err instanceof AggregateError && err.code === "stale_generation",
    );
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 1, "GEN_2 state must survive late GEN_1 error");

    // Blocking 2 & Medium 14: store identical (COMMUNITY_A, SONG_POST_A) on isolated 4326 fixture,
    // prove cross-deployment mix-up (4326-validated response into 6343 attempt) is rejected, and 6343 rebind leaves 4326 intact!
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
    const catchup4326 = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        binding: wireBindingOf(b4326),
        generation: GEN_2,
        since: "10",
        seq: "10",
        headSeq: "10",
        compactionFloorSeq: "0",
        responseVersion: "2",
      }),
      { expectedBinding: b4326, receivedAtMs: NOW_MS, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;

    // Cross-deployment mix-up: try committing 4326-validated delta against a 6343 snapshot attempt!
    const snap6343Open = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343),
        generation: GEN_2,
        snapshotId: "snap-6343-mix",
        baseSeq: "10",
        headSeq: "10",
        compactionFloorSeq: "0",
        responseVersion: "10",
        offset: 0,
        totalCount: 0,
        issuedAtMs: NOW_MS + 300,
        expiresAtMs: NOW_MS + 30_300,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 300, expectedOffset: 0 },
    );
    assert.equal(snap6343Open.mode, "snapshot");
    const { attemptId: att6343Mix } = await stageDiscoverySnapshotPage(pool, snap6343Open);
    await assert.rejects(
      () => commitSnapshotAttemptWithDeltaChain(pool, { attemptId: att6343Mix, deltaPages: [catchup4326], nowMs: NOW_MS + 300 }),
      (err: unknown) => err instanceof AggregateError && err.code === "attempt_binding_mismatch",
    );

    // Commit 4326 normally.
    await commitSnapshotAttemptWithDeltaChain(pool, { attemptId: att4326, deltaPages: [catchup4326], nowMs: NOW_MS });

    // Rebind 6343 between validation and commit -> commits invalidation on 6343 ONLY; 4326 stays untouched!
    const preRebindDelta = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        generation: GEN_2,
        since: "1",
        seq: "1",
        headSeq: "1",
        compactionFloorSeq: "0",
        responseVersion: "3",
        issuedAtMs: NOW_MS + 400,
        expiresAtMs: NOW_MS + 30_400,
      }),
      { expectedBinding: b6343, receivedAtMs: NOW_MS + 400, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await pool.query(
      `UPDATE communities SET config_sha256 = $3 WHERE deployment_id = $1 AND community_id = $2`,
      [dep6343.deploymentId, COMMUNITY_A, CONFIG_HASH_B],
    );
    await assert.rejects(
      () => applyDiscoveryDeltaChain(pool, { deltaPages: [preRebindDelta], nowMs: NOW_MS + 400 }),
      (err: unknown) => err instanceof AggregateError && err.code === "binding_changed",
    );
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1`, [dep4326Test.deploymentId])).rowCount, 1);

    // Re-sync 6343 on new CONFIG_HASH_B, then fire late stale error from OLD CONFIG_HASH_A -> newer 6343 state MUST stay protected!
    const b6343New = makeBinding(dep6343, 0n, CONFIG_HASH_B);
    const snap6343Rebound = validateDiscoveryResponse(
      encodeWire({
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBindingOf(b6343New),
        generation: GEN_2,
        snapshotId: "snap-rebound",
        baseSeq: "2",
        headSeq: "2",
        compactionFloorSeq: "0",
        responseVersion: "20",
        offset: 0,
        totalCount: 1,
        issuedAtMs: NOW_MS + 500,
        expiresAtMs: NOW_MS + 30_500,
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
      { expectedBinding: b6343New, receivedAtMs: NOW_MS + 500, expectedOffset: 0 },
    );
    assert.equal(snap6343Rebound.mode, "snapshot");
    const { attemptId: reboundAtt } = await stageDiscoverySnapshotPage(pool, snap6343Rebound);
    const reboundCatchup = validateDiscoveryResponse(
      encodeWire({
        ...baseDelta,
        binding: wireBindingOf(b6343New),
        generation: GEN_2,
        since: "2",
        seq: "2",
        headSeq: "2",
        compactionFloorSeq: "0",
        responseVersion: "21",
        issuedAtMs: NOW_MS + 500,
        expiresAtMs: NOW_MS + 30_500,
      }),
      { expectedBinding: b6343New, receivedAtMs: NOW_MS + 500, expectedOffset: 0 },
    ) as ValidatedDeltaResponse;
    await commitSnapshotAttemptWithDeltaChain(pool, { attemptId: reboundAtt, deltaPages: [reboundCatchup], nowMs: NOW_MS + 500 });

    // Late delta validated for old CONFIG_HASH_A fails with binding_changed WITHOUT wiping the newly synced CONFIG_HASH_B state!
    await assert.rejects(
      () => applyDiscoveryDeltaChain(pool, { deltaPages: [preRebindDelta], nowMs: NOW_MS + 600 }),
      (err: unknown) => err instanceof AggregateError && err.code === "binding_changed",
    );
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 1);

    // Late invalidation naming old generation on 4326 is ignored.
    const lateInv = await invalidateCommunityDiscovery(pool, {
      deploymentId: dep4326Test.deploymentId,
      communityId: COMMUNITY_A,
      expectedGeneration: GEN_1,
      reason: "late_error",
    });
    assert.equal(lateInv.invalidated, false);
  });

  await t.test("4. Proof bounds, badge expiry, strict video edition/backing cap, Live/draw lifetime, and lagging-head + crossing-range reorg rollback", async () => {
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

    // High 9 fixed-clock boundaries: gen 0, invalidatedAtSec cutoff, future observation, 30d/24h maxima, controller/origin mismatch.
    assert.equal(
      evaluateCommunityEligibility({
        ...baseCommInput,
        web2Authority: { generation: 0n, invalidatedAtSec: 0 },
        web2Proof: { ...validWeb2, acceptedGeneration: 0n },
        hnsProof: { ...validHns, verifiedAtBlock: false },
      }).status,
      "ineligible",
    );
    assert.equal(
      evaluateCommunityEligibility({
        ...baseCommInput,
        web2Authority: { generation: 2n, invalidatedAtSec: nowSec - 100 },
        web2Proof: { ...validWeb2, acceptedGeneration: 2n, observedAtSec: nowSec - 100 }, // == invalidatedAtSec rejected
        hnsProof: { ...validHns, verifiedAtBlock: false },
      }).status,
      "ineligible",
    );
    assert.equal(
      evaluateCommunityEligibility({
        ...baseCommInput,
        web2Authority: { generation: 2n, invalidatedAtSec: nowSec - 101 },
        web2Proof: { ...validWeb2, acceptedGeneration: 2n, observedAtSec: nowSec - 100 }, // > invalidatedAtSec accepted
        hnsProof: { ...validHns, verifiedAtBlock: false },
      }).status,
      "eligible_https",
    );
    assert.equal(
      evaluateCommunityEligibility({
        ...baseCommInput,
        web2Proof: { ...validWeb2, observedAtSec: nowSec - 10, validUntilSec: nowSec - 10 + MAX_WEB2_PROOF_AGE_SEC + 1 },
        hnsProof: { ...validHns, observedAtSec: nowSec + 1, validUntilSec: nowSec + MAX_HNS_PROOF_AGE_SEC },
      }).status,
      "ineligible",
    );
    assert.equal(
      evaluateCommunityEligibility({
        ...baseCommInput,
        web2Proof: { ...validWeb2, boundOriginRevision: 2n },
        hnsProof: { ...validHns, validUntilSec: validHns.observedAtSec + MAX_HNS_PROOF_AGE_SEC + 1 },
      }).status,
      "ineligible",
    );

    // High 9 dual-badge: HNS expires in 1 s while Web2 lasts 1000 s. Community deadline refreshes at +1 s; advancing clock drops HNS while keeping eligible_https!
    const dualBadge = evaluateCommunityEligibility(baseCommInput);
    assert.equal(dualBadge.status, "eligible_https");
    assert.equal(dualBadge.hnsValid, true);
    assert.equal(dualBadge.web2Valid, true);
    assert.equal(dualBadge.deadlineMs, (nowSec + 1) * 1000);
    assert.equal(dualBadge.nextChangeAtMs, (nowSec + 1) * 1000);
    assert.ok(dualBadge.httpsDeadlineMs! > dualBadge.deadlineMs!);

    const afterHnsExpiry = evaluateCommunityEligibility({ ...baseCommInput, nowMs: (nowSec + 1) * 1000 });
    assert.equal(afterHnsExpiry.status, "eligible_https");
    assert.equal(afterHnsExpiry.hnsValid, false);
    assert.equal(afterHnsExpiry.web2Valid, true);

    const afterWeb2Expiry = evaluateCommunityEligibility({
      ...baseCommInput,
      web2Proof: { ...validWeb2, validUntilSec: nowSec }, // expired now
      hnsProof: { ...validHns, validUntilSec: nowSec + 500 },
    });
    assert.equal(afterWeb2Expiry.status, "bare_directory_only");
    assert.equal(afterWeb2Expiry.httpsVerified, false);
    assert.equal(afterWeb2Expiry.httpsDeadlineMs, null);

    // High 8: strict video eligibility with features.videos=true (rev 1 unrated + backing song exact ref + 1s backing deadline cap).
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
    assert.equal(okVideo.deadlineMs, NOW_MS + 1_000, "Backing song 1 s deadline must cap video");
    assert.equal(evaluatePostVisibility({ ...baseVideoInput, chainLatestRev: 2n }).visible, false);
    assert.equal(evaluatePostVisibility({ ...baseVideoInput, displayedRev: 2n, overlayChainRev: 2n, chainLatestRev: 2n }).visible, false);
    assert.equal(evaluatePostVisibility({ ...baseVideoInput, rating: "adult" }).visible, false);
    assert.equal(evaluatePostVisibility({ ...baseVideoInput, videoUuid: VIDEO_UUID_OTHER }).visible, false);
    assert.equal(evaluatePostVisibility({ ...baseVideoInput, backingSong: { ...backingSong, revision: 2n } }).visible, false);
    assert.equal(evaluatePostVisibility({ ...baseVideoInput, features: { ...featuresOn, videos: false } }).visible, false);

    // High 11: Live replay loss & draw cutoff expire without another poll; ordinary Karaoke survives draw closure; mismatched decision cannot build links.
    const livePath = "/posts/live-1766659800-a1b2c3d4/";
    const liveInput = {
      deploymentId: dep6343.deploymentId,
      communityId: COMMUNITY_A,
      postId: LIVE_POST_A,
      postPath: livePath,
      community: dualBadge,
      activeGeneration: GEN_1,
      cardGeneration: GEN_1,
      features: featuresOn,
      grantExpiresAtMs: NOW_MS + 20_000,
      state: "ended" as const,
      replayState: "available" as const,
      replayUntilMs: NOW_MS + 100_000,
      replayLostAtMs: NOW_MS + 5_000,
      hasLiveHideOverride: false,
      nowMs: NOW_MS,
    };
    const linkCtx = {
      deploymentId: dep6343.deploymentId,
      canonicalOrigin: "https://community-a.example.invalid",
      httpsVerified: true,
      chainId: 6343,
      postsAddress: dep6343.posts.address,
      communityId: COMMUNITY_A,
      features: featuresOn,
    };
    const liveActive = evaluateLiveVisibility(liveInput);
    assert.equal(liveActive.visible, true);
    assert.equal(buildLiveUrl(linkCtx, LIVE_POST_A, livePath, liveActive, NOW_MS), `https://community-a.example.invalid${livePath}`);
    // Without another poll, at replayLostAtMs both evaluateLiveVisibility AND buildLiveUrl close!
    assert.equal(evaluateLiveVisibility({ ...liveInput, nowMs: NOW_MS + 5_000 }).visible, false);
    assert.equal(buildLiveUrl(linkCtx, LIVE_POST_A, livePath, liveActive, NOW_MS + 5_000), null);
    assert.equal(buildVideoUrl(linkCtx, EXPECTED_VIDEO_ID_A, VIDEO_UUID_A, okVideo, NOW_MS), `https://community-a.example.invalid/#video-${VIDEO_UUID_A}`);
    assert.equal(buildVideoUrl(linkCtx, SONG_POST_A, VIDEO_UUID_A, okVideo, NOW_MS), null, "Decision for another post must not build URL");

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
    const urlsOpen = buildPracticeUrls(linkCtx, {
      postId: SONG_POST_A,
      songDecision: songDec,
      catalogState: "published",
      activities: { study: true, karaoke: true, dance: true },
      drawDecision: openDraw,
      nowMs: NOW_MS,
    });
    assert.equal(urlsOpen.rewardPillUrl, `https://community-a.example.invalid/?sing=${SONG_POST_A}`);
    // At exclusive cutoffAtMs (without another poll): reward pill closes, ordinary Karaoke survives!
    const closedDraw = evaluateOpenDrawVisibility({ ...drawBase, nowMs: NOW_MS + 1_000 });
    assert.equal(closedDraw.visible, false);
    const urlsClosed = buildPracticeUrls(linkCtx, {
      postId: SONG_POST_A,
      songDecision: songDec,
      catalogState: "published",
      activities: { study: true, karaoke: true, dance: true },
      drawDecision: openDraw, // even passing previously computed openDraw expires at cutoffAtMs!
      nowMs: NOW_MS + 1_000,
    });
    assert.equal(urlsClosed.karaokeUrl, `https://community-a.example.invalid/?sing=${SONG_POST_A}`);
    assert.equal(urlsClosed.rewardPillUrl, null);
    // Reject draw on non-6343 or before opensAtMs.
    assert.equal(evaluateOpenDrawVisibility({ ...drawBase, chainId: 4326, isTestnet: false }).visible, false);
    assert.equal(evaluateOpenDrawVisibility({ ...drawBase, nowMs: NOW_MS - 10_001 }).visible, false);

    // Blocking 4 & Medium 14: realistic >= posts_start_block heights + scan_ranges + cross-deployment posts on 4326!
    const baseB = 35_320_117; // exact CommunityPostsV1 deployment block on 6343
    const hb = (offset: number) => `0x${"3".repeat(62)}${offset.toString(16).padStart(2, "0")}` as Hex;
    for (let i = 0; i <= 8; i++) {
      await pool.query(
        `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp)
         VALUES ($1,$2,$3,$4,$5)`,
        [dep6343.deploymentId, baseB + i, hb(i), i === 0 ? `0x${"0".repeat(64)}` : hb(i - 1), 1_766_660_000 + i],
      );
    }
    // Non-crossing contiguous ranges: [start, baseB+6] and [baseB+7, baseB+8].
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
        dep6343.directory.deploymentBlock.toString(),
        String(baseB + 6),
        `0x${"0".repeat(64)}`,
        hb(6),
        String(baseB + 7),
        String(baseB + 8),
        hb(7),
        hb(8),
        dep6343.posts.address,
        dep6343.posts.deploymentBlock.toString(),
        hb(0),
      ],
    );
    // Lagging heads: scanned=baseB+8, reconciled=baseB+5, served=baseB+3; rollback to ancestor=baseB+6 -> reconciled stays baseB+5, served stays baseB+3!
    await pool.query(
      `UPDATE deployments
          SET scanned_block = $2, scanned_block_hash = $3,
              reconciled_block = $4, reconciled_block_hash = $5, reconciled_block_ts = $6,
              served_block = $7, served_block_hash = $8, served_block_ts = $9
        WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 8), hb(8), String(baseB + 5), hb(5), 1_766_660_005, String(baseB + 3), hb(3), 1_766_660_003],
    );
    await pool.query(
      `UPDATE tip_watcher_state SET observed_tip_block = $2, observed_tip_hash = $3, last_ok_at = now() WHERE deployment_id = $1`,
      [dep6343.deploymentId, String(baseB + 8), hb(8)],
    );
    await pool.query(
      `INSERT INTO proof_authorities (deployment_id, proof_type, verifier, generation, invalidated_at, block_number)
       VALUES ($1,'web2',$2,2,1766660000,$3)`,
      [dep6343.deploymentId, CONTROLLER_A, String(baseB + 7)],
    );

    const txOrphanPost = `0x${"f".repeat(63)}1` as Hex;
    // Seed identical (COMMUNITY_A, SONG_POST_A) on BOTH 6343 (block baseB+7, to be orphaned) AND 4326 (must survive 6343 rollback!).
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
        `INSERT INTO config_revisions (
           deployment_id, community_id, config_revision, block_number, block_hash, tx_hash,
           tx_index, log_index, publisher, controller, origin_url, origin_sha256,
           manifest_uri, manifest_sha256, raw_manifest_bytes, validation_state
         ) VALUES ($1,$2,2,$3,$4,$5,0,1,$6,$7,'https://community-a.example.invalid',$8,'ipfs://bafy2',$9,'\\x7b7d','ok')`,
        [dep.deploymentId, COMMUNITY_A, String(blk), blkHash, txOrphanPost, PUBLISHER_A, CONTROLLER_A, sha256Hex("https://community-a.example.invalid"), CONFIG_HASH_B],
      );
      await pool.query(
        `INSERT INTO publisher_revocations (deployment_id, community_id, posts_address, publisher, from_block, authorized_config_rev)
         VALUES ($1,$2,$3,$4,$5,2)`,
        [dep.deploymentId, COMMUNITY_A, dep.posts.address, PUBLISHER_A, String(blk)],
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
           ) VALUES ($1,$2,$3,$4,$5,'song',1,1,'ok',$6,0,0,1766660007)`,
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

    const rolled = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 6),
      ancestorBlockHash: hb(6),
      freezeReason: "reorg_detected",
    });
    assert.equal(rolled.scannedBlock, BigInt(baseB + 6));
    assert.equal(rolled.reconciledBlock, BigInt(baseB + 5), "Lagging reconciled_block must NOT advance");
    assert.equal(rolled.servedBlock, BigInt(baseB + 3), "Lagging served_block must NOT advance");

    // Verify derived state cleaned on 6343 while raw orphan evidence, moderation overrides, AND 4326 rows all survive!
    assert.equal((await pool.query<{ last_ok_at: Date | null }>(`SELECT last_ok_at FROM tip_watcher_state WHERE deployment_id = $1`, [dep6343.deploymentId])).rows[0]?.last_ok_at, null);
    assert.equal((await pool.query(`SELECT 1 FROM posts WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM publisher_revocations WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM proof_authorities WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 0);
    assert.equal((await pool.query(`SELECT 1 FROM raw_logs WHERE deployment_id = $1 AND block_hash = $2 AND canonical = FALSE`, [dep6343.deploymentId, hb(7)])).rowCount, 1);
    assert.equal((await pool.query(`SELECT 1 FROM moderation_overrides WHERE deployment_id = $1`, [dep6343.deploymentId])).rowCount, 2);
    assert.equal((await pool.query(`SELECT 1 FROM posts WHERE deployment_id = $1`, [dep4326Test.deploymentId])).rowCount, 1, "4326 posts must survive 6343 rollback");
    assert.equal((await pool.query(`SELECT 1 FROM community_post_overlays WHERE deployment_id = $1`, [dep4326Test.deploymentId])).rowCount, 1, "4326 overlays must survive 6343 rollback");

    // Orphan write using the NEW reconciliationVersion is STILL rejected!
    const orphanWriteNewVer = await commitFencedHydration(pool, {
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
    });
    assert.equal(orphanWriteNewVer.applied, false);

    // Same-height replacement at block baseB+7 with a new canonical header & log reuses revision 1 cleanly.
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
         ) VALUES ($1,$2,$3,$4,$5,'song',1,1,'ok',$6,0,0,1766660008)`,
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
    const goodHydration = await commitFencedHydration(pool, {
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
    assert.equal(goodHydration.applied, true);

    // Crossing-range rollback: replace ranges with [start, baseB+2] + crossing [baseB+3, baseB+6];
    // rolling back to ancestor=baseB+4 invalidates [baseB+3, baseB+6], so scanned_block MUST rewind to proven contiguous coverage baseB+2!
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
        dep6343.directory.deploymentBlock.toString(),
        String(baseB + 2),
        `0x${"0".repeat(64)}`,
        hb(2),
        String(baseB + 3),
        String(baseB + 6),
        hb(3),
        hb(6),
        dep6343.posts.address,
        dep6343.posts.deploymentBlock.toString(),
        hb(0),
      ],
    );
    const rolledCrossing = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: BigInt(baseB + 4),
      ancestorBlockHash: hb(4),
      freezeReason: "crossing_range_reorg",
    });
    assert.equal(rolledCrossing.scannedBlock, BigInt(baseB + 2), "Crossing range invalidation must rewind scanned_block to proven contiguous coverage");
    assert.equal(rolledCrossing.reconciledBlock, BigInt(baseB + 2));
    assert.equal(rolledCrossing.servedBlock, BigInt(baseB + 2));
  });
});
