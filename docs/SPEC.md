# Pirate Aggregate Site Specification (v1, Revision 4)

Phase 1 clarifies the aggregate public responses in section 7. The community protocol is unchanged. The aggregate adds a migration for public read windows.

The community baseline is `pirate-operators` at `5f686caf7f87669ad3b0fda1333cd3aa5b2b32f9` (batch 30). Section 11 lists the separate checks required before public traffic.

## 1. Scope, non-goals, and rollout governance

The aggregate site is a login-free, read-only discovery hub and feed covering every eligible community on each explicitly admitted deployment. Visitors browse communities, play general-rated songs inline, view scoped public author credits, see short-lived Live summary cards, and navigate top-level to the owning community site for practice, sign-in, posting, reward claims, operator reports, and settings. Inline public Video playback activates per community only after that community exposes the verified discovery contract and local media UUID mapping.

Out of scope for v1: MOSS or any other login on the aggregator, user accounts, cookies, cross-community profiles, Wallet, Notifications, Your songs streaks, search (deferred until specified separately), publishing composers, community settings, inline Live HLS playback, Study/Karaoke/Dance execution, public Study/Karaoke/Dance result boards, Telegram bot flows, `.pirate` handle claims, Goldsky pipelines, and MegaETH mainnet `4326` activation (config reservation only; disabled at runtime).

Governance and rollout guardrails (carrying forward `PLAN.md` lines 31–45):

1. Batch 30 (`#671`) and `join/update-1-20261225` stay undisturbed. Only repairs protecting launch, money, data, or posting merge to `pirate-operators` `main` before launch.
2. Only the lead edits `tasks/records/pirate-v1-finish-20261223.md`, registers new Phase 1 repository work, confirms commit policy, and allocates CI slots around the shared GitHub 20-job concurrency cap.
3. No installs, builds, or test suites run on the staging host. Batch GitHub status queries at most once every 3 minutes per seat; never use `gh run watch`; never cancel rollout jobs.
4. Only the operator touches servers or test machines. The rehearsal host, both reserved hosts, release artifacts, name pins, credentials, payments, and existing workflows stay untouched.
5. Every exact candidate commit receives independent review. Money, keys, and live upgrades require a second reviewer of a different model; permissions and deletion retain additional review.
6. Phase 2 (`pirate-operators` discovery patch) waits for launch and Update 1 clearance, keeps all pinned reads and `test/older-song-pages.test.ts` untouched, and passes current-base CI including all six suites, `image-runtime-ca`, and `release-ready`. Draft `release-ready` stays red, and independent review stays mandatory regardless of zero required formal approvals in `.github/main-ruleset.json`.

## 2. Architecture and repository boundary

The aggregate service and web client live in one new standalone repository (with its own no-bypass PR ruleset requiring current-base CI), releasing as one unit against a versioned discovery contract. Only the small additive endpoint `GET /api/public/discovery/v1` and its read-only state hooks live in `pirate-operators` (Phase 2). Reuse reviewed `pirate-operators` readers or presentational UI only as revision-pinned copies with recorded provenance and compatibility fixtures; avoid live workspace imports from the private root package. Keep `api-next` out.

Runtime processes (may share one VPS initially with distinct PostgreSQL roles):

1. Chain ingestor: one scanner per admitted deployment, reading `CommunityDirectoryV3` and `CommunityPostsV1` from their deployment start blocks into `raw_logs`, canonical header checkpoints, and contiguous `scan_ranges`. Also runs a separate fast adverse tip watcher (every 10 s) recording scoped holds in `adverse_holds` without modifying canonical history, and maintains a persisted coverage/heartbeat record in `tip_watcher_state`.
2. Verifier and hydrator worker: bounded per-community queue that authenticates configurations from canonical raw bytes, applies cumulative `publisher_revocations`, fetches immutable IPFS manifests and media blobs through configured gateways, verifies SHA-256, byte length, canonical CID root, and video 48 kHz normalized backing-song bounds, and commits results fenced by canonical block hash and reconciliation version.
3. Community discovery poller: at most one in-flight poll per community every 10 seconds against `GET /api/public/discovery/v1` on communities with current Web2-verified HTTPS origins. Validates strict schemas, full binding tuples, snapshot paging, contiguous delta replay, and independent complete `livePosts` and `openDraws` replacements with monotonic response versions. Fetches optional community JPEGs and `/api/public/authors?ids=...` batches in the background.
4. Read-only public API and HTML renderer: connects with a read-only PostgreSQL role for all projection tables (plus a narrow snapshot-writer role scoped exclusively to `feed_snapshots` and `feed_snapshot_items`), re-evaluates deployment freshness, tip-watcher freshness, chain eligibility, active adverse holds, local visibility grants bound to active generation, matching revision/digest, rating policy, moderation overrides, and absolute millisecond expiry deadlines on every request (including `GET`, `HEAD`, `OPTIONS`, `Range`, conditional requests, and HTML previews). Serves `/v1/*` JSON, edition-pinned gated media/artwork, and server-rendered Open Graph HTML on the canonical HTTPS origin.
5. Operator moderation CLI (separate privileged write role, outside the public read service): records and clears audited `moderation_overrides` rows. Read services hold zero verifier, registrar, listing, publisher, or wallet keys.
6. Cold replay verifier (acceptance tool, not on the request path): an independently implemented reducer taking independently checked raw inputs (never production projections or derived policy outputs) to confirm zero unexplained differences before Phase 3 launch.
7. Static client: dedicated `apps/web/src/aggregate/` entry stripped of session startup, wallet SDK, composer, owner controls, private practice, payments, notifications, and name-claim modules. Served first from the ordinary HTTPS origin (HTTP CSP headers, Open Graph previews), with the same checked static files available for later delivery at `app.pirate`, `piratex.eth` and `piratex.eth.limo` using the fixed aggregate HTTPS API origin.

## 3. Deployment registry and multi-network isolation

Every identifier, primary/foreign key, checkpoint, queue, API path, cursor, cache reference, author credit, draw badge, and share URL is scoped by `deploymentId`. A query addresses exactly one deployment. Switching deployments clears player and route state and aborts in-flight requests so late responses never leak across networks.

Configuration reserves `megaeth-4326-v1` as disabled without placing incomplete placeholder rows in the database `deployments` table. Only admitted, fully pinned deployments enter PostgreSQL.

```json
{
  "schema": "pirate.aggregate-deployments/1",
  "deployments": [
    {
      "deploymentId": "megaeth-6343-v1",
      "enabled": true,
      "networkLabel": "MegaETH Testnet",
      "isTestnet": true,
      "chainId": 6343,
      "genesisHash": "0x37521b7ab268caffc10a6e23bee0ace6e53f8227b7595fff117b00ac837f29a8",
      "directory": {
        "contract": "CommunityDirectoryV3",
        "address": "0x86e98ef27c6a19c9572d23e088272ec3692f00fe",
        "deploymentBlock": "35319754",
        "runtimeHash": "0x79e29292b6b6108646c977e795ef2c1670f543e24c3dad0b47d846fe6a4e1973",
        "abiSha256": "0x4fba8e677f4acd83f77151dde8f5cc39900b2b427f809892dfea8369f6972935",
        "sourceCommit": "30106a358dd13c6319e53a4db9f30bd36a59a110"
      },
      "posts": {
        "contract": "CommunityPostsV1",
        "address": "0x45dba0800412fb78ea5cedf7147e924f14d3c890",
        "deploymentBlock": "35320117",
        "runtimeHash": "0x4c1c0c269d97d30f059a28865937f401f31a95d9543e708244592b991c76ce69"
      },
      "maxSafeBlockAgeSeconds": 600,
      "maxWatcherStaleSeconds": 30,
      "maxLocalGrantAgeSeconds": 30,
      "pollIntervalSeconds": 10
    },
    {
      "deploymentId": "megaeth-4326-v1",
      "enabled": false,
      "networkLabel": "MegaETH Mainnet",
      "isTestnet": false,
      "chainId": 4326,
      "note": "Config reservation only; never inserted into PostgreSQL or shown in UI until separately authorized, deployed, and migrated."
    }
  ]
}
```

Startup and periodic pin verification rules:

- Validate exact hex lengths at config load: addresses `^0x[0-9a-f]{40}$` (normalized lowercase), 32-byte hashes `^0x[0-9a-f]{64}$`, source commit `^[0-9a-f]{40}$`, and decimal uint64 block strings. Reject startup on any length or format mismatch.
- Verify Keccak-256 over runtime bytecode for both `CommunityDirectoryV3` and `CommunityPostsV1`, SHA-256 over the Directory ABI compact JSON bytes, `chainId`, `genesisHash`, empty code at `deploymentBlock - 1`, non-empty code at `deploymentBlock`, and `Posts.directory() == directory.address` at the pinned safe block (`packages/community/post-chain.ts:95-120`).
- Any mismatch freezes the deployment (`freeze_reason`) and halts positive discovery responses.

## 4. Community discovery contract (Phase 2 addition to `pirate-operators`)

Endpoint: `GET /api/public/discovery/v1` on each community's verified canonical HTTPS origin.
Auth: anonymous, strictly read-only (zero DB writes on GET), no cookies, no `Access-Control-Allow-Credentials`. `Cache-Control: no-store`. `Access-Control-Allow-Origin: *` is optional for diagnostics; the VPS poller fetches server-to-server.
Unchanged legacy community contract: preserve all six reads required by pinned `.eth` pages plus bootstrap and bare post detail verbatim (`/.well-known/pirate-client.json`, `/api/public/community`, `/api/feed`, `/api/public/songs?after=<postId>`, `/api/public/authors?ids=...`, `/api/public/posts/<postId>`, `/api/public/posts/<postId>/audio`, `/proof`, `/artwork`, community JPEGs, wildcard CORS without credentials, exact `404` vs `503` behavior, and `test/older-song-pages.test.ts`). `/api/rewards/offers` remains private and session-gated.

### 4.1 Query parameters and strict decoding

- Snapshot mode: `mode=snapshot`, optional `snapshotId=<id>&cursor=<opaque>` (both required together when continuing), optional `limit=<1..100>` (default `100`).
- Delta mode: `mode=delta&generation=<uuid>&since=<uint64-decimal-string>`, optional `limit=<1..200>` (default `200`).
- Strict HTTP rules: reject repeated, unknown, malformed, or conflicting query parameters with `400`. Enforce bounded response bytes (max 1 MiB), array lengths, string lengths, exact allowed keys, explicit nullability, canonical lowercase hex IDs, canonical UUIDs, decimal strings for all uint64 values (`since`, `seq`, `headSeq`, `baseSeq`, `compactionFloorSeq`, `responseVersion`, `configurationRevision`, `controllerRevision`, `originRevision`, `chainRevision`, avoiding IEEE-754 precision loss and signed-BIGINT overflow), and duplicate JSON key rejection.
- Error bodies are bounded (`<= 4 KiB`), `Cache-Control: no-store`, with codes: `400 invalid_discovery_query`, `409 discovery_resync_required` (carrying current `generation` and `compactionFloorSeq`), `429 rate_limited`, `503 discovery_unavailable`. Normal partial snapshot pages return `200 OK` with `complete: false` and a continuation `nextCursor`. Reserve `409` strictly for generation mismatch, mismatched `snapshotId`, expired snapshots, and compacted history. Malformed or error responses never extend any existing grant.

### 4.2 Generation, sequence, snapshot consistency, and compaction

