import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import pg from "pg";
import { canonicalJson } from "../packages/core/identity.ts";
import { computeIpfsUnixfsUri } from "../packages/core/manifests.ts";
import { withTransaction, type PgPool } from "../packages/db/store.ts";
import { deploymentId } from "../packages/public-api/contract.ts";
import { createReadHandler } from "../packages/public-api/http.ts";
import { empty, type mixedProjection, uuid, video } from "./fixtures/mixed-projection.ts";
import { anchor, author, block, generation, north, post, south, start } from "./fixtures/public-projection.ts";

export async function videoRace(t: TestContext, pool: PgPool, schema: string, readerUrl: string,
  writerUrl: string, data: Awaited<ReturnType<typeof mixedProjection>>) {
  await t.test("video permissions during file verification",async t => {
    const options = "-c search_path="+schema;
    const reader = new pg.Pool({ connectionString: readerUrl, options });
    const writer = new pg.Pool({ connectionString: writerUrl, options });
    let pause: ((key: string, bytes: Uint8Array | null) => Promise<void>) | undefined;
    let alternate: { digest: string; bytes: Buffer } | undefined;
    let now = start, samples = 0, sendAt = start;
    const server = createServer(createReadHandler({ reader, writer,
      clock: () => ++samples === 4 ? sendAt : now,
      blobs: { async get(key,cap,length) {
        const bytes = alternate && key === alternate.digest ? alternate.bytes : await data.blobStore.get(key,cap,length);
        await pause?.(key,bytes);
        return bytes;
      } },
    }));
    t.after(async () => {
      try {
        await new Promise<void>(resolve => server.close(() => resolve()));
      } finally { await Promise.all([reader.end(),writer.end()]); }
    });
    server.listen(0,"localhost");
    await once(server,"listening");
    const base = "http://localhost:"+(server.address() as AddressInfo).port+"/v1/"+deploymentId;
    const tag = '"'+data.videoHash+'"', conditional = { "if-none-match": tag };
    const original = start+12000;
    type Options = { headers?: Record<string,string>; audio?: boolean; deadline?: number; final?: number };

    // Keep fixture writes outside the handler. A failed mutation must fail the
    // test even if the handler maps a failed blob read to the expected 404.
    async function race(status: 200 | 304 | 404 | 503, change: () => Promise<unknown>,
      { headers, audio, deadline = original, final = now }: Options = {}) {
      const reached = Promise.withResolvers<Uint8Array | null>();
      const release = Promise.withResolvers<void>();
      pause = async (key,bytes) => {
        if (key !== (audio ? data.audioHash : data.videoHash)) return;
        reached.resolve(bytes);
        await release.promise;
      };
      const digest = alternate?.digest ?? data.digest;
      samples = 0;
      sendAt = final;
      const pending = fetch(base+"/posts/"+north+"/"+video+"/r/1/"+digest+"/media",{ headers })
        .then(async res => ({ res, body: Buffer.from(await res.arrayBuffer()) }));
      let result: Awaited<typeof pending>;
      try {
        const bytes = await Promise.race([reached.promise,pending]);
        assert.ok(bytes,"Missing fixture bytes");
        if ("res" in bytes) assert.fail("Request finished before the selected read with status "+bytes.res.status);
        assert.ok((audio ? data.audio : data.frame).equals(bytes));
        await change();
      } finally {
        pause = undefined;
        release.resolve();
        result = await pending;
      }
      const { res,body } = result;
      const h = res.headers;
      assert.equal(res.status,status);
      assert.equal(h.get("cache-control"),"no-store");
      if (final !== now) {
        assert.equal(samples,4);
        now = final;
      }
      if (status === 200 || status === 304) {
        assert.equal(h.get("etag"),tag);
        assert.equal(h.get("x-pirate-deadline-ms"),String(deadline));
        assert.deepEqual(body,status === 200 ? data.frame : Buffer.alloc(0));
        return;
      }
      for (const name of ["etag","last-modified","accept-ranges","content-range",
        "x-pirate-deadline-ms","x-pirate-evaluated-at","x-pirate-snapshot-block"]) {
        assert.equal(h.get(name),null,name);
      }
      assert.match(h.get("content-type")!,/^application\/json/);
      assert.equal(h.get("content-length"),String(body.length));
      assert.deepEqual(JSON.parse(body.toString()),status === 404
        ? { error: "not_found", message: "Item unavailable.", retryable: false }
        : { error: "unavailable", message: "Discovery unavailable.", retryable: true });
    }

    const unchanged = async () => {};
    const overlay = async (id: string, column: "withdrawn" | "video_uuid" | "item_expires_at_ms",
      value: unknown, community = north) => {
      const result = await pool.query(`UPDATE community_post_overlays SET ${column}=$4
        WHERE deployment_id=$1 AND community_id=$2 AND post_id=$3`,[deploymentId,community,id,value]);
      assert.equal(result.rowCount,1);
    };
    await t.test("withdrawal of either dependency precedes preconditions and byte delivery",async () => {
      for (const id of [post,video]) {
        for (const headers of [undefined,conditional,{ "if-match": '"other"' }] as const) {
          try {
            await race(404,() => overlay(id,"withdrawn",true),{ headers, audio: id === post });
          } finally { await overlay(id,"withdrawn",false); }
        }
      }
      try {
        await race(404,() => overlay(video,"video_uuid",randomUUID()),{ headers: conditional });
      } finally { await overlay(video,"video_uuid",uuid); }
      try {
        await race(200,() => overlay(post,"withdrawn",true,south),{ audio: true });
      } finally { await overlay(post,"withdrawn",false,south); }
    });

    async function moderate(scope: "post" | "author" | "community", target: string,
      community = north, action = "suppress_media") {
      const id = randomUUID();
      try {
        await race(community === north ? 404 : 200,() => pool.query(`INSERT INTO moderation_overrides
          (override_id,deployment_id,scope_kind,community_id,target_id,action,reason_code)
          VALUES ($1,$2,$3,$4,$5,$6,'fixture')`,[id,deploymentId,scope,community,target,action]),
          { audio: target === post || target === author });
      } finally { await pool.query("DELETE FROM moderation_overrides WHERE override_id=$1",[id]); }
    }

    await t.test("clip, backing and community moderation are scoped even with shared audio",async () => {
      await moderate("post",video);
      await moderate("post",post);
      await moderate("community",north);
      await moderate("post",post,south);
      await moderate("author",author,south);
    });

    await t.test("a backing author can independently lose media permission",async () => {
      // The standard fixture shares one author. Give the clip a separate
      // credit and a matching retained manifest for this case only.
      const ids = [deploymentId,north,video];
      const { rows: [saved] } = await pool.query(`SELECT raw_manifest_bytes,parsed_manifest_json
        FROM post_revisions WHERE deployment_id=$1 AND community_id=$2 AND post_id=$3 AND revision=1`,ids);
      const bytes = Buffer.from(canonicalJson({ ...JSON.parse(saved.raw_manifest_bytes.toString()), authorId: empty }));
      const next = await computeIpfsUnixfsUri(bytes);
      const previous = await computeIpfsUnixfsUri(saved.raw_manifest_bytes);
      assert.equal(previous.sha256,data.digest);
      const swap = (install: boolean) => withTransaction(pool,async client => {
        const ref = install ? next : previous;
        if (install) await client.query(`INSERT INTO blob_objects
          (storage_key,sha256,cid,media_type,byte_length,storage_path)
          VALUES ($1,$1,$2,'application/json',$3,$4)`,[ref.sha256,ref.cid,bytes.length,"mem://"+ref.sha256]);
        await client.query(`UPDATE blob_refs SET storage_key=$4,sha256=$4,cid=$5 WHERE deployment_id=$1
          AND community_id=$2 AND owner_id=$3 AND owner_rev=1 AND owner_kind='post_manifest' AND sha256=$6`,
          [...ids,ref.sha256,ref.cid,install ? previous.sha256 : next.sha256]);
        await client.query(`UPDATE posts SET author_id=$4 WHERE deployment_id=$1 AND community_id=$2 AND post_id=$3`,
          [...ids,install ? empty : author]);
        await client.query(`UPDATE post_revisions SET manifest_sha256=$4,manifest_uri=$5,raw_manifest_bytes=$6,
          parsed_manifest_json=$7 WHERE deployment_id=$1 AND community_id=$2 AND post_id=$3 AND revision=1`,
          [...ids,ref.sha256,ref.uri,install ? bytes : saved.raw_manifest_bytes,
            install ? bytes.toString() : saved.parsed_manifest_json]);
        await client.query(`UPDATE community_post_overlays SET manifest_sha256=$4
          WHERE deployment_id=$1 AND community_id=$2 AND post_id=$3`,[...ids,ref.sha256]);
        if (!install) await client.query("DELETE FROM blob_objects WHERE storage_key=$1",[next.sha256]);
      });
      await swap(true);
      alternate = { digest: next.sha256, bytes };
      try {
        await race(200,unchanged);
        await moderate("author",author);
        await moderate("author",author,north,"hide");
        await moderate("author",empty);
      } finally {
        alternate = undefined;
        await swap(false);
      }
    });

    await t.test("a fresh binding authorizes only new requests for the same bytes",async () => {
      const ids = [deploymentId,north];
      const { rows: [saved] } = await pool.query(`SELECT picture_binding,avatar_binding,cover_binding,avatar_poll,cover_poll
        FROM community_discovery_state WHERE deployment_id=$1 AND community_id=$2`,ids);
      const rebind = (value: string) => withTransaction(pool,async client => {
        await client.query("UPDATE community_discovery_state SET generation=$3 WHERE deployment_id=$1 AND community_id=$2",
          [...ids,value]);
        await client.query(`UPDATE community_post_overlays SET bound_generation=$3
          WHERE deployment_id=$1 AND community_id=$2 AND post_id IN ($4,$5)`,[...ids,value,post,video]);
        // The generation trigger rotates these even on the way back.
        if (value === generation) await client.query(`UPDATE community_discovery_state SET
          picture_binding=$3,avatar_binding=$4,cover_binding=$5,avatar_poll=$6,cover_poll=$7
          WHERE deployment_id=$1 AND community_id=$2`,[...ids,saved.picture_binding,saved.avatar_binding,
          saved.cover_binding,saved.avatar_poll,saved.cover_poll]);
      });
      try {
        await race(404,() => rebind(randomUUID()),{ headers: conditional });
        await race(200,unchanged);
      } finally { await rebind(generation); }

      const web2 = (version: number) => withTransaction(pool,async client => {
        await client.query(`UPDATE proof_authorities SET generation=$2,invalidated_at=$3
          WHERE deployment_id=$1 AND proof_type='web2'`,[deploymentId,version,version === 1 ? 0 : start/1000-10]);
        await client.query(`UPDATE communities SET web2_accepted_gen=$3,web2_observed_at=$4
          WHERE deployment_id=$1 AND community_id=$2`,[...ids,version,start/1000-(version === 1 ? 20 : 5)]);
      });
      try {
        await race(404,() => web2(2),{ audio: true });
        await race(200,unchanged);
      } finally { await web2(1); }
    });

    await t.test("an HNS hold keeps Web2 authority and the earlier proof deadline",async () => {
      const id = randomUUID();
      const hold = (proof: string) => pool.query(`INSERT INTO adverse_holds
        (hold_id,deployment_id,scope_kind,community_id,proof_type,reason_code,observed_block_number,observed_block_hash,log_identity)
        VALUES ($1,$2,'proof_type',$3,$4,'held',$5,$6,'event')`,[id,deploymentId,north,proof,block+1,anchor]);
      const clear = () => pool.query("DELETE FROM adverse_holds WHERE hold_id=$1",[id]);
      const hns = (seconds: number) => pool.query(`UPDATE communities SET hns_valid_until=$3
        WHERE deployment_id=$1 AND community_id=$2`,[deploymentId,north,start/1000+seconds]);
      await hns(5);
      try {
        await race(200,() => hold("hns"),{ deadline: start+5000 });
        await race(200,unchanged);
        await race(304,clear,{ headers: conditional, deadline: start+5000 });
        await race(404,() => hold("web2"),{ headers: conditional });
      } finally {
        await clear();
        await hns(3600);
      }
    });

    await t.test("the current clip and backing deadlines cap the response",async () => {
      for (const [id,until] of [[video,start+18000],[post,original]] as const) {
        const set = (time: number) => overlay(id,"item_expires_at_ms",time);
        try {
          await race(200,() => set(start+2000),{ deadline: start+2000 });
          await race(304,() => set(until),{ deadline: start+2000, headers: conditional });
          await race(404,() => set(start),{ headers: conditional });
        } finally { await set(until); }
      }
      try {
        await race(503,() => overlay(post,"item_expires_at_ms",start+500),{ audio: true, final: start+500 });
      } finally { await overlay(post,"item_expires_at_ms",original); }
    });

    await t.test("renewal cannot extend a pending request through its final clock check",async () => {
      const grant = (version: number, until: number) => pool.query(`UPDATE community_discovery_state
        SET response_version=$3,issued_at_ms=$4,grant_expires_at_ms=$5 WHERE deployment_id=$1 AND community_id=$2`,
        [deploymentId,north,version,version === 1 ? start-1000 : start,until]);
      const renew = () => grant(2,start+28000);
      try {
        await grant(1,start+1000);
        await race(200,renew,{ deadline: start+1000 });
        await grant(1,start+1000);
        await race(503,renew,{ headers: conditional, final: start+1000 });
        await race(200,unchanged);
      } finally { await grant(1,start+27000); }
    });
  });
}
