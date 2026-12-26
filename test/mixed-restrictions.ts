import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { validateDiscoveryResponse } from "../packages/core/discovery.ts";
import { sha256Hex, songKeyOf, videoPostIdOf } from "../packages/core/identity.ts";
import { admitDeployment, stageDiscoveryDeltaPage, stageDiscoverySnapshotPage } from "../packages/db/store.ts";
import { pins } from "../packages/public-api/authority.ts";
import { deploymentId } from "../packages/public-api/contract.ts";
import { openIsolatedTestDatabase } from "./fixtures/isolated-deployments.ts";
import { author, generation, north, post, seed, south, start } from "./fixtures/public-projection.ts";

export async function mixedRestrictions(t: TestContext) {
  const db = await openIsolatedTestDatabase(process.env.DATABASE_URL);
  t.after(() => db.close());
  const { pool } = db;
  await admitDeployment(pool, pins);
  await seed(pool);
  const scope = [deploymentId, north];
  const state = async () => (await pool.query(`SELECT * FROM community_discovery_state
    WHERE deployment_id=$1 AND community_id=$2`, scope)).rows[0];
  const initial = await state();
  const binding = {
    chainId: 6343, directoryAddress: pins.directory.address, postsAddress: pins.posts.address,
    communityId: north, installationId: initial.installation_id, configurationRevision: "1",
    configurationSha256: initial.bound_config_sha256, controllerRevision: "1", originRevision: "1",
    canonicalOrigin: initial.verified_origin,
  };
  const expectedBinding = { ...binding, deploymentId, isTestnet: true, reconciliationVersion: 0n,
    configurationRevision: 1n, controllerRevision: 1n, originRevision: 1n };
  const features = { ...initial.features_json, videos: true, live: true };
  const communityDisplay = initial.display_json;
  const videos = Array.from({ length: 6 }, (_, i) => {
    const videoUuid = "550e8400-e29b-41d4-a716-44665544000" + i;
    return { kind: "video", videoUuid, postId: videoPostIdOf(north, videoUuid), chainRevision: "1",
      manifestSha256: sha256Hex(videoUuid), visible: true, withdrawn: false, lostFiles: false,
      approvedForDisplay: true, expiresAtMs: null };
  }).sort((a,b) => a.postId < b.postId ? -1 : 1);
  const [clip, edited, revised, unapproved, invalid, omitted] = videos;
  const restricted = [
    { ...clip, expiresAtMs: start + 1000 }, { ...edited, manifestSha256: sha256Hex("replacement") },
    { ...revised, chainRevision: "2" }, { ...unapproved, approvedForDisplay: false },
    { ...invalid, videoUuid: clip.videoUuid },
  ];
  function card(slug: string) {
    return { slug, postId: sha256Hex(slug), title: slug, authorId: author, postPath: "/posts/" + slug + "/",
      state: "ended", interrupted: false, startedAtMs: start - 2000, endedAtMs: start - 1000,
      replayUntilMs: start + 20000, replayLostAtMs: null, replayState: "available" };
  }
  const [kept, changed, lost, removed] = ["kept","changed","lost","removed"].map(card);
  const livePosts = [kept, changed, lost, removed];
  const limitedLive = [kept, { ...changed, replayUntilMs: start + 500 }, { ...lost, replayState: "lost" }, card("new")];
  const openDraws = [{ postId: post, activity: "karaoke", mode: "quicknet-6343", practiceOnly: true,
    songKey: songKeyOf({ chainId: 6343, posts: pins.posts.address, communityId: north, postId: post }),
    opensAtMs: start - 1000, cutoffAtMs: start + 9000 }];
  const grant = start + 27000;
  const shorter = start + 3000;
  let version = Number(initial.response_version);
  let seq = Number(initial.active_seq);
  function parse(fields: object, expectedOffset = 0) {
    return validateDiscoveryResponse(JSON.stringify({
      schema: "pirate.community-discovery/1", binding, generation, responseVersion: String(++version),
      compactionFloorSeq: "0", issuedAtMs: start, expiresAtMs: grant, features, communityDisplay,
      livePostsComplete: true, livePosts, openDrawsComplete: true, openDraws: [], ...fields,
    }), { expectedBinding, receivedAtMs: start, expectedOffset, expectedGeneration: generation });
  }
  const upsert = (record: object) => ({ ...record, type: "post_upsert" });
  const meta = { type: "meta_replaced", features, communityDisplay };
  async function delta(events: object[], more = false, fields: object = {}, attemptId?: string, chainId?: string) {
    const since = seq;
    const numbered = events.map(event => ({ ...event, seq: String(++seq) }));
    const page = parse({ mode: "delta", since: String(since), seq: String(seq),
      headSeq: String(seq + Number(more)), hasMore: more, events: numbered, ...fields });
    assert.ok(page.mode === "delta");
    const result = await stageDiscoveryDeltaPage(pool, { page, attemptId, chainId, nowMs: start, enforceEligibility: true });
    assert.equal(result.committed, !more);
    return result.chainId;
  }
  const overlay = async (id: string) => (await pool.query(`SELECT * FROM community_post_overlays
    WHERE deployment_id=$1 AND community_id=$2 AND post_id=$3`, [...scope, id])).rows[0];
  const cards = async () => (await pool.query(`SELECT slug, live_version, grant_expires_at_ms FROM community_live_cards
    WHERE deployment_id=$1 AND community_id=$2 ORDER BY slug`, scope)).rows;
  await delta([meta, ...videos.map(upsert)], false, { openDraws });
  const original = await cards();
  assert.equal(original.length, 4);
  const retained = original.filter(row => row.slug === kept.slug);
  assert.equal(retained.length, 1);
  const limited = { livePosts: limitedLive, expiresAtMs: shorter };

  async function checkRestrictions() {
    const current = await overlay(clip.postId);
    assert.equal(current.visible, true);
    assert.equal(current.item_expires_at_ms, String(start + 1000));
    for (const video of [edited, revised, unapproved, invalid]) {
      const row = await overlay(video.postId);
      assert.equal(row.visible, false);
      assert.equal(row.approved_for_display, false);
      assert.equal(row.manifest_sha256, video.manifestSha256);
      assert.equal(row.chain_revision, "1");
      assert.equal(row.video_uuid, video.videoUuid);
    }
    assert.deepEqual(await cards(), retained);
    assert.equal((await state()).grant_expires_at_ms, String(shorter));
  }
  async function checkPromoted() {
    assert.deepEqual(await cards(), original);
    assert.equal((await state()).grant_expires_at_ms, String(grant));
    for (const video of videos) {
      const row = await overlay(video.postId);
      assert.equal(row.visible && row.approved_for_display, true);
      assert.equal(row.item_expires_at_ms, null);
    }
  }

  await t.test("a staged change to a practice cutoff revokes the prior offer", async () => {
    const offers = async () => (await pool.query(`SELECT cutoff_at_ms FROM community_open_draws
      WHERE deployment_id=$1 AND community_id=$2 AND post_id=$3`, [...scope,post])).rows;
    assert.deepEqual(await offers(), [{ cutoff_at_ms: String(openDraws[0].cutoffAtMs) }]);
    const chain = await delta([meta], true, { openDraws: [{ ...openDraws[0], cutoffAtMs: start+2000 }] });
    assert.deepEqual(await offers(), []);
    await delta([meta], false, { openDraws }, undefined, chain);
    assert.deepEqual(await offers(), [{ cutoff_at_ms: String(openDraws[0].cutoffAtMs) }]);
  });

  await t.test("snapshot restrictions survive later pages and interrupted catch-up", async () => {
    // The snapshot covers edits and omissions beyond the last committed delta.
    seq += 8;
    const common = { mode: "snapshot", snapshotId: "mixed", baseSeq: String(seq), headSeq: String(seq),
      totalCount: restricted.length, openDraws };
    const drawCount = async () => (await pool.query(`SELECT 1 FROM community_open_draws
      WHERE deployment_id=$1 AND community_id=$2 AND post_id=$3`, [...scope, post])).rowCount;
    const first = parse({ ...common, offset: 0, posts: restricted.slice(0,2),
      complete: false, nextCursor: "next", ...limited });
    assert.ok(first.mode === "snapshot");
    const { attemptId } = await stageDiscoverySnapshotPage(pool, first, { enforceEligibilityAtMs: start });
    assert.equal((await overlay(clip.postId)).item_expires_at_ms, String(start + 1000));
    assert.equal((await overlay(edited.postId)).visible, false);
    assert.equal((await overlay(omitted.postId)).visible, true);
    assert.equal((await overlay(post)).visible, true);
    assert.equal(await drawCount(), 1);
    assert.deepEqual(await cards(), retained);
    const last = parse({ ...common, offset: 2, posts: restricted.slice(2), complete: true, nextCursor: null }, 2);
    assert.ok(last.mode === "snapshot");
    await stageDiscoverySnapshotPage(pool, last, { enforceEligibilityAtMs: start });
    await checkRestrictions();
    assert.equal((await overlay(omitted.postId)).visible, false);
    assert.equal((await overlay(post)).visible, false);
    assert.equal(await drawCount(), 0);
    assert.equal((await pool.query(`SELECT FROM community_post_overlays
      WHERE deployment_id=$1 AND community_id=$2 AND post_id=$3 AND visible`, [deploymentId,south,post])).rowCount, 1);
    const chain = await delta(videos.map(upsert), true, {}, attemptId);
    await checkRestrictions();
    assert.equal((await overlay(omitted.postId)).visible, false);
    await delta([meta], false, {}, attemptId, chain);
    await checkPromoted();
  });

  await t.test("steady delta can only narrow prior grants until promotion", async () => {
    const removal = { type: "post_removed", postId: omitted.postId, kind: "video", reasonCode: "withdrawn" };
    const chain = await delta([...restricted.map(upsert), removal, upsert({ ...clip, expiresAtMs: start + 5000 }),
      ...videos.map(upsert)], true, limited);
    await checkRestrictions();
    assert.equal(await overlay(omitted.postId), undefined);
    await delta([meta], false, {}, undefined, chain);
    await checkPromoted();
    const disabled = { ...meta, features: { ...features, videos: false, live: false } };
    const next = await delta([disabled, meta], true);
    const active = await state();
    assert.equal(active.features_json.videos, false);
    assert.equal(active.features_json.live, false);
    assert.deepEqual(await cards(), []);
    await delta([meta], false, {}, undefined, next);
    await checkPromoted();
  });

  await t.test("a binding change revokes videos, Live cards and scoped credits together", async () => {
    const credits = async () => (await pool.query(`SELECT community_id FROM community_authors
      WHERE deployment_id=$1 AND community_id IN ($2,$3) AND author_id=$4`, [...scope, south, author])).rows;
    assert.equal((await credits()).length, 2);
    await pool.query("UPDATE communities SET config_revision=2 WHERE deployment_id=$1 AND community_id=$2", scope);
    await assert.rejects(delta([]), { code: "binding_changed" });
    assert.deepEqual(await cards(), []);
    assert.equal(await overlay(clip.postId), undefined);
    assert.deepEqual(await credits(), [{ community_id: south }]);
    assert.equal((await state()).grant_expires_at_ms, "0");
  });
}
