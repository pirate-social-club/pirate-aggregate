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

This slice does not qualify public traffic. Section 10 still requires full
history fault and recovery scenarios, multi-page discovery and generation
changes, reorgs, publisher rotation and revocation recovery, overlapping
holds, verifier changes and proof loss, pending policy, cross-deployment
isolation, outages, moderation, video and Live dependencies, profile and
picture removal, clock jumps and browser suppression measurements.
