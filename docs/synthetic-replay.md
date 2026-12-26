# Offline song replay

The release-ready job runs `node --test test/replay.integration.ts` separately
after the PostgreSQL suite releases its roles. It needs the disposable database
and schema guard used in CI, an empty REPLAY_OUTPUT directory and the tested
Git tree in REPLAY_TREE. Never point it at a service database. There is no
replay endpoint. No chain provider or public origin is contacted.

The journey constructs two testnet 6343 sources and records both histories
before ingestion. It saves the file bytes, discovery response bodies and
receipt times. The scanner, watcher, configuration and post workers, and
discovery poller use that fixture. Only the test database and loopback
service see the synthetic deployment heights and code. The observer reads
the worker's displayed revision, hydration, policy, proof and recovery fields
before the local overlay. It checks the discovery cursor and tombstones,
reads the restricted directory and feed, then requests advertised byte
ranges. Only the harness sees both sides.

The reader in `packages/replay` uses raw receipts, its own event signatures,
file schema checks, policy pin and discovery reduction. It shares low-level
ABI and UnixFS libraries. It starts over at each clock value. The synthetic block hashes, start heights and runtime code are fixed.
The supported history has an empty parent, three populated blocks ending at safe block
100 and an empty tip. It admits only initial listed communities with a
generation-one Web2 proof, one unregistered song apiece, no revocations,
no active holds or overrides and a complete snapshot with empty catch-up.
The verifier checks artwork digest binding only. It supports the fixture's
silent audio and single lyric line. Unsupported histories or expired authority
abort verification. All admitted revisions are eligible with recovery state
ok before the local overlay. Other recovery states are outside this slice.
It omits author credits, profile links, display text, feature and activity
flags, catalog state, title and artist overrides and individual sort times.

The withdrawal timeline removes one song after one second and checks the
other a millisecond before and exactly at its 18-second deadline. The second
timeline keeps both songs through the practice cutoff at ten seconds.
An empty feed must still account for both revisions and both local decisions.
At 26 seconds discovery expires. Both proofs remain but the community links
vanish. At 30 seconds the watcher expires. The cold reader rejects the input
and the restricted feed must return 503. See watcher-expiry.json.

## Reading the evidence

Download the aggregate-replay artifact within 14 days. Each timeline has
an inputs.json with the implementation tree for both sides, registry pins,
histories, watcher time, policy digest, empty hold and override sets, pages
and file inventory. Heights in the input are decimal strings. Each file is
stored by SHA-256. For each at-*.json use the first pageCount responses and
the recorded evaluatedAtMs. Compare both observations, including array order.
Diff paths are JSON pointers. An absent side means the value was missing.
Any difference fails CI after the comparison is saved. A missing checkpoint or
a rejected input is a failed run. intentional-faults.json records deliberately
changed observations separately. Resolve actual differences in reviewed source
and retain the failing artifact and resolution with the replacement run.

The later sections extend this first slice. Public qualification still
requires broader history and recovery cases, multi-page snapshots, listing
changes, overlapping holds, emergency invalidation, cross-deployment
isolation, moderation, video and Live dependencies, profile removal, clock
jumps and browser suppression measurements.

## History windows

In the same job, run `node --test test/history-ranges.integration.ts` after
the song comparison. It reuses withdrawal/inputs.json from that tree.
Both sides receive the same two histories and one-block log responses.
The independent reader validates the complete fixture receipts and checks
each response against its peer and the receipts. The worker uses the real
scanner, database, recovery path, tip watcher and restricted loopback feed.

First commit block 98 with a one-block backfill limit. Its cursor cannot
serve. Then scan 99 and 100 together. The posts window at 99 and directory
window at 100 are legitimately empty. Both require persisted boundary
hashes. Reversing one response must yield the same ordered logs. Omitting
a log or a populated block, adding a duplicate or changing data on one
source must freeze the batch. Matching bad responses exercise duplicate,
missing sibling and receipt mismatch checks.

A frozen deployment must retain only the committed prefix and return 503.
An ordinary retry on clean sources must stay frozen. Explicit recovery
must verify the prefix and resume at 99. Only the complete history after
a fresh watcher pass can return a readable feed at block 100. This tests
history admission before hydration. The song comparison separately proves
what the hydrated feed actually shows.