1. Persist `generation` (UUID v4) outside restorable database backups (for example in host-local state rotated automatically on restore, DB reset, incompatible rebinding, or loss of the durable `responseVersion` counter) so neither a backup replay nor a restart without counter state can reuse an old `generation` or `responseVersion`.
2. Every sequence increment corresponds to exactly one emitted event in the contiguous public log (including `meta_replaced`; never perform a silent sequence increment without an event). Mutations insert the event and bump the sequence atomically inside the same DB transaction as every public-state change: song edits/title-or-artist clearing/withdrawals (`services/song-changes.ts`), catalog promotion or failure (`services/community-public.ts`), lost-file markers (`packages/community/lost-files.ts`), artwork upload/replacement/removal (`packages/community/song-artwork.ts`), account blocking affecting public visibility, local video withdrawal/revocation/expiry/pending hide (`services/community-media.ts`), verified video UUID assignment, and `features` or `communityDisplay` updates. Sequence only public changes; never leak private reasons, unpublished IDs, or private records.
3. Snapshot mode freezes an immutable view ordered deterministically by `(kind ASC, postId ASC)` at one `(binding, generation, snapshotId, baseSeq)` with a 60-second server-side lifetime. Every page carries `offset` (0-based start index) and `totalCount` (exact immutable item count in this snapshot), and every continuation `nextCursor` is bound to `(binding, generation, snapshotId, baseSeq, offset)`. A normal partial page (`complete: false, nextCursor !== null`) continues immediately until all pages finish within the 60-second window. Expired snapshots, mismatched `generation`, or mismatched `snapshotId` return `409 discovery_resync_required`. The aggregator stages all pages in `staged_local_overlays` keyed with `generation` without extending the previous grant's expiry, verifies exact contiguous offsets (`offset` progression matches prior page lengths) summing to `totalCount`, verifies exactly one terminal page (`complete: true, nextCursor: null`) with no skipped or duplicated `(kind, postId)` keys, and then runs at least one fresh complete delta catch-up starting at `since = baseSeq` (even when `events` is empty) before atomically replacing the old state and deleting any omitted rows. Partial pages may immediately suppress a removed item, never renew or restore one.
4. Delta semantics: `since` echoes the caller's last committed sequence; `seq` is the last sequence included in `events` (equal to `since` when `events` is empty); `headSeq` is the producer's current public watermark. Require `hasMore === (seq < headSeq)`, contiguous strictly ascending `event.seq` from `since + 1` through `seq`, and `events.length === 0` implies `since === seq === headSeq` on empty caught-up success. Reject conflicting duplicates, gaps, future cursors, or stale/out-of-order responses. Do not renew the local grant until caught up (`hasMore === false`).
5. Compaction floor: emit `compactionFloorSeq`. Any request with `since < compactionFloorSeq` returns `409 discovery_resync_required`. Retain deltas long enough to serve active snapshot lifetimes plus catch-up.

### 4.3 Full binding, dynamic sets, and read-only guarantees

Every `200 OK` snapshot and delta includes:

- `binding`: `chainId`, `directoryAddress`, `postsAddress`, `communityId`, `installationId`, `configurationRevision`, `configurationSha256`, `controllerRevision`, `originRevision`, `canonicalOrigin`. All fields must match the aggregator's authenticated on-chain state and verified origin; any mismatch immediately rejects the response and invalidates overlays, links, draws, authors, and Live cards for that community.
- `responseVersion`: one monotonic producer decimal uint64 string incremented durably by the producer on every emitted response within `generation` (even when `seq` is unchanged), so an older equal-sequence reply can never reopen a cleared `openDraws` or `livePosts` set. If the producer loses counter continuity on restart, it must rotate `generation` before serving. Never mix producer `responseVersion` with aggregator-local poll counters.
- `issuedAtMs` and `expiresAtMs` (trusted clock, `issuedAtMs < expiresAtMs`, `expiresAtMs - issuedAtMs <= 30000`, bounded clock-skew tolerance `<= 5000 ms`, future/expired/regressing times rejected).
- `features` and `communityDisplay` included in full on every terminal snapshot page and every caught-up delta (`hasMore === false`), plus an in-band `meta_replaced` event whenever either changes so sequence monotonicity holds. Turning off a feature or clearing a report URL takes effect even with zero post edits. Report URLs are validated strictly via the community report URL rules (`packages/community/public-report.ts`) and never fetched by the aggregator.
- Discriminated post record schemas (explicitly distinct for `song` and `video`, with explicit nullable fields and no cross-kind leakage):
  - Song record (`kind: "song"`): `{ postId, songKey, kind: "song", chainRevision, manifestSha256, visible, withdrawn, lostFiles, catalogState: "waiting" | "published" | "unavailable", titleOverride: string | null, artistOverride: string | null, hasArtwork: boolean, artworkSha256: string | null, approvedForDisplay: boolean, activities: { study: boolean, karaoke: boolean, dance: boolean }, expiresAtMs: number | null }`. `songKey` is validated against `songKeyOf({ chainId, posts: postsAddress, communityId, postId })`.
  - Video record (`kind: "video"`): `{ postId, kind: "video", chainRevision, manifestSha256, visible, withdrawn, lostFiles, approvedForDisplay: boolean, videoUuid: string | null, expiresAtMs: number | null }`. Video records carry no `songKey`, `catalogState`, `activities`, or artwork fields. `videoUuid` is accepted only when canonical lowercase and matching `hashJson({ schema: "pirate.video-id/1", communityId, mediaId: videoUuid }) === postId`.
- Event types in delta `events[]`:
  - `post_upsert`: `{ seq, type: "post_upsert", ...record }` carrying the complete song or video schema above (first publication or any change). Every nullable field must be sent explicitly with `null` to clear prior values (`titleOverride: null`, `artistOverride: null`, `hasArtwork: false, artworkSha256: null`, `videoUuid: null`, `expiresAtMs: null`); omitting a required field makes the response malformed and rejected.
  - `post_removed`: tombstone `{ seq, type: "post_removed", kind: "song" | "video", postId, reasonCode: "withdrawn" | "lost_files" | "expired" | "unavailable" }` (never private moderation detail or unpublished IDs). Restoration after removal requires a newer positive `post_upsert` at a higher `seq`.
  - `meta_replaced`: `{ seq, type: "meta_replaced", features, communityDisplay }` emitted on every change to `features` or `communityDisplay` (in addition to full echoing on every caught-up delta with `hasMore === false`).
- Read-only guarantees inside `GET /api/public/discovery/v1`:
  - Never call `RewardStore.init()` or `/api/rewards/offers`.
  - Never call the syncing song reader path (`services/community-public.ts:70-125`), which can write chain index cursors or lost-file guards during reads.
  - Never call the legacy Live broadcast reader (`services/community-live.ts:813-861`), which limits DB rows to 100 and can insert legacy bucket broadcasts during a read. Read Live rows cleanly without writes and without the silent 100-row cap (or explicitly emit `livePostsComplete: false` if bounded/truncated).
  - Check `songs` Karaoke availability positively (not by absence from `services/songs-without-karaoke.ts`, which omits pending alignment).
  - Check `return-hold` (`services/return-hold.ts`) via a three-state read (`clear` / `held` / `unreadable`): payout release cannot clear a drawings hold. When verified `held`, return `openDrawsComplete: true, openDraws: []`; when `unreadable`, return `openDrawsComplete: false, openDraws: []` — both delete all stored draw rows for that community immediately.

Exact `openDraws` eligibility rules (read-only projection):

- Requires selected, working Rewards and Karaoke, current authority, schema readiness (`settled_at` column exists on `reward_offers`), existing `reward_programs` row matching `currentProgramId` and current `profile_hash` (or accepted ancestor), `program_id = currentProgramId`, `state = 'open'`, `opens_at <= nowMs < cutoff_at`, `chainId === 6343`, `mode === 'quicknet-6343'`, `practiceOnly === true`, non-null `postId` mapped to an exact published unwithdrawn song with verified positive `activities.karaoke === true`, and recomputed `songKey === songKeyOf(...)`. A `posted`-only waiting song or wallet capability alone is insufficient.
- Deduplicate deterministically: keep only the earliest-closing valid offer per `(communityId, postId)`. Tie-break by canonical `opensAtMs` ascending.
- Emit only `{ postId, songKey, activity: "karaoke", mode: "quicknet-6343", practiceOnly: true, opensAtMs, cutoffAtMs }`. Omit participants, wallets, account IDs, draw IDs, offer IDs, entries, eligibility, credits, ticket counts, odds, prize amounts, and payment state.
- Replace the entire `openDraws` table slice for that community atomically on every accepted caught-up refresh (empty list `[]` deletes all rows; `openDrawsComplete: false` also deletes all rows immediately). Never allow an incomplete refresh or an older `responseVersion` to reopen or extend a draw.

Exact `livePosts` eligibility rules (read-only projection):

- Emit `livePostsComplete: true` on both terminal snapshot and caught-up delta when the complete active display window is returned; otherwise `false`. On `livePostsComplete: false` or `livePosts: []`, delete all stored `community_live_cards` rows for that community immediately (never leave stale Live cards active).
- Require unique lowercase `slug` per community matching `^[a-z0-9][a-z0-9-]{1,80}$`, exact `postPath === "/posts/" + slug + "/"`, canonical `postId` (`0x` + 64 hex), `replayState` enum (`"preparing" | "available" | "expired" | "lost" | null`), `state` (`"live" | "ended"`), `interrupted`, `startedAtMs`, nullable `endedAtMs`, `replayUntilMs` (normally 72 h from start), and nullable `replayLostAtMs`. When `replayLostAtMs` is `null`, it imposes no extra deadline. Never infer playability from list membership.
- Enforce a bounded display window (active live broadcasts plus ended broadcasts within replay retention). Exclude expired/lost replays past retention from new cards and clear cards whose `replayUntilMs` (or `min(replayUntilMs, replayLostAtMs)` when `replayLostAtMs` is non-null) has passed.

### 4.4 Illustrative synthetic responses (all values synthetic)

Terminal snapshot example (`200 OK`, synthetic community on reserved `example.invalid` host; `songKey` matches `songKeyOf` and video `postId` matches SHA-256 of `pirate.video-id/1`):

```json
{
  "schema": "pirate.community-discovery/1",
  "mode": "snapshot",
  "binding": {
    "chainId": 6343,
    "directoryAddress": "0x86e98ef27c6a19c9572d23e088272ec3692f00fe",
    "postsAddress": "0x45dba0800412fb78ea5cedf7147e924f14d3c890",
    "communityId": "0x1111111111111111111111111111111111111111111111111111111111111111",
    "installationId": "0x2222222222222222222222222222222222222222222222222222222222222222",
    "configurationRevision": "4",
    "configurationSha256": "0x3333333333333333333333333333333333333333333333333333333333333333",
    "controllerRevision": "1",
    "originRevision": "1",
    "canonicalOrigin": "https://community-a.example.invalid"
  },
  "generation": "b9f44d0e-3f47-4a38-8d2e-9b4f1b0a1c7d",
  "snapshotId": "snap-4821",
  "baseSeq": "4821",
  "headSeq": "4821",
  "compactionFloorSeq": "4000",
  "responseVersion": "9001",
  "offset": 0,
  "totalCount": 2,
  "issuedAtMs": 1766660400000,
  "expiresAtMs": 1766660430000,
  "complete": true,
  "nextCursor": null,
  "features": {
    "study": true,
    "karaoke": true,
    "dance": false,
    "rewards": true,
    "live": true,
    "videos": true
  },
  "communityDisplay": {
    "name": "Example Community A",
    "description": "Public songs released by this community.",
    "lang": "en",
    "dir": "ltr",
    "avatarUrl": "/api/public/community/avatar.jpg",
    "coverUrl": null,
    "reportUrl": "https://community-a.example.invalid/report"
  },
  "posts": [
    {
      "postId": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "songKey": "0x1b314f4a89c1847b945863c8e37dfe08ac4c42035d2e16f0a0f9bca2a9e2bb78",
      "kind": "song",
      "chainRevision": "1",
      "manifestSha256": "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      "visible": true,
      "withdrawn": false,
      "lostFiles": false,
      "catalogState": "published",
      "titleOverride": null,
      "artistOverride": "Ensemble One",
      "hasArtwork": true,
      "artworkSha256": "0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      "approvedForDisplay": true,
      "activities": { "study": true, "karaoke": true, "dance": false },
      "expiresAtMs": null
    },
    {
      "postId": "0x2824ade8cbafc2e2e724d9b707c75867bad891855c2d7a6c282ff37310cfd31b",
      "kind": "video",
      "chainRevision": "1",
      "manifestSha256": "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
      "visible": true,
      "withdrawn": false,
      "lostFiles": false,
      "approvedForDisplay": true,
      "videoUuid": "550e8400-e29b-41d4-a716-446655440000",
      "expiresAtMs": null
    }
  ],
  "livePostsComplete": true,
  "livePosts": [
    {
      "postId": "0x4444444444444444444444444444444444444444444444444444444444444444",
      "slug": "live-1766659800-a1b2c3d4",
      "title": "Evening Session",
      "authorId": "0x5555555555555555555555555555555555555555555555555555555555555555",
      "state": "live",
      "postPath": "/posts/live-1766659800-a1b2c3d4/",
      "interrupted": false,
      "startedAtMs": 1766659800000,
      "endedAtMs": null,
      "replayUntilMs": 1766919000000,
      "replayLostAtMs": null,
      "replayState": null
    }
  ],
  "openDrawsComplete": true,
  "openDraws": [
    {
      "postId": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "songKey": "0x1b314f4a89c1847b945863c8e37dfe08ac4c42035d2e16f0a0f9bca2a9e2bb78",
      "activity": "karaoke",
      "mode": "quicknet-6343",
      "practiceOnly": true,
      "opensAtMs": 1766656800000,
      "cutoffAtMs": 1766664000000
    }
  ]
}
```

