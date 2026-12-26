import assert from "node:assert/strict";
import test from "node:test";
import { publicSettings } from "../apps/web/build.ts";
import { ApiError, ExpiredRead, createClient } from "../apps/web/src/aggregate/client.ts";
import { Renewal } from "../apps/web/src/aggregate/renewal.ts";
import { deploymentId } from "../packages/public-api/contract.ts";
import { publicApiFixtures } from "./public-api-fixtures.ts";

const origin = "https://aggregate.invalid";
const start = 1_800_000_000_000;
const fixtures = publicApiFixtures(start);
const { communityId, postId } = fixtures.songDetail.item;

function setup() {
  const state = {
    tick: 100, wall: 0, latency: 1.25, status: 200, redirected: false, url: "",
    body: JSON.stringify(fixtures.songs) as BodyInit,
    headers: { "content-type": "application/json; charset=utf-8" } as Record<string, string>,
  };
  const calls: { url: string; init: RequestInit }[] = [];
  const client = createClient(origin, {
    monotonic: () => state.tick,
    wall: () => state.wall + state.tick,
    async fetch(url, init) {
      calls.push({ url, init });
      state.tick += state.latency;
      return Object.defineProperties(new Response(state.body, {
        status: state.status, headers: state.headers,
      }), { url: { value: state.url || url }, redirected: { value: state.redirected } });
    },
  });
  return { client, state, calls };
}

test("browser build accepts only an explicit API and a separate clean report target", () => {
  const reportUrl = "https://reports.invalid/request";
  assert.deepEqual(publicSettings({ origin, reportUrl }), { origin, reportUrl });
  assert.equal(publicSettings({ origin, reportUrl: null }).reportUrl, null);
  for (const bad of ["", "http://localhost:3000", "https://user@host.invalid", origin + "/api",
    origin + "?token=1", origin + "#x", origin + ":8443", "https://bad.invalid;img-src"]) {
    assert.throws(() => publicSettings({ origin: bad, reportUrl }));
  }
  for (const bad of ["javascript:void(0)", "http://reports.invalid", reportUrl + "?id=1",
    reportUrl + "#fragment", "https://reports.invalid:8080/request"]) {
    assert.throws(() => publicSettings({ origin, reportUrl: bad }));
  }
});

test("anonymous transport binds route IDs, filters and renewals to contract readers", async () => {
  const { client, calls, state } = setup();
  const first = await client.songs(communityId);
  assert.deepEqual(first, fixtures.songs);
  const renewal = { cursor: first.pageCursor, snapshotExpiresAtMs: first.snapshotExpiresAtMs,
    minEvaluatedAtMs: first.snapshot.evaluatedAtMs };
  await client.songs(communityId, renewal);
  const base = origin + "/v1/" + deploymentId;
  assert.equal(calls[1].url, base + "/songs?limit=30&community=" + communityId + "&cursor=" + first.pageCursor);
  await assert.rejects(client.songs(communityId, { ...renewal, snapshotExpiresAtMs: first.snapshotExpiresAtMs + 1 }));
  await assert.rejects(client.songs(communityId, { ...renewal, cursor: "other_valid_cursor" }));
  await assert.rejects(client.songs(postId));
  state.body = JSON.stringify(fixtures.communities);
  assert.deepEqual(await client.communities(), fixtures.communities);
  assert.equal(calls.at(-1)!.url, base + "/communities?limit=50");
  state.body = JSON.stringify(fixtures.communityDetail);
  assert.deepEqual(await client.community(communityId), fixtures.communityDetail);
  await assert.rejects(client.community(postId));
  state.body = JSON.stringify(fixtures.songDetail);
  assert.deepEqual(await client.post(communityId, postId), fixtures.songDetail);
  await assert.rejects(client.post(communityId, postId, { minEvaluatedAtMs: start + 1 }));
  state.body = JSON.stringify(fixtures.videoDetail);
  assert.deepEqual(await client.post(communityId, fixtures.videoDetail.item.postId), fixtures.videoDetail);
  await assert.rejects(client.post(communityId, postId));
  state.body = JSON.stringify(fixtures.feed);
  const list = await client.feed("all", communityId);
  assert.deepEqual(list.items, fixtures.feed.items);
  assert.deepEqual(list.feed, { kind: "all", communityId });
  assert.equal(calls.at(-1)!.url, base + "/feed?limit=30&community=" + communityId + "&kind=all");
  await client.feed("all", communityId, { cursor: list.pageCursor, snapshotExpiresAtMs: list.snapshotExpiresAtMs });
  assert.equal(calls.at(-1)!.url, base + "/feed?limit=30&community=" + communityId + "&cursor=" + list.pageCursor + "&kind=all");
  await assert.rejects(client.feed("video", communityId));
  await assert.rejects(client.feed("all", postId));
  state.body = JSON.stringify(fixtures.liveDetail);
  const liveId = fixtures.liveDetail.item.postId;
  assert.deepEqual(await client.live(communityId, liveId), fixtures.liveDetail);
  await assert.rejects(client.live(postId, liveId));
  state.body = JSON.stringify(fixtures.author);
  const authorId = fixtures.author.author.authorId;
  const profile = await client.author(communityId, authorId);
  assert.equal(calls.at(-1)!.url, base + "/authors/" + communityId + "/" + authorId + "?limit=30");
  assert.deepEqual(profile.profile, fixtures.author.author);
  assert.equal(profile.authors[0], profile.profile);
  assert.deepEqual(profile.items, fixtures.author.items);
  await assert.rejects(client.author(postId, authorId));
  for (const { init } of calls) {
    assert.equal(init.credentials, "omit");
    assert.equal(init.referrerPolicy, "no-referrer");
    assert.equal(init.cache, "no-store");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers, undefined);
  }
  const count = calls.length;
  await assert.rejects(client.post(communityId, "../communities"));
  await assert.rejects(client.songs(communityId, { ...renewal, cursor: "x&community=other" }));
  assert.equal(calls.length, count);
});

