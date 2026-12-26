import assert from "node:assert/strict";
import { digest, replay, type Evidence } from "./cold.ts";
import { match, read, verifyFiles } from "./files.ts";
import { reduceHistory } from "./history.ts";
import { suffix, type Config } from "./suffix.ts";
import type { Hex, History, Page } from "./types.ts";

type Cut = { postsContract: Hex; publisher: Hex; fromBlock: string };
export type Approval = { atMs: number; responses: string[]; picture?: string };

export async function policies(input: Evidence, first: Config, changes: Config[], allowUnavailable = false) {
  const initial = JSON.parse(input.files.get(first.configUri)!.toString());
  const history = [{ ...first, cuts: [] as Cut[], status: "ok" }];
  const active = new Map<string, Cut>();
  for (const c of changes) {
    // A missing or wrong-digest delivery cannot authenticate a configuration.
    // Still check later configurations against their own chain commitments.
    if (allowUnavailable && c.revision === 2) {
      const delivery = input.files.get(c.configUri);
      if (!delivery || digest(delivery) !== c.configSha256) {
        history.push({ ...c, cuts: [], status: "missing" });
        continue;
      }
    }
    const bytes = await read(input.files, c.configUri, c.configSha256, 65536);
    const cuts: Cut[] = JSON.parse(bytes.toString()).publisherRevocations;
    assert(Array.isArray(cuts));
    const next = new Map<string, Cut>();
    for (const { postsContract, publisher, fromBlock } of cuts) {
      assert.equal(postsContract, input.pins.posts.address);
      assert(history.some(old => old.publisher === publisher) && publisher !== c.publisher);
      assert(typeof fromBlock === "string" && /^[1-9][0-9]*$/.test(fromBlock) && Number(fromBlock) <= c.height);
      next.set(publisher + "/" + fromBlock, { postsContract, publisher, fromBlock });
    }
    match(bytes, { ...initial, configurationRevision: c.revision, publisher: c.publisher,
      publisherRevocations: [...next.values()] });
    const status = [...active.keys()].every(k => next.has(k)) ? "ok" : "invalid";
    if (status === "ok") for (const [key, cut] of next) active.set(key, cut);
    history.push({ ...c, cuts, status });
  }
  return { history, active: [...active.values()] };
}