Delta example (`200 OK`, caught up with two changes; `since < seq === headSeq` and `hasMore === false`; full `features` and `communityDisplay` included):

```json
{
  "schema": "pirate.community-discovery/1",
  "mode": "delta",
  "binding": {
    "chainId": 6343,
    "directoryAddress": "0x86e98ef27c6a19c9572d23e088272ec3692f00fe",
    "postsAddress": "0x45dba0800412fb78ea5cedf7147e924f14d3c890",
    "communityId": "0x1111111111111111111111111111111111111111111111111111111111111111",
    "installationId": "0x2222222222222222222222222222222222222222222222222222222222222222",
    "configurationRevision": "4",
    "configurationSha256": "0x3333333333333333333333333333333333333333333333333333333333333333",
    "controllerRevision": "1",
    "originRevision": "1",
    "canonicalOrigin": "https://community-a.example.invalid"
  },
  "generation": "b9f44d0e-3f47-4a38-8d2e-9b4f1b0a1c7d",
  "since": "4821",
  "seq": "4823",
  "headSeq": "4823",
  "compactionFloorSeq": "4000",
  "responseVersion": "9002",
  "hasMore": false,
  "issuedAtMs": 1766660410000,
  "expiresAtMs": 1766660440000,
  "features": {
    "study": true,
    "karaoke": true,
    "dance": false,
    "rewards": true,
    "live": true,
    "videos": true
  },
  "communityDisplay": {
    "name": "Example Community A",
    "description": "Public songs released by this community.",
    "lang": "en",
    "dir": "ltr",
    "avatarUrl": "/api/public/community/avatar.jpg",
    "coverUrl": null,
    "reportUrl": "https://community-a.example.invalid/report"
  },
  "events": [
    {
      "seq": "4822",
      "type": "post_removed",
      "kind": "song",
      "postId": "0x6666666666666666666666666666666666666666666666666666666666666666",
      "reasonCode": "withdrawn"
    },
    {
      "seq": "4823",
      "type": "post_upsert",
      "postId": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "songKey": "0x1b314f4a89c1847b945863c8e37dfe08ac4c42035d2e16f0a0f9bca2a9e2bb78",
      "kind": "song",
      "chainRevision": "1",
      "manifestSha256": "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      "visible": true,
      "withdrawn": false,
      "lostFiles": false,
      "catalogState": "published",
      "titleOverride": "Corrected Title",
      "artistOverride": null,
      "hasArtwork": false,
      "artworkSha256": null,
      "approvedForDisplay": true,
      "activities": { "study": true, "karaoke": true, "dance": false },
      "expiresAtMs": null
    }
  ],
  "livePostsComplete": true,
  "livePosts": [],
  "openDrawsComplete": true,
  "openDraws": []
}
```

## 5. Aggregator PostgreSQL schema

Every admitted deployment row represents one immutable contract pair. `UNIQUE(chain_id)` is omitted so multiple deployments on the same chain remain isolated. Uint64 chain/sequence fields use `NUMERIC(20,0)` to hold the full unsigned 64-bit range without overflow. Canonical config manifest raw bytes are stored separately as `BYTEA` (and replicated off-host) because PostgreSQL `JSONB` does not preserve original source bytes.