test("the stream byte limit precedes fatal decoding, duplicate detection and validation", async () => {
  const valid = JSON.stringify(fixtures.songs);
  for (const body of [
    valid.replace('"snapshot":', '"snap\\u0073hot":null,"snapshot":'),
    valid.replace('"kind":"song"', '"kind":"song","kind":"song"'),
    new TextEncoder().encode(valid.replace("Shortwave", "X")).map(b => b === 88 ? 0xff : b),
    valid + " ".repeat(1024 * 1024), valid + "{}",
  ]) {
    const { client, state } = setup();
    state.body = body;
    await assert.rejects(client.songs(), ApiError);
    assert.equal(client.now(), 0);
  }
  for (const bad of [{ url: origin + "/other" }, { redirected: true }, { url: "https://other.invalid" },
    { headers: { "content-type": "text/html" } }, { headers: { "content-type": "application/json",
      "content-length": "1048577" } }]) {
    const { client, state } = setup();
    Object.assign(state, bad);
    await assert.rejects(client.songs(), ApiError);
  }
  for (const status of [404, 409, 429, 503]) {
    const { client, state } = setup();
    state.status = status;
    await assert.rejects(client.songs(), { status });
  }
});

test("server time includes full elapsed time and never moves back or trusts an invalid reply", async () => {
  const { client, state } = setup();
  state.wall = start + 10 ** 11;
  await client.songs();
  assert.equal(client.now(), start + 2);
  state.tick += 100;
  state.latency = 2;
  state.wall = 0;
  await client.songs();
  assert.equal(client.now(), start + 104);
  state.body = JSON.stringify({ ...publicApiFixtures(start + 60_000).songs, unexpected: true });
  await assert.rejects(client.songs(), ApiError);
  assert.equal(client.now(), start + 106);
  state.body = JSON.stringify(fixtures.songs);
  state.tick += 4900;
  await assert.rejects(client.songs(), ApiError); // the lottery has closed
  state.tick = 0;
  assert.throws(() => client.now(), ApiError);
  const slow = setup();
  slow.state.latency = 5000;
  await assert.rejects(slow.client.songs(), ExpiredRead);
  slow.state.body = JSON.stringify({ ...fixtures.songs, unexpected: true });
  await assert.rejects(slow.client.songs(), e => e instanceof ApiError && !(e instanceof ExpiredRead));
  assert.equal(slow.client.now(), 0);
});

test("a request spanning suspension, sleep or route cancellation cannot advance the clock", async () => {
  for (const scenario of ["suspend", "sleep", "route"]) {
    const { client, state } = setup();
    const controller = new AbortController();
    const pending = client.songs(undefined, { signal: controller.signal });
    if (scenario === "suspend") client.suspend();
    if (scenario === "sleep") state.wall += 60_000;
    if (scenario === "route") controller.abort();
    await assert.rejects(pending, ApiError);
    assert.equal(client.now(), 0);
    await client.songs();
    assert.ok(client.now() >= start);
  }
});

