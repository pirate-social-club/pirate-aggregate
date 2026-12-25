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
} from "../packages/core/discovery.ts";
import {
  buildLiveUrl,
  buildPracticeUrls,
  buildVideoUrl,
  evaluateCommunityEligibility,
  evaluatePostVisibility,
} from "../packages/core/eligibility.ts";
import {
  AggregateError,
  liveVersionOf,
  parseStrictJson,
  sha256Hex,
  songKeyOf,
  videoPostIdOf,
} from "../packages/core/identity.ts";
import {
  admitDeployment,
  applyCaughtUpDiscoveryDelta,
  applyInitialSchema,
  clearAdverseHoldsCoveredBySafeBlock,
  commitFencedHydration,
  commitStagedSnapshotWithCatchup,
  createPool,
  recordAdverseHold,
  recordModerationOverride,
  rollbackDeploymentToAncestor,
  stageDiscoverySnapshotPage,
  withTransaction,
} from "../packages/db/store.ts";

const DATABASE_URL = process.env.DATABASE_URL;
assert.ok(DATABASE_URL, "DATABASE_URL must point to PostgreSQL 17 for integration tests");

const COMMUNITY_A = `0x${"1".repeat(64)}` as Hex;
const INSTALL_A = `0x${"2".repeat(64)}` as Hex;
const CONFIG_HASH_A = `0x${"3".repeat(64)}` as Hex;
const SONG_POST_A = `0x${"a".repeat(64)}` as Hex;
const SONG_POST_B = `0x${"6".repeat(64)}` as Hex;
const VIDEO_UUID_A = "550e8400-e29b-41d4-a716-446655440000";
const EXPECTED_SONG_KEY_A = "0x1b314f4a89c1847b945863c8e37dfe08ac4c42035d2e16f0a0f9bca2a9e2bb78" as Hex;
const EXPECTED_VIDEO_ID_A = "0x2824ade8cbafc2e2e724d9b707c75867bad891855c2d7a6c282ff37310cfd31b" as Hex;
const MANIFEST_HASH_SONG = `0x${"c".repeat(64)}` as Hex;
const ARTWORK_HASH_SONG = `0x${"d".repeat(64)}` as Hex;
const MANIFEST_HASH_VIDEO = `0x${"f".repeat(64)}` as Hex;
const LIVE_POST_A = `0x${"4".repeat(64)}` as Hex;
const AUTHOR_A = `0x${"5".repeat(64)}` as Hex;
const CONTROLLER_A = `0x${"9".repeat(40)}` as Address;
const PUBLISHER_A = `0x${"8".repeat(40)}` as Address;

const NOW_MS = 1_766_660_405_000;

