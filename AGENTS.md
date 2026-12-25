# pirate-aggregate agent instructions

This is a standalone public repository for the read-only cross-community aggregate site, PostgreSQL indexer, verification hydrator, cold replay verifier, and static mirror. The frozen Phase 0 contract lives in `docs/SPEC.md`.

## Hard boundaries

- Never write personal names anywhere (chat, commits, PRs, code comments, config, seed data, docs, or tests). Identify principals by role only.
- Write documentation and reports in plain prose without bold formatting.
- MegaETH testnet `6343` is the only enabled chain in v1. Keep MegaETH mainnet `4326` disabled at runtime until separately authorized, deployed, and migrated. Simulated `4326` fixtures live exclusively behind isolated test adapters and must never relax production `6343` checks.
- Keep `api-next` out of scope. Do not import live workspace modules from `pirate-operators` (its root package is private); copy only reviewed, revision-pinned readers or presentational UI with explicit provenance records and compatibility tests.
- Never add user login, cookies, MOSS sign-in, session proxying, or writable community actions to v1. Every interactive action hands off top-level to a separately verified community HTTPS origin.
- Never store verifier, registrar, listing, publisher, or wallet keys on the aggregate read service.
- Do not modify `pirate-operators` or touch live rollout hosts from this repository.

## Development and CI discipline

- Run no installs, builds, or test suites on the staging host. Push branches and let GitHub Actions run checks, scheduling one small run at a time around the shared organization 20-job concurrency limit while the `pirate-operators` v1 rollout is active.
- Batch GitHub status queries at most once every 3 minutes per seat; never use `gh run watch`; never cancel rollout jobs.
- Advance `main` only through reviewed pull requests guarded by `.github/main-ruleset.json` (no bypass actors, no force push, no branch deletion, strict current-base `release-ready` status check).
- Every exact candidate commit requires independent review before merge. Changes touching permissions, deletion/suppression, money/reward display gates, keys, or live upgrades require a second reviewer of a different model.
- Before Phase 3 public traffic, two independently implemented reducers (the incremental worker and the separate cold replay verifier) must agree with zero unexplained differences at the same canonical block hash, evaluation time, policy, verified files, holds, overrides, and local discovery snapshot.