test("a cursor expiring in transit restarts only the window and cannot change accepted time", async () => {
  const { client, state } = setup();
  const first = await client.songs();
  const upper = client.now();
  const { pageCursor: cursor, snapshotExpiresAtMs } = first;
  const next = publicApiFixtures(snapshotExpiresAtMs - 80).songs;
  state.body = JSON.stringify({ ...next, snapshotExpiresAtMs });
  state.latency = 80;
  await assert.rejects(client.songs(undefined, { cursor, snapshotExpiresAtMs,
    minEvaluatedAtMs: first.snapshot.evaluatedAtMs }), e => e instanceof ExpiredRead && e.status === 409 &&
      "items" in e.evidence && e.evidence.pageCursor === cursor && e.upper === snapshotExpiresAtMs);
  assert.equal(client.now(), upper + state.latency);
});

test("only fully validated, non-regressing responses can report a shorter expired grant", async () => {
  const { client, state } = setup();
  await client.songs();
  const upper = client.now();
  const detail = publicApiFixtures(start + 1000).songDetail;
  assert.ok(detail.item.kind === "song");
  detail.item.deadlineMs = start + 1200;
  detail.item.openDraw = null;
  detail.communities[0].openDrawCount = 0;
  state.body = JSON.stringify(detail);
  state.latency = 200;
  await assert.rejects(client.post(communityId, postId), error => {
    assert.ok(error instanceof ExpiredRead);
    assert.equal(error.upper, start + 1200);
    assert.deepEqual(error.evidence, detail);
    return true;
  });
  assert.equal(client.now(), upper + state.latency);
  const invalid = (error: unknown) => error instanceof ApiError && !(error instanceof ExpiredRead);
  await assert.rejects(client.post(communityId, postId, { minEvaluatedAtMs: start + 1001 }), invalid);
  await assert.rejects(client.post(communityId, communityId), invalid);
  state.body = JSON.stringify({ ...detail, extra: true });
  await assert.rejects(client.post(communityId, postId), invalid);
  assert.equal(client.now(), upper + 4 * state.latency);
});

test("an earlier player check leaves the adopted page deadline eligible for renewal", () => {
  const renew = new Renewal();
  renew.schedule(5000, 30000);
  renew.schedule(22000, 50000, true);
  assert.equal(renew.wake(22000), 25000);
  assert.ok(renew.due(25000, 50000));
  // The server still has the same grant as the page, then polls again.
  renew.schedule(25100, 50000);
  assert.equal(renew.wake(25100), 45000);
  assert.ok(renew.due(45000, 50000));
  renew.schedule(45100, 70000);
  assert.equal(renew.wake(45100), 65000);
  assert.ok(renew.due(65000, 70000));
  renew.schedule(65100, 70000);
  assert.equal(renew.wake(65100), Infinity);
  assert.equal(renew.due(69999, 70000), false);
});

test("dropping a credit leaves time to renew a closely following item grant", () => {
  const renew = new Renewal();
  renew.schedule(0, 6000);
  assert.ok(renew.due(3000, 6000));
  renew.schedule(3100, 6000);
  assert.equal(renew.due(5999, 6000), false);
  renew.defer();
  assert.ok(renew.due(6000, 6400));
  assert.equal(renew.due(6000, 6400), false);
  renew.schedule(6100, 6400);
  assert.equal(renew.wake(6100), 6250);
  assert.ok(renew.due(6250, 6400));
  renew.schedule(6300, 30000);
  assert.equal(renew.wake(6300), 25000);
});

test("a shorter grant can advance a pending retry without looping on stale responses", () => {
  const renew = new Renewal();
  renew.defer(true);
  assert.equal(renew.due(6000, 30000), false);
  renew.schedule(6100, 6400, true);
  assert.ok(renew.due(6100, 6400));
  renew.defer(true);
  assert.equal(renew.due(6100, 6400), false);
  assert.ok(renew.wake(6100) <= 6250);
  assert.equal(renew.due(6400, 6400), false);
  renew.schedule(6500, 9000);
  renew.defer(true);
  assert.ok(renew.due(8700, 9000));
  renew.reset();
  renew.defer(true);
  assert.equal(renew.due(0, Infinity), false);
});
