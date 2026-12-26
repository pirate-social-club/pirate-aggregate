# pirate-aggregate

Standalone, login-free, read-only cross-community aggregate site, chain indexer, verification hydrator, and static mirror for Pirate communities.

## Specification

The frozen Phase 0 specification (Revision 4, independently reviewed and signed off for Phase 1) lives at [docs/SPEC.md](docs/SPEC.md).

## Boundaries

- Read-only discovery hub: all sign-in, posting, practice, rewards claims, settings, and operator reporting happen on each community's own canonical HTTPS origin.
- Application chain: MegaETH testnet `6343` is the only enabled deployment in v1; MegaETH mainnet `4326` is reserved in configuration and disabled until separately authorized and deployed.
- Repository split: this repository owns the aggregate backend, PostgreSQL schema, cold replay verifier, read API, and aggregate web client (`apps/web/src/aggregate/`). Individual communities remain in `pirate-operators`, where the additive `GET /api/public/discovery/v1` endpoint is scheduled for Phase 2 after launch and Update 1 coordination.
- Rollout safety: all changes to `main` after initial bootstrap advance exclusively through independently reviewed pull requests with green current-base `release-ready` CI.

## Anonymous JSON reads

After the initial schema and worker migrations, apply `sql/0003_public_reads.sql` once in a transaction as the schema administrator with the aggregate schema first on the search path. This separate privileged step invalidates old cursors and creates two non-login group roles. Both role names must be unused in the cluster. A collision aborts the migration before it changes snapshot data. Use separate unprivileged logins with membership only in `aggregate_reader` and `aggregate_snapshot_writer` respectively. Keep schema ownership and all projection writes outside both logins. The reader can select public projection inputs and window membership. The writer can select, insert and delete snapshot headers and insert members. Header deletion cascades to members.

Call `createReadService({ readerUrl, snapshotWriterUrl, schema, blobRoot })` from `services/public-api.ts` with those connection strings and a read-only view of the worker blob directory. The caller starts the returned Node server and calls `close()` to release it and both pools. For an existing Node listener, `createReadHandler` takes two separate pools, a blob reader and an optional trusted millisecond clock. The handler has no network fetches to community origins. The service bounds pool acquisition at 2.5 seconds, lock waits at 2 seconds, statements at 5 seconds, client query waits at 8 seconds and transactions at 15 seconds. Supply equivalent bounds for externally managed pools. A connection failure discards the affected result and keeps database diagnostics private.

See [the HTTP contract](docs/SPEC.md#7-aggregator-http-api-contract) for the six implemented JSON routes. Only the testnet can be queried. Song artwork and media paths describe authorized editions. Byte endpoints are pending. Community avatar and cover fields stay null because stored picture references cannot prove verification in the current discovery generation. Each response uses one repeatable-read projection and checks its earliest displayed deadline again after serialization. Renew a page using `pageCursor` with the same filters and limit. Follow `nextCursor` even after an empty page. Restart after a 409. Membership expires five minutes after creation. A new visit can share a matching window with at least one minute left. Only ordered membership is shared. Every request still checks current permissions. The default directory and song list each have 16 reserved slots in addition to 224 shared slots. First-page `HEAD` and `OPTIONS` consume no slots.

The existing PostgreSQL 17 CI job discovers `test/public-http.integration.test.ts` through `npm test`. The suite uses an isolated schema in the disposable CI database, synthetic projections and a temporary loopback HTTP listener. It exercises both restricted roles. No live sources or public traffic are involved.