```sql
CREATE TABLE deployments (
  deployment_id TEXT PRIMARY KEY,
  chain_id BIGINT NOT NULL,
  genesis_hash TEXT NOT NULL,
  directory_address TEXT NOT NULL,
  posts_address TEXT NOT NULL,
  directory_start_block NUMERIC(20,0) NOT NULL,
  posts_start_block NUMERIC(20,0) NOT NULL,
  directory_runtime_hash TEXT NOT NULL,
  directory_abi_sha256 TEXT NOT NULL,
  posts_runtime_hash TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  is_testnet BOOLEAN NOT NULL,
  max_safe_age_seconds INTEGER NOT NULL,
  max_watcher_stale_seconds INTEGER NOT NULL,
  max_local_grant_seconds INTEGER NOT NULL,
  reconciliation_version NUMERIC(20,0) NOT NULL DEFAULT 0,
  projection_version NUMERIC(20,0) NOT NULL DEFAULT 0,
  scanned_block NUMERIC(20,0),
  scanned_block_hash TEXT,
  reconciled_block NUMERIC(20,0),
  reconciled_block_hash TEXT,
  reconciled_block_ts BIGINT,
  reconciled_at TIMESTAMPTZ,
  served_block NUMERIC(20,0),
  served_block_hash TEXT,
  served_block_ts BIGINT,
  freeze_reason TEXT,
  CHECK (
    (scanned_block IS NULL OR scanned_block_hash IS NOT NULL)
    AND (reconciled_block IS NULL OR (scanned_block IS NOT NULL AND reconciled_block_hash IS NOT NULL AND scanned_block_hash IS NOT NULL AND reconciled_block_ts IS NOT NULL AND reconciled_block <= scanned_block AND (reconciled_block < scanned_block OR reconciled_block_hash = scanned_block_hash)))
    AND (served_block IS NULL OR (reconciled_block IS NOT NULL AND served_block_hash IS NOT NULL AND reconciled_block_hash IS NOT NULL AND served_block_ts IS NOT NULL AND served_block <= reconciled_block AND (served_block < reconciled_block OR served_block_hash = reconciled_block_hash)))
  )
);

CREATE TABLE tip_watcher_state (
  deployment_id TEXT PRIMARY KEY REFERENCES deployments(deployment_id),
  observed_tip_block NUMERIC(20,0),
  observed_tip_hash TEXT,
  covered_from_block NUMERIC(20,0),
  last_ok_at TIMESTAMPTZ,
  last_error TEXT
);

CREATE TABLE block_headers (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  block_number NUMERIC(20,0) NOT NULL,
  block_hash TEXT NOT NULL,
  parent_hash TEXT NOT NULL,
  block_timestamp BIGINT NOT NULL,
  canonical BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (deployment_id, block_hash)
);
CREATE UNIQUE INDEX block_headers_canonical_height
  ON block_headers (deployment_id, block_number) WHERE canonical = TRUE;

CREATE TABLE raw_logs (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  contract_address TEXT NOT NULL,
  block_hash TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  block_number NUMERIC(20,0) NOT NULL,
  parent_hash TEXT NOT NULL,
  tx_index INTEGER NOT NULL,
  topic0 TEXT NOT NULL,
  topics_json JSONB NOT NULL,
  data_hex TEXT NOT NULL,
  canonical BOOLEAN NOT NULL DEFAULT TRUE,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (deployment_id, contract_address, block_hash, tx_hash, log_index)
);
CREATE INDEX raw_logs_canonical_order
  ON raw_logs (deployment_id, contract_address, canonical, block_number, tx_index, log_index);

CREATE TABLE scan_ranges (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  contract_address TEXT NOT NULL,
  from_block NUMERIC(20,0) NOT NULL,
  to_block NUMERIC(20,0) NOT NULL,
  from_block_hash TEXT NOT NULL,
  to_block_hash TEXT NOT NULL,
  log_count INTEGER NOT NULL,
  canonical BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (deployment_id, contract_address, from_block, to_block, to_block_hash),
  CHECK (from_block <= to_block)
);
CREATE INDEX scan_ranges_canonical_coverage
  ON scan_ranges (deployment_id, contract_address, from_block, to_block)
  WHERE canonical = TRUE;

CREATE TABLE adverse_holds (
  hold_id UUID PRIMARY KEY,
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('deployment', 'proof_type', 'community', 'post')),
  community_id TEXT,
  target_id TEXT,
  proof_type TEXT CHECK (proof_type IN ('web2', 'hns')),
  reason_code TEXT NOT NULL,
  observed_block_number NUMERIC(20,0) NOT NULL,
  observed_block_hash TEXT NOT NULL,
  log_identity TEXT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  cleared_at TIMESTAMPTZ,
  cleared_by_block NUMERIC(20,0),
  cleared_reason TEXT
);
CREATE UNIQUE INDEX adverse_holds_identity
  ON adverse_holds (deployment_id, scope_kind, COALESCE(community_id, ''), COALESCE(target_id, ''), COALESCE(proof_type, ''), observed_block_hash, log_identity)
  WHERE cleared_at IS NULL;
CREATE INDEX adverse_holds_active
  ON adverse_holds (deployment_id, scope_kind, community_id, target_id)
  WHERE cleared_at IS NULL;

CREATE TABLE proof_authorities (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  proof_type TEXT NOT NULL CHECK (proof_type IN ('web2', 'hns')),
  verifier TEXT NOT NULL,
  generation NUMERIC(20,0) NOT NULL,
  invalidated_at BIGINT NOT NULL,
  block_number NUMERIC(20,0) NOT NULL,
  PRIMARY KEY (deployment_id, proof_type)
);

CREATE TABLE communities (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  community_key TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  controller TEXT NOT NULL,
  publisher TEXT NOT NULL,
  origin_url TEXT,
  origin_sha256 TEXT,
  origin_revision NUMERIC(20,0) NOT NULL DEFAULT 0,
  controller_revision NUMERIC(20,0) NOT NULL DEFAULT 0,
  config_revision NUMERIC(20,0) NOT NULL DEFAULT 0,
  config_sha256 TEXT,
  listed_at_block BOOLEAN NOT NULL DEFAULT FALSE,
  listing_revision NUMERIC(20,0) NOT NULL DEFAULT 0,
  web2_verified_at_block BOOLEAN NOT NULL DEFAULT FALSE,
  web2_revision NUMERIC(20,0) NOT NULL DEFAULT 0,
  web2_accepted_gen NUMERIC(20,0) NOT NULL DEFAULT 0,
  web2_observed_at BIGINT,
  web2_valid_until BIGINT,
  hns_verified_at_block BOOLEAN NOT NULL DEFAULT FALSE,
  hns_revision NUMERIC(20,0) NOT NULL DEFAULT 0,
  hns_accepted_gen NUMERIC(20,0) NOT NULL DEFAULT 0,
  hns_observed_at BIGINT,
  hns_valid_until BIGINT,
  hns_registry TEXT,
  hns_registry_valid BOOLEAN NOT NULL DEFAULT FALSE,
  policy_state TEXT NOT NULL DEFAULT 'pending' CHECK (policy_state IN ('ok', 'pending', 'invalid')),
  PRIMARY KEY (deployment_id, community_id)
);

CREATE TABLE config_revisions (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  config_revision NUMERIC(20,0) NOT NULL,
  block_number NUMERIC(20,0) NOT NULL,
  block_hash TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  tx_index INTEGER NOT NULL,
  log_index INTEGER NOT NULL,
  publisher TEXT NOT NULL,
  controller TEXT NOT NULL,
  origin_url TEXT,
  origin_sha256 TEXT,
  manifest_uri TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  raw_manifest_bytes BYTEA,
  parsed_manifest_json JSONB,
  validation_state TEXT NOT NULL CHECK (validation_state IN ('ok', 'missing', 'invalid')),
  PRIMARY KEY (deployment_id, community_id, config_revision),
  FOREIGN KEY (deployment_id, community_id) REFERENCES communities(deployment_id, community_id)
);

CREATE TABLE publisher_revocations (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  posts_address TEXT NOT NULL,
  publisher TEXT NOT NULL,
  from_block NUMERIC(20,0) NOT NULL,
  authorized_config_rev NUMERIC(20,0) NOT NULL,
  PRIMARY KEY (deployment_id, community_id, posts_address, publisher, from_block),
  FOREIGN KEY (deployment_id, community_id, authorized_config_rev)
    REFERENCES config_revisions(deployment_id, community_id, config_revision)
);

CREATE TABLE posts (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  song_key TEXT,
  author_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('song', 'video')),
  chain_latest_rev NUMERIC(20,0) NOT NULL,
  displayed_rev NUMERIC(20,0),
  recovery_state TEXT NOT NULL CHECK (recovery_state IN ('ok', 'recovered', 'quarantined', 'policy_pending', 'hidden', 'pending')),
  first_block_number NUMERIC(20,0) NOT NULL,
  first_tx_index INTEGER NOT NULL,
  first_log_index INTEGER NOT NULL,
  first_block_ts BIGINT NOT NULL,
  CHECK ((kind = 'song' AND song_key IS NOT NULL) OR (kind = 'video' AND song_key IS NULL)),
  PRIMARY KEY (deployment_id, community_id, post_id),
  FOREIGN KEY (deployment_id, community_id) REFERENCES communities(deployment_id, community_id)
);
CREATE INDEX posts_feed_order
  ON posts (deployment_id, first_block_ts DESC, first_block_number DESC, first_tx_index DESC, first_log_index DESC, kind, community_id, post_id);
CREATE INDEX posts_author_order
  ON posts (deployment_id, community_id, author_id, first_block_ts DESC, post_id);

CREATE TABLE post_revisions (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  revision NUMERIC(20,0) NOT NULL,
  config_revision NUMERIC(20,0) NOT NULL,
  block_number NUMERIC(20,0) NOT NULL,
  block_hash TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  tx_index INTEGER NOT NULL,
  log_index INTEGER NOT NULL,
  manifest_uri TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  schema_name TEXT,
  rating TEXT,
  language TEXT,
  original_title TEXT,
  raw_manifest_bytes BYTEA,
  parsed_manifest_json JSONB,
  backing_song_post_id TEXT,
  backing_song_rev NUMERIC(20,0),
  backing_song_manifest_sha256 TEXT,
  backing_audio_sha256 TEXT,
  quarantined BOOLEAN NOT NULL DEFAULT FALSE,
  hydration_state TEXT NOT NULL CHECK (hydration_state IN ('pending', 'ok', 'invalid', 'missing', 'hidden', 'suppressed')),
  hydration_reason TEXT,
  PRIMARY KEY (deployment_id, community_id, post_id, revision),
  FOREIGN KEY (deployment_id, community_id, post_id) REFERENCES posts(deployment_id, community_id, post_id),
  FOREIGN KEY (deployment_id, community_id, config_revision) REFERENCES config_revisions(deployment_id, community_id, config_revision)
);
CREATE INDEX post_revisions_backing_song_deps
  ON post_revisions (deployment_id, community_id, backing_song_post_id)
  WHERE backing_song_post_id IS NOT NULL;

ALTER TABLE posts
  ADD CONSTRAINT posts_latest_rev_fk
    FOREIGN KEY (deployment_id, community_id, post_id, chain_latest_rev)
    REFERENCES post_revisions(deployment_id, community_id, post_id, revision)
    DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT posts_displayed_rev_fk
    FOREIGN KEY (deployment_id, community_id, post_id, displayed_rev)
    REFERENCES post_revisions(deployment_id, community_id, post_id, revision)
    DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE blob_objects (
  storage_key TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  cid TEXT,
  media_type TEXT NOT NULL,
  byte_length BIGINT NOT NULL,
  storage_path TEXT NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE blob_refs (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('config', 'post_manifest', 'audio', 'lyrics', 'video', 'artwork', 'community_avatar', 'community_cover')),
  owner_id TEXT NOT NULL,
  owner_rev NUMERIC(20,0) NOT NULL,
  sha256 TEXT NOT NULL,
  cid TEXT,
  storage_key TEXT NOT NULL REFERENCES blob_objects(storage_key),
  pinned_permanent BOOLEAN NOT NULL DEFAULT FALSE,
  last_accessed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (deployment_id, community_id, owner_kind, owner_id, owner_rev, sha256)
);
CREATE INDEX blob_refs_lookup
  ON blob_refs (deployment_id, community_id, owner_kind, owner_id, owner_rev, sha256, cid);

CREATE TABLE community_discovery_state (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  verified_origin TEXT NOT NULL,
  bound_config_rev NUMERIC(20,0) NOT NULL,
  bound_config_sha256 TEXT NOT NULL,
  bound_controller_rev NUMERIC(20,0) NOT NULL,
  bound_origin_rev NUMERIC(20,0) NOT NULL,
  installation_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  active_seq NUMERIC(20,0) NOT NULL,
  compaction_floor_seq NUMERIC(20,0) NOT NULL,
  response_version NUMERIC(20,0) NOT NULL,
  issued_at_ms BIGINT NOT NULL,
  grant_expires_at_ms BIGINT NOT NULL,
  features_json JSONB NOT NULL,
  display_json JSONB NOT NULL,
  last_ok_at TIMESTAMPTZ NOT NULL,
  last_error TEXT,
  PRIMARY KEY (deployment_id, community_id),
  FOREIGN KEY (deployment_id, community_id) REFERENCES communities(deployment_id, community_id)
);

CREATE TABLE community_post_overlays (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('song', 'video')),
  bound_generation TEXT NOT NULL,
  chain_revision NUMERIC(20,0) NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  visible BOOLEAN NOT NULL,
  withdrawn BOOLEAN NOT NULL,
  lost_files BOOLEAN NOT NULL DEFAULT FALSE,
  catalog_state TEXT,
  title_override TEXT,
  artist_override TEXT,
  has_artwork BOOLEAN NOT NULL DEFAULT FALSE,
  artwork_sha256 TEXT,
  approved_for_display BOOLEAN NOT NULL DEFAULT FALSE,
  activities_json JSONB,
  video_uuid TEXT,
  item_expires_at_ms BIGINT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (deployment_id, community_id, post_id),
  FOREIGN KEY (deployment_id, community_id) REFERENCES communities(deployment_id, community_id)
);
CREATE INDEX overlays_expiry
  ON community_post_overlays (deployment_id, item_expires_at_ms)
  WHERE item_expires_at_ms IS NOT NULL;

CREATE TABLE staged_local_overlays (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  base_seq NUMERIC(20,0) NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('song', 'video')),
  post_id TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  PRIMARY KEY (deployment_id, community_id, generation, snapshot_id, kind, post_id)
);

CREATE TABLE community_open_draws (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  song_key TEXT NOT NULL,
  bound_generation TEXT NOT NULL,
  activity TEXT NOT NULL CHECK (activity = 'karaoke'),
  mode TEXT NOT NULL,
  practice_only BOOLEAN NOT NULL,
  opens_at_ms BIGINT NOT NULL,
  cutoff_at_ms BIGINT NOT NULL,
  grant_expires_at_ms BIGINT NOT NULL,
  PRIMARY KEY (deployment_id, community_id, post_id),
  FOREIGN KEY (deployment_id, community_id, post_id) REFERENCES community_post_overlays(deployment_id, community_id, post_id) ON DELETE CASCADE
);
CREATE INDEX open_draws_expiry
  ON community_open_draws (deployment_id, cutoff_at_ms, grant_expires_at_ms);

CREATE TABLE community_live_cards (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  bound_generation TEXT NOT NULL,
  live_version TEXT NOT NULL, -- SHA-256 of canonical JSON { generation, communityId, postId, slug, title, authorId, state, postPath, interrupted, startedAtMs, endedAtMs, replayUntilMs, replayLostAtMs, replayState }; excludes poll counters and renewed deadlines
  title TEXT NOT NULL,
  author_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('live', 'ended')),
  post_path TEXT NOT NULL,
  interrupted BOOLEAN NOT NULL DEFAULT FALSE,
  started_at_ms BIGINT NOT NULL,
  ended_at_ms BIGINT,
  replay_until_ms BIGINT,
  replay_lost_at_ms BIGINT,
  replay_state TEXT CHECK (replay_state IN ('preparing', 'available', 'expired', 'lost')),
  grant_expires_at_ms BIGINT NOT NULL,
  UNIQUE (deployment_id, community_id, slug),
  PRIMARY KEY (deployment_id, community_id, post_id),
  FOREIGN KEY (deployment_id, community_id) REFERENCES communities(deployment_id, community_id)
);
CREATE INDEX live_cards_feed_order
  ON community_live_cards (deployment_id, started_at_ms DESC, community_id, post_id);

CREATE TABLE community_authors (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  bound_generation TEXT NOT NULL,
  display_name TEXT,
  bio TEXT,
  avatar_sha256 TEXT,
  fetched_at TIMESTAMPTZ,
  expires_at_ms BIGINT,
  PRIMARY KEY (deployment_id, community_id, author_id),
  FOREIGN KEY (deployment_id, community_id) REFERENCES communities(deployment_id, community_id)
);

CREATE TABLE moderation_overrides (
  override_id UUID PRIMARY KEY,
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('community', 'post', 'author', 'live')),
  community_id TEXT NOT NULL,
  target_id TEXT NOT NULL, -- community_id when scope_kind='community'; post_id/author_id/live post_id otherwise
  action TEXT NOT NULL CHECK (action IN ('hide', 'suppress_media')),
  reason_code TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  cleared_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX moderation_overrides_active
  ON moderation_overrides (deployment_id, scope_kind, community_id, target_id, action)
  WHERE cleared_at IS NULL;

CREATE TABLE feed_snapshots (
  snapshot_id UUID PRIMARY KEY,
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  endpoint TEXT NOT NULL,
  filters_hash TEXT NOT NULL,
  block_hash TEXT NOT NULL,
  projection_version NUMERIC(20,0) NOT NULL,
  reconciliation_version NUMERIC(20,0) NOT NULL,
  nonce UUID NOT NULL DEFAULT gen_random_uuid(),
  slot INTEGER NOT NULL UNIQUE CHECK (slot BETWEEN 1 AND 256),
  members_hash TEXT NOT NULL CHECK (members_hash ~ '^0x[0-9a-f]{64}$'),
  member_count INTEGER NOT NULL CHECK (member_count BETWEEN 0 AND 4096),
  created_at_ms BIGINT NOT NULL,
  expires_at_ms BIGINT NOT NULL
);

CREATE TABLE feed_snapshot_items (
  snapshot_id UUID NOT NULL REFERENCES feed_snapshots(snapshot_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  item_kind TEXT NOT NULL CHECK (item_kind IN ('community', 'song', 'video', 'live')),
  community_id TEXT NOT NULL,
  post_id TEXT,
  displayed_rev NUMERIC(20,0),
  manifest_sha256 TEXT,
  live_version TEXT,
  sort_ts_ms BIGINT,
  CHECK (
    (item_kind = 'community' AND post_id IS NULL AND displayed_rev IS NULL AND manifest_sha256 IS NULL AND live_version IS NULL AND sort_ts_ms IS NULL)
    OR (item_kind IN ('song', 'video') AND post_id IS NOT NULL AND displayed_rev IS NOT NULL AND manifest_sha256 IS NOT NULL AND live_version IS NULL AND sort_ts_ms IS NOT NULL)
    OR (item_kind = 'live' AND post_id IS NOT NULL AND live_version IS NOT NULL AND displayed_rev IS NULL AND manifest_sha256 IS NULL AND sort_ts_ms IS NOT NULL)
  ),
  PRIMARY KEY (snapshot_id, ordinal)
);
```

Physical deduplication of files in `blob_objects` is permitted only behind deployment-scoped `blob_refs`, and lookups must always match exact `(deployment_id, community_id, owner_kind, owner_id, owner_rev, sha256)` plus verified `cid` where applicable. Garbage collection removes only unreferenced non-permanent entries whose active HTTP readers have released their pin. `config` manifest raw bytes carry `pinned_permanent = TRUE` and are replicated off-host independently of the cache. Usage timestamp updates route to a writer role, never the public read role.

## 6. Ingestion, verification, freshness, and SSRF rules

Ingestion, common safe head, and dual-source checking:

- Scan `CommunityDirectoryV3` and `CommunityPostsV1` across bounded outer windows, splitting on RPC errors without assuming any fixed window cap. Never advance `scan_ranges` past ambiguous truncation or errors (including MegaETH error `4444` for pruned historical state).
- Pin one common numbered safe block and block hash strictly below the observed tip across Directory, Posts, and Video reconciliation together. Verify every candidate log against its canonical block header and matching successful transaction receipt, replay strictly in `(block_number, tx_index, log_index)` order, and recheck the pinned block hash before committing.
- Compare scanned block headers and range counts against a second independent history source (not sharing the same provider frontend). Hold reconciliation on any unresolved disagreement between sources; note that matching source counts alone never replaces receipt, canonical-hash, and state verification. Distinguish one provider returning `4444` (fail over to the archive source) from loss of all qualified sources (freeze deployment).
- Commit `block_headers`, `raw_logs`, `scan_ranges` (including empty ranges with `from_block_hash` and `to_block_hash`), and pending worker jobs atomically. Detect gaps, partial overlaps, and divergent boundary hashes.
- Reorgs freeze the entire deployment on any canonical hash or coverage break. Find the last common ancestor, mark orphaned `block_headers`, `raw_logs`, and `scan_ranges` `canonical = FALSE` (preserving raw orphan evidence and `moderation_overrides`), split/invalidate affected ranges, rewind `served`, `reconciled`, and `scanned` heights and hashes (`served <= reconciled <= scanned` with matching hashes at equal heights), increment `reconciliation_version`, rebuild bindings, proofs, listings, authorities, configurations, revocations, post pointers, local joins, and dependent cards, and switch `served_block` and `projection_version` in one transaction. Worker writes check expected canonical hash and `reconciliation_version` and discard stale completions.

