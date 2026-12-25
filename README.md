# pirate-aggregate

Standalone, login-free, read-only cross-community aggregate site, chain indexer, verification hydrator, and static mirror for Pirate communities.

## Specification

The frozen Phase 0 specification (Revision 4, independently reviewed and signed off for Phase 1) lives at [docs/SPEC.md](docs/SPEC.md).

## Boundaries

- Read-only discovery hub: all sign-in, posting, practice, rewards claims, settings, and operator reporting happen on each community's own canonical HTTPS origin.
- Application chain: MegaETH testnet `6343` is the only enabled deployment in v1; MegaETH mainnet `4326` is reserved in configuration and disabled until separately authorized and deployed.
- Repository split: this repository owns the aggregate backend, PostgreSQL schema, cold replay verifier, read API, and aggregate web client (`apps/web/src/aggregate/`). Individual communities remain in `pirate-operators`, where the additive `GET /api/public/discovery/v1` endpoint is scheduled for Phase 2 after launch and Update 1 coordination.
- Rollout safety: all changes to `main` after initial bootstrap advance exclusively through independently reviewed pull requests with green current-base `release-ready` CI.
