import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { request, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { sha256Hex } from "../packages/core/identity.ts";
import type { PgPool } from "../packages/db/store.ts";
import { deploymentId } from "../packages/public-api/contract.ts";
import { createReadService } from "../services/public-api.ts";
import { jpeg } from "./fixtures/media-projection.ts";
import { live, video } from "./fixtures/mixed-projection.ts";
import { author, east, north, post, start } from "./fixtures/public-projection.ts";

export async function publicShare(pool: PgPool, config: Parameters<typeof createReadService>[0]) {
  const origin = "https://aggregate.invalid";
  const community = "/d/"+deploymentId+"/c/"+north;
  const song = community+"/p/"+post, clip = community+"/p/"+video;
  const api = "/v1/"+deploymentId;
  const avatar = api+"/communities/"+north+"/avatar/"+sha256Hex(jpeg(17))+".jpg";
  const cover = api+"/communities/"+north+"/cover/"+sha256Hex(jpeg(34))+".jpg";
  async function edition(id: string) {
    const { rows } = await pool.query<{ manifest_sha256: string }>(`SELECT manifest_sha256 FROM post_revisions
      WHERE deployment_id=$1 AND community_id=$2 AND post_id=$3 AND revision=1`,[deploymentId,north,id]);
    return "/r/1/"+rows[0].manifest_sha256;
  }
  const track = await edition(post), film = await edition(video);
  const art = api+"/posts/"+north+"/"+post+track+"/artwork";
  let now = start;

  async function listen(service: ReturnType<typeof createReadService>, check: (port: number) => Promise<void>) {
    try {
      service.server.listen(0,"localhost");
      await once(service.server,"listening");
      await check((service.server.address() as AddressInfo).port);
    } finally { await service.close(); }
  }

  // Use the raw target and an explicit Host even for empty queries and HEAD.
  async function read(port: number, path: string, method = "GET", headers: Record<string,string> = {}) {
    const req = request({ hostname: "localhost", port, path, method, headers: { host: "other.invalid", ...headers } });
    const response = once(req,"response");
    req.end();
    const [res] = await response as [IncomingMessage];
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    assert.equal(res.headers["cache-control"],"no-store");
    assert.equal(res.headers["set-cookie"],undefined);
    assert.equal(res.headers["access-control-allow-credentials"],undefined);
    if (method === "HEAD" || res.statusCode === 204) assert.equal(bytes.length,0);
    return { status: res.statusCode, headers: res.headers, bytes };
  }

  for (const aggregateOrigin of ["http://aggregate.invalid",origin+"/extra",origin+"?x=1"]) {
    assert.throws(() => createReadService({ ...config, aggregateOrigin }));
  }
  await listen(createReadService({ ...config, clock: () => now }),async port => {
    const result = await read(port,song);
    assert.equal(result.status,503);
    assert.doesNotMatch(result.bytes.toString(),/Backing track|other\.invalid|https:|data-initial-route/);
  });

  // Cross the item deadline while the detail is being read. Never release
  // the earlier HTML or its metadata if it expired before the send.
  let sampled = false;
  const clock = () => {
    if (sampled) return start+12000;
    sampled = true;
    return start+11999;
  };
  await listen(createReadService({ ...config, aggregateOrigin: origin, clock }),async port => {
    const result = await read(port,song);
    assert.equal(result.status,503);
    assert.equal(result.headers["x-pirate-deadline-ms"],undefined);
    assert.doesNotMatch(result.bytes.toString(),/Backing track|data-initial-route|og:image/);
  });
  await listen(createReadService({ ...config, aggregateOrigin: origin, clock: () => now }),async port => {
    async function page(path: string, status = 200, method = "GET", headers?: Record<string,string>) {
      const result = await read(port,path,method,headers);
      assert.equal(result.status,status,method+" "+path+" returned "+result.status);
      if (status !== 204) assert.match(result.headers["content-type"] ?? "",/^text\/html\b/i);
      assert.equal(result.headers["referrer-policy"],"no-referrer");
      const policy = result.headers["content-security-policy"];
      assert.ok(typeof policy === "string");
      assert.match(policy,/frame-ancestors 'none'/);
      const html = result.bytes.toString();
      assert.doesNotMatch(html,/other\.invalid|section-0\.example\.invalid|Credit 0|Local releases|quicknet|\?sing=|#song-|#video-/i);
      assert.ok(!html.includes(author));
      if (status === 200 && path === song) {
        assert.equal(result.headers["x-pirate-deadline-ms"],String(start+12000));
      }
      if (method === "GET" && status >= 400) {
        assert.ok(result.bytes.length <= 4096);
        assert.equal(result.headers["x-pirate-deadline-ms"],undefined);
        assert.match(html,/<meta property="og:title" content="[^"]+">/);
        assert.doesNotMatch(html,/href=|og:(image|url)|data-initial-route|0x[0-9a-f]{64}|Backing track|Section 0|Open stage|fixture/i);
      }
      return { html, length: result.headers["content-length"] };
    }
    async function visible(path: string, title: string, pin: string, image?: string | null) {
      const { html } = await page(path);
      assert.ok(html.includes('<link rel="canonical" href="'+origin+path+'">'));
      assert.ok(html.includes('<meta property="og:url" content="'+origin+path+'">'));
      assert.ok(html.includes('<meta property="og:title" content="'+title+'">'));
      assert.ok(html.includes('data-initial-route="#'+path+pin+'"'));
      if (image !== undefined) {
        const images = Array.from(html.matchAll(/<meta property="og:image" content="([^"]*)">/g),m => m[1]);
        assert.deepEqual(images,image ? [origin+image] : []);
      }
      return html;
    }
    async function artwork(status: number) {
      const { bytes, headers, status: actual } = await read(port,art);
      assert.equal(actual,status);
      if (status === 200) {
        assert.deepEqual(bytes,jpeg(17));
        assert.equal(headers["x-pirate-deadline-ms"],String(start+12000));
      }
    }

    const html = await visible(song,"Backing track",track,art);
    assert.equal((await page(song,200,"HEAD")).length,String(Buffer.byteLength(html)));
    await page(song,204,"OPTIONS");
    await artwork(200);
    await visible(clip,"Video · Backing track",film,null);
    await visible(community.replace(north,east),"Pirate","",null);
    await page(community.replace(north,live),404);
    await visible(community,"Section 0","",cover);
    await page(community+"/p/"+live,404);
    assert.equal((await page(song+"?")).html,html);
    assert.equal((await page(song+"?url=https://other.invalid&edition=2")).html,html);
    assert.equal((await page(community+"?from=feed")).html,(await page(community)).html);
    for (const bad of ["/d/",community+"/p/bad",song+"/",song+track,community+"/?x=1"]) {
      await page(bad,400);
    }
    await page(song,400,"POST");
    await page(song,400,"GET",{ cookie: "fixture=1" });
    await page(song,400,"GET",{ authorization: "fixture" });

    const setTitle = (value: string) => pool.query(`UPDATE community_post_overlays SET title_override=$3
      WHERE community_id=$1 AND post_id=$2`,[north,post,value]);
    await setTitle('Track </title> "mix" & more');
    try {
      const escaped = 'Track &lt;/title&gt; &quot;mix&quot; &amp; more';
      const changed = await visible(song,escaped,track,art);
      assert.doesNotMatch(changed,/Track <\/title>/i);
      await visible(clip,"Video · "+escaped,film);
    } finally { await setTitle("Backing track"); }

    const binding = (value: string | null) => pool.query(`UPDATE blob_refs SET picture_binding=$2
      WHERE community_id=$1 AND owner_kind='community_cover'`,[north,value]);
    const { rows: [state] } = await pool.query<{ cover_binding: string }>(
      "SELECT cover_binding FROM community_discovery_state WHERE community_id=$1",[north]);
    await binding(null);
    try {
      await visible(community,"Section 0","",avatar);
      assert.equal((await read(port,cover)).status,404);
      assert.equal((await read(port,avatar)).status,200);
    } finally { await binding(state.cover_binding); }

    const id = randomUUID();
    await pool.query(`INSERT INTO moderation_overrides
      (override_id,deployment_id,scope_kind,community_id,target_id,action,reason_code)
      VALUES ($1,$2,'post',$3,$4,'suppress_media','fixture')`,[id,deploymentId,north,post]);
    try {
      await visible(song,"Backing track",track,null);
      await artwork(404);
    } finally { await pool.query("DELETE FROM moderation_overrides WHERE override_id=$1",[id]); }

    for (const target of [video,post]) {
      const withdraw = (value: boolean) => pool.query(`UPDATE community_post_overlays SET withdrawn=$3
        WHERE community_id=$1 AND post_id=$2`,[north,target,value]);
      await withdraw(true);
      try {
        await page(clip,404);
        if (target === video) {
          await visible(song,"Backing track",track,art);
        } else {
          await page(song,404);
          await page(song,404,"HEAD");
          await page(song,404,"OPTIONS");
          await page(song,404,"GET",{ "if-none-match": "*", range: "bytes=0-63" });
          await artwork(404);
        }
      } finally { await withdraw(false); }
    }

    now = start+11999;
    await visible(song,"Backing track",track,art);
    await visible(clip,"Video · Backing track",film);
    await artwork(200);
    now++;
    await page(song,404);
    await page(clip,404);
    await artwork(404);
    await visible(community,"Section 0","",cover);

    const freeze = (reason: string | null) => pool.query(
      "UPDATE deployments SET freeze_reason=$2 WHERE deployment_id=$1",[deploymentId,reason]);
    await freeze("fixture");
    try {
      await page(community,503);
      await page(song,503);
      await artwork(503);
      await page(song+"?x=1",503);
    } finally { await freeze(null); }
  });
}