Adverse holds (`adverse_holds` and `tip_watcher_state`):

- The fast tip watcher polls newer unconfirmed logs every 10 seconds and advances `tip_watcher_state.last_ok_at` only after verifying contiguous block coverage from `covered_from_block` through `observed_tip_block` with matching parent hashes. With `last_ok_at_ms = floor(extract(epoch from tip_watcher_state.last_ok_at) * 1000)`, if `nowMs - last_ok_at_ms > maxWatcherStaleSeconds * 1000` (30 s provisional), stop renewing positive discovery eligibility even while safe-block age is under 600 s.
- Concurrent adverse events create distinct `adverse_holds` rows keyed (while active) by `(deployment_id, scope_kind, community_id, target_id, proof_type, observed_block_hash, log_identity)`. Because the unique index is partial `WHERE cleared_at IS NULL`, a cleared hold can be reinserted cleanly if an orphaned branch returns. A safe reconciliation at block 101 never clears a hold observed at block 105.
- Hold scopes: `ListingChanged(listed=false)` holds the community; `Web2ProofsInvalidated` / `HnsProofsInvalidated` hold that `proof_type` globally (leaving the other proof usable while removing HTTPS authority if Web2 was invalidated); `Web2Revoked` / `HnsRevoked` hold that community's proof type; `OriginConfigured` (emitted on every config revision, even unchanged origins) holds that community as a possible policy change; controller transfer (`ControllerTransferCleared` alone does not prove acceptance) triggers hold only on actual transfer/acceptance events; `PostRevisionPublished` holds only that `(community_id, post_id)` (never stalling an entire busy community).
- Clear a hold only once safe-block reconciliation reaches/passes `observed_block_number` and either applies the event or confirms its branch is orphaned. Timeouts keep the hold closed.

Policy, proof, song, and video verification:

- Construct community profiles strictly from `CommunityRegistered` and `CommunityBound`, recompute `communityId`, and verify `installationId`.
- Require contiguous `config_revisions` from 1, exact `ConfigurationPublished` canonical raw bytes (`pirate.web2-directory/3`, `pirate.community-config/4`, no legacy fallback), and exactly one matching `OriginConfigured` per community and revision in the same receipt. Enforce cumulative `publisher_revocations` (no dropped or narrowed entries) and recheck canonical state and hash after hydration. Missing/invalid config sets `policy_state = 'pending'` and withholds posts and outbound HTTPS actions.
- Resolve each post revision's publisher from that event's own `config_revision` before applying inclusive `publisher_revocations` (`from_block <= event.block_number`). Never infer the issuer from the outer transaction sender or current publisher.
- Proof state binds Web2 to `origin_revision` and `controller_revision`, and HNS to `controller_revision` and current admitted registry runtime code (rechecked at the pinned head even without a Directory event). Explicit validity predicate evaluated per proof at `nowSec = floor(nowMs / 1000)` (excluding any proof with an active matching proof-type hold): `verified_at_block === TRUE && accepted_gen === authority.generation && (authority.generation === 1 || observed_at > authority.invalidated_at) && nowSec < valid_until` (and for HNS, `hns_registry_valid === TRUE`). Consume generation acceptances and ordinary rotations (rotation alone keeps valid leases). Controller transfer clears listing. When one proof fails or expires, recompute surviving permissions separately (dropping HTTPS authority if Web2 fails while keeping HNS directory eligibility). 30-day Web2 and 24-hour HNS limits are maxima from `observed_at`.
- Song recovery rule (resolving the `community-posts.md` vs `post-index.ts` discrepancy explicitly): select the highest validated non-quarantined song revision under current policy, set `recovery_state = 'recovered'` when `displayed_rev < chain_latest_rev`, and require a local discovery overlay matching that exact `(displayed_rev, manifest_sha256)`. If the community attests only `chain_latest_rev`, withhold the song rather than carrying a newer approval down to an older revision. Restoration advances to `chain_latest_rev + 1`.
- Songs validate via `validatePostForEvent` (`/1`, `/2`, `/3`, `/4`) with SHA-256, byte cap, canonical CID root recomputation, and exact declared length on both fetches and cache hits.
- Videos validate via `readVideoRevisions` (or equivalent exact backing-song revision, manifest digest, and audio-digest verification) at the common pinned safe head. Accept only verified public revision `1`. Only a canonical verified hidden revision `2` confirms a hide; unresolved, malformed, or quarantined successors withhold earlier clips with no fallback. Validate backing songs via `probeDanceSongAudio` (normalizing non-48 kHz sources to the 48 kHz clock), clip-class bounds, derivative permission, and backing-song visibility. Re-evaluate reverse dependencies (`post_revisions_backing_song_deps`) whenever a backing song or policy changes. Recompute `hashJson({ schema: "pirate.video-id/1", communityId, mediaId: videoUuid }) === postId` on canonical lowercase UUIDs before linking or serving.

End-to-end expiry, unified visibility, and rating policy:

- Convert all Unix-second values (`valid_until`, `served_block_ts`, `maxSafeBlockAgeSeconds`, `maxWatcherStaleSeconds`) to milliseconds (`* 1000`), and define `last_ok_at_ms = floor(extract(epoch from tip_watcher_state.last_ok_at) * 1000)`, before computing `min(...)`. Every authorization computes one absolute millisecond deadline: the minimum of `issuedAtMs + 30000`, `expiresAtMs`, local receipt + 30000, `last_ok_at_ms + maxWatcherStaleSeconds * 1000`, `served_block_ts * 1000 + maxSafeBlockAgeSeconds * 1000`, relevant surviving proof `valid_until * 1000`, item `item_expires_at_ms` (when non-null), author `expires_at_ms` (when non-null), Live `replay_until_ms` (and `replay_lost_at_ms` when non-null; absent `replay_lost_at_ms` adds no extra deadline), and draw `cutoff_at_ms`. Reject future, expired, or regressing clocks. Never reset the budget at a downstream hop.
- Client receives `evaluatedAtMs` and a non-extending `deadlineMs`, accounts for response age, refreshes proactively, cancels queued requests, hides expired items, and stops affected playback on expiry, sleeping-tab resume, or offline failure. Downloaded bytes, already-buffered frames, and external preview caches cannot be recalled.
- Unified predicate across feed, catalog, detail, author, media, artwork, counts, and HTML previews:
  - Deployment `enabled`, `freeze_reason IS NULL`, safe age `<= 600 s`, tip watcher fresh `<= 30 s`.
  - Community `listed_at_block = TRUE` and at least one valid proof satisfying the explicit predicate above without an active matching proof-type hold, plus no active community/deployment hold. Only communities passing listing and proof checks appear in the directory at all.
  - Policy-pending communities (`policy_state = 'pending'`, still listed and proof-valid) and HNS-only communities (no current valid Web2 proof) appear as bare directory entries only: `display: null`, `features: null`, `openDrawCount: null`, `httpsVerified: false`, no HTTPS links, no polling, no report link, and no stale metadata.
  - On-chain song/video display and playback require `policy_state = 'ok'`, `community_discovery_state` fresh and matching `(bound_config_rev, bound_config_sha256, bound_controller_rev, bound_origin_rev, installation_id)`, (for videos) `features.videos === TRUE`, overlay joined explicitly on `overlay.bound_generation === community_discovery_state.generation` and matching `(kind, post_id, chain_revision = displayed_rev, manifest_sha256)`, `visible = TRUE`, `withdrawn = FALSE`, `lost_files = FALSE`, `approved_for_display = TRUE`, (for songs) `catalog_state IN ('waiting', 'published')` (explicitly denying `'unavailable'`), no active post hold, and no active `hide` moderation override (media/artwork also check `suppress_media`, and `hide` supersedes `suppress_media`; clearing one leaves others active).
  - Live card display is gated separately from chain overlays: requires fresh `community_discovery_state` with `features.live === TRUE`, `community_live_cards.bound_generation === community_discovery_state.generation`, `grant_expires_at_ms > nowMs`, no active `hide` moderation override for `scope_kind = 'live'`, and not past `replay_until_ms` (or `replay_lost_at_ms` when non-null).
  - Open draw display and counts require fresh `community_discovery_state` with `features.rewards === TRUE && features.karaoke === TRUE`, `community_open_draws.bound_generation === community_discovery_state.generation`, matching scoped `song_key` and `displayed_rev` joined to a visible `catalog_state = 'published'` song with `activities.karaoke === TRUE`, `opens_at_ms <= nowMs < cutoff_at_ms`, and `grant_expires_at_ms > nowMs`.
  - Rating policy (uniform on all surfaces): v1 allows only `rating = 'general'` songs and unrated videos backed by an eligible `general` song with `approved_for_display = TRUE`. Unknown rating filter parameters return `400`. `catalog_state = 'waiting'` songs render listen-only (no practice/draw actions). Artwork requires `has_artwork = TRUE`, exact `artwork_sha256`, validated content type, and `approved_for_display = TRUE`. Authors join on `community_authors.bound_generation === community_discovery_state.generation` (invalidated immediately on rebinding), expire independently via `expires_at_ms`, and require current community permission.

SSRF and egress controls:

- Allow only canonical HTTPS origins (`443` or explicit validated default port) to current Web2-verified community origins (exact paths: `/.well-known/pirate-client.json`, `/api/public/discovery/v1`, `/api/public/community/avatar.jpg`, `/api/public/community/cover.jpg`, `/api/public/posts/<id>/artwork`, `/api/public/authors?ids=...`) and configured IPFS gateways (canonical CID paths only). Never fetch arbitrary display or `reportUrl` values.
- Resolve DNS once, normalize IPv4-mapped IPv6, reject loopback, private, link-local, CGNAT, multicast, and reserved ranges across all returned addresses, and pin the socket connect call directly to the approved IP while preserving original TLS hostname verification (preventing DNS rebinding). Enforce egress firewalling independently, disable redirects and unapproved proxies, reapply checks on retries, and cap decompressed bytes, decoded image dimensions, execution time, and concurrent origin connections.

## 7. Aggregator HTTP API contract

Base path: `https://<aggregate-https-origin>/v1`.
All endpoints are anonymous `GET`, `HEAD`, or `OPTIONS` (unauthenticated preflight for `If-Range` and standard range headers). No cookies, no `Authorization`, no `Access-Control-Allow-Credentials`.
CORS on `/v1/*` including partial, conditional, preflight, and error responses: `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`, `Access-Control-Allow-Headers: Range, If-Range`, `Access-Control-Expose-Headers: Content-Range, Accept-Ranges, ETag, X-Pirate-Snapshot-Block, X-Pirate-Evaluated-At, X-Pirate-Deadline-Ms`. `Cache-Control: no-store`.

### 7.1 Public JSON and scope

The Node handler in `packages/public-api/http.ts` serves deployments, health, community and song pages, the mixed feed, scoped authors, community and Live detail and song or video detail under `/posts`. It validates responses with `packages/public-api/contract.ts`. It also serves section 7.4 video, song audio and pictures. The browser client reads all public page and detail routes. The HTML renderer uses those detail reads for the canonical community and post routes in section 7.4. Synthetic examples live in `test/public-api-fixtures.ts`. The readers accept decoded JSON values and throw on invalid responses. The HTTP layer must bound bytes before decoding, reject invalid UTF-8 and duplicate keys, and ensure it is reading the configured aggregate origin. The client never treats JSON from a community as aggregate authority.

