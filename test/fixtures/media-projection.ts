import assert from "node:assert/strict";
import { validateDiscoveryResponse } from "../../packages/core/discovery.ts";
import { canonicalJson, sha256Hex, songKeyOf } from "../../packages/core/identity.ts";
import { computeIpfsUnixfsUri, UNREGISTERED_OWNER_POLICY_HASH as policyHash,
  UNREGISTERED_OWNER_POLICY_VERSION as policyVersion } from "../../packages/core/manifests.ts";
import { admitDeployment, stageDiscoveryDeltaPage, stageDiscoverySnapshotPage, withTransaction, type PgPool } from "../../packages/db/store.ts";
import type { EgressClient } from "../../packages/net/egress.ts";
import { pins } from "../../packages/public-api/authority.ts";
import { deploymentId } from "../../packages/public-api/contract.ts";
import { createDiscoveryPoller, pollCommunityImages, pollSongArtwork } from "../../packages/worker/discovery-poller.ts";
import { createFileBlobStorage, hydratePendingPostRevisions } from "../../packages/worker/hydrator.ts";
import { anchor, author, block, north, post, second, seed, south, start } from "./public-projection.ts";

// One grayscale block, a DC difference and end of block. The variant
// changes the encoded DC coefficient without changing the file size.
export function jpeg(variant: number) {
  return Buffer.from([
    255,216, 255,219,0,67,0,...Array(64).fill(16),
    255,192,0,11,8,0,8,0,8,1,1,17,0,
    255,196,0,21,0,1,1,...Array(14).fill(0),0,8,
    255,196,0,20,16,1,...Array(15).fill(0),0,
    255,218,0,8,1,1,0,0,63,0,
    128 | (variant >> 2), ((variant & 3) << 6) | 31,255,217,
  ]);
}

interface Track {
  communityId: typeof north;
  postId: typeof post;
  logIndex: number;
  title: string;
  artwork: Buffer;
  lyrics?: Buffer;
}

