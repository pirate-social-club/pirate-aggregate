import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, truncate, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import pg from "pg";
import { sha256Hex } from "../packages/core/identity.ts";
import { computeIpfsUnixfsUri, MAX_AUDIO_BYTES } from "../packages/core/manifests.ts";
import { withTransaction } from "../packages/db/store.ts";
import { deploymentId, parseCommunity, parsePost, parseSongs } from "../packages/public-api/contract.ts";
import { createReadHandler } from "../packages/public-api/http.ts";
import { createReadService } from "../services/public-api.ts";
import { openIsolatedTestDatabase } from "./fixtures/isolated-deployments.ts";
import { jpeg, mediaProjection } from "./fixtures/media-projection.ts";
import { generation, north, post, south, start } from "./fixtures/public-projection.ts";

async function listen(server: Server) {
  server.listen(0,"localhost");
  await once(server,"listening");
  return "http://localhost:" + (server.address() as AddressInfo).port;
}

// Run serially with the JSON suite, since 0003 intentionally reserves two
// cluster-wide roles. Only the opt-in disposable database is admitted.
export async function publicMedia(t: TestContext) {
  const db = await openIsolatedTestDatabase(process.env.DATABASE_URL);
  const { pool, schemaName: schema } = db;
  const logins = [schema + "_reader", schema + "_writer"];
  let created = false;
  t.after(async () => {
    try {
      if (created) {
        await db.adminPool.query(`DROP SCHEMA ${schema} CASCADE`);
        await db.adminPool.query(`DROP ROLE ${logins.join(",")},aggregate_reader,aggregate_snapshot_writer`);
      }
    } finally {
      await db.close();
    }
  });
  const root = await mkdtemp(join(tmpdir(),"aggregate-blobs-"));
  t.after(() => rm(root,{ recursive: true, force: true }));
  const data = await mediaProjection(pool,root);
  const { audio, avatar, cover, content, digest, blobStore } = data;
  // Old workers have real files and matching paths but no binding evidence.
  assert.equal((await data.pictures()).avatarUpdated,true);
  assert.equal((await data.artwork()).updated,true);
  const urls = logins.map(role => {
    const url = new URL(process.env.DATABASE_URL!);
    url.username = role;
    url.password = randomUUID();
    return url;
  });
  await withTransaction(pool, async client => {
    for (const migration of ["0003_public_reads","0004_picture_bindings"]) {
      await client.query(await readFile(new URL("../sql/" + migration + ".sql",import.meta.url),"utf8"));
    }
    for (const [i,url] of urls.entries()) {
      const group = i ? "aggregate_snapshot_writer" : "aggregate_reader";
      await client.query(`CREATE ROLE ${url.username} LOGIN INHERIT PASSWORD '${url.password}' IN ROLE ${group}`);
    }
  });
  created = true;
  let now = start;
  const readerUrl = urls[0].href, snapshotWriterUrl = urls[1].href;
  const service = createReadService({ schema, blobRoot: root, readerUrl, snapshotWriterUrl, clock: () => now });
  t.after(() => service.close());
  const origin = await listen(service.server);
  const base = "/v1/" + deploymentId;
  const detail = base + "/posts/" + north + "/" + post;
  const directory = base + "/communities/" + north;
  const media = detail + "/r/1/" + digest + "/media";
  const art = detail + "/r/1/" + digest + "/artwork";
  const avatarUrl = directory + "/avatar/" + sha256Hex(avatar) + ".jpg";
  const coverUrl = directory + "/cover/" + sha256Hex(cover) + ".jpg";
  const ctx = { deploymentId, communityId: north, postId: post, nowMs: start };
  async function song() {
    const result = parsePost(await (await fetch(origin+detail)).json(),ctx);
    if (result.item.kind !== "song") assert.fail("Expected song detail");
    return result.item;
  }
  const display = async () => parseCommunity(await (await fetch(origin+directory)).json(),ctx).item.display;
  async function request(path: string, status: number, headers: Record<string,string> = {},
    method = "GET", host = origin) {
    const res = await fetch(host+path,{ method, headers });
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(res.status,status,method + " " + path + " returned " + res.status);
    const h = res.headers;
    assert.equal(h.get("cache-control"),"no-store");
    assert.equal(h.get("access-control-allow-origin"),"*");
    assert.equal(h.get("access-control-allow-methods"),"GET, HEAD, OPTIONS");
    assert.equal(h.get("access-control-allow-headers"),"Range, If-Range");
    assert.match(h.get("access-control-expose-headers")!,/Content-Range, Accept-Ranges, ETag/);
    assert.equal(h.get("access-control-allow-credentials"),null);
    assert.equal(h.get("set-cookie"),null);
    if (method === "HEAD" || status === 204 || status === 304) assert.equal(body.length,0);
    if ([400,404,409,503].includes(status)) {
      for (const key of ["etag","accept-ranges","content-range","x-pirate-deadline-ms",
        "x-pirate-evaluated-at","x-pirate-snapshot-block"]) assert.equal(h.get(key),null);
    }
    if (status >= 400 && method !== "HEAD") {
      assert.ok(body.length <= 4096);
      const err = JSON.parse(body.toString());
      assert.deepEqual(Object.keys(err).sort(),["error","message","retryable"]);
      if (status === 409) assert.equal(err.error,"edition_superseded");
    }
    return { body,h };
  }
  const range = { range: "bytes=0-2" }, conditional = { "if-none-match": "*" };
  const tag = '"' + content.sha256 + '"';
  await t.test("only fresh worker writes qualify, including deduplicated local and IPFS objects", async () => {
    assert.equal((await display())?.avatar,null);
    assert.equal((await song()).artworkUrl,null);
    await request(avatarUrl,404);
    await request(art,404);
    const shared = await computeIpfsUnixfsUri(avatar);
    await pool.query("UPDATE blob_objects SET cid=$1 WHERE sha256=$2",[shared.cid,shared.sha256]);
    assert.deepEqual(await data.pictures(),{ avatarUpdated: true, coverUpdated: true });
    assert.equal((await data.artwork()).updated,true);
    assert.equal((await display())?.avatar?.url,avatarUrl);
    assert.equal((await display())?.cover?.url,coverUrl);
    assert.equal((await song()).mediaUrl,media);
    assert.equal((await song()).artworkUrl,art);
    const page = parseSongs(await (await fetch(origin+base+"/songs")).json(),{ deploymentId, nowMs: start });
    assert.equal(page.items[0].mediaUrl,media);
    assert.equal(page.communities.find(c => c.communityId === north)?.display?.avatar?.url,avatarUrl);
    for (const [path,bytes] of [[media,audio],[art,avatar],[avatarUrl,avatar],[coverUrl,cover]] as const) {
      const { body,h } = await request(path,200);
      assert.deepEqual(body,bytes);
      assert.equal(h.get("etag"),'"'+sha256Hex(bytes)+'"');
      assert.equal(h.get("content-type"),path === media ? "audio/mpeg" : "image/jpeg");
      assert.equal(h.get("accept-ranges"),"bytes");
      assert.equal(h.get("x-pirate-deadline-ms"),String(start+27000));
      assert.equal((await request(path,200,{},"HEAD")).h.get("content-length"),String(bytes.length));
      await request(path,204,{"access-control-request-headers":"range,if-range"},"OPTIONS");
      assert.deepEqual((await request(path,206,range)).body,bytes.subarray(0,3));
      await request(path,304,conditional);
    }
  });

  await t.test("single ranges, huge decimals, strong and weak conditions, anonymous routes", async () => {
    const huge = "9".repeat(400);
    for (const [value,first,last] of [["0-0",0,0],["0002-004",2,4],["41-",41,audio.length-1],
      ["-7",audio.length-7,audio.length-1],["2-"+huge,2,audio.length-1],["-"+huge,0,audio.length-1]] as const) {
      const headers = { range: "bytes="+value, "if-range": tag };
      const { h,body } = await request(media,206,headers);
      assert.deepEqual(body,audio.subarray(first,last+1));
      assert.equal(h.get("content-range"),`bytes ${first}-${last}/${audio.length}`);
      assert.equal((await request(media,206,headers,"HEAD")).h.get("content-length"),String(last-first+1));
    }
    for (const invalid of [huge+"-","-0","-","5-4","0-2,4-5","1.5-","3-4x",audio.length+"-"]) {
      const headers = { range: "bytes="+invalid };
      assert.equal((await request(media,416,headers)).h.get("content-range"),"bytes */"+audio.length);
      await request(media,416,headers,"HEAD");
    }
    for (const stale of ['"stale"',"W/"+tag,"invalid"]) {
      assert.deepEqual((await request(media,200,{ ...range, "if-range": stale })).body,audio);
    }
    await request(media,304,{ ...range, "if-none-match": '"other", W/'+tag });
    await request(media,412,{ "if-match": "W/"+tag });
    await request(media,206,{ ...range, "if-match": tag });
    for (const bad of [media+"/",media+"?x=1",media.replace("6343","4326"),media.replace("/1/","/01/"),
      media.replace("/1/","/18446744073709551616/"),media.replace(digest,"0x"+"0".repeat(64)),
      avatarUrl.replace(".jpg",".png")]) await request(bad,400);
    await request(media,400,{ cookie: "synthetic" });
    await request(media,400,{ authorization: "synthetic" });
    await request(media,400,{},"POST");
    await request(media.replace(north,south),404);
    await request(media.replace(digest,sha256Hex("other")),409);
  });

  await t.test("unavailable and corrupt files, mismatched references and removed grants", async () => {
    const path = blobStore.pathOf(content.sha256);
    const broken = Buffer.from(audio);
    broken[broken.length-1] ^= 1;
    await writeFile(path,broken);
    await request(media,404,range);
    await request(media,404,conditional,"HEAD");
    await truncate(path,MAX_AUDIO_BYTES+1);
    await request(media,404,range);
    await unlink(path);
    await request(media,404,conditional);
    await blobStore.put(content.sha256,audio);
    await pool.query("UPDATE blob_refs SET cid='wrong' WHERE owner_kind='audio'");
    await request(media,404,range);
    assert.equal((await song()).mediaUrl,null);
    await pool.query("UPDATE blob_refs SET cid=$1 WHERE owner_kind='audio'",[content.cid]);
    const saved = await pool.query("SELECT raw_manifest_bytes FROM post_revisions WHERE manifest_sha256=$1",[digest]);
    await pool.query("UPDATE post_revisions SET raw_manifest_bytes=$1 WHERE manifest_sha256=$2",
      [Buffer.alloc(saved.rows[0].raw_manifest_bytes.length),digest]);
    await request(media,404,conditional);
    await request(art,404,range);
    await pool.query("UPDATE post_revisions SET raw_manifest_bytes=$1 WHERE manifest_sha256=$2",
      [saved.rows[0].raw_manifest_bytes,digest]);
    await pool.query("UPDATE community_post_overlays SET artwork_sha256=$1 WHERE community_id=$2 AND post_id=$3",
      [sha256Hex(cover),north,post]);
    await request(art,404,conditional);
    assert.equal((await song()).artworkUrl,null);
    await pool.query("UPDATE community_post_overlays SET artwork_sha256=$1 WHERE community_id=$2 AND post_id=$3",
      [sha256Hex(avatar),north,post]);
    await pool.query("UPDATE blob_objects SET media_type='image/png' WHERE sha256=$1",[sha256Hex(avatar)]);
    await request(avatarUrl,404);
    await request(art,404);
    await pool.query("UPDATE blob_objects SET media_type='image/jpeg' WHERE sha256=$1",[sha256Hex(avatar)]);
    await blobStore.put(sha256Hex(avatar),jpeg(18));
    await request(art,404,range);
    await request(avatarUrl,404,conditional);
    await blobStore.put(sha256Hex(avatar),avatar);
    await pool.query("UPDATE community_post_overlays SET withdrawn=true WHERE post_id=$1",[post]);
    await request(media,404,{ range: "bytes=-0" });
    await request(art,404,conditional);
    await pool.query("UPDATE community_post_overlays SET withdrawn=false");
    await pool.query("UPDATE deployments SET freeze_reason='private'");
    await request(media,503,conditional);
    await pool.query("UPDATE deployments SET freeze_reason=NULL");
    await pool.query("UPDATE communities SET web2_verified_at_block=false WHERE community_id=$1",[north]);
    await request(coverUrl,404,conditional);
    await request(media,404,range);
    await pool.query("UPDATE communities SET web2_verified_at_block=true WHERE community_id=$1",[north]);
  });

  await t.test("picture rotation, failed refresh, removal and same-path restoration", async () => {
    data.setAvatar(jpeg(51));
    await data.pictures();
    await request(avatarUrl,409,conditional);
    data.setAvatar();
    await data.pictures();
    assert.equal((await display())?.avatar,null);
    await request(avatarUrl,404);
    data.setAvatar(avatar);
    await data.pictures();
    await pool.query(`UPDATE community_discovery_state SET display_json=jsonb_set(display_json,'{avatarUrl}','null')
      WHERE community_id=$1`,[north]);
    await request(avatarUrl,404);
    await pool.query(`UPDATE community_discovery_state SET display_json=jsonb_set(display_json,'{avatarUrl}',
      '"/api/public/community/avatar.jpg"') WHERE community_id=$1`,[north]);
    await request(avatarUrl,404);
    await data.pictures();
    await data.artwork();
    for (const next of [randomUUID(),generation]) {
      await pool.query("UPDATE community_discovery_state SET generation=$1 WHERE community_id=$2",[next,north]);
      await pool.query("UPDATE community_post_overlays SET bound_generation=$1 WHERE community_id=$2",[next,north]);
      await request(avatarUrl,404);
      await request(art,404);
      assert.equal((await song()).artworkUrl,null);
      await request(media,200);
    }
    await data.pictures();
    await data.artwork();
    await request(avatarUrl,200);
    await request(art,200);
    await pool.query("UPDATE community_discovery_state SET response_version=response_version+1 WHERE community_id=$1",[north]);
    await request(coverUrl,404);
    await data.pictures();
    await data.artwork();
  });

  await t.test("fresh authority after file I/O and final clock checks", async t => {
    const options = "-c search_path="+schema;
    const reader = new pg.Pool({ connectionString: readerUrl, options });
    const writer = new pg.Pool({ connectionString: snapshotWriterUrl, options });
    t.after(async () => { await Promise.all([reader.end(),writer.end()]); });
    for (const connection of [reader,writer]) {
      await assert.rejects(connection.query("UPDATE blob_refs SET picture_binding=NULL"),{ code: "42501" });
    }
    let during: () => Promise<unknown> = async () => {};
    let samples = 0, final = start;
    const server = createServer(createReadHandler({ reader,writer,
      clock: () => ++samples === 4 ? final : start,
      blobs: { async get(key, cap, length) {
        const bytes = await blobStore.get(key, cap, length);
        await during();
        return bytes;
      } },
    }));
    const host = await listen(server);
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const suppress = (scope: string) => pool.query(`INSERT INTO moderation_overrides
      (override_id,deployment_id,scope_kind,community_id,target_id,action,reason_code)
      VALUES(gen_random_uuid(),$1,$2,$3,$4,'suppress_media','fixture')`,
      [deploymentId,scope,north,scope === "post" ? post : north]);
    during = async () => {
      data.setAvatar(jpeg(51));
      await data.pictures();
    };
    await request(avatarUrl,409,range,"GET",host);
    data.setAvatar(avatar);
    await data.pictures();
    during = () => suppress("post");
    await request(media,404,conditional,"GET",host);
    assert.equal((await song()).mediaUrl,null);
    await request(art,404,range);
    await pool.query("DELETE FROM moderation_overrides");
    during = () => suppress("community");
    await request(avatarUrl,404,range,"GET",host);
    assert.equal((await display())?.cover,null);
    await pool.query("DELETE FROM moderation_overrides");
    during = async () => {
      const next = randomUUID();
      await pool.query("UPDATE community_discovery_state SET generation=$1 WHERE community_id=$2",[next,north]);
      await pool.query("UPDATE community_post_overlays SET bound_generation=$1 WHERE community_id=$2",[next,north]);
    };
    await request(media,404,range,"GET",host);
    await request(media,200);
    during = async () => {
      await pool.query("UPDATE communities SET controller_revision=2,web2_bound_controller_rev=2,hns_bound_controller_rev=2 WHERE community_id=$1",[north]);
      await pool.query("UPDATE community_discovery_state SET bound_controller_rev=2 WHERE community_id=$1",[north]);
    };
    await request(media,404,conditional,"GET",host);
    await request(media,200);
    during = () => pool.query("UPDATE deployments SET freeze_reason='private'");
    await request(media,503,range,"GET",host);
    await pool.query("UPDATE deployments SET freeze_reason=NULL");
    during = () => pool.query("UPDATE community_discovery_state SET grant_expires_at_ms=$1",[start+29000]);
    const renewed = await request(media,206,range,"GET",host);
    assert.equal(renewed.h.get("x-pirate-deadline-ms"),String(start+27000));
    during = async () => {};
    for (const headers of [conditional,{range:"bytes=-0"},range] as const) {
      samples = 0;
      final = start-1;
      await request(media,503,headers,"GET",host);
      assert.equal(samples,4);
    }
    samples = 0;
    final = start+29000;
    await request(media,503,conditional,"GET",host);
  });

  await t.test("superseded and recovered editions, item and discovery expiry", async () => {
    const next = await data.publish(2);
    const updated = detail+"/r/2/"+next+"/media";
    await request(media,409,range);
    await request(updated,200);
    await pool.query("UPDATE post_revisions SET quarantined=true WHERE revision=2");
    await pool.query("UPDATE posts SET displayed_rev=1,recovery_state='recovered' WHERE chain_latest_rev=2");
    await request(media,404);
    await pool.query("UPDATE community_post_overlays SET chain_revision=1,manifest_sha256=$1 WHERE community_id=$2 AND post_id=$3",
      [digest,north,post]);
    await request(media,200);
    await request(updated,409);
    await pool.query("UPDATE community_post_overlays SET item_expires_at_ms=$1",[start+5]);
    now = start+5;
    await request(media,404,range);
    await data.pictures();
    now = start+29000;
    await request(coverUrl,404,conditional);
  });
}
