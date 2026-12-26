import assert from "node:assert/strict";
import { digest, replay, type Evidence } from "./cold.ts";

export type Attempt = {
  atMs: number;
  responses: (string | 409 | 503)[];
  artwork?: string;
};

function number(raw: unknown) {
  const n = Number(raw);
  assert(Number.isSafeInteger(n) && n >= 0 && String(n) === raw);
  return n;
}

// A single affected origin, one verified song per community and one restore.
// Start from the original wire evidence on every comparison.
export async function discovery(input: Evidence, origin: string, attempts: Attempt[]) {
  const initial = await replay(input, input.watcherAtMs);
  assert.equal(initial.feed.length, 2);
  const first = JSON.parse(input.pages.find(p => p.origin === origin)!.body);
  const { binding, features, communityDisplay, posts: [song] } = first;
  const local = initial.locals.find(l => l.communityId === binding.communityId)!;
  assert.equal(song.expiresAtMs, input.watcherAtMs + 18_000);
  assert.equal(local.seq, "1");
  const state = { generation: local.generation, seq: local.seq, grant: local.expiresAtMs,
    resync: false, pending: null as string | null };
  const root = origin + "/api/public/";
  let now = input.watcherAtMs, approved = true, verified = true, allowed = true;
  let result = "idle";
  const requests: string[] = [];
  const seen = new Map<string, object>();
  const versions = new Map([[state.generation, 2]]);
  const heads = new Map([[state.generation, 1]]);
  const last = new Map<string, string>();
  for (const attempt of attempts) {
    assert(attempt.atMs >= now && attempt.atMs < input.watcherAtMs + 18_000);
    now = attempt.atMs;
    result = "idle";
    requests.length = 0;
    if (attempt.artwork !== undefined) {
      assert(approved && allowed && now < state.grant && !state.resync && !attempt.responses.length);
      requests.push(root + "posts/" + song.postId + "/artwork");
      assert.equal(attempt.artwork, song.artworkSha256);
      assert.equal(digest(input.pictures.get(origin)!), attempt.artwork);
      verified = true;
      result = "verified";
      continue;
    }
    let since = number(state.seq), generation = state.generation;
    let snapshot = state.resync, restoring = false;
    let positive: boolean = approved, artwork: boolean = allowed;
    for (const [i, raw] of attempt.responses.entries()) {
      const end = i === attempt.responses.length - 1;
      requests.push(root + "discovery/v1?mode=" + (snapshot ? "snapshot&limit=100" :
        "delta&generation=" + generation + "&since=" + since + "&limit=200"));
      if (raw === 503 || raw === 409) {
        if (raw === 409 && !snapshot && !restoring) {
          assert(!end);
          state.grant = 0;
          state.resync = snapshot = true;
          approved = verified = false;
          continue;
        }
        assert(end);
        result = raw === 503 ? "discovery_http_error" : "discovery_resync_required";
        break;
      }

      const p = JSON.parse(raw);
      assert.equal(JSON.stringify(p), raw);
      const version = number(p.responseVersion), head = number(p.headSeq);
      if (snapshot) {
        assert.match(p.generation, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        assert.notEqual(p.generation, state.generation);
        if (state.pending) assert.equal(p.generation, state.pending);
        generation = p.generation;
      }
      assert.equal(p.generation, generation);
      if (version <= (versions.get(generation) ?? 0)) {
        assert(!snapshot && end && raw === last.get(generation));
        result = "stale_response_version";
        break;
      }
      assert(head >= (heads.get(generation) ?? 0));
      versions.set(generation, version);
      heads.set(generation, head);
      last.set(generation, raw);
      const { issuedAtMs, expiresAtMs } = p;
      assert(Number.isSafeInteger(issuedAtMs) && issuedAtMs <= now && now - issuedAtMs <= 5_000);
      assert(Number.isSafeInteger(expiresAtMs) && expiresAtMs > now && expiresAtMs <= input.watcherAtMs + 26_000);
      const common = { schema: first.schema, binding, generation, features, communityDisplay, issuedAtMs,
        expiresAtMs, headSeq: String(head), compactionFloorSeq: "0", responseVersion: String(version),
        livePostsComplete: true, livePosts: [], openDrawsComplete: true, openDraws: [] };
      if (snapshot) {
        assert(!end && typeof p.snapshotId === "string" && p.snapshotId.length > 0 && p.snapshotId.length <= 128);
        assert.deepEqual(p, { ...common, mode: "snapshot", snapshotId: p.snapshotId, baseSeq: String(head),
          offset: 0, totalCount: 1, complete: true, nextCursor: null, posts: [song] });
        state.pending = generation;
        since = head;
        snapshot = false;
        restoring = positive = artwork = true;
        continue;
      }
      assert(Array.isArray(p.events));
      const seq = since + p.events.length;
      assert(seq <= head && (seq === head || p.events.length));
      assert.deepEqual(p, { ...common, mode: "delta", since: String(since), seq: String(seq),
        hasMore: seq < head, events: p.events });
      for (const evt of p.events) {
        const id = String(++since);
        const key = generation + "/" + id;
        if (seen.has(key)) assert.deepEqual(evt, seen.get(key));
        seen.set(key, evt);
        if (evt.type === "post_removed") {
          assert.deepEqual(evt, { seq: id, type: "post_removed", kind: "song", postId: song.postId, reasonCode: "withdrawn" });
          positive = approved = verified = false;
        } else {
          artwork = evt.hasArtwork === true;
          assert.deepEqual(evt, { type: "post_upsert", seq: id, ...song,
            ...(!artwork && { hasArtwork: false, artworkSha256: null }) });
          if (!artwork) verified = allowed = false;
          positive = true;
        }
      }
      // Restrictions survive an interrupted chain. Extensions wait for its tail.
      assert.equal(end, seq === head);
      if (end) {
        Object.assign(state, { generation, seq: String(seq), grant: expiresAtMs, resync: false, pending: null });
        approved = positive;
        allowed = artwork;
        result = restoring ? "snapshot" : "delta";
      }
    }
  }

  const items = initial.locals.map(l => {
    const affected = l === local;
    const fresh = now < (affected ? state.grant : l.expiresAtMs);
    const card = fresh && (affected ? approved && now < song.expiresAtMs : now < l.card!.deadlineMs);
    const artwork = card && (!affected || (allowed && verified));
    return { communityId: l.communityId, fresh, card, media: card, artwork,
      detail: card ? 200 : 404, detailMedia: card, detailArtwork: artwork, oldMedia: card ? 206 : 404, oldArtwork: artwork ? 206 : 404 };
  });
  const order = initial.feed.map(c => c.communityId).filter(id => items.some(i => i.communityId === id && i.card));
  return { state, requests, result, access: { hash: initial.blockHash, feedStatus: 200, directoryStatus: 200, order, items } };
}