Each history-*.json binds to the raw input by digest. The requested and
repaired arrays index the offered windows and clean responses respectively.
Checkpoints include the call result, both observations and exact differences.
They compare both range bounds and all reconciliation and hydration jobs.
On a failed call the stage, request trace and available results are retained.
The cases cover the stated one-block windows only. They do not establish
completeness if both sources omit an entire transaction, or test arbitrary
range splitting or reordering across windows, archive failover, an already
served deployment freezing, provider independence in deployment,
reorgs or concurrent writers.

## Discovery loss and recovery

The same job runs `test/discovery.integration.ts` in a fresh schema. Read
`discovery.json` and the objects named by digest beside it. The first grant
lasts twelve seconds. A producer withdraws the first song at eleven seconds.
Only the delivery after expiry enters the reader. Both original range URLs
and the detail and feed links are checked for each song throughout.

The reader replays the raw response prefix for each checkpoint. An interrupted
delta must apply the removal but keep its earlier, shorter grant and cursor.
Retry must complete before extending permission. A reset followed by a failed
snapshot catch-up blocks the first community until a full retry. Restoring an
artwork digest still requires fetching its bytes. The second song stays
available. One intentional mismatch models leaked audio at grant expiry.

This covers part of section 10 cases 2 and 8. It uses single-page snapshots,
one song per origin and one generation change. It does not compare profiles,
video, Live, moderation, clock jumps or return holds.

## Served block replacement

The replacement replay runs `test/reorg.integration.ts`. Read
`reorg.json` with the file bytes named by digest. The original pair of
histories served both songs. The second pair in `extra.branch` replaces
the safe block at 100 and its empty tip at 101. The first transaction
survives under a new hash. The second disappears. The cold reader checks
both pairs, derives the shared parent, verifies the surviving files and
processes fresh discovery pages without consulting worker decisions.

The scanner uses one-block windows. A probe during the ancestor walk
checks the committed freeze before rollback. After rollback, both old
grants must stay closed through explicit recovery and a new watcher pass.
Only the surviving community receives a new discovery grant. A watcher
and an artwork poll started on the old branch finish after that grant.
Neither may commit a reference or watcher update. Identical artwork bytes
may reach content-addressed storage before that check. A fresh artwork poll must then succeed.

Compare the database heads, posts, grants, overlays, picture references,
feed, directory freshness, detail and original byte ranges at each step.
The intentional difference models a stale tip overwriting its replacement.
This is a single fork with one retained and one removed song. It does not
cover listing changes, revocations, deeper forks or arbitrary worker races.

## Publisher rotation and recovery

The publisher replay appends two independently checked histories to the
two-song fixture. At block 102 the first community rotates its publisher
and publishes revision 2 in the next transaction. Configuration 3 at 104
revokes that publisher from 102 inclusive. The worker must select revision
1 for recovery but may serve it only with approval for its exact revision
and digest. Block 106 restores at revision 3. A fourth configuration drops
the revocation at 108. The reader checks cumulative policy and the issuer
of each event using its own configuration revision.

Read `publisher.json` beside the digest-named objects. The original
histories end at 100. Replay the extension in `extra.histories` through
each safe height and its empty tip, and take only the recorded prefix of
`extra.attempts`. Each checkpoint retains every tested route in order,
including superseded editions. The peer stays playable. The injected
mismatch models a leaked audio range after a wrong-digest approval.

This covers a single song update series with successful file retrieval,
one cutoff, two rotations and one omitted revocation. It does not exercise
partial delta delivery, video dependencies or concurrent publishers.

## Authority and historical configuration

The authority replay uses the first community's configuration transactions
from blocks 102 and 104 without their song updates. It admits a synthetic
registry at 106, renews Web2 and attaches Handshake. Both sources agree at
safe 106. Check `authority.json` and the objects beside it. In
`extra.deliveries`, a null digest means the historical URI was unavailable.
The next attempt serves the current file under the historical URI. Only the
third attempt returns the correct file. Apply only deliveries and discovery
pages through the counts at each checkpoint.

Pending policy must leave a bare directory entry. Authentic repair permits
a new snapshot and catch-up. The scanner, watcher and pollers then stop.
The first community loses Web2 at fourteen seconds and Handshake at sixteen.
Check both directory surfaces, feed, song detail and both original byte
routes through each boundary while the second community continues. The
intentional difference simulates an HTTPS link on a Handshake-only entry.

The fixture covers expiry at a fixed safe hash, one generation of each proof,
one registry, one historical gap and a wrong-digest delivery. It does not test
verifier compromise, registry replacement or live proof acquisition.