async function resetPublicSchema(pool: ReturnType<typeof createPool>) {
  await pool.query("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
  await applyInitialSchema(pool);
}

test("Phase 1 foundation integration suite against PostgreSQL 17", async (t) => {
  const pool = createPool(DATABASE_URL);
  t.after(async () => {
    await pool.end();
  });

  await resetPublicSchema(pool);

  const registryText = await readFile(
    new URL("../config/deployments.v1.json", import.meta.url),
    "utf8",
  );
  const registry = parseDeploymentRegistry(registryText);
  const dep6343 = registry.deployments[0] as AdmittedDeploymentConfig;
  assert.equal(dep6343.deploymentId, "megaeth-6343-v1");
  assert.equal(dep6343.enabled, true);
  assert.equal(registry.deployments[1]!.enabled, false);
  assert.equal(registry.deployments[1]!.chainId, 4326);

  await t.test("1. Exact pins, frozen cryptographic identities, and production 4326 guard", async () => {
    // Reject enabling 4326 in production registry loader.
    const bad4326 = JSON.stringify({
      schema: "pirate.aggregate-deployments/1",
      deployments: [
        {
          ...JSON.parse(registryText).deployments[0],
          deploymentId: "megaeth-4326-v1",
          chainId: 4326,
          isTestnet: false,
        },
      ],
    });
    assert.throws(
      () => parseDeploymentRegistry(bad4326),
      (err: unknown) => err instanceof AggregateError && err.code === "unauthorized_chain_enabled",
    );

    // Reject duplicate JSON keys at any depth.
    assert.throws(
      () => parseStrictJson('{"a":1,"nested":{"k":1,"k":2}}'),
      (err: unknown) => err instanceof AggregateError && err.code === "duplicate_json_key",
    );

    // Verify frozen SPEC.md synthetic songKey and video postId exact derivations.
    assert.equal(
      songKeyOf({
        chainId: 6343,
        posts: dep6343.posts.address,
        communityId: COMMUNITY_A,
        postId: SONG_POST_A,
      }),
      EXPECTED_SONG_KEY_A,
    );
    assert.equal(videoPostIdOf(COMMUNITY_A, VIDEO_UUID_A), EXPECTED_VIDEO_ID_A);

    // Verify startup pin checker accepts matching bytecode/ABI/transitions and fails closed on mismatch.
    const dirCode = "0x60016002" as Hex;
    const postsCode = "0x60036004" as Hex;
    const abiJson = '{"abi":"synthetic"}';
    const syntheticDep: AdmittedDeploymentConfig = {
      ...dep6343,
      directory: {
        ...dep6343.directory,
        runtimeHash: keccak256(dirCode),
        abiSha256: sha256Hex(abiJson),
      },
      posts: {
        ...dep6343.posts,
        runtimeHash: keccak256(postsCode),
      },
    };
    const probe = {
      getChainId: async () => 6343,
      getBlockHash: async (n: bigint) => (n === 0n ? dep6343.genesisHash : null),
      getCodeAt: async (addr: Address, block: bigint) => {
        if (addr === dep6343.directory.address) {
          return block < dep6343.directory.deploymentBlock ? ("0x" as Hex) : dirCode;
        }
        return block < dep6343.posts.deploymentBlock ? ("0x" as Hex) : postsCode;
      },
      getPostsDirectoryAt: async () => dep6343.directory.address,
      getDirectoryCompactAbiJson: () => abiJson,
    };
    await verifyDeploymentPinsAtSafeBlock(syntheticDep, 38_184_649n, probe);
    await assert.rejects(
      () =>
        verifyDeploymentPinsAtSafeBlock(syntheticDep, 38_184_649n, {
          ...probe,
          getPostsDirectoryAt: async () => CONTROLLER_A,
        }),
      (err: unknown) => err instanceof AggregateError && err.code === "posts_directory_mismatch",
    );
  });

  await admitDeployment(pool, dep6343);

  // Also admit an isolated simulated 4326 deployment for multi-network collision tests.
  const dep4326Test = parseDeploymentRegistry(
    JSON.stringify({
      schema: "pirate.aggregate-deployments/1",
      deployments: [
        {
          ...JSON.parse(registryText).deployments[0],
          deploymentId: "megaeth-4326-test",
          chainId: 4326,
          isTestnet: false,
          networkLabel: "Simulated 4326",
        },
      ],
    }),
    { allowNon6343ForIsolatedTest: true },
  ).deployments[0] as AdmittedDeploymentConfig;
  await admitDeployment(pool, dep4326Test);

  await t.test("2. PostgreSQL constraints: head invariants, holds reinsertion, moderation, snapshots", async () => {
    // Reject served_block without reconciled_block.
    await assert.rejects(() =>
      pool.query(
        `UPDATE deployments SET served_block = 100, served_block_hash = $2, served_block_ts = 1766660390
          WHERE deployment_id = $1`,
        [dep6343.deploymentId, `0x${"7".repeat(64)}`],
      ),
    );
    // Reject scanned_block without scanned_block_hash.
    await assert.rejects(() =>
      pool.query(
        `UPDATE deployments SET scanned_block = 100, scanned_block_hash = NULL WHERE deployment_id = $1`,
        [dep6343.deploymentId],
      ),
    );

    // Insert canonical headers and valid ordered head pointers.
    const h100 = `0x${"1".repeat(63)}0` as Hex;
    const h101 = `0x${"1".repeat(63)}1` as Hex;
    const h102 = `0x${"1".repeat(63)}2` as Hex;
    await pool.query(
      `INSERT INTO block_headers (deployment_id, block_number, block_hash, parent_hash, block_timestamp)
       VALUES ($1, 100, $2, $5, 1766660380),
              ($1, 101, $3, $2, 1766660390),
              ($1, 102, $4, $3, 1766660400)`,
      [dep6343.deploymentId, h100, h101, h102, `0x${"0".repeat(64)}`],
    );
    await pool.query(
      `UPDATE deployments
          SET scanned_block = 102, scanned_block_hash = $2,
              reconciled_block = 101, reconciled_block_hash = $3, reconciled_block_ts = 1766660390,
              served_block = 101, served_block_hash = $3, served_block_ts = 1766660390
        WHERE deployment_id = $1`,
      [dep6343.deploymentId, h102, h101],
    );

    // Partial unique index on adverse_holds allows clearing and reinserting if an orphan branch returns.
    const h105 = `0x${"5".repeat(64)}` as Hex;
    await recordAdverseHold(pool, {
      deploymentId: dep6343.deploymentId,
      scopeKind: "proof_type",
      proofType: "web2",
      reasonCode: "web2_invalidated",
      observedBlockNumber: 105n,
      observedBlockHash: h105,
      logIdentity: "tx1:0",
    });
    // Safe reconciliation at 101 must NOT clear hold observed at 105.
    assert.equal(await clearAdverseHoldsCoveredBySafeBlock(pool, dep6343.deploymentId, 101n, "applied"), 0);
    // Safe reconciliation at 105 clears it; returning branch can reinsert the exact same hold identity.
    assert.equal(await clearAdverseHoldsCoveredBySafeBlock(pool, dep6343.deploymentId, 105n, "orphaned"), 1);
    await recordAdverseHold(pool, {
      deploymentId: dep6343.deploymentId,
      scopeKind: "proof_type",
      proofType: "web2",
      reasonCode: "web2_invalidated",
      observedBlockNumber: 105n,
      observedBlockHash: h105,
      logIdentity: "tx1:0",
    });
    // Clean up test hold before remaining subtests.
    await clearAdverseHoldsCoveredBySafeBlock(pool, dep6343.deploymentId, 105n, "applied");

    // Moderation overrides allow concurrent hide + suppress_media on the same target without collision.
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
    // Duplicate active same action fails unique index.
    await assert.rejects(() =>
      recordModerationOverride(pool, {
        deploymentId: dep6343.deploymentId,
        scopeKind: "post",
        communityId: COMMUNITY_A,
        targetId: SONG_POST_A,
        action: "hide",
        reasonCode: "duplicate",
      }),
    );

    // feed_snapshot_items accepts community, song, and live branches and rejects malformed rows.
    const snapId = randomUUID();
    await pool.query(
      `INSERT INTO feed_snapshots (snapshot_id, deployment_id, endpoint, filters_hash, block_hash, projection_version, created_at_ms, expires_at_ms)
       VALUES ($1,$2,'/v1/communities','none',$3,1,$4,$5)`,
      [snapId, dep6343.deploymentId, h101, NOW_MS, NOW_MS + 30_000],
    );
    await pool.query(
      `INSERT INTO feed_snapshot_items (snapshot_id, ordinal, item_kind, community_id, post_id, displayed_rev, manifest_sha256, live_version, sort_ts_ms)
       VALUES ($1, 0, 'community', $2, NULL, NULL, NULL, NULL, NULL),
              ($1, 1, 'song', $2, $3, 1, $4, NULL, $5),
              ($1, 2, 'live', $2, $6, NULL, NULL, $7, $5)`,
      [
        snapId,
        COMMUNITY_A,
        SONG_POST_A,
        MANIFEST_HASH_SONG,
        NOW_MS,
        LIVE_POST_A,
        liveVersionOf({
          generation: "b9f44d0e-3f47-4a38-8d2e-9b4f1b0a1c7d",
          communityId: COMMUNITY_A,
          postId: LIVE_POST_A,
          slug: "live-1766659800-a1b2c3d4",
          title: "Evening Session",
          authorId: AUTHOR_A,
          state: "live",
          postPath: "/posts/live-1766659800-a1b2c3d4/",
          interrupted: false,
          startedAtMs: 1_766_659_800_000,
          endedAtMs: null,
          replayUntilMs: 1_766_919_000_000,
          replayLostAtMs: null,
          replayState: null,
        }),
      ],
    );
    await assert.rejects(() =>
      pool.query(
        `INSERT INTO feed_snapshot_items (snapshot_id, ordinal, item_kind, community_id, post_id, displayed_rev, manifest_sha256, live_version, sort_ts_ms)
         VALUES ($1, 3, 'community', $2, $3, NULL, NULL, NULL, NULL)`,
        [snapId, COMMUNITY_A, SONG_POST_A],
      ),
    );
  });

  await t.test("3. Multi-page snapshot + intervening withdrawal catch-up, generation binding, and draws/Live clearing", async () => {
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

    // Seed an author under an older generation to verify rebinding invalidation.
    await pool.query(
      `INSERT INTO community_authors (deployment_id, community_id, author_id, bound_generation, display_name, expires_at_ms)
       VALUES ($1,$2,$3,'00000000-0000-4000-8000-000000000001','Old Author',$4)`,
      [dep6343.deploymentId, COMMUNITY_A, AUTHOR_A, NOW_MS + 60_000],
    );

    const binding6343: ExpectedDiscoveryBinding = {
      chainId: 6343,
      isTestnet: true,
      directoryAddress: dep6343.directory.address,
      postsAddress: dep6343.posts.address,
      communityId: COMMUNITY_A,
      installationId: INSTALL_A,
      configurationRevision: 4n,
      configurationSha256: CONFIG_HASH_A,
      controllerRevision: 1n,
      originRevision: 1n,
      canonicalOrigin: "https://community-a.example.invalid",
    };

    const gen1 = "b9f44d0e-3f47-4a38-8d2e-9b4f1b0a1c7d";
    const wireBinding = {
      chainId: 6343,
      directoryAddress: dep6343.directory.address,
      postsAddress: dep6343.posts.address,
      communityId: COMMUNITY_A,
      installationId: INSTALL_A,
      configurationRevision: "4",
      configurationSha256: CONFIG_HASH_A,
      controllerRevision: "1",
      originRevision: "1",
      canonicalOrigin: "https://community-a.example.invalid",
    };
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

    // Page 0 of 2 (contains SONG_POST_B and SONG_POST_A sorted by kind,postId: song:0x66.. < song:0xaa..).
    const songKeyB = songKeyOf({
      chainId: 6343,
      posts: dep6343.posts.address,
      communityId: COMMUNITY_A,
      postId: SONG_POST_B,
    });
    const page0 = validateDiscoveryResponse(
      {
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBinding,
        generation: gen1,
        snapshotId: "snap-4821",
        baseSeq: "4821",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9001",
        offset: 0,
        totalCount: 3,
        issuedAtMs: NOW_MS - 4000,
        expiresAtMs: NOW_MS + 26_000,
        complete: false,
        nextCursor: "cur-2",
        features: null,
        communityDisplay: null,
        posts: [
          {
            postId: SONG_POST_B,
            songKey: songKeyB,
            kind: "song",
            chainRevision: "1",
            manifestSha256: MANIFEST_HASH_SONG,
            visible: true,
            withdrawn: false,
            lostFiles: false,
            catalogState: "published",
            titleOverride: null,
            artistOverride: null,
            hasArtwork: false,
            artworkSha256: null,
            approvedForDisplay: true,
            activities: { study: false, karaoke: true, dance: false },
            expiresAtMs: null,
          },
          {
            postId: SONG_POST_A,
            songKey: EXPECTED_SONG_KEY_A,
            kind: "song",
            chainRevision: "1",
            manifestSha256: MANIFEST_HASH_SONG,
            visible: true,
            withdrawn: false,
            lostFiles: false,
            catalogState: "published",
            titleOverride: null,
            artistOverride: "Ensemble One",
            hasArtwork: true,
            artworkSha256: ARTWORK_HASH_SONG,
            approvedForDisplay: true,
            activities: { study: true, karaoke: true, dance: false },
            expiresAtMs: null,
          },
        ],
        livePostsComplete: false,
        livePosts: [],
        openDrawsComplete: false,
        openDraws: [],
      },
      { expectedBinding: binding6343, receivedAtMs: NOW_MS - 3000, expectedOffset: 0 },
    );
    assert.equal(page0.mode, "snapshot");
    await stageDiscoverySnapshotPage(pool, dep6343.deploymentId, COMMUNITY_A, page0);

    // Page 1 (terminal) contains the verified video post.
    const page1 = validateDiscoveryResponse(
      {
        schema: "pirate.community-discovery/1",
        mode: "snapshot",
        binding: wireBinding,
        generation: gen1,
        snapshotId: "snap-4821",
        baseSeq: "4821",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9002",
        offset: 2,
        totalCount: 3,
        issuedAtMs: NOW_MS - 3000,
        expiresAtMs: NOW_MS + 27_000,
        complete: true,
        nextCursor: null,
        features,
        communityDisplay: display,
        posts: [
          {
            postId: EXPECTED_VIDEO_ID_A,
            kind: "video",
            chainRevision: "1",
            manifestSha256: MANIFEST_HASH_VIDEO,
            visible: true,
            withdrawn: false,
            lostFiles: false,
            approvedForDisplay: true,
            videoUuid: VIDEO_UUID_A,
            expiresAtMs: null,
          },
        ],
        livePostsComplete: true,
        livePosts: [],
        openDrawsComplete: true,
        openDraws: [],
      },
      {
        expectedBinding: binding6343,
        receivedAtMs: NOW_MS - 2000,
        expectedGeneration: gen1,
        expectedSnapshotId: "snap-4821",
        expectedOffset: 2,
        previousResponseVersion: 9001n,
      },
    );
    assert.equal(page1.mode, "snapshot");
    await stageDiscoverySnapshotPage(pool, dep6343.deploymentId, COMMUNITY_A, page1);

    // Intervening withdrawal of SONG_POST_B at seq 4822 is caught by mandatory delta catch-up from baseSeq 4821.
    const catchup = validateDiscoveryResponse(
      {
        schema: "pirate.community-discovery/1",
        mode: "delta",
        binding: wireBinding,
        generation: gen1,
        since: "4821",
        seq: "4822",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9003",
        hasMore: false,
        issuedAtMs: NOW_MS - 1000,
        expiresAtMs: NOW_MS + 29_000,
        features,
        communityDisplay: display,
        events: [
          {
            seq: "4822",
            type: "post_removed",
            kind: "song",
            postId: SONG_POST_B,
            reasonCode: "withdrawn",
          },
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
      },
      {
        expectedBinding: binding6343,
        receivedAtMs: NOW_MS,
        expectedGeneration: gen1,
        expectedSince: 4821n,
        previousResponseVersion: 9002n,
      },
    );
    assert.equal(catchup.mode, "delta");
    await commitStagedSnapshotWithCatchup(pool, {
      deploymentId: dep6343.deploymentId,
      binding: binding6343,
      terminalSnapshot: page1,
      catchupDelta: catchup,
    });

    // Verify SONG_POST_B was removed, SONG_POST_A + video + Live + draw exist, and old-generation author was cleared.
    const overlays = await pool.query<{ post_id: string }>(
      `SELECT post_id FROM community_post_overlays WHERE deployment_id = $1 AND community_id = $2 ORDER BY post_id`,
      [dep6343.deploymentId, COMMUNITY_A],
    );
    assert.deepEqual(
      overlays.rows.map((r) => r.post_id),
      [EXPECTED_VIDEO_ID_A, SONG_POST_A],
    );
    const oldAuthors = await pool.query(
      `SELECT 1 FROM community_authors WHERE deployment_id = $1 AND community_id = $2`,
      [dep6343.deploymentId, COMMUNITY_A],
    );
    assert.equal(oldAuthors.rowCount, 0);

    // Verify incomplete openDraws / livePosts in a subsequent delta deletes all draws and Live cards immediately.
    const clearDelta = validateDiscoveryResponse(
      {
        schema: "pirate.community-discovery/1",
        mode: "delta",
        binding: wireBinding,
        generation: gen1,
        since: "4822",
        seq: "4822",
        headSeq: "4822",
        compactionFloorSeq: "4000",
        responseVersion: "9004",
        hasMore: false,
        issuedAtMs: NOW_MS,
        expiresAtMs: NOW_MS + 30_000,
        features,
        communityDisplay: display,
        events: [],
        livePostsComplete: false,
        livePosts: [],
        openDrawsComplete: false,
        openDraws: [],
      },
      {
        expectedBinding: binding6343,
        receivedAtMs: NOW_MS,
        expectedGeneration: gen1,
        expectedSince: 4822n,
        previousResponseVersion: 9003n,
      },
    );
    assert.equal(clearDelta.mode, "delta");
    await applyCaughtUpDiscoveryDelta(pool, dep6343.deploymentId, binding6343, clearDelta);
    const drawsAfter = await pool.query(`SELECT 1 FROM community_open_draws WHERE deployment_id = $1`, [dep6343.deploymentId]);
    const liveAfter = await pool.query(`SELECT 1 FROM community_live_cards WHERE deployment_id = $1`, [dep6343.deploymentId]);
    assert.equal(drawsAfter.rowCount, 0);
    assert.equal(liveAfter.rowCount, 0);

    // Reject quicknet-6343 draw on non-testnet simulated 4326 deployment.
    const binding4326: ExpectedDiscoveryBinding = {
      ...binding6343,
      chainId: 4326,
      isTestnet: false,
    };
    const songKey4326 = songKeyOf({
      chainId: 4326,
      posts: dep4326Test.posts.address,
      communityId: COMMUNITY_A,
      postId: SONG_POST_A,
    });
    assert.throws(
      () =>
        validateDiscoveryResponse(
          {
            schema: "pirate.community-discovery/1",
            mode: "delta",
            binding: { ...wireBinding, chainId: 4326 },
            generation: gen1,
            since: "1",
            seq: "1",
            headSeq: "1",
            compactionFloorSeq: "0",
            responseVersion: "2",
            hasMore: false,
            issuedAtMs: NOW_MS,
            expiresAtMs: NOW_MS + 30_000,
            features,
            communityDisplay: display,
            events: [],
            livePostsComplete: true,
            livePosts: [],
            openDrawsComplete: true,
            openDraws: [
              {
                postId: SONG_POST_A,
                songKey: songKey4326,
                activity: "karaoke",
                mode: "quicknet-6343",
                practiceOnly: true,
                opensAtMs: NOW_MS - 1000,
                cutoffAtMs: NOW_MS + 60_000,
              },
            ],
          },
          { expectedBinding: binding4326, receivedAtMs: NOW_MS },
        ),
      (err: unknown) => err instanceof AggregateError && err.code === "draw_not_allowed_on_network",
    );
  });

  await t.test("4. Eligibility, video flag gating, ordinary Karaoke vs draw pill, and fenced reorg rollback", async () => {
    const depFresh = {
      enabled: true,
      frozen: false,
      servedBlockTsSec: Math.floor((NOW_MS - 15_000) / 1000),
      maxSafeAgeSeconds: 600,
      tipWatcherLastOkAtMs: NOW_MS - 5_000,
      maxWatcherStaleSeconds: 30,
    };
    const elig = evaluateCommunityEligibility({
      deployment: depFresh,
      policyState: "ok",
      listedAtBlock: true,
      hasCommunityOrDeploymentHold: false,
      hasCommunityHideOverride: false,
      web2Authority: { generation: 2n, invalidatedAtSec: 1_766_500_000 },
      web2Proof: {
        verifiedAtBlock: true,
        acceptedGeneration: 2n,
        observedAtSec: 1_766_600_000,
        validUntilSec: 1_767_200_000,
        activeHold: false,
      },
      hnsAuthority: { generation: 1n, invalidatedAtSec: 0 },
      hnsProof: {
        verifiedAtBlock: false,
        acceptedGeneration: 0n,
        observedAtSec: null,
        validUntilSec: null,
        activeHold: false,
        registryValid: false,
      },
      nowMs: NOW_MS,
    });
    assert.equal(elig.status, "eligible_https");
    assert.equal(elig.httpsVerified, true);

    // Proof observed at or before emergency invalidation cutoff must fail closed.
    const invalidated = evaluateCommunityEligibility({
      deployment: depFresh,
      policyState: "ok",
      listedAtBlock: true,
      hasCommunityOrDeploymentHold: false,
      hasCommunityHideOverride: false,
      web2Authority: { generation: 2n, invalidatedAtSec: 1_766_600_000 },
      web2Proof: {
        verifiedAtBlock: true,
        acceptedGeneration: 2n,
        observedAtSec: 1_766_600_000,
        validUntilSec: 1_767_200_000,
        activeHold: false,
      },
      hnsAuthority: { generation: 1n, invalidatedAtSec: 0 },
      hnsProof: {
        verifiedAtBlock: true,
        acceptedGeneration: 1n,
        observedAtSec: 1_766_650_000,
        validUntilSec: 1_766_700_000,
        activeHold: false,
        registryValid: true,
      },
      nowMs: NOW_MS,
    });
    assert.equal(invalidated.status, "bare_directory_only");
    assert.equal(invalidated.web2Valid, false);
    assert.equal(invalidated.hnsValid, true);
    assert.equal(invalidated.httpsVerified, false);

    // Disabling features.videos closes video display and outbound video URLs immediately.
    const gen = "b9f44d0e-3f47-4a38-8d2e-9b4f1b0a1c7d";
    const videoWithFlagOff = evaluatePostVisibility({
      community: elig,
      activeGeneration: gen,
      overlayGeneration: gen,
      discoveryGrantExpiresAtMs: NOW_MS + 20_000,
      features: { study: true, karaoke: true, dance: false, rewards: false, live: true, videos: false },
      kind: "video",
      rating: null,
      backingSongEligibleGeneral: true,
      displayedRev: 1n,
      displayedManifestSha256: MANIFEST_HASH_VIDEO,
      overlayChainRev: 1n,
      overlayManifestSha256: MANIFEST_HASH_VIDEO,
      visible: true,
      withdrawn: false,
      lostFiles: false,
      approvedForDisplay: true,
      catalogState: null,
      hasArtwork: false,
      artworkSha256: null,
      videoUuid: VIDEO_UUID_A,
      itemExpiresAtMs: null,
      hasPostHold: false,
      hasHideOverride: false,
      hasSuppressMediaOverride: false,
      nowMs: NOW_MS,
    });
    assert.equal(videoWithFlagOff.visible, false);

    // Ordinary Karaoke stays available without an open draw; reward pill requires activeQuicknetDraw + features.rewards.
    const linkCtx = {
      canonicalOrigin: "https://community-a.example.invalid",
      httpsVerified: true,
      chainId: 6343,
      postsAddress: dep6343.posts.address,
      communityId: COMMUNITY_A,
      features: { study: true, karaoke: true, dance: true, rewards: false, live: true, videos: false },
    };
    const practice = buildPracticeUrls(linkCtx, {
      postId: SONG_POST_A,
      visible: true,
      catalogState: "published",
      activities: { study: true, karaoke: true, dance: true },
      activeQuicknetDraw: false,
    });
    assert.equal(practice.karaokeUrl, `https://community-a.example.invalid/?sing=${SONG_POST_A}`);
    assert.equal(practice.rewardPillUrl, null);
    assert.equal(practice.studyUrl, `https://community-a.example.invalid/?study=${SONG_POST_A}`);
    assert.equal(
      practice.danceUrl,
      `https://community-a.example.invalid/dance/${COMMUNITY_A}/songs/${EXPECTED_SONG_KEY_A}`,
    );
    assert.equal(buildVideoUrl(linkCtx, VIDEO_UUID_A, true), null);
    assert.equal(
      buildLiveUrl(linkCtx, "/posts/live-1766659800-a1b2c3d4/", true),
      "https://community-a.example.invalid/posts/live-1766659800-a1b2c3d4/",
    );

    // Deployment reorg rollback preserves raw orphan evidence + moderation overrides and fences stale worker writes.
    const h100 = `0x${"1".repeat(63)}0` as Hex;
    const h101 = `0x${"1".repeat(63)}1` as Hex;
    const tx1 = `0x${"e".repeat(64)}` as Hex;
    await pool.query(
      `INSERT INTO config_revisions (
         deployment_id, community_id, config_revision, block_number, block_hash, tx_hash,
         tx_index, log_index, publisher, controller, origin_url, origin_sha256,
         manifest_uri, manifest_sha256, raw_manifest_bytes, validation_state
       ) VALUES ($1,$2,1,100,$3,$4,0,0,$5,$6,'https://community-a.example.invalid',$7,'ipfs://bafy1',$8,'\\x7b7d','ok')`,
      [dep6343.deploymentId, COMMUNITY_A, h100, tx1, PUBLISHER_A, CONTROLLER_A, sha256Hex("https://community-a.example.invalid"), CONFIG_HASH_A],
    );
    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO posts (
           deployment_id, community_id, post_id, song_key, author_id, kind,
           chain_latest_rev, displayed_rev, recovery_state, first_block_number,
           first_tx_index, first_log_index, first_block_ts
         ) VALUES ($1,$2,$3,$4,$5,'song',1,1,'ok',101,0,0,1766660390)`,
        [dep6343.deploymentId, COMMUNITY_A, SONG_POST_A, EXPECTED_SONG_KEY_A, AUTHOR_A],
      );
      await client.query(
        `INSERT INTO post_revisions (
           deployment_id, community_id, post_id, revision, config_revision, block_number,
           block_hash, tx_hash, tx_index, log_index, manifest_uri, manifest_sha256,
           hydration_state
         ) VALUES ($1,$2,$3,1,1,101,$4,$5,0,0,'ipfs://bafy2',$6,'pending')`,
        [dep6343.deploymentId, COMMUNITY_A, SONG_POST_A, h101, tx1, MANIFEST_HASH_SONG],
      );
    });

    await pool.query(
      `INSERT INTO raw_logs (
         deployment_id, contract_address, block_hash, tx_hash, log_index, block_number,
         parent_hash, tx_index, topic0, topics_json, data_hex
       ) VALUES ($1,$2,$3,$4,0,101,$5,0,$6,'[]'::jsonb,'0x')`,
      [dep6343.deploymentId, dep6343.posts.address, h101, tx1, h100, `0x${"a".repeat(64)}`],
    );

    const beforeRollback = await pool.query<{ reconciliation_version: string }>(
      `SELECT reconciliation_version FROM deployments WHERE deployment_id = $1`,
      [dep6343.deploymentId],
    );
    const staleVersion = BigInt(beforeRollback.rows[0]!.reconciliation_version);

    const rolled = await rollbackDeploymentToAncestor(pool, {
      deploymentId: dep6343.deploymentId,
      ancestorBlockNumber: 100n,
      ancestorBlockHash: h100,
      ancestorBlockTs: 1_766_660_380,
      freezeReason: "reorg_detected",
    });
    assert.equal(rolled.reconciliationVersion, staleVersion + 1n);

    // Raw log at 101 is retained as non-canonical orphan evidence; moderation_overrides remain intact.
    const orphanLog = await pool.query<{ canonical: boolean }>(
      `SELECT canonical FROM raw_logs WHERE deployment_id = $1 AND block_hash = $2`,
      [dep6343.deploymentId, h101],
    );
    assert.equal(orphanLog.rows[0]!.canonical, false);
    const mods = await pool.query(`SELECT 1 FROM moderation_overrides WHERE deployment_id = $1`, [dep6343.deploymentId]);
    assert.equal(mods.rowCount, 2);

    // Stale worker completion targeting pre-rollback reconciliationVersion is discarded by the fence.
    const fenced = await commitFencedHydration(pool, {
      deploymentId: dep6343.deploymentId,
      expectedReconciliationVersion: staleVersion,
      expectedBlockHash: h101,
      communityId: COMMUNITY_A,
      postId: SONG_POST_A,
      revision: 1n,
      hydrationState: "ok",
      hydrationReason: null,
    });
    assert.equal(fenced.applied, false);
  });
});
