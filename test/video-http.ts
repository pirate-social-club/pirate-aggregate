import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import type { TestContext } from "node:test";
import type { PgPool } from "../packages/db/store.ts";
import { deploymentId, parseAuthor, parseFeed, parsePost } from "../packages/public-api/contract.ts";
import { live, type mixedProjection, video } from "./fixtures/mixed-projection.ts";
import { author, block, north, post, south, start } from "./fixtures/public-projection.ts";

export async function videoHttp(t: TestContext, pool: PgPool, base: string,
  data: Awaited<ReturnType<typeof mixedProjection>>) {
  const { frame, audio, videoHash, audioHash, blobStore } = data;
  const detail = "/posts/"+north+"/"+video;
  const media = "/v1/"+deploymentId+detail+"/r/1/"+data.digest+"/media";
  const tag = '"'+videoHash+'"', range = { range: "bytes=0-3" };
  const ctx = { deploymentId, nowMs: start };
  async function request(path: string, status: number, headers: Record<string,string> = {}, method = "GET") {
    const res = await fetch(new URL(path,base),{ headers, method, credentials: "omit" });
    const body = Buffer.from(await res.arrayBuffer()), h = res.headers;
    assert.equal(res.status,status,method+" "+path+" returned "+res.status);
    assert.equal(h.get("cache-control"),"no-store");
    assert.equal(h.get("access-control-allow-origin"),"*");
    assert.equal(h.get("access-control-allow-methods"),"GET, HEAD, OPTIONS");
    assert.equal(h.get("access-control-allow-headers"),"Range, If-Range");
    assert.equal(h.get("access-control-expose-headers"),
      "Content-Range, Accept-Ranges, ETag, X-Pirate-Snapshot-Block, X-Pirate-Evaluated-At, X-Pirate-Deadline-Ms");
    assert.equal(h.get("access-control-allow-credentials"),null);
    assert.equal(h.get("set-cookie"),null);
    if (method === "HEAD" || status === 204 || status === 304) assert.equal(body.length,0);
    if ([400,404,409].includes(status)) {
      for (const key of ["etag","accept-ranges","content-range","x-pirate-deadline-ms",
        "x-pirate-evaluated-at","x-pirate-snapshot-block"]) assert.equal(h.get(key),null,key);
      if (status === 409) assert.equal(JSON.parse(body.toString()).error,"edition_superseded");
    } else if (status !== 204) {
      assert.equal(h.get("etag"),tag);
      assert.equal(h.get("accept-ranges"),"bytes");
      assert.equal(h.get("x-pirate-snapshot-block"),String(block));
      assert.equal(h.get("x-pirate-evaluated-at"),String(start));
      assert.equal(h.get("x-pirate-deadline-ms"),String(start+12000));
      if (status === 200 || status === 206) {
        assert.equal(h.get("content-type"),"video/mp4");
        assert.equal(h.get("content-length"),String(status === 200 ? frame.length : body.length));
        if (status === 200) {
          assert.equal(h.get("content-range"),null);
          if (method === "GET") assert.deepEqual(body,frame);
        }
      }
    }
    return { body,h };
  }
  async function json(path: string) {
    const res = await fetch(base+path);
    assert.equal(res.status,200,path);
    return res.json();
  }
  async function links(expected: string | null) {
    const item = parsePost(await json(detail),{ ...ctx, communityId: north, postId: video }).item;
    assert.ok(item.kind === "video");
    assert.equal(item.mediaUrl,expected);
    assert.equal(item.backingSongTitle,"Backing track");
    assert.ok(!("artworkUrl" in item));
    const feed = parseFeed(await json("/feed"),ctx);
    const profile = parseAuthor(await json("/authors/"+north+"/"+author),{ ...ctx, communityId: north, authorId: author });
    for (const page of [feed,profile]) {
      assert.deepEqual(page.items.find(i => i.postId === video),item);
      const card = page.items.find(i => i.postId === live);
      assert.ok(card?.kind === "live" && !("mediaUrl" in card));
    }
    const other = feed.items.find(i => i.communityId === south && i.postId === post);
    assert.ok(other?.kind === "song" && other.mediaUrl);
    return item.mediaUrl;
  }
  async function unavailable() {
    await request(media,404,range);
    await request(media,404,{ "if-none-match": tag },"HEAD");
    await request(media,404,{},"OPTIONS");
  }

  await t.test("only the pinned video URL serves anonymous MP4 bytes",async () => {
    const url = await links(media);
    assert.ok(url);
    await request(url,200);
    await request(url,200,range,"HEAD");
    await request(url,204,{ "access-control-request-method": "GET",
      "access-control-request-headers": "range,if-range" },"OPTIONS");
    await request(url,400,{ cookie: "fixture=1" });
    await request(url,400,{ authorization: "fixture" });
    await request(url.replace("/media","/artwork"),404);
    await request(url.replace(video,live),404);
    await request(url.replace(north,south),404);
    await request(url.replace(data.digest,videoHash),409,range);
    await request(url.replace("/r/1/","/r/2/"),409,{ "if-none-match": tag });
  });

  await t.test("video preconditions precede single byte ranges",async () => {
    const n = frame.length;
    assert.deepEqual((await request(media,206,range)).body,frame.subarray(0,4));
    for (const [spec,first,last] of [["2-8",2,8],[`${n-5}-`,n-5,n-1],["-7",n-7,n-1]] as const) {
      const { body,h } = await request(media,206,{ range: "bytes="+spec, "if-range": tag });
      assert.equal(h.get("content-range"),`bytes ${first}-${last}/${n}`);
      assert.deepEqual(body,frame.subarray(first,last+1));
    }
    for (const spec of [n+"-","0-2,4-6","-0"]) {
      const { h } = await request(media,416,{ range: "bytes="+spec });
      assert.equal(h.get("content-range"),"bytes */"+n);
    }
    for (const stale of ['"other"',"W/"+tag]) await request(media,200,{ ...range, "if-range": stale });
    await request(media,304,{ ...range, "if-none-match": "W/"+tag, "if-match": tag });
    await request(media,412,{ ...range, "if-match": "W/"+tag, "if-none-match": "*" });
    await request(media,304,{ "if-none-match": tag },"HEAD");
  });

  await t.test("withdrawal and moderation follow the scoped clip, backing song and author",async () => {
    for (const [community,id] of [[north,video],[north,post],[south,post]]) {
      const withdraw = (value: boolean) => pool.query(`UPDATE community_post_overlays SET withdrawn=$4
        WHERE deployment_id=$1 AND community_id=$2 AND post_id=$3`,[deploymentId,community,id,value]);
      const changed = await withdraw(true);
      try {
        assert.equal(changed.rowCount,1);
        if (community === south) {
          await request(media,200);
          continue;
        }
        await request(base+detail,404);
        await unavailable();
      } finally { await withdraw(false); }
    }
    for (const [scope,target] of [["post",video],["post",post],["author",author]]) {
      for (const action of ["hide","suppress_media"]) {
        const id = randomUUID();
        await pool.query(`INSERT INTO moderation_overrides
          (override_id,deployment_id,scope_kind,community_id,target_id,action,reason_code)
          VALUES ($1,$2,$3,$4,$5,$6,'fixture')`,[id,deploymentId,scope,north,target,action]);
        try {
          if (action === "hide") await request(base+detail,404);
          else await links(null);
          await unavailable();
        } finally { await pool.query("DELETE FROM moderation_overrides WHERE override_id=$1",[id]); }
      }
    }
    await links(media);
    await request(media,200);
  });

  for (const [kind,hash,bytes] of [["MP4",videoHash,frame],["backing audio",audioHash,audio]] as const) {
    await t.test("missing or altered "+kind+" blocks even an unchanged prefix",async () => {
      const path = blobStore.pathOf(hash);
      const broken = Buffer.from(bytes);
      broken[broken.length-1] ^= 1;
      try {
        await writeFile(path,broken);
        await unavailable();
        await unlink(path);
        await unavailable();
      } finally { await blobStore.put(hash,bytes); }
      await request(media,200);
    });
  }
}
