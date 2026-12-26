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
import { freezeDeployment, updateTipWatcherState, withTransaction } from "../packages/db/store.ts";
import { deploymentId, parseCommunity, parsePost, parseSongs } from "../packages/public-api/contract.ts";
import { createReadHandler } from "../packages/public-api/http.ts";
import { createReadService } from "../services/public-api.ts";
import { openIsolatedTestDatabase } from "./fixtures/isolated-deployments.ts";
import { jpeg, mediaProjection } from "./fixtures/media-projection.ts";
import { anchor, block, generation, north, post, second, south, start } from "./fixtures/public-projection.ts";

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
  // Leave a real interrupted delta, then reproduce the old worker's omission
  // of the staged expiry from its still-live overlay.
  const recover = await data.stageSong("delta",{ expiresAtMs: start-1 });
  const legacy = await pool.query(`UPDATE community_post_overlays SET item_expires_at_ms=NULL
    WHERE deployment_id=$1 AND community_id=$2 AND post_id=$3 AND item_expires_at_ms=$4`,
    [deploymentId,north,post,start-1]);
  assert.equal(legacy.rowCount,1);
  const urls = logins.map(role => {
    const url = new URL(process.env.DATABASE_URL!);
    url.username = role;
    url.password = randomUUID();
    return url;
  });
  await withTransaction(pool, async client => {
    for (const migration of ["0003_public_reads","0004_picture_bindings", "0005_mixed_reads"]) {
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
  async function song(postId = post) {
    const result = parsePost(await (await fetch(origin+detail.replace(post,postId))).json(),{ ...ctx, postId });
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
  await t.test("upgrade expires legacy grants until fresh discovery catches up", async () => {
    const staged = await pool.query(`SELECT e.event_json->'post'->>'expiresAtMs' AS expiry
      FROM staged_delta_events e JOIN discovery_delta_chains c USING (chain_id)
      WHERE c.deployment_id=$1 AND c.community_id=$2 AND NOT c.retired`,[deploymentId,north]);
    assert.deepEqual(staged.rows,[{ expiry: String(start-1) }]);
    assert.equal((await pool.query("SELECT 1 FROM community_discovery_state WHERE grant_expires_at_ms<>0")).rowCount,0);
    const unbound = await pool.query(`SELECT 1 FROM blob_refs WHERE deployment_id=$1 AND community_id=$2
      AND owner_kind IN ('community_avatar','community_cover','artwork') AND picture_binding IS NULL`,
      [deploymentId,north]);
    assert.equal(unbound.rowCount,3);
    assert.equal(await display(),null);
    await request(detail,404);
    await request(media,404,range);
    await request(media,404,conditional);
    await request(art,404);
    await request(avatarUrl,404);
    await request(coverUrl,404);
    await recover();
    assert.equal((await song()).mediaUrl,media);
    assert.deepEqual((await request(media,200)).body,audio);
    assert.equal((await display())?.cover,null);
    await request(coverUrl,404);
    await request(detail.replace(north,south),404);
    await data.refreshSouth();
    await request(detail.replace(north,south),200);
  });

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

  await t.test("partial song permissions only narrow practice until promotion", async () => {
    const all = { study: true, karaoke: true, dance: true };
    const none = { study: false, karaoke: false, dance: false };
    async function checkPractice(postId: typeof post, state: "waiting" | "published", flags: typeof all, links = flags) {
      const item = await song(postId);
      assert.equal(item.catalogState,state);
      assert.deepEqual(item.activities,flags);
      assert.equal(item.studyUrl !== null,links.study);
      assert.equal(item.karaokeUrl !== null,links.karaoke);
      assert.equal(item.danceUrl !== null,links.dance);
      assert.equal(item.openDraw !== null,links.karaoke);
      if (postId === post) {
        assert.equal(item.mediaUrl,media);
        assert.equal(item.artworkUrl,art);
        assert.deepEqual((await request(media,200)).body,audio);
        assert.deepEqual((await request(art,200)).body,avatar);
      }
    }
    await checkPractice(post,"published",all);
    for (const mode of ["snapshot","delta"] as const) {
      const resume = await data.stageSong(mode,{ catalogState: "waiting" },...(mode === "delta" ? [{}] : []));
      await checkPractice(post,"waiting",none);
      await checkPractice(second,"published",all);
      await resume();
      await checkPractice(post,"published",all);

      const restore = mode === "snapshot"
        ? await data.stageSong(mode,{ activities: { ...all, study: false, dance: false } })
        : await data.stageSong(mode,{ activities: { ...all, karaoke: false } },
          { activities: { ...all, dance: false } },{});
      await checkPractice(post,"published",mode === "snapshot" ? { ...none, karaoke: true } : { ...none, study: true });
      await checkPractice(second,"published",all);
      await restore();
      await checkPractice(post,"published",all);
    }

    const { retry, promote } = await data.stageFeatures();
    await checkPractice(post,"published",all,{ ...all, karaoke: false });
    const community = parseCommunity(await (await fetch(origin+directory)).json(),ctx).item;
    assert.equal(community.features?.karaoke,false);
    assert.equal(community.openDrawCount,0);
    assert.equal((await pool.query(`SELECT 1 FROM community_open_draws WHERE deployment_id=$1 AND community_id=$2`,
      [deploymentId,north])).rowCount,0);
    await retry();
    await checkPractice(post,"published",all,{ ...none, study: true });
    await promote();
    await checkPractice(post,"published",all);
  });

  await t.test("single ranges, huge decimals, strong and weak conditions, anonymous routes", async () => {
    const huge = "9".repeat(400);
    for (const [value,first,last] of [["0-0",0,0],["0002-004",2,4],["41-",41,audio.length-1],
      ["-7",audio.length-7,audio.length-1],["2-"+huge,2,audio.length-1],["-"+huge,0,audio.length-1]] as const) {
      const headers = { range: "bytes="+value, "if-range": tag };
      const { h,body } = await request(media,206,headers);
      assert.deepEqual(body,audio.subarray(first,last+1));
      assert.equal(h.get("content-range"),`bytes ${first}-${last}/${audio.length}`);
      const head = await request(media,200,headers,"HEAD");
      assert.equal(head.h.get("content-length"),String(audio.length));
      assert.equal(head.h.get("content-range"),null);
    }
    for (const invalid of [huge+"-","-0","-","5-4","0-2,4-5","1.5-","3-4x",audio.length+"-"]) {
      const headers = { range: "bytes="+invalid };
      assert.equal((await request(media,416,headers)).h.get("content-range"),"bytes */"+audio.length);
      const head = await request(media,200,headers,"HEAD");
      assert.equal(head.h.get("content-length"),String(audio.length));
      assert.equal(head.h.get("content-range"),null);
    }
    for (const stale of ['"stale"',"W/"+tag,"invalid"]) {
      assert.deepEqual((await request(media,200,{ ...range, "if-range": stale })).body,audio);
    }
    await request(media,304,{ ...range, "if-none-match": '"other", W/'+tag });
    await request(media,412,{ "if-match": "W/"+tag });
    await request(media,206,{ ...range, "if-match": tag });
    await request(media,304,{ ...range, ...conditional },"HEAD");
    await request(media,412,{ ...range, "if-match": "W/"+tag },"HEAD");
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

  async function checkPictures(absent?: "avatar" | "cover") {
    const pictures = await display();
    assert.equal((await song()).artworkUrl,art);
    assert.deepEqual((await request(art,200)).body,avatar);
    for (const [slot,url,bytes] of [["avatar",avatarUrl,avatar],["cover",coverUrl,cover]] as const) {
      if (slot === absent) {
        assert.equal(pictures?.[slot],null);
        await request(url,404,conditional);
      } else {
        assert.equal(pictures?.[slot]?.url,url);
        assert.deepEqual((await request(url,200)).body,bytes);
      }
    }
  }

  const renew = (until: number) => pool.query(`UPDATE community_discovery_state
    SET response_version=response_version+1, issued_at_ms=issued_at_ms+1, grant_expires_at_ms=$1
    WHERE community_id=$2`,[until,north]);

  await t.test("a newer success or failure wins for each mutable picture", async () => {
    for (const [slot,bytes] of [["avatar",avatar],["cover",cover]] as const) {
      const lateSuccess = await data.deferredPicture(slot,true);
      try {
        data.setPicture(slot);
        await data.pictures();
        await checkPictures(slot);
      } finally {
        await lateSuccess();
      }
      await checkPictures(slot);

      const lateFailure = await data.deferredPicture(slot,false);
      try {
        data.setPicture(slot,bytes);
        await data.pictures();
        await checkPictures();
      } finally {
        await lateFailure();
      }
      await checkPictures();
    }
  });

  await t.test("an avatar reservation leaves an in-flight cover poll current", async () => {
    const finishCover = await data.deferredPicture("cover",true);
    const finishAvatar = await data.deferredPicture("avatar",false);
    try {
      assert.equal((await finishCover()).coverUpdated,true);
    } finally {
      await finishAvatar();
    }
    await checkPictures("avatar");
    await data.pictures();
    await checkPictures();
  });

  await t.test("ordinary renewals and display edits keep all verified pictures", async () => {
    const stale = await data.deferredPicture("cover",true);
    try {
      await renew(start+27000);
      await checkPictures();
    } finally {
      assert.equal((await stale()).coverUpdated,false);
    }
    await pool.query(`UPDATE community_discovery_state SET response_version=response_version+1,
      display_json=display_json || '{"description":"Updated description"}'::jsonb WHERE community_id=$1`,[north]);
    assert.equal((await display())?.description,"Updated description");
    await checkPictures();
  });

  await t.test("removing and restoring a path invalidates only that slot", async () => {
    for (const slot of ["avatar","cover"] as const) {
      await pool.query(`UPDATE community_discovery_state SET display_json=display_json || $1::jsonb
        WHERE community_id=$2`,[{ [slot+"Url"]: null },north]);
      await checkPictures(slot);
      await pool.query(`UPDATE community_discovery_state SET display_json=display_json || $1::jsonb
        WHERE community_id=$2`,[{ [slot+"Url"]: "/api/public/community/"+slot+".jpg" },north]);
      await checkPictures(slot);
      await data.pictures();
      await checkPictures();
    }
  });

  async function checkArtworkWithheld() {
    const item = await song();
    assert.equal(item.artworkUrl,null);
    assert.equal(item.mediaUrl,media);
    assert.equal(item.titleOverride,null);
    await request(art,404,conditional);
    await request(art,404,range);
    assert.deepEqual((await request(media,200)).body,audio);
    await request(media,304,conditional);
    const refs = await pool.query(`SELECT 1 FROM blob_refs WHERE deployment_id=$1 AND community_id=$2
      AND owner_kind='artwork' AND owner_id=$3`,[deploymentId,north,post]);
    assert.equal(refs.rowCount,0);
  }

  await t.test("partial song pages revoke artwork before catch-up without publishing replacements", async () => {
    for (const mode of ["snapshot","delta"] as const) {
      let promote!: () => Promise<void>;
      const pending = await data.artwork(async () => {
        promote = mode === "snapshot"
          ? await data.stageSong(mode,{ artworkSha256: sha256Hex(cover), titleOverride: "Pending" })
          : await data.stageSong(mode,{ hasArtwork: false, artworkSha256: null },{ titleOverride: "Pending" });
      });
      assert.deepEqual(pending,{ updated: false, reason: "artwork_commit_fenced" });
      await checkArtworkWithheld();
      assert.equal((await data.artwork()).updated,false);
      await request(detail.replace(post,second),200);
      await request(detail.replace(north,south),200);
      await request(avatarUrl,200);
      await request(coverUrl,200);
      await promote();
      await checkArtworkWithheld();
      assert.equal((await data.artwork()).updated,true);
      await checkPictures();
    }
  });

  await t.test("partial deadlines shorten audio and artwork until a fresh promotion", async () => {
    for (const mode of ["snapshot","delta"] as const) {
      const expiry = start+1000;
      const promote = mode === "snapshot"
        ? await data.stageSong(mode,{ expiresAtMs: expiry })
        : await data.stageSong(mode,{ expiresAtMs: expiry },{ expiresAtMs: start+5000 },{ expiresAtMs: null });
      assert.equal((await song()).deadlineMs,expiry);
      for (const path of [media,art]) {
        const result = await request(path,206,range);
        assert.equal(result.h.get("x-pirate-deadline-ms"),String(expiry));
        await request(path,304,conditional);
      }
      const atExpiry = createReadService({ schema, blobRoot: root, readerUrl, snapshotWriterUrl, clock: () => expiry });
      try {
        const host = await listen(atExpiry.server);
        await request(detail,404,{},"GET",host);
        await request(media,404,conditional,"GET",host);
        await request(art,404,range,"GET",host);
        await request(avatarUrl,200,{},"GET",host);
        await promote(expiry);
        await request(media,200,{},"GET",host);
        await request(art,200,{},"GET",host);
      } finally {
        await atExpiry.close();
      }
      assert.equal((await song()).deadlineMs,start+27000);
      await checkPictures();
    }
  });

  await t.test("a changed edition, hidden song or removal withholds both byte routes until promotion", async () => {
    for (const change of [{ chainRevision: "2" },{ manifestSha256: sha256Hex("replacement") },
      { visible: false },"removed"] as const) {
      const promote = await data.stageSong("delta",change,{});
      await request(detail,404);
      await request(media,404,range);
      await request(art,404,conditional);
      assert.equal((await data.artwork()).updated,false);
      await promote();
      await checkArtworkWithheld();
      await data.artwork();
      await checkPictures();
    }
  });

  await t.test("terminal song events cannot restore artwork without a fresh poll", async () => {
    const removal = { hasArtwork: false, artworkSha256: null };
    for (const [mode,change] of [
      ["single",removal], ["snapshot",removal], ["staged",removal], ["stagedSnapshot",removal],
      ["single","removed"], ["snapshot",{ visible: false }],
      ["single",{ artworkSha256: sha256Hex(cover) }],
      ["snapshot",{ chainRevision: "2" }], ["single",{ manifestSha256: sha256Hex("replacement") }],
      ["omitted",{}],
    ] as const) {
      const pending = await data.artwork(async () => {
        await data.restoreArtwork(mode,change,checkArtworkWithheld);
        await checkArtworkWithheld();
      });
      assert.deepEqual(pending,{ updated: false, reason: "artwork_commit_fenced" });
      await checkArtworkWithheld();
      await request(detail.replace(post,second),200);
      await request(detail.replace(north,south),200);
      await request(avatarUrl,200);
      await request(coverUrl,200);
      assert.equal((await data.artwork()).updated,true);
      await checkPictures();
    }
  });

  await t.test("unchanged song approval keeps only the verified active edition", async () => {
    await pool.query(`INSERT INTO blob_refs (deployment_id,community_id,owner_kind,owner_id,owner_rev,
        sha256,storage_key,picture_binding,picture_manifest,picture_web2_generation)
      SELECT deployment_id,community_id,owner_kind,owner_id,2,sha256,storage_key,picture_binding,$4,picture_web2_generation
      FROM blob_refs WHERE deployment_id=$1 AND community_id=$2 AND owner_kind='artwork' AND owner_id=$3`,
      [deploymentId,north,post,sha256Hex("other edition")]);
    for (const mode of ["single","snapshot"] as const) {
      await data.restoreArtwork(mode,{ titleOverride: "Temporary" });
      const refs = await pool.query(`SELECT owner_rev FROM blob_refs WHERE deployment_id=$1 AND community_id=$2
        AND owner_kind='artwork' AND owner_id=$3`,[deploymentId,north,post]);
      assert.deepEqual(refs.rows,[{ owner_rev: "1" }]);
      await checkPictures();
    }
  });

  await t.test("an interrupted delta display revokes a slot before its metadata event", async () => {
    for (const slot of ["avatar","cover"] as const) {
      const before = await display();
      const finish = await data.deferredPicture(slot,true);
      let promote!: () => Promise<void>;
      try {
        promote = await data.stageDisplay(slot);
        const state = (await pool.query(`SELECT avatar_poll,cover_poll,display_json FROM community_discovery_state
          WHERE deployment_id=$1 AND community_id=$2`,[deploymentId,north])).rows[0];
        assert.equal(state[slot+"_poll"],null);
        assert.equal(state.display_json[slot+"Url"],null);
        assert.equal((await display())?.name,before?.name);
        assert.equal((await pool.query(`SELECT 1 FROM blob_refs WHERE deployment_id=$1 AND community_id=$2
          AND owner_kind=$3`,[deploymentId,north,"community_"+slot])).rowCount,0);
        await checkPictures(slot);
      } finally {
        const result = await finish();
        assert.equal(slot === "avatar" ? result.avatarUpdated : result.coverUpdated,false);
      }
      await checkPictures(slot);
      await promote();
      await checkPictures(slot);
      await data.pictures();
      await checkPictures();
    }
  });

  await t.test("metadata removal and restoration within discovery catch-up revoke one slot", async () => {
    for (const [slot,mode] of [["avatar","single"],["cover","staged"],["avatar","snapshot"]] as const) {
      const finish = await data.deferredPicture(slot,true);
      try {
        await data.restorePath(slot,mode,() => checkPictures(slot));
        const state = (await pool.query(`SELECT avatar_poll,cover_poll,display_json
          FROM community_discovery_state WHERE community_id=$1`,[north])).rows[0];
        assert.equal(state.display_json[slot+"Url"],"/api/public/community/"+slot+".jpg");
        assert.equal(state[slot+"_poll"],null);
        await checkPictures(slot);
      } finally {
        const result = await finish();
        assert.equal(slot === "avatar" ? result.avatarUpdated : result.coverUpdated,false);
      }
      await checkPictures(slot);
      await data.pictures();
      await checkPictures();
    }
  });

  await t.test("only the same Web2 generation can retain or finish a picture", async () => {
    async function replaceAuthority(generation: number) {
      await withTransaction(pool,async client => {
        await client.query(`UPDATE proof_authorities SET generation=$1,invalidated_at=$2
          WHERE deployment_id=$3 AND proof_type='web2'`,[generation,start/1000-16+generation,deploymentId]);
        await client.query(`UPDATE communities SET web2_accepted_gen=$1,web2_observed_at=$2
          WHERE deployment_id=$3 AND community_id=$4`,[generation,start/1000-15+generation,deploymentId,north]);
      });
    }
    async function checkRevoked() {
      const pictures = await display();
      assert.equal(pictures?.avatar,null);
      assert.equal(pictures?.cover,null);
      assert.equal((await song()).artworkUrl,null);
      for (const path of [avatarUrl,coverUrl,art]) await request(path,404,conditional);
      await request(media,200);
    }

    const same = await data.deferredPicture("cover",true);
    try {
      await pool.query(`UPDATE proof_authorities SET verifier=$1 WHERE deployment_id=$2 AND proof_type='web2'`,
        ["0x"+"5".repeat(40),deploymentId]);
      await checkPictures();
    } finally {
      assert.equal((await same()).coverUpdated,true);
    }
    await data.pictures();

    const late = await data.deferredPicture("cover",true);
    try {
      assert.deepEqual(await data.artwork(() => replaceAuthority(2)),{ updated: false, reason: "artwork_commit_fenced" });
      await checkRevoked();
    } finally {
      assert.equal((await late()).coverUpdated,false);
    }
    await checkRevoked();
    await data.pictures();
    assert.equal((await song()).artworkUrl,null);
    await data.artwork();
    await checkPictures();

    const failed = await data.deferredPicture("cover",false);
    try {
      await replaceAuthority(3);
    } finally {
      await failed();
    }
    // A stale failure must leave the prior reference untouched, even though
    // the reader now excludes it by generation.
    const retained = await pool.query(`SELECT picture_web2_generation FROM blob_refs
      WHERE deployment_id=$1 AND community_id=$2 AND owner_kind='community_cover'`,[deploymentId,north]);
    assert.deepEqual(retained.rows,[{ picture_web2_generation: "2" }]);
    await checkRevoked();
    await data.artwork();
    assert.equal((await display())?.avatar,null);
    await data.pictures();
    await checkPictures();
  });

  await t.test("artwork writes roll back on clock regression or either deadline", async () => {
    const grant = (offset: number) => pool.query(`UPDATE community_discovery_state SET grant_expires_at_ms=$1
      WHERE deployment_id=$2 AND community_id=$3`,[start+offset,deploymentId,north]);
    await pool.query(`DELETE FROM blob_refs WHERE deployment_id=$1 AND community_id=$2
      AND owner_kind='artwork' AND owner_id=$3`,[deploymentId,north,post]);
    for (const [fresh,finish] of [[28000,27000],[1000,1000],[27000,-1]] as const) {
      let stored = false, samples = 0;
      const result = await data.artwork(async () => {
        await grant(fresh);
        stored = true;
      }, () => stored && ++samples > 1 ? start+finish : start);
      assert.equal(samples,2);
      assert.deepEqual(result,{ updated: false, reason: "artwork_commit_fenced" });
      await grant(27000);
      assert.equal((await song()).artworkUrl,null);
      await request(art,404);
    }
    assert.equal((await data.artwork()).updated,true);
    await checkPictures();
  });

  await t.test("picture replacement, failed refresh, resync and generation rotation", async () => {
    data.setPicture("avatar",jpeg(51));
    await data.pictures();
    await request(avatarUrl,409,conditional);
    data.setPicture("avatar");
    await data.pictures();
    await checkPictures("avatar");
    data.setPicture("avatar",avatar);
    await data.pictures();
    await pool.query("UPDATE community_discovery_state SET resync_epoch=resync_epoch+1 WHERE community_id=$1",[north]);
    for (const path of [art,avatarUrl,coverUrl]) await request(path,404);
    await data.pictures();
    await data.artwork();
    await checkPictures();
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
    await checkPictures();
  });

  await t.test("picture polls require the current discovery grant after same-head recovery", async () => {
    async function noPictures() {
      const before = data.fetchCount();
      assert.deepEqual(await data.artwork(),{ updated: false, reason: "discovery_not_ready" });
      assert.deepEqual(await data.pictures(),{ avatarUpdated: false, coverUpdated: false });
      assert.equal(data.fetchCount(),before);
      assert.equal(await display(),null);
      for (const path of [art,avatarUrl,coverUrl]) await request(path,404,conditional);
    }

    // Sequence loss does not rotate a picture binding. Completion must recheck the grant itself.
    const late = await data.artwork(async () => {
      await pool.query(`UPDATE community_discovery_state SET highest_head_seq=active_seq+1
        WHERE deployment_id=$1 AND community_id=$2`,[deploymentId,north]);
    });
    assert.deepEqual(late,{ updated: false, reason: "artwork_commit_fenced" });
    await noPictures();
    await pool.query(`UPDATE community_discovery_state SET highest_head_seq=active_seq,
      last_ok_at=to_timestamp($3) WHERE deployment_id=$1 AND community_id=$2`,[deploymentId,north,start/1000-30]);
    await noPictures();
    await pool.query(`UPDATE community_discovery_state SET last_ok_at=to_timestamp($3)
      WHERE deployment_id=$1 AND community_id=$2`,[deploymentId,north,start/1000]);
    const retire = (value: boolean) => pool.query(`UPDATE community_generation_watermarks SET retired=$4
      WHERE deployment_id=$1 AND community_id=$2 AND generation=$3`,[deploymentId,north,generation,value]);
    assert.equal((await retire(true)).rowCount,1);
    try {
      await noPictures();
    } finally {
      await retire(false);
    }
    await checkPictures();

    const pending = await data.artwork(async () => {
      const frozen = await freezeDeployment(pool,deploymentId,"source_unavailable");
      assert.equal(frozen.frozen,true);
      // Model the scanner clearing the freeze at the same served head. The old grant stays in place.
      const restored = await pool.query(`UPDATE deployments SET freeze_reason=NULL WHERE deployment_id=$1
        AND served_block=$2 AND served_block_hash=$3 AND reconciliation_version=$4`,
        [deploymentId,block,anchor,frozen.reconciliationVersion.toString()]);
      assert.equal(restored.rowCount,1);
      const watcher = await updateTipWatcherState(pool,{ deploymentId,
        expectedReconciliationVersion: frozen.reconciliationVersion, expectedServedBlock: BigInt(block),
        expectedServedBlockHash: anchor, observedTipBlock: BigInt(block), observedTipHash: anchor,
        coveredFromBlock: BigInt(block), ok: true, lastError: null, observedAtMs: start });
      assert.equal(watcher.updated,true);
    });
    assert.deepEqual(pending,{ updated: false, reason: "artwork_commit_fenced" });
    const stale = await pool.query(`SELECT 1 FROM community_discovery_state s JOIN deployments d USING (deployment_id)
      WHERE s.deployment_id=$1 AND s.community_id=$2 AND s.bound_reconciliation_version<>d.reconciliation_version
        AND NOT s.resync_required AND s.grant_expires_at_ms>$3`,[deploymentId,north,start]);
    assert.equal(stale.rowCount,1);
    await noPictures();
    await data.rebindDiscovery();
    await request(media,200);
    assert.equal((await song()).artworkUrl,null);
    for (const path of [art,avatarUrl,coverUrl]) await request(path,404);
    assert.equal((await data.artwork()).updated,true);
    assert.deepEqual(await data.pictures(),{ avatarUpdated: true, coverUpdated: true });
    await checkPictures();
  });

  await t.test("independent proofs, fresh authority after file I/O and final clock checks", async t => {
    const options = "-c search_path="+schema;
    const reader = new pg.Pool({ connectionString: readerUrl, options });
    const writer = new pg.Pool({ connectionString: snapshotWriterUrl, options });
    t.after(async () => { await Promise.all([reader.end(),writer.end()]); });
    for (const connection of [reader,writer]) {
      await assert.rejects(connection.query("UPDATE blob_refs SET picture_binding=NULL"),{ code: "42501" });
      await assert.rejects(connection.query("UPDATE community_discovery_state SET avatar_poll=NULL"),{ code: "42501" });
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
    const hold = (proof: "hns" | "web2") => pool.query(`INSERT INTO adverse_holds
      (hold_id,deployment_id,scope_kind,community_id,proof_type,reason_code,observed_block_number,observed_block_hash,log_identity)
      VALUES(gen_random_uuid(),$1,'proof_type',$2,$3,'held',39000001,$4,'event')`,[deploymentId,north,proof,anchor]);
    const clearHold = () => pool.query(`DELETE FROM adverse_holds
      WHERE deployment_id=$1 AND community_id=$2 AND scope_kind='proof_type'`,[deploymentId,north]);
    const hnsExpiry = (seconds: number) => pool.query(`UPDATE communities SET hns_valid_until=$1
      WHERE deployment_id=$2 AND community_id=$3`,[start/1000+seconds,deploymentId,north]);
    const proofs = async () => parseCommunity(await (await fetch(origin+directory)).json(),ctx).item.proofs;
    await hnsExpiry(5);
    try {
      for (const [path,bytes] of [[media,audio],[art,avatar],[avatarUrl,avatar],[coverUrl,cover]] as const) {
        during = () => hold("hns");
        const result = await request(path,206,range,"GET",host);
        assert.deepEqual(result.body,bytes.subarray(0,3));
        assert.equal(result.h.get("x-pirate-deadline-ms"),String(start+5000));
        assert.deepEqual(await proofs(),{ web2: true, hns: false });
        during = clearHold;
        const restored = await request(path,304,conditional,"GET",host);
        assert.equal(restored.h.get("x-pirate-deadline-ms"),String(start+5000));
        during = () => hold("web2");
        await request(path,404,conditional,"GET",host);
        assert.deepEqual(await proofs(),{ web2: false, hns: true });
        await clearHold();
      }
    } finally {
      await clearHold();
      await hnsExpiry(3600);
    }
    const suppress = (scope: string) => pool.query(`INSERT INTO moderation_overrides
      (override_id,deployment_id,scope_kind,community_id,target_id,action,reason_code)
      VALUES(gen_random_uuid(),$1,$2,$3,$4,'suppress_media','fixture')`,
      [deploymentId,scope,north,scope === "post" ? post : north]);
    for (const path of [avatarUrl,coverUrl,art]) {
      during = () => renew(start+28000);
      const result = await request(path,206,range,"GET",host);
      assert.equal(result.h.get("x-pirate-deadline-ms"),String(start+27000));
      await renew(start+27000);
    }
    await checkPictures();
    during = async () => {
      data.setPicture("avatar",jpeg(51));
      await data.pictures();
    };
    await request(avatarUrl,409,range,"GET",host);
    data.setPicture("avatar",avatar);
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
    await data.pictures();
    await data.artwork();
    await checkPictures();
    during = async () => {
      await pool.query("UPDATE communities SET controller_revision=2,web2_bound_controller_rev=2,hns_bound_controller_rev=2 WHERE community_id=$1",[north]);
      await pool.query("UPDATE community_discovery_state SET bound_controller_rev=2 WHERE community_id=$1",[north]);
    };
    await request(media,404,conditional,"GET",host);
    await request(media,200);
    for (const path of [art,avatarUrl,coverUrl]) await request(path,404);
    during = () => pool.query("UPDATE deployments SET freeze_reason='private'");
    await request(media,503,range,"GET",host);
    await pool.query("UPDATE deployments SET freeze_reason=NULL");
    during = () => renew(start+29000);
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

  await t.test("shared artwork across hydration, superseded and recovered editions, item and discovery expiry", async () => {
    const reference = async () => {
      const refs = await pool.query(`SELECT cid,picture_binding,picture_manifest,picture_web2_generation FROM blob_refs
        WHERE deployment_id=$1 AND community_id=$2 AND owner_kind='artwork' AND owner_id=$3 AND owner_rev=2
          AND sha256=$4`,[deploymentId,north,post,sha256Hex(avatar)]);
      assert.equal(refs.rowCount,1);
      return refs.rows[0];
    };
    let bound: Awaited<ReturnType<typeof reference>> | undefined;
    const next = await data.publish(2,async (manifest,cid) => {
      const path = detail+"/r/2/"+manifest+"/artwork";
      assert.deepEqual(await reference(),{ cid, picture_binding: null, picture_manifest: null, picture_web2_generation: null });
      assert.equal((await song()).artworkUrl,null);
      await request(path,404);
      assert.equal((await data.artwork()).updated,true);
      bound = await reference();
      assert.equal(bound.cid,null);
      assert.ok(bound.picture_binding && bound.picture_web2_generation);
      assert.equal(bound.picture_manifest,manifest);
      assert.equal((await song()).artworkUrl,path);
      assert.deepEqual((await request(path,200)).body,avatar);
    });
    assert.deepEqual(await reference(),bound);
    const updatedArt = detail+"/r/2/"+next+"/artwork";
    assert.equal((await song()).artworkUrl,updatedArt);
    assert.deepEqual((await request(updatedArt,200)).body,avatar);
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