// One full snapshot and empty catch-up per new binding, followed by full
// positive delta events. A grant cannot cross a configuration change.
function approval(initial: Page, configs: Config[], attempts: Approval[], now: number, picture: Buffer) {
  const seed = JSON.parse(initial.body);
  let last = initial.atMs, generation = seed.generation, seq = 1, config = 1;
  let post = seed.posts[0];
  for (const { atMs, responses, picture: verified } of attempts) {
    assert(last <= atMs && atMs <= now && atMs < seed.expiresAtMs);
    last = atMs;
    const pages = responses.map(body => {
      const p = JSON.parse(body);
      assert.equal(JSON.stringify(p), body);
      return p;
    });
    assert(pages.length === 1 || pages.length === 2);
    const head = pages[0];
    const reset = head.mode === "snapshot";
    assert.equal(reset, pages.length === 2);
    if (reset) {
      assert.match(head.generation, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      assert.notEqual(head.generation, generation);
      generation = head.generation;
      seq = 1;
      config++;
    } else seq++;
    const cfg = configs[config - 1];
    const binding = { ...seed.binding, configurationRevision: String(config), configurationSha256: cfg.configSha256 };
    const base = { schema: seed.schema, generation, binding, features: seed.features, communityDisplay: seed.communityDisplay,
      issuedAtMs: atMs, expiresAtMs: seed.expiresAtMs, compactionFloorSeq: "0", headSeq: String(seq),
      livePostsComplete: true, livePosts: [], openDrawsComplete: true, openDraws: [] };
    const { chainRevision, manifestSha256 } = reset ? head.posts[0] : head.events[0];
    assert(typeof chainRevision === "string" && /^[1-3]$/.test(chainRevision));
    assert.match(manifestSha256, /^0x[0-9a-f]{64}$/);
    post = { ...seed.posts[0], chainRevision, manifestSha256 };
    if (reset) assert.deepEqual(head, { ...base, mode: "snapshot", responseVersion: "1", snapshotId: generation,
      offset: 0, totalCount: 1, complete: true, baseSeq: "1", nextCursor: null, posts: [post] });
    assert.deepEqual(pages.at(-1), { ...base, mode: "delta", responseVersion: String(seq + 1),
      since: String(reset ? 1 : seq - 1), seq: String(seq), hasMore: false,
      events: reset ? [] : [{ type: "post_upsert", seq: String(seq), ...post }] });
    if (verified !== undefined) {
      assert.equal(verified, digest(picture));
      assert.equal(verified, post.artworkSha256);
    }
  }
  return config === configs.length ? { revision: post.chainRevision, manifest: post.manifestSha256,
    picture: !attempts.length || attempts.at(-1)!.picture !== undefined } : null;
}

export async function publisher(input: Evidence, histories: History[], attempts: Approval[], now: number) {
  const initial = await replay(input, input.watcherAtMs);
  assert(initial.feed.length === 2 && now >= input.watcherAtMs && now < input.watcherAtMs + 18_000);
  const { pins, files } = input;
  const [first] = reduceHistory(pins, input.histories, now);
  const { configs, songs } = suffix(input, histories, now);
  const { history, active } = await policies(input, { ...first, height: 98, revision: 1 }, configs);
  const { blocks, safe } = histories[0];
  for (const s of songs) {
    const cfg = history[s.config - 1];
    assert.equal(cfg.status, "ok");
    await verifyFiles(pins, { ...first, ...cfg, ...s, revision: String(s.revision),
      publishedAt: blocks[s.height - 97].timestampSec }, files, input.policy,
    { revision: s.revision, config: s.config, revocations: cfg.cuts });
  }
  const revisions = [{ revision: 1, config: 1, height: 100, manifestSha256: first.manifestSha256 }, ...songs]
    .map(s => {
      const publisher = history[s.config - 1].publisher;
      const revoked = active.some(cut => cut.publisher === publisher && Number(cut.fromBlock) <= s.height);
      return { revision: String(s.revision), config: String(s.config), publisher, manifest: s.manifestSha256, revoked };
    });
  const latest = revisions.at(-1)!.revision;
  const policy = history.every(c => c.status === "ok") ? "ok" : "pending";
  const best = policy === "ok" ? revisions.findLast(r => !r.revoked) : undefined;
  const displayed = best?.revision ?? null;
  const recovery = policy !== "ok" ? "policy_pending" : displayed === latest ? "ok" : "recovered";
  const page = input.pages.find(p => JSON.parse(p.body).binding.communityId === first.communityId)!;
  const grant = approval(page, history, attempts, now, input.pictures.get(page.origin)!);
  const overlay = grant && { revision: grant.revision, manifest: grant.manifest };
  const state = { configs: history.map(c => ({ revision: String(c.revision), publisher: c.publisher, status: c.status })),
    revisions, policy, latest, displayed, recovery, overlay };
  const items = initial.locals.map(({ communityId, card }) => {
    assert(card);
    const visible = communityId === first.communityId ?
      best && grant && grant.revision === displayed && grant.manifest === best.manifest ?
        { latest, displayed: best.revision, manifest: best.manifest, recovery, media: true, artwork: grant.picture } : null :
      { latest: "1", displayed: "1", manifest: card.manifestSha256, recovery: "ok", media: true, artwork: true };
    return { communityId, detail: visible ? 200 : 404, feed: visible, post: visible };
  });
  const order = initial.feed.map(c => c.communityId).filter(id => items.some(i => i.communityId === id && i.feed));
  const targets = [...initial.locals.map(l => ({ id: l.communityId, revision: "1" })),
    ...songs.map(s => ({ id: first.communityId, revision: String(s.revision) }))];
  const routes = targets.map(({ id, revision }) => {
    const card = items.find(i => i.communityId === id)!.feed;
    const media = !card ? 404 : card.displayed === revision ? 206 : 409;
    return { media, artwork: card?.artwork ? media : 404 };
  });
  return { state, access: { hash: blocks[Number(safe) - 97].hash, order, items, routes } };
}