Only `GET /v1/deployments` spans deployments. Its sole field `deployments` is an ordered array of the two section 3 entries projected to `deploymentId`, `chainId`, `isTestnet`, `networkLabel` and `enabled`. The second is a disabled reservation. Never route to it. All other successful JSON responses carry exactly `deploymentId: "megaeth-6343-v1"`, `chainId: 6343`, `isTestnet: true` as their scope. Pass the requested deployment, route IDs, applied filters, limit and cursor to the appropriate reader. Discard late responses after a route or deployment change.

`GET /v1/<deploymentId>/health` adds `servedBlock`, `servedBlockHash`, `reconciledBlock`, `scannedBlock`, `blockAgeSeconds`, `watcherAgeSeconds`, `frozen`, `freezeReason` and `communityCounts`. Unavailable heights and ages are null. Served height, hash and age are present together. Preserve served ≤ reconciled ≤ scanned. Report whole seconds rounded down and saturate ages and counts at 2147483647. A missing or expired freshness input, unsafe clock or freeze closes discovery and returns health with `frozen: true` and zero counts. Otherwise `frozen: false` requires a null reason. Count eligible communities once in `fresh`, `stale` or `bare` as defined below. Map pin failures to `pins`, unavailable or disagreeing sources to `history`, reorgs and recovery to `reconciliation`, stale heads or watchers to `freshness` and unknown failures to `other`. Classify the underlying cause even when the scanner marks it for recovery resumption. A same-height safe head replacement during scanning, publication or recovery, a parent mismatch or failed onchain state reconciliation maps to `reconciliation`. Never echo internal reasons, endpoints, logs or per-community diagnostics.

All positive list and detail responses add `snapshot`. This synthetic example is an empty first page of the community directory.

```json
{
  "deploymentId": "megaeth-6343-v1",
  "chainId": 6343,
  "isTestnet": true,
  "snapshot": {
    "blockNumber": "39000000",
    "blockHash": "0x7777777777777777777777777777777777777777777777777777777777777777",
    "blockTimestampSec": 1766660390,
    "evaluatedAtMs": 1766660405000,
    "deadlineMs": 1766660430000
  },
  "pageCursor": "synthetic_directory_1",
  "snapshotExpiresAtMs": 1766660705000,
  "items": [],
  "nextCursor": null,
  "hasMore": false
}
```

All keys are required, including nullable fields. Reject unknown keys. Heights and revisions are canonical unsigned decimal uint64 strings without leading zeroes. Revisions start at one. IDs, song keys, digests, block hashes and `liveVersion` are lowercase 0x-prefixed 32-byte hex strings. Digests and block hashes are nonzero. Timestamps are positive safe integers in Unix milliseconds except `blockTimestampSec` in seconds. Booleans are JSON booleans. Text excludes NUL and lone surrogates. Lengths count UTF-16 code units unless specified otherwise.

`snapshot` describes the current served head and evaluation, including on renewal. Evaluate section 6 once against a consistent read and trusted clock, rechecking deadlines before sending. Its `deadlineMs` bounds the deployment by safe head and watcher freshness. It can never exceed `evaluatedAtMs + 30000`. Each community carries the earlier deadline for all displayed proof badges and, when fresh, its discovery grant. Each item carries its own deadline capped by that community, its exact grant and all dependencies including backing song or Live retention. An author credit, count or draw can expire earlier. Never extend a grant because another deadline is later.

In a browser, `nowMs` is a conservative estimate of server time. Record a monotonic timestamp immediately before sending each request. At validation, add the full elapsed request time, rounded up to milliseconds, to the trusted API response's `evaluatedAtMs`. Take the later of this estimate and the previously accepted estimate advanced by monotonic elapsed time. Use this upper bound as `nowMs`, even if the device wall clock is slow or fast. Retain the estimate only after validating the response. Never move the estimate backwards. Pass the last accepted evaluation for the same page or detail as `minEvaluatedAtMs` on renewal. Reject regressing evaluations, clock faults and expired permissions. The server still checks future timestamps against its trusted clock.

Refresh before the earliest visible deadline. On sleep, offline failure or resume, hide affected data and stop playback until a fresh response is accepted. Discard responses sent before suspension because a monotonic clock may pause during sleep. At equality drop the affected data and links. A credit expiring clears the credit, initials and profile link. Close the author page on profile expiry. A draw or count expiring clears that badge or count. An independently authorized song may keep playing until its own deadline. Renew the player through post detail and stop on withdrawal, edition change or expiry.

### 7.2 Pages and renewal

Every page includes `pageCursor` and `snapshotExpiresAtMs`. The former renews this same ordinal window, including page one. The latter is fixed at snapshot creation plus 300000 ms. `nextCursor` is distinct and non-null exactly when `hasMore` is true. Cursors are opaque server-issued tokens of 16 to 256 ASCII letters, digits, underscores or hyphens. Send the cursor as `cursor` with the same normalized filters and limit. Pass the original `snapshotExpiresAtMs` to the reader on subsequent requests. Discard the old window when replacing a page. Follow the successor even on an empty page.

The narrow snapshot writer binds each token to deployment, endpoint, normalized filter hash including scope and limit, captured canonical block hash, captured projection version, reconciliation version, starting ordinal and expiry. Migration `sql/0003_public_reads.sql` adds `reconciliation_version` and discards unfenced windows. Migration `sql/0005_mixed_reads.sql` preserves existing windows and expands the allowed scope and member types. The schema admits up to 256 simultaneous directory, song, feed or author snapshots with up to 4096 members each. Reserve slots 1 through 16 for the unfiltered default directory, 17 through 32 for the unfiltered default song list and 33 through 48 for the unfiltered default mixed feed. All lists can use the other 208 slots. Shared capacity is finite. Distinct valid scopes and limits can exhaust it even with reuse. Require per-client rate limiting before opening the service to public traffic. Under the allocation lock, remove up to eight expired windows and their members. Reuse a matching window with at least 60 seconds left at evaluation. Require the same deployment, endpoint, normalized filter hash, canonical block hash, projection and reconciliation versions, member count and `members_hash`. The digest covers the ordered sequence of ordinals, kinds and scoped IDs, plus each chain item's displayed revision and manifest digest, each Live version and the sort timestamp of every post. Reuse leaves creation and expiry unchanged. Rebuild every response from current data and permissions. First-page `HEAD` and `OPTIONS` requests allocate no window. A `HEAD` response uses the serialized representation length and current snapshot headers. All methods check supplied cursors before reading directory or item data. Capacity exhaustion returns 429 without truncating membership or evicting a live page. Ordinary safe-head advances and later projection versions leave the captured membership valid. A lost canonical anchor, reconciliation change, changed binding or expiry returns `409 cursor_invalidated` and requires a restart. Never compare the captured projection to the latest version to decide expiry.

Freeze only positive membership and order. Store community IDs, exact displayed chain revisions and manifest digests, or Live versions in `feed_snapshot_items` as specified in section 5. Scan the original window on each read. Reapply all current gates, holds, removals, bindings, editions and author permissions. Suppress changed editions and Live versions until restart. Do not fill holes with later ordinals or add new members. The five minutes confer no right to display, navigate or fetch media. Cursor expiry alone does not extend or truncate an independently renewed grant.

### 7.3 Communities, scoped credits and items

The server validates each public entry before assembling a page. Drop an invalid item and its unreferenced credits, including any Live card whose state conflicts with its end time. If a community's display or discovery metadata fails the public rules, treat its discovery as stale. Keep only its otherwise eligible directory entry, remove its posts and links, and keep other communities available. Recompute counts and references after filtering. This isolation applies to community data errors. Fail closed for a deployment-wide failure. The browser still rejects an invalid response as a whole.

- `GET /v1/<deploymentId>/communities?limit=50&cursor=<opaque>` returns community items ordered by ascending `communityId`. Limit is 1 to 100, default 50. `GET /v1/<deploymentId>/communities/<communityId>` adds only `item` to scope and snapshot.
- `GET /v1/<deploymentId>/feed?kind=all|song|video|live&community=<id>&limit=30&cursor=<opaque>` returns mixed items. Order by `sort_ts_ms DESC, source_rank ASC, first_block_number DESC NULLS LAST, first_tx_index DESC NULLS LAST, first_log_index DESC NULLS LAST, kind ASC, community_id ASC, post_id ASC`. Chain items rank 0 and use first publication seconds times 1000. Live ranks 1 and uses `startedAtMs`.
- `GET /v1/<deploymentId>/songs?community=<id>&limit=30&cursor=<opaque>` uses the same order restricted to songs. Edits never reorder songs. Feed and songs allow optional community filters and default to all eligible communities. Normalize an omitted feed kind to `all`. Before capturing a new community-filtered song or feed page, require a visible directory entry for that community. Otherwise return the same generic 404 as community detail and allocate no snapshot. A visible community with no eligible matches gets a renewable empty page. Validate supplied cursors first. If the community later disappears, renewal leaves holes in the original window and retains any successor cursor.
- `GET /v1/<deploymentId>/posts/<communityId>/<postId>` and `GET /v1/<deploymentId>/live/<communityId>/<postId>` return one `item` of the requested scope. Only post detail for a song adds `lyrics`. Return only the plain `sourceText` of a verified `pirate.song-lyrics/1` document. The song manifest must match the displayed revision, author and pinned publication identity. The lyrics revision is an independent positive safe integer. An edit may retain lyrics revision 1. Both documents must agree on chain, Posts contract, community and post. Verify the exact canonical JSON bytes of the lyric document against the displayed manifest's lyrics reference, including CID, byte length and digest. Check the line occurrences and UTF-8 `sourceSha256` without trimming the source. Return null if unavailable. Never expose the JSON document as lyrics. Escape once at rendering.
- `GET /v1/<deploymentId>/authors/<communityId>/<authorId>?limit=30&cursor=<opaque>` returns the mixed page restricted to that exact scoped credit, plus a single fresh `community` and `author` even when empty. The author adds nullable `bio` up to 2000 Unicode code points. Require current permission and generation for the profile and each post on every page. Return 404 when the profile is unavailable. Feed, songs and author pages take limits 1 to 50, default 30.

Feed, songs, post detail and Live detail add `communities` and `authors` arrays containing exactly one record per referenced community or scoped credit, with no extras. Join by deployment and community, then author ID within that community. A credit contains `communityId`, `authorId`, nullable `displayName` up to 80 Unicode code points, `authorUrl` and `deadlineMs`. Require the current generation, permission, discovery grant and independent author expiry. Use null `authorId` on an otherwise eligible item when no current public credit exists. Use initials from the current display name or a neutral placeholder. Never load author images. Use the song's artist override, else the current scoped credit, else a neutral label.

A community has `kind: "community"`, `communityId`, `policyState`, `proofs` with independent `web2` and `hns` flags, `httpsVerified`, `discoveryFresh`, `canonicalOrigin`, `communityUrl`, `display`, `features`, `openDrawCount`, `countDeadlineMs` and `deadlineMs`. Require listing and a surviving proof. Exclude invalid policy. Pending policy and HNS alone are bare. Only policy `ok` with current Web2 sets `httpsVerified`. That proof can survive stale discovery. Stale and bare entries have `discoveryFresh: false` and null origin, URL, display, features, count and count deadline. Never publish an action on either. One unavailable community does not fail other communities.

Fresh entries require both HTTPS authority and current bound discovery. Use section 4 display `name`, `description`, `lang` (up to 64 units) and `dir`, plus nullable `avatar` and `cover` pairs of `sha256` and `url`. Return each picture only with its exact current path, an unambiguous bound JPEG reference and permission to serve media. Otherwise return null for that picture. Cap name at 120 and description at 500 units. Omit raw report and image URLs. Features are exactly the six boolean flags `study`, `karaoke`, `dance`, `rewards`, `videos` and `live`. Count only currently eligible distinct open draws (0 to 200). Bound `countDeadlineMs` by the community and every counted draw, including cutoffs of offers outside this page. Validate each song independently of the running count. If more than 200 stored offers qualify in one community, suppress all its offers, report zero and use its community deadline for `countDeadlineMs`. Keep every otherwise eligible song in detail, lists and renewals, including songs without draws that follow the overflow. Other communities retain their own offers and counts.

All feed items carry `kind`, `communityId`, `postId`, nullable `authorId`, `sortTsMs` and `deadlineMs`. Chain items add `chainRevision`, `displayedRevision`, `recoveryState`, `manifestSha256` and nullable `mediaUrl`. Suppressed media and artwork URLs are null. Use the displayed edition throughout. Section 6 remains authoritative for all database, proof, moderation, rating, derivative and byte verification checks. Readers can check wire consistency only.

