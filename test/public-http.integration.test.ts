import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import pg from "pg";
import { sha256Hex } from "../packages/core/identity.ts";
import { admitDeployment, withTransaction } from "../packages/db/store.ts";
import { pins } from "../packages/public-api/authority.ts";
import { deploymentId, parseCommunities, parseCommunity, parseDeployments, parseHealth,
  parsePost, parseSongs } from "../packages/public-api/contract.ts";
import { createReadHandler } from "../packages/public-api/http.ts";
import { mixedRestrictions } from "./mixed-restrictions.ts";
import { publicMixed } from "./public-mixed.ts";
import { publicMedia } from "./public-media.ts";
import { openIsolatedTestDatabase } from "./fixtures/isolated-deployments.ts";
import { addCatalogRows, seed, start, north, south, east, west, post, second, block, anchor,
  sourceText, lines, author, publisher, generation } from "./fixtures/public-projection.ts";

test("anonymous HTTP reads use the published projection and renewable ordinal windows", async t => {
  const db = await openIsolatedTestDatabase(process.env.DATABASE_URL);
  const { pool } = db;
  let createdRoles = false;
  t.after(async () => {
    try {
      if (createdRoles) {
        await db.adminPool.query(`DROP SCHEMA ${db.schemaName} CASCADE`);
        await db.adminPool.query("DROP ROLE aggregate_reader, aggregate_snapshot_writer");
      }
    } finally {
      await db.close();
    }
  });
  await admitDeployment(pool, pins);
  await pool.query(`INSERT INTO feed_snapshots VALUES
    (gen_random_uuid(),$1,'songs','legacy',$2,0,1,2)`, [deploymentId,anchor]);
  await pool.query(`INSERT INTO feed_snapshot_items (snapshot_id,ordinal,item_kind,community_id)
    SELECT snapshot_id,0,'community',$1 FROM feed_snapshots`, [north]);
  const ddl = await readFile(new URL("../sql/0003_public_reads.sql", import.meta.url), "utf8");
  await t.test("migration refuses either role with inherited projection writes", async () => {
    for (const role of ["aggregate_reader", "aggregate_snapshot_writer"]) {
      await assert.rejects(withTransaction(pool, async client => {
        await client.query(`CREATE ROLE ${role} NOLOGIN INHERIT`);
        await client.query(`CREATE ROLE ${db.schemaName}_editor NOLOGIN`);
        await client.query(`GRANT UPDATE ON communities TO ${db.schemaName}_editor`);
        await client.query(`GRANT ${db.schemaName}_editor TO ${role}`);
        await client.query(ddl);
      }), { code: "42710", message: `role "${role}" already exists` });
      assert.equal((await pool.query("SELECT * FROM feed_snapshot_items")).rowCount, 1);
    }
  });
  await withTransaction(pool, async client => { await client.query(ddl); });
  createdRoles = true;
  const pictures = await readFile(new URL("../sql/0004_picture_bindings.sql", import.meta.url), "utf8");
  await withTransaction(pool, async client => { await client.query(pictures); });
  const mixed = await readFile(new URL("../sql/0005_mixed_reads.sql", import.meta.url), "utf8");
  await withTransaction(pool, async client => { await client.query(mixed); });
  for (const relation of ["feed_snapshots","feed_snapshot_items"]) {
    assert.equal((await pool.query("SELECT * FROM " + relation)).rowCount, 0);
  }
  const restricted = (role: string) => new pg.Pool({
    max: 1, connectionString: process.env.DATABASE_URL, options: `-c search_path=${db.schemaName} -c role=${role}`,
  });
  const reader = restricted("aggregate_reader"), writer = restricted("aggregate_snapshot_writer");
  t.after(async () => { await Promise.all([reader.end(), writer.end()]); });
  assert.equal((await reader.query("SELECT current_user")).rows[0].current_user, "aggregate_reader");
  assert.equal((await writer.query("SELECT current_user")).rows[0].current_user, "aggregate_snapshot_writer");
  for (const [connection, statement] of [
    [reader, "UPDATE communities SET policy_state='ok'"],
    [reader, "DELETE FROM feed_snapshots"],
    [reader, "SELECT storage_path FROM blob_objects"],
    [reader, "SELECT avatar_ref FROM community_authors"],
    [reader, "UPDATE community_live_cards SET title='hidden'"],
    [writer, "SELECT bio FROM community_authors"],
    [writer, "SELECT title FROM community_live_cards"],
    [writer, "UPDATE deployments SET enabled=false"],
    [writer, "SELECT * FROM posts"],
    [writer, "UPDATE feed_snapshots SET projection_version=0"],
  ] as const) await assert.rejects(connection.query(statement), { code: "42501" });

  const { blobs, publish, digest } = await seed(pool);
  let now = start, sent = start, calls = 0;
  const server = createServer(createReadHandler({ reader, writer, blobs,
    clock: () => calls++ === 0 ? now : sent }));
  server.listen(0, "localhost");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const origin = "http://localhost:" + (server.address() as AddressInfo).port;
  const base = "/v1/" + deploymentId;
  const ctx = () => ({ deploymentId, nowMs: now });
  const detailPath = "/posts/" + north + "/" + post;
  async function fetchPath(path: string, status = 200, method = "GET", headers: Record<string,string> = {}) {
    calls = 0;
    const res = await fetch(origin + (path.startsWith("/v1/") ? "" : base) + path, { method, headers });
    const raw = await res.text();
    assert.equal(res.status, status, path + " " + raw.slice(0,200));
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.equal(res.headers.get("access-control-allow-methods"), "GET, HEAD, OPTIONS");
    assert.equal(res.headers.get("access-control-allow-headers"), "Range, If-Range");
    assert.equal(res.headers.get("access-control-allow-credentials"), null);
    assert.equal(res.headers.get("set-cookie"), null);
    if (method === "HEAD" || status === 204) {
      assert.equal(raw, "");
      return res.headers;
    }
    const data = JSON.parse(raw);
    if (status >= 400) {
      assert.deepEqual(Object.keys(data).sort(), ["error","message","retryable"]);
      assert.ok(Buffer.byteLength(raw) <= 4096);
      if (status === 409) assert.equal(data.error, "cursor_invalidated");
    }
    if (data.snapshot) {
      assert.equal(res.headers.get("x-pirate-snapshot-block"), data.snapshot.blockNumber);
      assert.equal(res.headers.get("x-pirate-evaluated-at"), String(now));
    }
    return data;
  }
  async function detail() {
    const result = parsePost(await fetchPath(detailPath), { ...ctx(), communityId: north, postId: post });
    if (result.item.kind !== "song") assert.fail("Expected a song");
    return result.item;
  }
  async function community(id = north) {
    return parseCommunity(await fetchPath("/communities/" + id), { ...ctx(), communityId: id }).item;
  }
  const health = async () => parseHealth(await fetchPath("/health"), deploymentId);
  const songs = async () => parseSongs(await fetchPath("/songs"), ctx());
  const page = async (cursor?: string, snapshotExpiresAtMs?: number) => parseSongs(
    await fetchPath("/songs?limit=1" + (cursor ? "&cursor=" + cursor : "")),
    { ...ctx(), cursor, snapshotExpiresAtMs, limit: 1 });

  await t.test("routes, headers, anonymous scope and bounded health", async () => {
    assert.equal(parseDeployments(await fetchPath("/v1/deployments")).deployments[1].enabled, false);
    for (const invalid of ["/v1/megaeth-4326-v1/health","/posts/invalid/" + post,"/communities/",
      "/health?cursor=123","/songs?limit=0","/songs?limit=01","/songs?limit=51","/songs?limit=1&limit=1",
      "/songs?rating=general","/songs?cursor=short","/songs?community=" + north.toUpperCase(),
      "/communities?limit=101","/songs?kind=song",detailPath + "?limit=1","/feed?kind=unknown"]) await fetchPath(invalid,400);
    await fetchPath("/songs",400,"POST");
    await fetchPath("/songs",400,"GET",{ cookie: "invalid" });
    await fetchPath("/songs",400,"GET",{ authorization: "invalid" });
    await fetchPath(detailPath,200,"HEAD");
    await fetchPath(detailPath,204,"OPTIONS");
    await fetchPath("/posts/" + west + "/" + post,404,"HEAD");
    assert.deepEqual((await health()).communityCounts, { fresh: 2, stale: 1, bare: 1 });
    for (const [internal, coarse] of [["deployment_pin_mismatch","pins"],["dual_source_header_mismatch","history"],
      ["recovery_resume:history_source_unavailable","history"],["recovery_resume:dual_source_log_mismatch","history"],
      ["directory_code_before_start","pins"],["posts_code_before_start","pins"],
      ["recovery_resume:safe_block_before_deployment","pins"],["posts_directory_mismatch","pins"],
      ["safe_anchor_walk_limit_exceeded","history"],["recovery_resume:scan_log_header_mismatch","history"],
      ["chain_reorg_detected","reconciliation"],["safe_head_changed_during_scan","reconciliation"],
      ["safe_head_changed_during_publish","reconciliation"],["safe_head_changed_during_recovery","reconciliation"],
      ["recovery_resume:safe_head_changed_during_scan","reconciliation"],["scan_parent_mismatch","reconciliation"],
      ["onchain_state_reconciliation_failed","reconciliation"],["onchain_state_reconciliation_mismatch","reconciliation"],
      ["recovery_resume:onchain_state_reconciliation_mismatch","reconciliation"],
      ["served_head_changed_during_recovery","reconciliation"],["safe_header_not_canonical","reconciliation"],
      ["stale_safe_head","freshness"],["recovery_resume:stale_watcher_pass","freshness"],
      ["scan_batch_commit_failed","other"],["recovery_resume:publish_safe_state_failed","other"],
      ["sensitive diagnostics","other"]]) {
      await pool.query("UPDATE deployments SET freeze_reason=$1",[internal]);
      const h = await health();
      assert.equal(h.freezeReason, coarse);
      assert.deepEqual(h.communityCounts, { fresh: 0, stale: 0, bare: 0 });
      assert.ok(!JSON.stringify(h).includes(internal));
      await fetchPath("/songs?cursor=unknown_window_01",503);
    }
    await pool.query("UPDATE deployments SET freeze_reason=NULL");
    await pool.query("UPDATE tip_watcher_state SET last_ok_at=to_timestamp(1)");
    assert.equal((await health()).freezeReason, "freshness");
    await pool.query("UPDATE tip_watcher_state SET last_ok_at=to_timestamp($1)",[start/1000]);
  });

  await t.test("pool and checked-out connection errors stay private and subsequent requests recover", async () => {
    const fault = new Error("synthetic private database details");
    for (const connection of [reader, writer]) {
      const idle = await connection.connect();
      idle.release();
      connection.emit("error", fault, idle);
      connection.once("acquire", client => {
        // Let the pool remove the idle listener before simulating a disconnect.
        queueMicrotask(() => client.emit("error", fault));
      });
      const response = await fetchPath("/songs",503);
      assert.ok(!JSON.stringify(response).includes(fault.message));
    }
    assert.equal((await health()).frozen, false);
  });

  await t.test("first HEAD and OPTIONS do not allocate, and repeated GETs share only membership", async () => {
    const slots = async () => (await pool.query("SELECT slot FROM feed_snapshots")).rowCount;
    assert.equal(await slots(), 0);
    const head = await fetchPath("/songs?limit=1",200,"HEAD");
    await fetchPath("/communities",200,"HEAD");
    await fetchPath("/songs",204,"OPTIONS");
    await fetchPath("/communities",204,"OPTIONS");
    assert.equal(await slots(), 0);
    const first = await page();
    assert.equal(head.get("content-length"), String(Buffer.byteLength(JSON.stringify(first))));
    assert.equal(head.get("x-pirate-evaluated-at"), String(now));
    assert.equal(head.get("x-pirate-snapshot-block"), String(block));
    assert.equal(head.get("x-pirate-deadline-ms"), String(first.snapshot.deadlineMs));
    for (let i = 0; i < 257; i++) assert.equal((await page()).pageCursor, first.pageCursor);
    const cursor = "&cursor=" + first.pageCursor;
    for (const method of ["HEAD","OPTIONS"]) {
      await fetchPath("/songs?limit=1" + cursor,method === "HEAD" ? 200 : 204,method);
      await fetchPath("/songs?limit=2" + cursor,409,method);
    }
    assert.equal(await slots(), 1);
    await pool.query("UPDATE community_post_overlays SET title_override='Updated' WHERE community_id=$1",[north]);
    const changed = await page();
    assert.equal(changed.pageCursor, first.pageCursor);
    assert.equal(changed.items[0].titleOverride, "Updated");
    await pool.query("UPDATE community_post_overlays SET title_override=NULL,withdrawn=true WHERE community_id=$1",[north]);
    const removed = await page();
    assert.notEqual(removed.pageCursor, first.pageCursor);
    assert.equal(removed.items[0].communityId, south);
    assert.equal(await slots(), 2);
    await pool.query("UPDATE community_post_overlays SET withdrawn=false WHERE community_id=$1",[north]);
    assert.equal((await page()).pageCursor, first.pageCursor);
    await pool.query("UPDATE deployments SET projection_version=projection_version+1");
    assert.notEqual((await page()).pageCursor, first.pageCursor);
    assert.deepEqual(await page(first.pageCursor), first);
  });

  await t.test("stale Web2, independent proofs, scoped credits and exact off-page counts", async () => {
    const dir = parseCommunities(await fetchPath("/communities"), ctx());
    assert.deepEqual(dir.items.map(c => c.communityId), [north,south,east,west].sort());
    const stale = await community(east);
    assert.ok(stale.httpsVerified && !stale.discoveryFresh);
    assert.equal(stale.communityUrl, null);
    assert.equal(stale.canonicalOrigin, null);
    assert.equal(stale.openDrawCount, null);
    assert.equal((await community(west)).httpsVerified, false);
    const filtered = parseSongs(await fetchPath("/songs?community=" + south), { ...ctx(), communityId: south });
    assert.deepEqual(filtered.items.map(i => i.communityId), [south]);
    const list = await songs();
    assert.deepEqual(list.items.map(i => i.postId), [post,second,post]);
    assert.deepEqual(list.authors.map(a => a.displayName), ["Credit 0","Credit 1"]);
    assert.equal(list.authors[0].authorId, list.authors[1].authorId);
    assert.notEqual(list.authors[0].authorUrl, list.authors[1].authorUrl);
    const first = await page();
    assert.equal(first.communities[0].openDrawCount, 2);
    assert.equal(first.communities[0].countDeadlineMs, start+3000);
    assert.equal(first.items[0].openDraw?.deadlineMs, start+9000);
    assert.equal(first.items[0].openDraw?.rewardPillUrl, first.items[0].karaokeUrl);
    assert.equal(first.items[0].deadlineMs, start+27000);
    assert.equal(first.authors[0].deadlineMs, start+6000);
    assert.equal((await detail()).lyrics, sourceText);
    await blobs.put(digest, Buffer.from("{}"));
    assert.equal((await detail()).lyrics, null);
    await pool.query("UPDATE community_discovery_state SET display_json=jsonb_set(display_json,'{lang}',to_jsonb(repeat('x',65))) WHERE community_id=$1",[north]);
    assert.equal((await community()).discoveryFresh, false);
    assert.deepEqual((await songs()).communities.map(c => c.communityId), [south]);
    await pool.query("UPDATE community_discovery_state SET display_json=jsonb_set(display_json,'{lang}',to_jsonb('en'::text))");
    await pool.query("UPDATE post_revisions SET original_title=repeat('x',201) WHERE community_id=$1",[north]);
    const valid = await songs();
    assert.deepEqual(valid.authors.map(a => a.communityId), [south]);
    assert.equal((await community()).openDrawCount, 0);
    await pool.query("UPDATE post_revisions SET original_title='Track'");
    await pool.query("UPDATE community_post_overlays SET catalog_state='waiting' WHERE post_id=$1",[second]);
    const waiting = (await songs()).items[1];
    assert.equal(waiting.karaokeUrl, null);
    assert.equal(waiting.openDraw, null);
    assert.equal((await community()).openDrawCount, 1);
    await pool.query("UPDATE community_post_overlays SET catalog_state='published'");
  });

  await t.test("corrupt historical configuration revokes only its own grants", async () => {
    const first = await page();
    await pool.query(`INSERT INTO config_revisions
      (deployment_id,community_id,config_revision,block_number,block_hash,tx_hash,tx_index,log_index,
       publisher,controller,manifest_uri,manifest_sha256,raw_manifest_bytes,validation_state)
      SELECT deployment_id,community_id,2,block_number,block_hash,tx_hash,tx_index,log_index+1,
        publisher,controller,manifest_uri,manifest_sha256,raw_manifest_bytes,validation_state
      FROM config_revisions WHERE community_id=$1`, [north]);
    await pool.query("UPDATE communities SET config_revision=2 WHERE community_id=$1",[north]);
    await pool.query("UPDATE community_discovery_state SET bound_config_rev=2 WHERE community_id=$1",[north]);
    assert.equal((await community()).discoveryFresh, true);
    for (const bytes of [Buffer.alloc(0), Buffer.from("[]")]) {
      await pool.query("UPDATE config_revisions SET raw_manifest_bytes=$1 WHERE community_id=$2 AND config_revision=1",
        [bytes,north]);
      const bare = await community();
      assert.equal(bare.policyState, "pending");
      assert.equal(bare.communityUrl, null);
      assert.equal(bare.openDrawCount, null);
      assert.equal((await page(first.pageCursor)).items.length, 0);
      await fetchPath(detailPath,404);
      assert.deepEqual((await songs()).communities.map(c => c.communityId), [south]);
      assert.deepEqual((await health()).communityCounts, { fresh: 1, stale: 1, bare: 2 });
    }
    await pool.query("UPDATE config_revisions SET raw_manifest_bytes=$1 WHERE community_id=$2",[Buffer.from("{}"),north]);
    assert.equal((await page(first.pageCursor)).items.length, 1);
    await pool.query("UPDATE communities SET config_revision=1 WHERE community_id=$1",[north]);
    await pool.query("UPDATE community_discovery_state SET bound_config_rev=1 WHERE community_id=$1",[north]);
    await pool.query("DELETE FROM config_revisions WHERE community_id=$1 AND config_revision=2",[north]);
  });

  await t.test("a new generation cannot advertise retained pictures", async () => {
    await pool.query(`UPDATE community_discovery_state SET display_json=display_json ||
      '{"avatarUrl":"/api/public/community/avatar.jpg","coverUrl":"/api/public/community/cover.jpg"}'::jsonb
      WHERE community_id=$1`,[north]);
    for (const role of ["community_avatar","community_cover"]) {
      const hash = sha256Hex(role);
      await pool.query("INSERT INTO blob_objects(storage_key,sha256,media_type,byte_length,storage_path) VALUES($1,$1,'image/jpeg',42,'fixture')",[hash]);
      await pool.query(`INSERT INTO blob_refs(deployment_id,community_id,owner_kind,owner_id,owner_rev,sha256,storage_key)
        VALUES($1,$2,$3,$2,1,$4,$4)`,[deploymentId,north,role,hash]);
    }
    const rotated = "f41372b3-68bb-4a97-b936-c004f576c8ed";
    for (const next of [rotated,generation]) {
      await pool.query("UPDATE community_discovery_state SET generation=$1 WHERE community_id=$2",[next,north]);
      for (const table of ["community_post_overlays","community_open_draws","community_authors"]) {
        await pool.query("UPDATE "+table+" SET bound_generation=$1 WHERE community_id=$2",[next,north]);
      }
      for (const c of [await community(), (await page()).communities[0]]) {
        assert.ok(c.discoveryFresh && c.display);
        assert.equal(c.display.avatar, null);
        assert.equal(c.display.cover, null);
      }
    }
  });

  await t.test("a one-song renewal reads its pair and off-page draw even after capture capacity is exceeded", async sub => {
    const first = await page();
    const clean = await addCatalogRows(pool, 4097);
    sub.after(clean);
    const before = (await pool.query("SELECT slot FROM feed_snapshots")).rowCount;
    await fetchPath("/feed?limit=1",429);
    await fetchPath("/songs?limit=1",429);
    assert.equal((await pool.query("SELECT slot FROM feed_snapshots")).rowCount, before);

    // Observe results from the real restricted client without replacing its queries.
    const client = await reader.connect();
    const query = sub.mock.method(client, "query");
    client.release();
    async function projectionRows() {
      const rows: {community_id: string; post_id?: string}[] = [];
      for (const call of query.mock.calls) {
        const result: unknown = await call.result;
        if (!result || typeof result !== "object" || !("rows" in result) || !Array.isArray(result.rows)) continue;
        for (const row of result.rows) {
          if ("policy_ok" in row || "chain_latest_rev" in row) rows.push(row);
        }
      }
      return rows.map(r => [r.community_id, r.post_id]);
    }
    await fetchPath("/songs?limit=2&cursor=" + first.pageCursor,409);
    assert.deepEqual(await projectionRows(), []);
    const renewed = await page(first.pageCursor, first.snapshotExpiresAtMs);
    assert.deepEqual(renewed, first);
    assert.deepEqual(await projectionRows(), [[north,undefined],[north,post],[north,second]]);
  });

  await t.test("offer overflow drops only the affected offers, including on renewal", async sub => {
    sub.after(await addCatalogRows(pool, 202));
    // Log indexes descend from 202 to 1. Leave the last added song without a draw.
    const last = sha256Hex("bulk-0");
    const insertOffers = (low: number, high: number) => pool.query(`INSERT INTO community_open_draws
      SELECT deployment_id,community_id,post_id,song_key,$1,'karaoke','quicknet-6343',true,$2,$3,$4
      FROM posts WHERE first_tx_index=99 AND first_log_index BETWEEN $5 AND $6`,
      [generation,start-1000,start+9000,start+20000,low,high]);
    await insertOffers(5,202);
    const atLimit = (await page()).communities[0];
    assert.equal(atLimit.openDrawCount, 200);
    assert.equal(atLimit.countDeadlineMs, start+3000);
    await insertOffers(2,4);

    const result = parsePost(await fetchPath("/posts/" + north + "/" + last),
      { ...ctx(), communityId: north, postId: last });
    if (result.item.kind !== "song") assert.fail("Expected a song");
    assert.equal(result.item.openDraw, null);
    for (const c of [result.communities[0], await community()]) {
      assert.equal(c.openDrawCount, 0);
      assert.equal(c.countDeadlineMs, c.deadlineMs);
    }

    const batch = async (cursor?: string, snapshotExpiresAtMs?: number) => parseSongs(
      await fetchPath("/songs?limit=50" + (cursor ? "&cursor=" + cursor : "")),
      { ...ctx(), limit: 50, cursor, snapshotExpiresAtMs });
    let current = await batch();
    for (let i = 0; i < 4; i++) {
      assert.equal(current.items.length, 50);
      assert.ok(current.items.every(item => item.openDraw === null));
      assert.ok(current.nextCursor);
      current = await batch(current.nextCursor, current.snapshotExpiresAtMs);
    }
    assert.deepEqual(current.items.map(item => item.postId), [sha256Hex("bulk-1"),last,post,second,post]);
    assert.ok(current.items.filter(item => item.communityId === north).every(item => item.openDraw === null));
    assert.equal(current.communities.find(c => c.communityId === north)?.openDrawCount, 0);
    assert.equal(current.communities.find(c => c.communityId === south)?.openDrawCount, 1);
    assert.ok(current.items.find(item => item.communityId === south)?.openDraw);
    assert.deepEqual(await batch(current.pageCursor, current.snapshotExpiresAtMs), current);
  });

  await t.test("new song filters require directory visibility while renewals retain holes", async () => {
    const unknown = sha256Hex("unknown-scope");
    const slots = async () => (await pool.query("SELECT slot FROM feed_snapshots")).rowCount;
    const before = await slots();
    const missing = await fetchPath("/communities/" + unknown,404);
    assert.deepEqual(await fetchPath("/songs?community=" + unknown,404), missing);
    await fetchPath("/songs?community=" + unknown + "&cursor=unknown_window_01",409);
    assert.equal(await slots(), before);

    const filtered = async (communityId: string, cursor?: string, snapshotExpiresAtMs?: number) => parseSongs(
      await fetchPath("/songs?limit=1&community=" + communityId + (cursor ? "&cursor=" + cursor : "")),
      { ...ctx(), communityId, limit: 1, cursor, snapshotExpiresAtMs });
    const empty = await filtered(west);
    assert.deepEqual(empty.items, []);
    assert.equal(empty.hasMore, false);
    assert.deepEqual(await filtered(west, empty.pageCursor, empty.snapshotExpiresAtMs), empty);
    const first = await filtered(north);
    assert.equal(first.items[0].postId, post);
    await pool.query("UPDATE communities SET listed_at_block=false WHERE community_id=$1",[north]);
    try {
      assert.deepEqual(await fetchPath("/songs?limit=1&community=" + north,404), missing);
      const hole = await filtered(north, first.pageCursor, first.snapshotExpiresAtMs);
      assert.deepEqual([hole.items,hole.communities,hole.authors], [[],[],[]]);
      assert.ok(hole.hasMore && hole.nextCursor === first.nextCursor);
    } finally {
      await pool.query("UPDATE communities SET listed_at_block=true WHERE community_id=$1",[north]);
    }
  });

  await t.test("holds, moderation, policy, tombstones and binding loss reauthorize the same window", async () => {
    const first = await page();
    const renew = () => page(first.pageCursor, first.snapshotExpiresAtMs);
    const hold = `INSERT INTO adverse_holds
      (hold_id,deployment_id,scope_kind,community_id,target_id,proof_type,reason_code,
       observed_block_number,observed_block_hash,log_identity)
      VALUES(gen_random_uuid(),$1,$2,$3,$4,$5,'held',39000001,$6,'event')`;
    await pool.query(hold,[deploymentId,"proof_type",north,null,"web2",anchor]);
    assert.equal((await community()).httpsVerified, false);
    assert.equal((await renew()).items.length, 0);
    await pool.query(hold,[deploymentId,"community",north,null,null,anchor]);
    await fetchPath("/communities/" + north,404);
    await pool.query("DELETE FROM adverse_holds");
    await pool.query(hold,[deploymentId,"post",north,post,null,anchor]);
    assert.equal((await renew()).items.length, 0);
    assert.equal((await community()).openDrawCount, 1);
    await pool.query("DELETE FROM adverse_holds");
    await pool.query(hold,[deploymentId,"deployment",null,null,null,anchor]);
    await fetchPath(detailPath,503);
    await pool.query("DELETE FROM adverse_holds");
    const mod = `INSERT INTO moderation_overrides
      (override_id,deployment_id,scope_kind,community_id,target_id,action,reason_code)
      VALUES(gen_random_uuid(),$1,'post',$2,$3,$4,'review')`;
    await pool.query(mod,[deploymentId,north,post,"suppress_media"]);
    assert.equal((await renew()).items[0].mediaUrl, null);
    await pool.query(mod,[deploymentId,north,post,"hide"]);
    await fetchPath(detailPath,404);
    await pool.query("UPDATE moderation_overrides SET cleared_at=now() WHERE action='hide'");
    assert.equal((await detail()).mediaUrl, null);
    await pool.query("DELETE FROM moderation_overrides");
    await pool.query("UPDATE community_discovery_state SET bound_origin_rev=2 WHERE community_id=$1",[north]);
    assert.equal((await community()).canonicalOrigin, null);
    await pool.query("UPDATE community_discovery_state SET bound_origin_rev=1");
    await pool.query("UPDATE config_revisions SET validation_state='missing' WHERE community_id=$1",[north]);
    assert.equal((await community()).policyState, "pending");
    await pool.query("UPDATE config_revisions SET validation_state='ok'");
    await pool.query("INSERT INTO publisher_revocations VALUES($1,$2,$3,$4,$5,1)",
      [deploymentId,north,pins.posts.address,publisher,block]);
    assert.equal((await renew()).items.length, 0);
    await pool.query("DELETE FROM publisher_revocations");
    await pool.query("INSERT INTO discovery_post_tombstones VALUES($1,$2,$3,$4,5,NULL)",[deploymentId,north,generation,post]);
    await fetchPath(detailPath,404);
    await pool.query("DELETE FROM discovery_post_tombstones");
    for (const gate of ["lost_files=true","visible=false","approved_for_display=false",
        "catalog_state='unavailable'","bound_generation='retired'","item_expires_at_ms="+start]) {
      await pool.query("UPDATE community_post_overlays SET " + gate + " WHERE community_id=$1",[north]);
      assert.equal((await renew()).items.length, 0);
      await pool.query(`UPDATE community_post_overlays SET lost_files=false,visible=true,approved_for_display=true,
        catalog_state='published',bound_generation=$1,item_expires_at_ms=NULL WHERE community_id=$2`,[generation,north]);
    }
    await pool.query("UPDATE communities SET web2_valid_until=$1 WHERE community_id=$2",[start/1000,north]);
    assert.deepEqual((await community()).proofs, { web2: false, hns: true });
    await pool.query("UPDATE communities SET web2_valid_until=$1 WHERE community_id=$2",[start/1000+3600,north]);
    await pool.query("UPDATE community_authors SET bound_generation='retired' WHERE community_id=$1",[north]);
    assert.equal((await renew()).items[0].authorId, null);
    await pool.query("UPDATE community_authors SET bound_generation=$1",[generation]);
    await pool.query("UPDATE proof_authorities SET generation=2 WHERE proof_type='web2'");
    assert.equal((await community()).httpsVerified, false);
    await pool.query("UPDATE proof_authorities SET generation=1");
  });

  await t.test("original ordinals, edition recovery, changed bindings and exact lyrics identity", async () => {
    const first = await page();
    const renew = () => page(first.pageCursor, first.snapshotExpiresAtMs);
    assert.deepEqual(await renew(), first);
    const cursor = "&cursor=" + first.pageCursor;
    for (const path of ["/communities?limit=1","/songs?limit=2","/songs?limit=1&community="+north]) {
      await fetchPath(path + cursor,409);
    }
    await fetchPath("/songs?limit=1" + cursor.replace("_0_","_1_"),409);
    await pool.query("UPDATE community_post_overlays SET withdrawn=true WHERE community_id=$1 AND post_id=$2",[north,post]);
    const hole = await renew();
    assert.deepEqual([hole.items,hole.communities,hole.authors], [[],[],[]]);
    assert.ok(hole.hasMore && hole.nextCursor);
    assert.equal((await page(hole.nextCursor)).items[0].postId, second);
    await fetchPath(detailPath,404);
    await pool.query("UPDATE community_post_overlays SET withdrawn=false");
    await publish(north, post, 4, 2, { postId: second });
    assert.equal((await renew()).items.length, 0);
    assert.equal((await detail()).lyrics, null);
    await pool.query("UPDATE post_revisions SET quarantined=true WHERE revision=2");
    await pool.query("UPDATE posts SET recovery_state='recovered',displayed_rev=1 WHERE chain_latest_rev=2");
    await fetchPath(detailPath,404);
    await pool.query(`UPDATE community_post_overlays o SET chain_revision=1,manifest_sha256=r.manifest_sha256
      FROM post_revisions r WHERE r.community_id=o.community_id AND r.post_id=o.post_id AND r.revision=1`);
    assert.equal((await detail()).recoveryState, "recovered");
    await publish(north,post,4,3,{ revision: 1 });
    const edited = await detail();
    assert.equal(edited.displayedRevision, "3");
    assert.equal(edited.lyrics, sourceText);
    await publish(north,post,4,4,{ sourceSha256: anchor });
    assert.equal((await detail()).lyrics, null);
    await publish(north,post,4,5,{},true);
    assert.equal((await detail()).lyrics, null);
    let revision = 6;
    for (const invalid of [
      { revision: 0 },
      { revision: 0.5 },
      { authorId: author },
      { language: "invalid!" },
      { lines: [lines[0]] },
      { lines: [{ ...lines[0], text: lines[0].text.trim() }, lines[1]] },
      { lines: [lines[0], { ...lines[1], lineId: lines[0].lineId }] },
      { lines: [lines[0], { ...lines[1], lineVersion: 1000001 }] },
      { lines: [lines[0], { ...lines[1], order: 0 }] },
      { lines: [lines[0], { ...lines[1], extra: true }] },
      { lines: [lines[0], { ...lines[1], lineId: "0x" + "0".repeat(64) }] },
    ]) {
      await publish(north, post, 4, revision++, invalid);
      assert.equal((await detail()).lyrics, null);
    }
    await publish(north, post, 4, revision++, { sourceText: "", sourceSha256: sha256Hex(""), lines: [] });
    assert.equal((await detail()).lyrics, "");
    await publish(north, post, 4, revision);
    assert.equal((await detail()).lyrics, sourceText);
  });

  await t.test("clock at send, independent expiry, projection advance, lost anchor, reconciliation and cleanup", async () => {
    const first = await page();
    const renew = () => page(first.pageCursor, first.snapshotExpiresAtMs);
    sent = start + 3000;
    await fetchPath(detailPath,503);
    now = sent;
    assert.equal((await renew()).communities[0].openDrawCount, 1);
    sent = start + 6000;
    await fetchPath(detailPath,503);
    now = sent;
    assert.equal((await renew()).items[0].authorId, null);
    sent = start + 9000;
    await fetchPath(detailPath,503);
    now = sent;
    const closed = await detail();
    const same = await page();
    assert.equal(same.pageCursor, first.pageCursor);
    assert.equal(same.snapshotExpiresAtMs, first.snapshotExpiresAtMs);
    assert.equal(same.snapshot.evaluatedAtMs, now);
    assert.equal(same.items[0].openDraw, null);
    assert.equal(same.items[0].authorId, null);
    assert.equal(closed.openDraw, null);
    assert.ok(closed.karaokeUrl && closed.deadlineMs > now);
    const advanced = sha256Hex("advanced");
    await pool.query("INSERT INTO block_headers VALUES($1,$2,$3,$4,$5,true)",[deploymentId,block+1,advanced,anchor,start/1000]);
    await pool.query(`UPDATE deployments SET served_block=$1,reconciled_block=$1,scanned_block=$1,
      served_block_hash=$2,reconciled_block_hash=$2,scanned_block_hash=$2,
      served_block_ts=$3,reconciled_block_ts=$3,projection_version=projection_version+1`,
      [block+1,advanced,start/1000]);
    assert.equal((await renew()).snapshot.blockHash, advanced);
    await pool.query("UPDATE block_headers SET canonical=false WHERE block_hash=$1",[anchor]);
    await fetchPath("/songs?limit=1&cursor="+first.pageCursor,409);
    await pool.query("UPDATE block_headers SET canonical=true");
    const dir = parseCommunities(await fetchPath("/communities"), ctx());
    await pool.query("UPDATE communities SET listed_at_block=false WHERE community_id=$1",[west]);
    const updated = parseCommunities(await fetchPath("/communities?cursor="+dir.pageCursor),
      { ...ctx(), cursor: dir.pageCursor, snapshotExpiresAtMs: dir.snapshotExpiresAtMs });
    assert.equal(updated.items.length, 3);
    await pool.query("UPDATE deployments SET reconciliation_version=1");
    await fetchPath("/communities?cursor="+dir.pageCursor,409);
    await pool.query("UPDATE community_discovery_state SET bound_reconciliation_version=1");
    const current = await page();
    now = sent = start + 27000;
    assert.equal((await page(current.pageCursor)).items.length, 0);
    assert.equal((await community()).discoveryFresh, false);
    now = sent = current.snapshotExpiresAtMs;
    await pool.query("UPDATE tip_watcher_state SET last_ok_at=to_timestamp($1)",[now/1000]);
    await fetchPath("/songs?limit=1&cursor="+current.pageCursor,409);
    const before = (await pool.query("SELECT * FROM feed_snapshots")).rowCount!;
    const empty = await page();
    const after = (await pool.query("SELECT * FROM feed_snapshots")).rowCount!;
    assert.equal(after, before-Math.min(8,before)+1);
    now = sent = empty.snapshotExpiresAtMs - 59999;
    await pool.query("UPDATE tip_watcher_state SET last_ok_at=to_timestamp($1::numeric/1000)",[now]);
    assert.notEqual((await page()).pageCursor, empty.pageCursor);
    assert.equal((await page(empty.pageCursor)).snapshotExpiresAtMs, empty.snapshotExpiresAtMs);

    // 150 real filtered song bindings plus 58 nondefault directory limits fill the shared slots.
    await pool.query("DELETE FROM feed_snapshots");
    for (const id of [north,south,east]) {
      for (let limit = 1; limit <= 50; limit++) await fetchPath("/songs?community=" + id + "&limit=" + limit);
    }
    for (let limit = 2; limit <= 60; limit++) {
      if (limit !== 50) await fetchPath("/communities?limit=" + limit);
    }
    assert.equal((await pool.query("SELECT slot FROM feed_snapshots WHERE slot>48")).rowCount, 208);
    assert.equal((await pool.query("SELECT slot FROM feed_snapshots WHERE slot<=48")).rowCount, 0);
    await fetchPath("/songs?limit=1",429);
    await fetchPath("/communities?limit=1",429);
    await fetchPath("/songs");
    await fetchPath("/communities");
    await fetchPath("/feed");
    assert.equal((await pool.query("SELECT slot FROM feed_snapshots WHERE slot<=48")).rowCount, 3);
    await pool.query(`INSERT INTO feed_snapshots
       (snapshot_id,deployment_id,endpoint,filters_hash,block_hash,projection_version,reconciliation_version,
        created_at_ms,expires_at_ms,member_count,members_hash,slot)
      SELECT gen_random_uuid(),$1,'songs',$2,$2,1,1,$3,$4,0,$2,n FROM generate_series(1,256) AS slots(n)
      WHERE NOT EXISTS (SELECT FROM feed_snapshots WHERE slot=n)`,[deploymentId,advanced,now,now+300000]);
    await fetchPath("/communities");
    await pool.query("UPDATE deployments SET projection_version=projection_version+1");
    await fetchPath("/communities",429);
    assert.equal((await pool.query("SELECT slot FROM feed_snapshots")).rowCount, 256);
    now = sent = now-1;
    assert.equal((await health()).freezeReason, "freshness");
    await fetchPath("/communities",503);
  });
});

// Serial top-level tests share the reserved cluster role names.
test("anonymous worker-backed media service", publicMedia);
test("anonymous mixed feeds and scoped profiles", publicMixed);
test("mixed discovery restrictions", mixedRestrictions);