export async function mediaProjection(pool: PgPool, root: string,
  options?: { frames: number; communities: (typeof north)[] }) {
  await admitDeployment(pool, pins);
  const { publish: addSong } = await seed(pool);
  const blobStore = createFileBlobStorage(root);
  const audio = Buffer.alloc(384 * (options?.frames ?? 12));
  for (let i = 0; i < audio.length; i += 384) audio.set([255,251,148,0],i);
  const content = await computeIpfsUnixfsUri(audio);
  const objects = new Map<string, Uint8Array>([["/ipfs/" + content.cid, audio]]);
  const avatar = jpeg(17), cover = jpeg(34);
  const avatarPath = "/api/public/community/avatar.jpg", coverPath = "/api/public/community/cover.jpg";
  objects.set(avatarPath, avatar);
  objects.set(coverPath, cover);
  objects.set("/api/public/posts/" + post + "/artwork", avatar);
  let fetches = 0;
  const egress: EgressClient = {
    async fetch({ url }) {
      fetches++;
      const body = objects.get(new URL(url).pathname);
      return { status: body ? 200 : 404, headers: { "content-type": "image/jpeg" }, body: body ?? Buffer.alloc(0) };
    },
  };
  const input = { deploymentId, communityId: north, postId: post, egress, blobStore, clock: () => start };
  const config = canonicalJson({ policies: { admission: { version: policyVersion, sha256: policyHash } } });
  const configHash = sha256Hex(config);
  const communities = options?.communities ?? [north];
  await pool.query(`UPDATE config_revisions SET manifest_sha256=$1,raw_manifest_bytes=$2,parsed_manifest_json=$3
    WHERE community_id=ANY($4)`,[configHash,Buffer.from(config),config,communities]);
  await pool.query("UPDATE communities SET config_sha256=$1 WHERE community_id=ANY($2)",[configHash,communities]);
  await pool.query(`UPDATE community_discovery_state SET bound_config_sha256=$1,display_json=display_json || $2::jsonb
    WHERE community_id=ANY($3)`,[configHash,{ avatarUrl: avatarPath, coverUrl: coverPath },communities]);

  async function publish(revision: number, betweenHydrations?: (digest: string, cid: string) => Promise<void>,
    track?: Track) {
    const communityId = track?.communityId ?? north, postId = track?.postId ?? post;
    const logIndex = track?.logIndex ?? revision;
    const embedded = betweenHydrations && await computeIpfsUnixfsUri(avatar);
    const media = [{ role: "audio", uri: content.uri, sha256: content.sha256, byteLength: audio.length, mediaType: "audio/mpeg" }];
    if (track?.lyrics) {
      const lyrics = await computeIpfsUnixfsUri(track.lyrics);
      objects.set("/ipfs/" + lyrics.cid,track.lyrics);
      media.push({ role: "lyrics", uri: lyrics.uri, sha256: lyrics.sha256,
        byteLength: track.lyrics.length, mediaType: "application/json" });
    }
    if (embedded) {
      objects.set("/ipfs/" + embedded.cid,avatar);
      media.push({ role: "artwork", uri: embedded.uri, sha256: embedded.sha256, byteLength: avatar.length, mediaType: "image/jpeg" });
    }
    const raw = Buffer.from(canonicalJson({
      schema: "pirate.community-post/3", chainId: 6343, postsContract: pins.posts.address,
      communityId, postId, authorId: author, kind: "song", revision,
      configurationRevision: 1, publishedAt: start/1000-10, title: track?.title ?? "Audio", language: "en", rating: "general",
      registration: { status: "absent", reason: "deferred_for_launch" },
      admission: { policyVersion, policySha256: policyHash, decision: "publish", rating: "general",
        coverDisplayed: !!embedded, evidenceSha256: anchor, automatedContent: "deferred", declarationSource: "operator_declared" },
      media,
    }));
    const file = await computeIpfsUnixfsUri(raw);
    objects.set("/ipfs/" + file.cid,raw);
    await withTransaction(pool, async client => {
      await client.query(`INSERT INTO raw_logs
        (deployment_id,contract_address,block_hash,tx_hash,log_index,block_number,parent_hash,tx_index,topic0,topics_json,data_hex)
        VALUES($1,$2,$3,$3,$4,$5,$6,1,$3,'[]','0x')`,
        [deploymentId,pins.posts.address,anchor,logIndex,block,sha256Hex("parent")]);
      await client.query(`INSERT INTO projection_applied_events
        (deployment_id,contract_address,block_hash,tx_hash,log_index,block_number,tx_index,event_kind,community_id,
          target_id,effect_json,reconciliation_version)
        VALUES($1,$2,$3,$3,$4,$5,1,'post_revision_applied',$6,$7,$8,0)`,
        [deploymentId,pins.posts.address,anchor,logIndex,block,communityId,postId,{ revision }]);
      await client.query(`INSERT INTO post_revisions (deployment_id,community_id,post_id,revision,config_revision,
          block_number,block_hash,tx_hash,tx_index,log_index,manifest_uri,manifest_sha256,hydration_state)
        VALUES($1,$2,$3,$4::integer,1,$5,$6,$6,1,$9,$7,$8,'pending')
        ON CONFLICT (deployment_id,community_id,post_id,revision) DO UPDATE SET
          manifest_uri=$7,manifest_sha256=$8,log_index=EXCLUDED.log_index,hydration_state='pending'`,
        [deploymentId,communityId,postId,revision,block,anchor,file.uri,file.sha256,logIndex]);
      await client.query(`UPDATE posts SET chain_latest_rev=$1,displayed_rev=NULL,recovery_state='pending'
        WHERE community_id=$2 AND post_id=$3`,[revision,communityId,postId]);
      await client.query(`UPDATE community_post_overlays SET chain_revision=$1,manifest_sha256=$2,
        has_artwork=true,artwork_sha256=$3 WHERE community_id=$4 AND post_id=$5`,
        [revision,file.sha256,sha256Hex(track?.artwork ?? avatar),communityId,postId]);
    });
    const hydrate = async (storage = blobStore) => {
      assert.equal((await hydratePendingPostRevisions(pool,{ ...input, blobStore: storage })).hydrated,1);
    };
    if (embedded && betweenHydrations) {
      // Both workers select the pending revision. Delay one at its artwork cache read.
      const reached = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
      const late = hydrate({ ...blobStore, async get(key,cap,length) {
        if (key === embedded.sha256) {
          reached.resolve();
          await resume.promise;
        }
        return blobStore.get(key,cap,length);
      } });
      try {
        assert.ok(await Promise.race([reached.promise.then(() => true),late.then(() => false)]));
        await hydrate();
        await betweenHydrations(file.sha256,embedded.cid);
      } finally {
        resume.resolve();
        await late;
      }
    } else {
      await hydrate();
    }
    return file.sha256;
  }
  const digest = await publish(1);
  function setPicture(slot: "avatar" | "cover", bytes?: Buffer) {
    const path = slot === "avatar" ? avatarPath : coverPath;
    if (bytes) objects.set(path,bytes);
    else objects.delete(path);
  }

  // Delay a successful write after the file is on disk, or a failed fetch
  // before the worker handles the response. A second poll uses its own I/O.
  async function deferredPicture(slot: "avatar" | "cover", success: boolean) {
    const path = slot === "avatar" ? avatarPath : coverPath;
    const stale = jpeg(68);
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const pending = pollCommunityImages(pool,{
      ...input,
      egress: { async fetch(request) {
        if (new URL(request.url).pathname !== path) return egress.fetch(request);
        if (success) return { status: 200, headers: { "content-type": "image/jpeg" }, body: stale };
        reached.resolve();
        await resume.promise;
        return { status: 404, headers: { "content-type": "image/jpeg" }, body: Buffer.alloc(0) };
      } },
      blobStore: { ...blobStore, async put(key,bytes) {
        const stored = await blobStore.put(key,bytes);
        if (key === sha256Hex(stale)) {
          reached.resolve();
          await resume.promise;
        }
        return stored;
      } },
    });
    assert.ok(await Promise.race([reached.promise.then(() => true), pending.then(() => false)]),
      "Missing deferred picture operation");
    return async () => {
      resume.resolve();
      return pending;
    };
  }
  // Use the wire validator and the same page staging and promotion as the poller.
  async function discoveryPages(count = 2, communityId = north) {
    const state = (await pool.query(`SELECT * FROM community_discovery_state
      WHERE deployment_id=$1 AND community_id=$2`,[deploymentId,communityId])).rows[0];
    const binding = { chainId: 6343, directoryAddress: pins.directory.address, postsAddress: pins.posts.address,
      communityId, installationId: state.installation_id, configurationRevision: "1",
      configurationSha256: state.bound_config_sha256, controllerRevision: "1", originRevision: "1", canonicalOrigin: state.verified_origin };
    const expectedBinding = { ...binding, deploymentId, isTestnet: true, reconciliationVersion: 0n,
      configurationRevision: 1n, controllerRevision: 1n, originRevision: 1n };
    const base = BigInt(state.active_seq), head = base+BigInt(count);
    let version = BigInt(state.response_version);
    const features = state.features_json, communityDisplay = state.display_json;
    function wire(fields: object) {
      return JSON.stringify({
        schema: "pirate.community-discovery/1", binding, generation: state.generation,
        headSeq: String(head), compactionFloorSeq: "0", responseVersion: String(++version),
        issuedAtMs: Math.max(start-500,Number(state.issued_at_ms)), expiresAtMs: start+27000, features, communityDisplay,
        livePostsComplete: true, livePosts: [], openDrawsComplete: true, openDraws: [], ...fields,
      });
    }
    function parse(fields: object) {
      return validateDiscoveryResponse(wire(fields),{
        expectedBinding, expectedGeneration: state.generation, receivedAtMs: start, expectedOffset: 0,
      });
    }
    const songKey = songKeyOf({ chainId: 6343, posts: pins.posts.address, communityId, postId: post });
    const record = { kind: "song", postId: post, songKey, chainRevision: "1", manifestSha256: digest,
      visible: true, withdrawn: false, lostFiles: false, catalogState: "published",
      titleOverride: null, artistOverride: null, hasArtwork: true, artworkSha256: sha256Hex(avatar),
      approvedForDisplay: true, activities: { study: true, karaoke: true, dance: true }, expiresAtMs: null };
    return { base, head, features, communityDisplay, wire, parse, record, activeVersion: state.response_version };
  }

  type Promotion = "single" | "staged" | "snapshot" | "stagedSnapshot" | "omitted";

  async function promotePair(pages: Awaited<ReturnType<typeof discoveryPages>>, mode: Promotion,
    firstEvent: object, lastEvent: object, afterStaging?: () => Promise<void>) {
    const { base, head, parse, record } = pages;
    let attemptId: string | undefined;
    if (mode === "snapshot" || mode === "stagedSnapshot" || mode === "omitted") {
      const other = (await pool.query(`SELECT manifest_sha256 FROM community_post_overlays
        WHERE deployment_id=$1 AND community_id=$2 AND post_id=$3`,[deploymentId,north,second])).rows[0];
      const otherRecord = { ...record, postId: second, manifestSha256: other.manifest_sha256,
        songKey: songKeyOf({ chainId: 6343, posts: pins.posts.address, communityId: north, postId: second }),
        hasArtwork: false, artworkSha256: null };
      const posts = mode === "omitted" ? [otherRecord] : [record,otherRecord];
      posts.sort((a,b) => a.postId < b.postId ? -1 : 1);
      const snapshot = parse({ mode: "snapshot", snapshotId: "pictures-"+base, baseSeq: String(base),
        offset: 0, totalCount: posts.length, complete: true, nextCursor: null, posts });
      assert.ok(snapshot.mode === "snapshot");
      ({ attemptId } = await stageDiscoverySnapshotPage(pool,snapshot,{ enforceEligibilityAtMs: start }));
    }
    const first = { ...firstEvent, seq: String(base+1n) };
    const last = { ...lastEvent, seq: String(head) };
    let chainId: string | undefined;
    if (mode === "staged" || mode === "stagedSnapshot") {
      const page = parse({ mode: "delta", since: String(base), seq: first.seq, hasMore: true,
        features: null, communityDisplay: null, events: [first] });
      assert.ok(page.mode === "delta");
      const staged = await stageDiscoveryDeltaPage(pool,{ page, attemptId, nowMs: start, enforceEligibility: true });
      assert.equal(staged.committed,false);
      chainId = staged.chainId;
      await afterStaging?.();
    }
    const page = parse({ mode: "delta", since: chainId ? first.seq : String(base), seq: last.seq,
      hasMore: false, events: chainId ? [last] : [first,last] });
    assert.ok(page.mode === "delta");
    const result = await stageDiscoveryDeltaPage(pool,{ page, chainId, attemptId, nowMs: start, enforceEligibility: true });
    assert.equal(result.committed,true);
    await alignReceipt();
  }

  async function restorePath(slot: "avatar" | "cover", mode: Promotion, afterStaging: () => Promise<void>) {
    const pages = await discoveryPages();
    const restored = { type: "meta_replaced", features: pages.features, communityDisplay: pages.communityDisplay };
    const removed = { ...restored, communityDisplay: { ...pages.communityDisplay, [slot+"Url"]: null } };
    await promotePair(pages,mode,removed,restored,afterStaging);
  }

  async function restoreArtwork(mode: Promotion, change: "removed" | Record<string,unknown>,
    afterStaging?: () => Promise<void>) {
    const pages = await discoveryPages();
    const restored = { type: "post_upsert", ...pages.record };
    const first = change === "removed"
      ? { type: "post_removed", postId: post, kind: "song", reasonCode: "withdrawn" }
      : { ...restored, ...change };
    await promotePair(pages,mode,first,restored,afterStaging);
  }

  async function alignReceipt(communityId = north) {
    // Promotion uses database time. Align the receipt with the fixture clock.
    await pool.query(`UPDATE community_discovery_state SET last_ok_at=to_timestamp($1)
      WHERE deployment_id=$2 AND community_id=$3`,[start/1000,deploymentId,communityId]);
  }

  async function refresh(communityId: typeof north, body: string, nowMs: number) {
    const poller = createDiscoveryPoller({ egress: { async fetch() {
      return { status: 200, headers: {}, body: Buffer.from(body) };
    } } });
    const result = await poller.pollCommunity({ pool, deploymentId, communityId, clock: () => nowMs });
    assert.ok(result.status === "ok" && result.mode === "delta");
    await alignReceipt(communityId);
  }

  async function refreshSouth() {
    const { base, wire } = await discoveryPages(0,south);
    await refresh(south,wire({ mode: "delta", since: String(base), seq: String(base),
      hasMore: false, events: [] }),start);
  }

  async function interruptDelta(body: string) {
    let requests = 0;
    const poller = createDiscoveryPoller({ egress: { async fetch() {
      if (++requests === 1) return { status: 200, headers: {}, body: Buffer.from(body) };
      return { status: 504, headers: {}, body: Buffer.alloc(0) };
    } } });
    const result = await poller.pollCommunity({ pool, deploymentId, communityId: north, clock: input.clock });
    assert.equal(requests,2);
    assert.ok(result.status === "error" && result.code === "discovery_http_error");
  }

  async function stageDisplay(slot: "avatar" | "cover") {
    const { base, head, wire, record, features, communityDisplay } = await discoveryPages(3);
    const first = { type: "post_upsert", seq: String(base+1n), ...record };
    const removed = { ...communityDisplay, name: "Pending", [slot+"Url"]: null };
    await interruptDelta(wire({ mode: "delta", since: String(base), seq: first.seq, hasMore: true,
      features: null, communityDisplay: removed, events: [first] }));
    return () => refresh(north,wire({ mode: "delta", since: String(base), seq: String(head), hasMore: false,
      events: [first,{ type: "meta_replaced", seq: String(base+2n), features, communityDisplay: removed },
        { type: "meta_replaced", seq: String(head), features, communityDisplay }] }),start);
  }

  async function rebindDiscovery() {
    const { base, wire, record } = await discoveryPages(0);
    const pages = [
      wire({ mode: "snapshot", snapshotId: "rebind", baseSeq: String(base), offset: 0,
        totalCount: 1, complete: true, nextCursor: null, posts: [record] }),
      wire({ mode: "delta", since: String(base), seq: String(base), hasMore: false, events: [] }),
    ];
    const poller = createDiscoveryPoller({ egress: { async fetch() {
      return { status: 200, headers: {}, body: Buffer.from(pages.shift()!) };
    } } });
    const result = await poller.pollCommunity({ pool, deploymentId, communityId: north, clock: input.clock });
    assert.ok(result.status === "ok" && result.mode === "snapshot");
    await alignReceipt();
  }

  const openDraws = [post,second].map(postId => ({
    postId, songKey: songKeyOf({ chainId: 6343, posts: pins.posts.address, communityId: north, postId }),
    activity: "karaoke", mode: "quicknet-6343", practiceOnly: true,
    opensAtMs: start-1000, cutoffAtMs: start+9000,
  }));

  async function stageFeatures() {
    const { base, head, wire, record, features, communityDisplay } = await discoveryPages(4);
    const first = { type: "post_upsert", seq: String(base+1n), ...record };
    const meta = { type: "meta_replaced", communityDisplay, features };
    const noDance = { ...meta, seq: String(base+2n), features: { ...features, dance: false } };
    const noKaraoke = { ...meta, seq: String(base+3n), features: { ...features, karaoke: false } };
    const partial = { mode: "delta", since: String(base), hasMore: true, communityDisplay: null, openDraws };
    // The community restriction arrives before its event. The song still allows karaoke.
    await interruptDelta(wire({ ...partial, seq: first.seq, features: noKaraoke.features, events: [first] }));
    return {
      retry: () => interruptDelta(wire({ ...partial, seq: noDance.seq, features, events: [first,noDance] })),
      promote: () => refresh(north,wire({ mode: "delta", since: String(base), seq: String(head), hasMore: false,
        openDraws, events: [first,noDance,noKaraoke,{ ...meta, seq: String(head) }] }),start),
    };
  }

  // Stop before promotion. Retry from the active sequence with the identical
  // events and a later positive upsert only when the caller requests recovery.
  async function stageSong(mode: "delta" | "snapshot", ...changes: ("removed" | Record<string,unknown>)[]) {
    const { base, head, wire, parse, record, activeVersion } = await discoveryPages(changes.length+1);
    const events = changes.map((change,index) => {
      const seq = String(base+BigInt(index+1));
      return change === "removed"
        ? { type: "post_removed", seq, postId: post, kind: "song", reasonCode: "withdrawn" }
        : { type: "post_upsert", seq, ...record, ...change };
    });
    const partial = { mode: "delta", since: String(base), seq: String(head-1n), hasMore: true,
      features: null, communityDisplay: null, openDraws, events };
    const stale = parse({ ...partial, responseVersion: activeVersion });
    assert.ok(stale.mode === "delta");
    await assert.rejects(stageDiscoveryDeltaPage(pool,{ page: stale, nowMs: start, enforceEligibility: true }),
      { code: "stale_response_version" });

    if (mode === "snapshot") {
      const [change] = changes;
      assert.ok(changes.length === 1 && change !== "removed");
      const page = parse({ mode, snapshotId: "partial-"+base, baseSeq: String(base),
        offset: 0, totalCount: 2, complete: false, nextCursor: "next", openDraws, posts: [{ ...record, ...change }] });
      assert.ok(page.mode === "snapshot");
      await stageDiscoverySnapshotPage(pool,page,{ enforceEligibilityAtMs: start });
    } else {
      await interruptDelta(wire(partial));
    }
    return async (nowMs: number = start) => {
      await refresh(north,wire({ mode: "delta", since: String(base), seq: String(head), hasMore: false,
        openDraws, events: [...events,{ type: "post_upsert", seq: String(head), ...record }] }),nowMs);
    };
  }

  async function artwork(afterStorage?: () => Promise<void>, clock: () => number = input.clock) {
    return pollSongArtwork(pool,{ ...input, clock, blobStore: { ...blobStore, async put(key,bytes) {
      const stored = await blobStore.put(key,bytes);
      await afterStorage?.();
      return stored;
    } } });
  }

  return { blobStore, avatar, cover, audio, content, digest, publish, addSong, setPicture, deferredPicture,
    pictures: () => pollCommunityImages(pool,input),
    artwork, restorePath, restoreArtwork, stageSong, stageFeatures, stageDisplay, refreshSouth, rebindDiscovery, fetchCount: () => fetches };
}