- A `song` adds `songKey`, `rating: "general"`, `originalTitle`, nullable `titleOverride` and `artistOverride`, `language`, `catalogState`, `activities`, nullable `artworkUrl` and `openDraw`, `songUrl` and nullable `karaokeUrl`, `studyUrl` and `danceUrl`. Use the override before the original title. Titles and overrides take up to 200 units and song language up to 35. Recovery is `ok` at the latest revision and `recovered` only below it. Activities are the three section 4 flags, all false for listen-only `waiting`. Only `published` can expose practice. Recompute the song key with section 3's Posts address.
- A non-null `openDraw` is the exact section 4 public Karaoke summary for this displayed song plus `deadlineMs` and `rewardPillUrl`. Apply all section 6 gates and cap by the song, grant and cutoff. Require `quicknet-6343`, practice only and the identical Karaoke destination. Show only section 8 copy and closing time. No other offer, participant or payment data is public.
- A `video` adds `backingSongPostId`, `backingSongRev`, `backingSongManifestSha256`, `backingSongTitle`, `videoUuid` and `videoUrl`. Use the effective title of the exact eligible backing edition. Within one response, videos referencing the same community and backing post must agree on its revision, manifest digest and effective title even when the song is absent from the page. Both video revisions must be one with recovery `ok`. Recompute the video ID from the lowercase UUID and community.
- A `live` item adds `slug`, `title`, `state`, `postPath`, `interrupted`, `startedAtMs`, nullable `endedAtMs`, `replayUntilMs`, `replayLostAtMs`, `replayState`, plus `liveVersion` and `liveUrl`. Apply section 4 slug and path rules and cap title at 200 units. Live has no end time. Ended requires an end time and a retention bound. Only null, preparing or available replay state can appear. Apply both retention deadlines when present. There is no inline Live media.

### 7.4 Links, media and HTML

The service supplies the exact action URLs from section 8 using only the currently verified canonical HTTPS origin. Reject other destinations, credentials, custom ports, inherited query data and fragments. Immediately before any handoff fetch and validate the relevant community, post, author or Live detail again. Recheck scope, edition or Live version, action, host and deadlines, including draw cutoff. Discard a vanished or changed target. Show the new host and require another deliberate action if the host changed. Never navigate from cached list data alone.

All media and picture paths are root-relative to the configured aggregate API origin. Apply the same current authorization before returning any bytes, metadata or conditional response.

- `GET|HEAD|OPTIONS /v1/<deploymentId>/communities/<communityId>/<avatar|cover>/<sha256>.jpg` serves only the currently bound verified JPEG matching that role and digest. Require fresh community permission. Return 404 for removed or unavailable images and 409 for superseded editions.

- `GET|HEAD|OPTIONS /v1/<deploymentId>/posts/<communityId>/<postId>/r/<rev>/<manifestSha256>/media`: edition-pinned media endpoint. Checks authorization, active overlay revision/digest equality, and edition match before disclosing size, ETag, or ranges; returns `409 edition_superseded` (or `404` when withdrawn/hidden) if the requested `(rev, manifestSha256)` no longer matches `displayed_rev`. Serves full-object-verified bytes so successive range requests never splice two editions. Supports open-ended (`bytes=N-`), bounded (`bytes=N-M`), and suffix (`bytes=-N`) single ranges; rejects multipart ranges (`416`); returns `Content-Range: bytes */N` on unsatisfiable ranges (`416`), strong content `ETag`, `Accept-Ranges: bytes`, `206` offsets, empty body on `HEAD`, and full authorized `200` on stale `If-Range`.
- `GET|HEAD|OPTIONS /v1/<deploymentId>/posts/<communityId>/<postId>/r/<rev>/<manifestSha256>/artwork`: edition-pinned gated verified cover image (also verifying `has_artwork = TRUE` and exact `artwork_sha256`), authorized identically to media.

Stop legacy workers and apply `sql/0004_picture_bindings.sql` after `0003`. The migration expires existing discovery grants without deleting staged events or local objects. Earlier workers could stage restrictions without applying them to the active song. Require fresh catch-up by the updated discovery worker before serving songs or audio. Repoll community images and song artwork after catch-up. Legacy picture references alone cannot authorize reads.

Apply `0005` after `0004` with older workers stopped. This expires earlier discovery grants to cover missed restrictions on interrupted pages. When staging, shorten the active discovery grant if necessary, withdraw changed video editions or UUIDs, shorten item grants and keep only unchanged eligible Live versions. Apply complete snapshot omissions at or beyond the active sequence before delta catch-up. Only promotion may expose new permissions.

Migration `0004` adds separate UUID bindings for avatar, cover and artwork. A change to generation, configuration, origin, controller, installation, reconciliation or resync state rotates all three. Ordinary discovery renewals and unrelated display edits preserve verified references. Changing or removing an avatar or cover path rotates only that binding. Restoring the same path requires a new verified poll. Apply removals from each accepted `meta_replaced` event, including staged pages, before publishing the final display. A removal invalidates the slot and its pending poll even when the same path returns in the same batch. Apply this rule during steady catch-up and snapshot promotion.

Before each avatar or cover fetch, the worker locks the current discovery row, checks authority and reserves a fresh poll UUID for that slot. It commits before network or file I/O. Only the latest reservation for that slot may replace the reference on success or clear it on fetch or validation failure. Clearing the reference retains the poll UUID. Both outcomes require the same active authority, generation, response version, path and slot binding under lock. Recheck time at reservation, dispatch and write. Keep the earliest grant and proof deadlines throughout the poll.

For all three picture roles, compare the Web2 proof authority generation at eligibility, reservation where applicable, and completion. A change of generation rejects pending successes and failure clears even after a fresh proof for the same origin. Each verified reference records its Web2 generation. Only references matching the current generation qualify for JSON links or bytes. Rotating the verifier within a generation preserves eligible pictures.

Apply song restrictions as soon as a fresh snapshot or delta page is staged for the active deployment, community and generation. For the same post, revision and manifest, shorten the item deadline immediately. A later or absent expiry on a partial page cannot extend it. At expiry, withhold the song, audio and artwork even if the next page never arrives.

Apply a change to `waiting` immediately as listen-only. Keep only activities enabled both on the active song and on every accepted partial update for that edition. Remove the corresponding practice links and drop the draw when karaoke or publication is disabled. Keep eligible audio and artwork available. Only a successful promotion may restore publication, activities or draws.

If a page removes artwork or changes its digest, clear the active artwork permission and its bound reference. Reject pending writes for that artwork and keep eligible audio available. A different revision or manifest, a hidden song or a removal withholds both byte routes. Keep these restrictions through interrupted catch-up. Only promotion may restore approval or extend the deadline. Cleared artwork needs fresh verification before its link or bytes can return.

Check every song event before reducing a delta to its final state. This applies to both steady refreshes and snapshot catch-up, including a single terminal page. Retain a reference only if the active song, the snapshot when present, and every intervening song record continuously approve the same revision, manifest and artwork digest. A removal, omission from a complete snapshot or loss of approval breaks that continuity even if the last event restores the same digest. The promotion changes the response version, so an artwork poll already in flight cannot restore the reference.

Artwork requires the exact current artwork digest and displayed manifest digest independently of community display changes. Sample trusted time immediately after writing the artwork reference. Roll the transaction back if time regressed or reached either the original deadline or the deadline rechecked under lock. An embedded IPFS cover alone grants no permission to serve local artwork. A shared object may have an IPFS CID from another use. Local pictures require their own bound reference and exact MIME type, length and digest.

JSON links reflect the current verified database references. Check actual file availability on every byte request. Resolve only the lowercase digest under the worker blob root. Reject non-files, missing bytes and incorrect sizes before allocating the file buffer. Cap MP4 at 32 MiB, MP3 at 25 MiB, local JPEG, PNG or WebP artwork at 2 MiB and community JPEG at 1 MiB. Check the full digest and image structure or MP3 frames. For songs verify the retained manifest against its CID, digest, issuing policy and displayed publication identity. Check the scoped audio reference against the manifest and recompute the audio CID when serving audio.

For video, use the displayed edition media route only. Require the section 6 checks for both the video and its exact backing edition. Suppression of media on either post, either author or the community withholds the video link and bytes without hiding an otherwise eligible card. Check both object lengths, digests and CIDs in full. Validate the MP4 container and dimensions, and check the MP3 sample count against the approved clip bounds. Repeat these checks even for conditional requests, preflights and ranges. Never serve a Live stream or replay.

After full verification, repeat authorization in a fresh read transaction. Keep the earlier deadline even across a discovery renewal and require the same binding, edition and object. A changed, available edition returns `409 edition_superseded`. Missing, suppressed, unverified or withdrawn objects return 404. Authority failure returns 503. None of these responses includes representation validators, ranges or snapshot metadata. Check trusted time again before sending, including on 304, 412 and 416. Successful preflight returns 204. Evaluate strong `If-Match` first (412 on mismatch), then weak comparison for `If-None-Match` (304 on match), before considering ranges. Only `GET` applies single ranges to pictures, audio and video. `HEAD` ignores `Range` and `If-Range` and returns 200 with the full length, no `Content-Range` and no body when preconditions pass. For `GET`, only an exact strong `If-Range` tag enables a range when that header is present. Weak, date or stale values select the full response. No modification date is asserted.

Canonical HTTPS share routes `/d/<deploymentId>/c/<communityId>/p/<postId>` and `/d/<deploymentId>/c/<communityId>` serve the human page with server-rendered, context-escaped Open Graph tags. Use the configured canonical aggregate origin and absolute URLs for currently authorized edition-pinned artwork. Apply expiry independently to HTML and image. Return 404 or 410 with generic metadata when hidden or withdrawn. Mirror fragments are local navigation only.

Read the same scoped public detail as the JSON route. Ignore incoming page query parameters and omit them from shared links and previews. Generate canonical links and image URLs from the trusted build and service configuration, ignoring request host and forwarding headers. Serve no-store HTML and use the root script and stylesheet. For songs include only the verified edition artwork URL when permitted. For a community prefer the current cover, then avatar. Omit the image for video. Never include lyrics, actions, Live cards or private error details. Check the deadline of every included field at send time. Authorize a later image fetch from scratch.

Offer Copy link on the community, song and video detail pages. Copy only the canonical bare HTTPS path, with a manual copy option if clipboard access fails. The interactive browser removes preview tags and changes the current history entry to a local root fragment before loading any data. The server selects the initial route, ignoring appended fragments. Pin a post to the displayed revision and manifest selected for that document. An edition mismatch on the first JSON read requires a new choice. Keep normal local fragment navigation after entry.

### 7.5 Errors

Bounded error body (`<= 4 KiB`, `Cache-Control: no-store`): `{ "error": "<coarse_code>", "message": "<safe_summary>", "retryable": <boolean> }`.

Error precedence: `400` malformed/unknown/mismatched request or ID syntax (never `404`), `503` deployment stale/frozen or unverifiable authority, `409` invalidated/expired cursor or `edition_superseded`, `404` well-formed but unknown/hidden/withdrawn/unapproved item (HTML share routes may use `410` for confirmed withdrawn/hidden items), `412` failed media precondition, `416` invalid/unsatisfiable range, `429` rate limit.

## 8. Web client specification and outbound links

The browser opens on `#/feed`. Select a kind with `/song`, `/video` or `/live` after that path. To restrict the feed to one community, prefix `/feed` with `#/d/<deploymentId>/c/<communityId>`. Use that same prefix for scoped `/a/<authorId>` and `/live/<postId>/<liveVersion>` routes. A bare Live route pins the current version on first read. Pin internal song and video links to `#/d/<deploymentId>/c/<communityId>/p/<postId>/r/<displayedRevision>/<manifestSha256>`. Resolve a bare post route once and bind playback and handoff to the returned displayed edition. Keep one inline video per page. Preserve its position across a renewal only for the same approved URL and edition. Discard buffered video on navigation, withdrawal, suppression, expiry or suspension. Starting video pauses music and starting music pauses video. Live and replay handoffs require an exact current version and the full trailing-slash path. Leave the aggregate report link out until its HTTPS destination is configured.

Build the trusted API origin into the entry. Ignore page query parameters and never derive the origin from a fragment or API data. Enforce the public readers on each response after limiting the JSON stream to 1 MiB, decoding strict UTF-8 and rejecting duplicate keys. Keep application state in memory. Use anonymous media requests with the exact approved paths. Clear the player and visible grants on suspension and revalidate before showing data again. See the browser build and review instructions in the repository README.

