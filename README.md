# pirate-aggregate

Standalone, login-free, read-only cross-community aggregate site, chain indexer, verification hydrator, and static mirror for Pirate communities.

## Specification

The frozen Phase 0 specification (Revision 4, independently reviewed and signed off for Phase 1) lives at [docs/SPEC.md](docs/SPEC.md).

## Boundaries

- Read-only discovery hub: all sign-in, posting, practice, rewards claims, settings, and operator reporting happen on each community's own canonical HTTPS origin.
- Application chain: MegaETH testnet `6343` is the only enabled deployment in v1; MegaETH mainnet `4326` is reserved in configuration and disabled until separately authorized and deployed.
- Repository split: this repository owns the aggregate backend, PostgreSQL schema, cold replay verifier, read API, and aggregate web client (`apps/web/src/aggregate/`). Individual communities remain in `pirate-operators`, where the additive `GET /api/public/discovery/v1` endpoint is scheduled for Phase 2 after launch and Update 1 coordination.
- Rollout safety: all changes to `main` after initial bootstrap advance exclusively through independently reviewed pull requests with green current-base `release-ready` CI.

## Anonymous JSON and media reads

After the initial schema and worker migrations, apply `sql/0003_public_reads.sql` once in a transaction as the schema administrator with the aggregate schema first on the search path. This separate privileged step invalidates old cursors and creates two non-login group roles. Both role names must be unused in the cluster. A collision aborts the migration before it changes snapshot data. Use separate unprivileged logins with membership only in `aggregate_reader` and `aggregate_snapshot_writer` respectively. Keep schema ownership and all projection writes outside both logins. The reader can select public projection inputs and window membership. The writer can select, insert and delete snapshot headers and insert members. Header deletion cascades to members.

Apply `sql/0004_picture_bindings.sql` once in a separate transaction with the same schema administrator and search path before starting this API. This migration adds a discovery binding for verified picture writes, a read view that uses the caller's privileges and narrow reader grants. Existing picture references remain unbound. Run the updated image and artwork pollers after migration and after discovery refreshes to populate them. The original two-migration worker schema still supports ingestion alone.

Call `createReadService({ readerUrl, snapshotWriterUrl, schema, blobRoot })` from `services/public-api.ts` with those connection strings and a read-only view of the worker blob directory. The caller starts the returned Node server and calls `close()` to release it and both pools. For an existing Node listener, `createReadHandler` takes two separate pools, a blob reader and an optional trusted millisecond clock. The handler has no network fetches to community origins. The service bounds pool acquisition at 2.5 seconds, lock waits at 2 seconds, statements at 5 seconds, client query waits at 8 seconds and transactions at 15 seconds. Supply equivalent bounds for externally managed pools. A connection failure discards the affected result and keeps database diagnostics private.

See [the HTTP contract](docs/SPEC.md#7-aggregator-http-api-contract) for the six JSON routes and the song audio, artwork, avatar and cover routes. Only the testnet can be queried. Each JSON response uses one repeatable-read projection and checks its earliest displayed deadline again after serialization. Renew a page using `pageCursor` with the same filters and limit. Follow `nextCursor` even after an empty page. Restart after a 409. Membership expires five minutes after creation. A new visit can share a matching window with at least one minute left. Only ordered membership is shared. Every request still checks current permissions. The default directory and song list each have 16 reserved slots in addition to 224 shared slots. First-page `HEAD` and `OPTIONS` consume no slots.

JSON links describe worker-verified references. The file can subsequently become unavailable. Every byte request, including a range, conditional request, `HEAD` or preflight, reads and verifies the entire local object before checking permissions again in a fresh transaction. The service needs a trusted read-only blob root with only the worker publishing files by atomic rename. Budget for up to 25 MiB of audio, 2 MiB of artwork or 1 MiB of community JPEG per active request plus verification overhead. Limit request rates and concurrent transfers before public traffic. The handler checks deadlines at dispatch and cannot recall bytes already sent.

The existing PostgreSQL 17 CI job discovers `test/public-http.integration.test.ts` through `npm test`. The suite uses an isolated schema in the disposable CI database, synthetic projections and a temporary loopback HTTP listener. The serial media cases use temporary login roles, synthetic responses for the real hydrator and picture pollers, and a disposable file tree shared with the read service. They seed chain and discovery projections directly. The scanner and live polling schedules are outside this HTTP suite. No live sources or public traffic are involved.
