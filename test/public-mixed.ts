import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { withTransaction } from "../packages/db/store.ts";
import { deploymentId, parseAuthor, parseFeed, parseLive, parsePost, type FeedItem } from "../packages/public-api/contract.ts";
import { publicShare } from "./public-share.ts";
import { videoHttp } from "./video-http.ts";
import { videoRace } from "./video-race.ts";
import { createReadService } from "../services/public-api.ts";
import { openIsolatedTestDatabase } from "./fixtures/isolated-deployments.ts";
import { empty, live, mixedProjection, uuid, video } from "./fixtures/mixed-projection.ts";
import { anchor, author, block, generation, north, post, second, south, start } from "./fixtures/public-projection.ts";

// Run after publicMedia. The migrations reserve the same cluster-wide roles.
export async function publicMixed(t: TestContext) {
  const db = await openIsolatedTestDatabase(process.env.DATABASE_URL);
  const { pool, schemaName: schema } = db;
  const urls = ["reader","writer"].map(role => {
    const url = new URL(process.env.DATABASE_URL!);
    url.username = schema + "_" + role;
    url.password = randomUUID();
    return url;
  });
  let created = false;
  const root = await mkdtemp(join(tmpdir(),"aggregate-mixed-"));
  let service: ReturnType<typeof createReadService> | undefined;
  t.after(async () => {
    try {
      await service?.close();
      if (created) {
        await db.adminPool.query(`DROP SCHEMA ${schema} CASCADE`);
        await db.adminPool.query(`DROP ROLE ${urls[0].username},${urls[1].username},aggregate_reader,aggregate_snapshot_writer`);
      }
    } finally {
      await Promise.all([db.close(),rm(root,{ recursive: true, force: true })]);
    }
  });
  await withTransaction(pool,async client => {
    for (const migration of ["0003_public_reads","0004_picture_bindings","0005_mixed_reads"]) {
      await client.query(await readFile(new URL("../sql/"+migration+".sql",import.meta.url),"utf8"));
    }
    for (const [i,url] of urls.entries()) {
      const group = i ? "aggregate_snapshot_writer" : "aggregate_reader";
      await client.query(`CREATE ROLE ${url.username} LOGIN INHERIT PASSWORD '${url.password}' IN ROLE ${group}`);
    }
  });
  created = true;
  const data = await mixedProjection(pool,root);
  const config = { schema, readerUrl: urls[0].href, snapshotWriterUrl: urls[1].href, blobRoot: root };
  assert.deepEqual(await data.pictures(), { avatarUpdated: true, coverUpdated: true });
  assert.equal((await data.artwork()).updated, true);
  await t.test("canonical HTML checks current grants and independent artwork, escaping and expiry",
    () => publicShare(pool, config));
  let now = start;
  service = createReadService({ ...config, clock: () => now });
  service.server.listen(0,"localhost");
  await once(service.server,"listening");
  const base = "http://localhost:" + (service.server.address() as AddressInfo).port + "/v1/" + deploymentId;
  const clip = "/posts/"+north+"/"+video, session = "/live/"+north+"/"+live;
  const profile = "/authors/"+north+"/"+author;
  const context = () => ({ deploymentId, nowMs: now });
  async function request(path: string, status = 200, method = "GET") {
    const response = await fetch(base+path,{ method });
    const raw = await response.text(), h = response.headers;
    assert.equal(response.status,status,method+" "+path+" returned "+response.status+" "+raw.slice(0,160));
    assert.equal(h.get("cache-control"),"no-store");
    assert.equal(h.get("access-control-allow-origin"),"*");
    assert.equal(h.get("access-control-allow-methods"),"GET, HEAD, OPTIONS");
    assert.equal(h.get("access-control-allow-headers"),"Range, If-Range");
    assert.equal(h.get("access-control-allow-credentials"),null);
    assert.equal(h.get("set-cookie"),null);
    if (method === "HEAD" || status === 204) assert.equal(raw,"");
    if (status === 200) {
      assert.equal(h.get("x-pirate-snapshot-block"),String(block));
      assert.equal(h.get("x-pirate-evaluated-at"),String(now));
      if (method === "GET") assert.equal(h.get("content-length"),String(Buffer.byteLength(raw)));
    } else if (status >= 400) {
      assert.equal(h.get("x-pirate-snapshot-block"),null);
      assert.ok(Buffer.byteLength(raw) <= 4096);
      if (raw) {
        const error = JSON.parse(raw);
        assert.deepEqual(Object.keys(error).sort(),["error","message","retryable"]);
        if (status === 409) assert.equal(error.error,"cursor_invalidated");
      } else assert.equal(method,"HEAD");
    }
    return { headers: h, body: raw ? JSON.parse(raw) as unknown : null };
  }
  const get = async (path: string) => (await request(path)).body;
  const readVideo = async () => parsePost(await get(clip),{ ...context(), communityId: north, postId: video }).item;
  const readLive = async () => parseLive(await get(session),{ ...context(), communityId: north, postId: live }).item;
  type Window = { pageCursor: string; snapshotExpiresAtMs: number };
  type Options = { limit?: number; communityId?: string; kind?: FeedItem["kind"] | "all" };
  async function feed(options: Options = {}, window?: Window, cursor = window?.pageCursor) {
    const params = new URLSearchParams();
    if (options.kind) params.set("kind",options.kind);
    if (options.communityId) params.set("community",options.communityId);
    if (options.limit) params.set("limit",String(options.limit));
    if (cursor) params.set("cursor",cursor);
    return parseFeed(await get("/feed"+(params.size ? "?"+params : "")),{ ...context(), ...options,
      cursor, snapshotExpiresAtMs: window?.snapshotExpiresAtMs });
  }
  async function credit(communityId = north, authorId = author, window?: Window, limit?: number) {
    const path = "/authors/"+communityId+"/"+authorId;
    const query = [limit && "limit="+limit,window && "cursor="+window.pageCursor].filter(Boolean).join("&");
    return parseAuthor(await get(path+(query ? "?"+query : "")),{ ...context(), communityId, authorId, limit,
      cursor: window?.pageCursor, snapshotExpiresAtMs: window?.snapshotExpiresAtMs });
  }
  const ids = (page: { items: FeedItem[] }) => page.items.map(item => item.postId);

  await t.test("anonymous methods, exact routes and first-page allocation",async () => {
    const paths = ["/feed",profile,clip,session];
    const lengths: (string | null)[] = [];
    for (const path of paths) {
      await request(path,204,"OPTIONS");
      lengths.push((await request(path,200,"HEAD")).headers.get("content-length"));
    }
    assert.equal((await pool.query("SELECT 1 FROM feed_snapshots")).rowCount,0);
    for (const [i,path] of paths.entries()) {
      assert.equal((await request(path)).headers.get("content-length"),lengths[i]);
    }
    for (const path of ["/feed?kind=other","/feed?kind=live&kind=song","/feed?rating=adult","/feed?limit=0",
      "/feed?community=bad",profile+"?limit=51",profile+"?kind=song",session+"?limit=1","/live/"+north+"/bad"]) {
      await request(path,400);
    }
    for (const path of [clip.replace(north,south),session.replace(north,south),profile.replace(author,live),
      clip.replace(video,live),session.replace(live,video)]) await request(path,404);
  });

  await videoHttp(t, pool, base, data);
  await videoRace(t, pool, schema, urls[0].href, urls[1].href, data);

  await t.test("chain log order wins ties with Live and references are scoped to the returned items",async () => {
    const all = await feed();
    assert.deepEqual(all.items.map(i => [i.kind,i.communityId,i.postId]),[
      ["video",north,video],["song",north,second],["song",south,post],["song",north,post],["live",north,live],
    ]);
    assert.ok(all.items.every(i => i.sortTsMs === start-10000 && i.authorId === author));
    assert.equal(all.snapshotExpiresAtMs,start+300000);
    assert.deepEqual(await feed({ kind: "all", limit: 30 },all),all);
    assert.deepEqual(ids(await feed({ kind: "song", communityId: north })),[second,post]);
    assert.deepEqual(ids(await feed({ kind: "video" })),[video]);
    assert.deepEqual(ids(await feed({ kind: "live" })),[live]);
    assert.deepEqual(ids(await feed({ kind: "video", communityId: south })),[]);
    const item = await readVideo();
    assert.ok(item.kind === "video");
    assert.deepEqual(item,all.items[0]);
    assert.deepEqual([item.manifestSha256,item.videoUuid,item.mediaUrl,item.deadlineMs],
      [data.digest,uuid,"/v1/"+deploymentId+clip+"/r/1/"+data.digest+"/media",start+12000]);
    assert.deepEqual([item.backingSongPostId,item.backingSongRev,item.backingSongManifestSha256,item.backingSongTitle],
      [post,"1",data.backing,"Backing track"]);
    const card = await readLive();
    assert.deepEqual(card,all.items[4]);
    assert.deepEqual([card.liveVersion,card.state,card.deadlineMs],[data.version,"live",start+21000]);
    const local = await credit(), other = await credit(south);
    assert.deepEqual(ids(local),[video,second,post,live]);
    assert.deepEqual(ids(other),[post]);
    assert.deepEqual([local.author.displayName,other.author.displayName,local.author.bio],["Credit 0","Credit 1","Local releases"]);
    assert.equal(local.author.deadlineMs,start+6000);
    assert.deepEqual(await credit(north,author,local,30),local);
    const unused = await credit(north,empty);
    assert.deepEqual(ids(await credit(north,empty,unused)),[]);
    for (const method of ["GET","HEAD","OPTIONS"]) {
      await request("/feed?kind=live&cursor="+all.pageCursor,409,method);
      await request(profile.replace(north,south)+"?cursor="+local.pageCursor,409,method);
    }
    await request(profile.replace(author,empty)+"?cursor="+local.pageCursor,409);
    await request(profile+"?cursor="+all.pageCursor,409);
    await request("/feed?community="+north+"&cursor="+all.pageCursor,409);
    await request("/feed?limit=1&cursor="+all.pageCursor,409);
  });

  await t.test("a tombstoned clip leaves the first ordinal empty on both routes",async () => {
    const first = await feed({ limit: 1 }), local = await credit(north,author,undefined,1);
    assert.deepEqual(ids(first),[video]);
    assert.deepEqual(ids(local),[video]);
    assert.ok(first.nextCursor && local.nextCursor);
    await pool.query("INSERT INTO discovery_post_tombstones VALUES ($1,$2,$3,$4,5,NULL)",[deploymentId,north,generation,video]);
    try {
      await request(clip,404);
      const hole = await feed({ limit: 1 },first);
      assert.deepEqual([hole.items,hole.communities,hole.authors],[[],[],[]]);
      assert.equal(hole.nextCursor,first.nextCursor);
      assert.deepEqual(ids(await feed({ limit: 1 },first,hole.nextCursor!)),[second]);
      const removed = await credit(north,author,local,1);
      assert.deepEqual(removed.items,[]);
      assert.equal(removed.nextCursor,local.nextCursor);
      assert.deepEqual(ids(await credit(north,author,{ ...local, pageCursor: local.nextCursor },1)),[second]);
      assert.deepEqual(ids(await feed({ limit: 1 })),[second]);
    } finally {
      await pool.query("DELETE FROM discovery_post_tombstones WHERE post_id=$1",[video]);
    }
    assert.deepEqual(ids(await feed({ limit: 1 },first)),[video]);
  });

  await t.test("scoped profile loss removes the credit without borrowing the other community's profile",async () => {
    const all = await feed(), local = await credit();
    async function missing() {
      await request(profile,404);
      await request(profile+"?cursor="+local.pageCursor,404);
      const current = await feed({},all);
      assert.deepEqual(current.authors.map(a => a.communityId),[south]);
      assert.deepEqual(current.items.map(i => i.authorId),[null,null,author,null,null]);
    }
    await pool.query("INSERT INTO community_author_tombstones VALUES ($1,$2,$3,$4,1)",[deploymentId,north,author,generation]);
    try { await missing(); } finally {
      await pool.query("DELETE FROM community_author_tombstones WHERE community_id=$1",[north]);
    }
    const bind = (value: string) => pool.query(`UPDATE community_authors SET bound_generation=$3
      WHERE community_id=$1 AND author_id=$2`,[north,author,value]);
    await bind(randomUUID());
    try { await missing(); } finally { await bind(generation); }
    assert.deepEqual(await credit(north,author,local),local);
  });

  await t.test("UUID, approval and backing edition must still match on detail and renewal",async () => {
    const only = await feed({ kind: "video" });
    for (const [table,id,column,invalid,original] of [
      ["community_post_overlays",video,"video_uuid",randomUUID(),uuid],
      ["community_post_overlays",video,"approved_for_display",false,true],
      ["community_post_overlays",video,"bound_generation",randomUUID(),generation],
      ["community_post_overlays",video,"item_expires_at_ms",start,start+18000],
      ["community_post_overlays",post,"approved_for_display",false,true],
      ["community_post_overlays",post,"item_expires_at_ms",start,start+12000],
      ["post_revisions",post,"allows_derivatives",false,true],
      ["post_revisions",post,"rating","adult","general"],
      ["post_revisions",video,"backing_duration_samples",288001,288000],
      ["post_revisions",video,"backing_song_rev",2,1],
      ["post_revisions",video,"backing_song_manifest_sha256",anchor,data.backing],
    ] as const) {
      const update = (value: unknown) => pool.query(`UPDATE ${table} SET ${column}=$3
        WHERE community_id=$1 AND post_id=$2`,[north,id,value]);
      assert.equal((await update(invalid)).rowCount,1);
      try {
        await request(clip,404);
        assert.deepEqual(ids(await feed({ kind: "video" },only)),[],column);
      } finally { await update(original); }
    }
    assert.deepEqual(await feed({ kind: "video" },only),only);
  });

  await t.test("moderation, discovery features and malformed cards isolate the affected items",async () => {
    const all = await feed();
    const renew = () => feed({},all);
    for (const [scope,target,path,remaining] of [
      ["post",video,clip,[second,post,post,live]],
      ["post",post,clip,[second,post,live]],
      ["live",live,session,[video,second,post,post]],
      ["author",author,profile,[post]],
    ] as const) {
      await pool.query(`INSERT INTO moderation_overrides
        (override_id,deployment_id,scope_kind,community_id,target_id,action,reason_code)
        VALUES (gen_random_uuid(),$1,$2,$3,$4,'hide','fixture')`,[deploymentId,scope,north,target]);
      try {
        await request(path,404);
        assert.deepEqual(ids(await renew()),remaining);
      } finally { await pool.query("DELETE FROM moderation_overrides"); }
    }
    await pool.query(`INSERT INTO adverse_holds
      (hold_id,deployment_id,scope_kind,community_id,target_id,reason_code,observed_block_number,observed_block_hash,log_identity)
      VALUES (gen_random_uuid(),$1,'post',$2,$3,'held',$4,$5,'event')`,[deploymentId,north,video,block+1,anchor]);
    try {
      await request(clip,404);
      assert.deepEqual(ids(await renew()),[second,post,post,live]);
    } finally { await pool.query("DELETE FROM adverse_holds"); }
    const features = (enabled: boolean) => pool.query(`UPDATE community_discovery_state
      SET features_json=features_json || $2::jsonb WHERE community_id=$1`,[north,{ videos: enabled, live: enabled }]);
    await features(false);
    try {
      await request(clip,404);
      await request(session,404);
      assert.deepEqual(ids(await renew()),[second,post,post]);
    } finally { await features(true); }
    await pool.query("UPDATE community_live_cards SET ended_at_ms=$1",[start-1]);
    try {
      await request(session,404);
      assert.deepEqual(ids(await feed()),[video,second,post,post]);
      assert.deepEqual(ids(await renew()),[video,second,post,post]);
    } finally { await pool.query("UPDATE community_live_cards SET ended_at_ms=NULL"); }
    const listed = (value: boolean) => pool.query("UPDATE communities SET listed_at_block=$2 WHERE community_id=$1",[north,value]);
    const scoped = await feed({ communityId: north });
    await listed(false);
    try {
      for (const path of [profile,clip,session,"/feed?community="+north]) await request(path,404);
      assert.deepEqual(ids(await feed({ communityId: north },scoped)),[]);
      assert.deepEqual((await renew()).communities.map(c => c.communityId),[south]);
    } finally { await listed(true); }
  });

  await t.test("profile expiry and replay replacement reauthorize existing windows independently",async () => {
    const initial = await feed(), local = await credit();
    const original = await feed({ kind: "live" });
    const version = await data.session(true,start+8000);
    assert.notEqual(version,data.version);
    assert.deepEqual(ids(await feed({},initial)),[video,second,post,post]);
    assert.deepEqual(ids(await credit(north,author,local)),[video,second,post]);
    const replay = await feed({ kind: "live" });
    assert.notEqual(replay.pageCursor,original.pageCursor);
    assert.deepEqual(ids(await feed({ kind: "live" },original)),[]);
    const card = await readLive();
    assert.deepEqual(card,replay.items[0]);
    assert.deepEqual([card.liveVersion,card.state,card.replayState,card.deadlineMs],[version,"ended","available",start+8000]);
    now = start+6000;
    await request(profile+"?cursor="+local.pageCursor,404);
    assert.equal((await readVideo()).authorId,null);
    assert.equal((await readLive()).authorId,null);
    now = start+8000;
    await request(session,404);
    assert.deepEqual(ids(await feed({ kind: "live" },replay)),[]);
    await data.session(true);
    assert.equal((await readLive()).deadlineMs,start+16000);
  });

  await t.test("an unresolved successor and a verified hide both prevent video fallback",async () => {
    const page = await feed({ kind: "video" });
    assert.deepEqual(ids(page),[video]);
    async function unavailable() {
      await request(clip,404);
      assert.deepEqual(ids(await feed({ kind: "video" },page)),[]);
      assert.deepEqual(ids(await feed({ kind: "video" })),[]);
    }
    await data.stageHide();
    // Even a stale revision-one pointer cannot override a pending successor.
    await pool.query(`UPDATE posts SET chain_latest_rev=1,displayed_rev=1,recovery_state='ok'
      WHERE community_id=$1 AND post_id=$2`,[north,video]);
    await unavailable();
    await pool.query(`UPDATE posts SET chain_latest_rev=2,displayed_rev=NULL,recovery_state='pending'
      WHERE community_id=$1 AND post_id=$2`,[north,video]);
    await unavailable();
    assert.equal((await data.hydrate()).hidden,1);
    await unavailable();
    now = start+16000;
    await request(session,404);
    assert.deepEqual(ids(await feed()),[second,post]);
  });
}