Entry point: dedicated `apps/web/src/aggregate/` build in the standalone repo. Strip session startup, wallet SDK, composer, owner controls, private practice, payments, notifications, and name-claim modules. Key every route, cache, and player queue item by `(deploymentId, communityId, postId, displayedRevision, manifestSha256)` (Live uses `(deploymentId, communityId, "live", postId, liveVersion)`).

Navigation (no dead slots): `For You`, `Songs` (public catalog, no personal streaks), `Communities` (showing `Web2` and/or `HNS` proof badges independently; never mixing networks), optional network toggle only once `4326` is authorized and live, and a separate aggregate report/takedown link in the footer/menu. Omitted in v1: `Your songs`, `Wallet`, `Notifications`, `Profile` (`/me`), `Publish`, and `Settings`.

Outbound link builder (always one clean top-level HTTPS navigation per action, `rel="noopener noreferrer"`, displaying community name and exact host, zero inherited query/fragment/wallet/token data, rechecking current binding and permissions on click, redisplaying host before navigating if it changed):

| Action | Allowed condition | Exact destination URL |
| --- | --- | --- |
| Open community | `httpsVerified` and `discoveryFresh` | `https://<host>/#/` |
| Open song | `httpsVerified` and visible song | `https://<host>/#song-<postId>` |
| Open author | `httpsVerified` and visible author | `https://<host>/#profile-<authorId>` |
| Open video | `httpsVerified`, `features.videos`, visible video, verified lowercase `videoUuid` | `https://<host>/#video-<videoUuid>` |
| Open Live or replay | `httpsVerified`, `features.live`, fresh Live lookup, exact `postPath` | `https://<host>/posts/<slug>/` (trailing slash kept) |
| Karaoke (ordinary) | `httpsVerified`, `features.karaoke`, `activities.karaoke`, `catalogState = 'published'` | `https://<host>/?sing=<postId>` |
| Reward pill | All Karaoke conditions plus `features.rewards` and active `quicknet-6343` draw before `cutoffAtMs` | `https://<host>/?sing=<postId>` |
| Study | `httpsVerified`, `features.study`, `activities.study`, `catalogState = 'published'` | `https://<host>/?study=<postId>` |
| Dance | `httpsVerified`, `features.dance`, `activities.dance`, `catalogState = 'published'`, derived `songKey` | `https://<host>/dance/<communityId>/songs/<songKey>` |

Reward pill copy: `Lottery · Testnet practice` plus closing time (`cutoffAtMs`). Show it directly on eligible song cards in mixed, filtered and author feeds and on song detail. Show the community name and exact HTTPS host beside the offer. Hide automatically at `cutoffAtMs`, on resume, and on click recheck. One click on a card rechecks post detail and opens the verified practice destination without navigating through the aggregate detail page. Do not carry a click across a change in edition, host, offer or permission. Show no odds, ticket counts, or prize amounts in v1. Never relabel a testnet offer for mainnet.

Static mirror (`piratex.eth` / `piratex.eth.limo`): separate checked immutable CID archive pinned to the aggregate's fixed HTTPS API origin, hash routing, meta-tag CSP (`connect-src`, `media-src`, and `img-src` explicitly restricted to the aggregate API origin), no credentials, and its own IPNS renewal monitor (168 h validity pattern). Hash fragments never reach servers, so Open Graph previews belong solely to the canonical HTTPS origin.

Serve the same read-only static files directly at `app.pirate` on Handshake. Omit login, authentication and write proxies. The ordinary HTTPS site remains canonical. See [the static mirror guide](static-mirror.md#before-any-publication).

## 9. Failure matrix

| Failure condition | Required behavior | Scope of impact |
| --- | --- | --- |
| Community offline or `/api/public/discovery/v1` error | Expire at `grant_expires_at_ms` (<= 30 s); hide posts, videos, Live cards, authors, artwork, draws, and previews; keep directory-only entry while chain-eligible. | That community |
| Partial snapshot page or expired `snapshotId` | Normal partial pages (`complete: false`) continue within 60 s using offset-bound `nextCursor`. Expired/mismatched snapshots return `409` and restart. Never extend old grant until delta catch-up finishes. | That community |
| DB restore / rotated `generation` / `since < compactionFloorSeq` (`409`) | Withhold positive items until full snapshot plus catch-up delta completes. | That community |
| Binding mismatch (`configurationRevision`, hash, origin, controller rev) | Immediately drop overlays, draws, Live cards, authors, and outbound links until reconciled. | That community |
| Local withdrawal, lost files, or catalog failure (`unavailable`) | Delta tombstone / full upsert hides item across feeds, cursors, media, previews, and dependent videos within ~30 s. | Affected item + dependents |
| Artwork removal (`hasArtwork: false, artworkSha256: null`) | Clear only artwork references and return `404` on `/artwork`; keep eligible song and dependent videos available. | Artwork only |
| Post-return drawings hold or unreadable hold file | Clear all open draws (`openDrawsComplete: true, openDraws: []` if held; `false` if unreadable). | That community's pills |
| Open draw passes `cutoffAtMs` or stale `responseVersion` arrives | Client and API hide pill at `cutoffAtMs`; older `responseVersion` never reopens draws. | That offer |
| Unverified or mismatched `videoUuid` | Drop UUID, block `#video-<uuid>`, withhold inline video. | That video |
| Missing/corrupt historical config manifest | Set `policy_state = 'pending'`, bare unavailable entry, withhold posts and HTTPS links. | That community |
| Publisher compromise (`publisher_revocations`) | Apply inclusive `from_block` across history, purge media access, expose recovery status; only show fallback if local grant matches exact fallback revision/digest. | That community |
| Backing song withdrawn or changed | Re-evaluate reverse dependency index and suppress dependent videos without waiting for a Video event. | Dependent videos |
| Live replay expired/lost or duplicate slug | Close Live card/link at `min(replay_until_ms, replay_lost_at_ms)`; reject conflicting duplicate slugs. | That Live card |
| Proof expiry (30 d Web2 / 24 h HNS) or emergency invalidation | Remove expired/invalidated proof badge; keep discoverable only if other proof remains valid; drop HTTPS links if Web2 is gone. | Proof type / community |
| Tip watcher stalled (> 30 s) | Stop renewing positive discovery eligibility even if safe block age is under 600 s. | Whole deployment |
| Overlapping adverse holds (e.g. delist at 105 vs safe at 101) | Keep block-105 hold active until safe reconciliation reaches `>= 105` and either applies the event or confirms its branch is orphaned. | Held scope |
| Single RPC pruned state (`4444`) vs all sources lost | Fail over to second independent archive source; freeze deployment (`503`) if all sources fail or disagree. | Whole deployment |
| Chain reorg or range gap | Freeze deployment, mark orphaned headers/logs/ranges, rewind heights, invalidate cursors (`409`), rebuild atomically with fenced writes. | Whole deployment |
| Missing/corrupt IPFS post blob | Mark that post `pending`/`missing`/`invalid`; never serve unverified bytes or mutable fallback JSON. | That post + dependents |
| Clock jump or regression | Reject regressing/future timestamps; fail closed on affected grants. | Affected grant / deployment |
| Moderation override added/cleared | Unique active constraint prevents collision; `hide` supersedes `suppress_media`; clearing one leaves other active. | Targeted scope |
| Aggregate VPS down | Static mirror fails closed after grants expire; communities keep working independently. | Aggregate only |

## 10. Two-independent-reducer acceptance protocol

Before Phase 3 public traffic, run the production incremental worker and a separately implemented cold replay reader against independently verified raw inputs (never the production projection or derived policy output): identical deployment start blocks, canonical block hash, confirmation rule, trusted clock, raw logs/headers, file verification outcomes, local discovery snapshots, active holds, and moderation override versions. Compare sorted per-revision decisions before and after local overlays, badges, destinations, ordering, recovery markers, dependent video suppression, and draw eligibility. Keep the input inventory, implementation revisions, exact diffs, and reviewed resolutions; require zero unexplained differences.

Simulated `4326` fixtures live exclusively behind an isolated test adapter so they never weaken production `6343` guards.

Required acceptance cases:

1. Duplicate, out-of-order, missing, and empty block ranges across two history sources with disagreement freeze.
2. Snapshot multi-page withdrawal, repeated/missing delta pages, `since < seq < headSeq`, `generation` rotation on backup restore, and `409` catch-up.
3. Reorg removing a post, listing change, revocation incident, and same-height block replacement with fenced stale workers.
4. Publisher rotation + publication in the same block, dropped-revocation rejection, late revocation, fallback requiring exact-revision local approval, and `currentRevision + 1` restore.
5. Overlapping adverse holds (block 105 surviving block-101 safe advance), tip watcher stall (< 600 s safe age), and emergency invalidation with one surviving proof.
6. Proof expiry without new events, Web2 lost while HNS stays (no HTTPS link), policy-pending bare entry, and missing historical config bytes.
7. Same `postId` across two isolated deployments (`6343` and isolated test `4326`) with zero cache, blob-ref, cursor, or player collision.
8. Community outage during active withdrawal, delayed video hide, unreadable return-hold file, `cutoffAtMs` expiring mid-session, profile/artwork removal, Live expiry, clock jumps, and moderation override precedence while a second healthy community continues unaffected.
9. Harm-suppression measurements in a real browser across directory, feed, open cursors, range media requests, HTML previews, sleeping tab resume, and canonical handoff clicks.

Phase 1 requires the complete synthetic end-to-end anonymous journey before Phase 2 starts. Phase 3 reserves live service, restart, rollback, old `.eth` listener, reporting, and real-browser handoff checks.

## 11. Live admission checklist (all unverified as of 2026-12-25)

| Item | Current status | Verification needed before Phase 3 |
| --- | --- | --- |
| `6343` Directory and Posts pins and start blocks (`35319754`, `35320117`) | Recorded in `shared-contracts-6343.v1.json` at block `38184649` (no block timestamp recorded in JSON) | Re-verify live at current safe block, fetch actual block timestamp, check `Posts.directory()` and exact bytecode transitions |
| Two independent RPC / archive sources | Unverified (the two endpoints in `shared-contracts-6343.v1.json` share the same provider frontend) | Qualify two independent endpoints with archive history back to `35319754` and confirm absence of unresolved `4444` errors |
| Live roles (`registrarPermission()`, both proof-authority getters, `listingAuthority`) | Unverified | Read live roles; verify `CommunityListingAuthorityV1` binding and emergency key only if actually deployed in the listing role |
| Real Web2 challenge round trip and daily renewal | Unverified (default recheck computes local digest only) | Prove fresh single-use challenge, renewal, loss revocation, and observer outage handling |
| HNS proof observer and `app.pirate` mirror | Unverified (separate checks; HNS observer defaults unconfigured) | Qualify HNS proof observation separately. Before enabling the mirror, verify domain control, DNS, TLS and TLSA for `app.pirate` and check direct static delivery in a current Handshake client. The primary HTTPS site can operate with the mirror offline. |
| Emergency delisting and deliberate relisting | Unverified | Use an authorized disposable testnet fixture (never delist an existing community); verify suppression delay and explicit relist |
| Usable discovery inventory at safe head | Unverified | Complete full replay and verify a nonempty usable end-to-end discovery journey (not just registry rows) |
| Safe-tag lag on MegaETH `6343` | Unverified (guide notes minutes) | Measure p50/p95/p99 safe-tag lag and confirm 600 s ceiling |
| Config manifest off-host backup | Not set up | Replicate permanent raw config bytes off-host and prove digest/CID-verified restore from empty DB |
| VPS, Postgres, storage, and RPC budget | Not approved | Explicit approval before provisioning; keep read service keyless |

## 12. Remaining owner decisions

Before Phase 1 (new repo kickoff):

- Repository name and visibility (public or private), plus lead registration, commit policy confirmation, and CI slot allocation around the v1 rollout.
- Exact list of revision-pinned files copied from `pirate-operators` with provenance, if any.

Before Phase 3 (VPS launch):

- Canonical HTTPS domain for the aggregate site and API (recommended: one domain with explicit network paths and a toggle only once `4326` is authorized and live).
- Separate aggregate report and takedown destination (email or form URL).
- VPS provider, PostgreSQL/media storage sizing, config backup bucket, and RPC spend cap.
- Confirm minimal reward pill copy (`Lottery · Testnet practice` plus closing time, no odds or prize amounts).
