-- Phase 1 PR #2 additive migration: HNS registry admission history, expanded
-- applied-event checkpoints, baseline hash pinning, proof-bound community
-- columns, atomic worker pending jobs, hydration retry scheduling, 64-bit
-- backing-song clip bounds, profile wire fields with ordered omission
-- tombstones, worker leases, and tip watcher observation timestamps.

ALTER TABLE projection_applied_events
  DROP CONSTRAINT IF EXISTS projection_applied_events_event_kind_check;

ALTER TABLE projection_applied_events
  ADD CONSTRAINT projection_applied_events_event_kind_check CHECK (
    event_kind IN (
      'community_registered',
      'community_delisted',
      'community_relisted',
      'community_config_updated',
      'origin_configured',
      'proof_invalidated',
      'proof_verifier_rotated',
      'proof_verified',
      'proof_revoked',
      'registry_admitted',
      'post_revision_applied'
    )
  );

CREATE TABLE admitted_hns_registries (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  registry_address TEXT NOT NULL,
  runtime_code_hash TEXT NOT NULL,
  source_commit TEXT NOT NULL,
  abi_sha256 TEXT NOT NULL,
  admitted_block NUMERIC(20,0) NOT NULL,
  PRIMARY KEY (deployment_id, registry_address)
);

ALTER TABLE communities
  ADD COLUMN IF NOT EXISTS config_uri TEXT,
  ADD COLUMN IF NOT EXISTS web2_bound_origin_rev NUMERIC(20,0) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS web2_bound_controller_rev NUMERIC(20,0) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS hns_bound_controller_rev NUMERIC(20,0) NOT NULL DEFAULT 0;

ALTER TABLE proof_authority_baselines
  ADD COLUMN IF NOT EXISTS block_hash TEXT;

ALTER TABLE tip_watcher_state
  ADD COLUMN IF NOT EXISTS observed_at_ms BIGINT;

ALTER TABLE config_revisions
  ADD COLUMN IF NOT EXISTS retry_after_ms BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_hydration_attempt_at TIMESTAMPTZ;

ALTER TABLE post_revisions
  ADD COLUMN IF NOT EXISTS audio_duration_samples_48k BIGINT CHECK (
    audio_duration_samples_48k IS NULL OR audio_duration_samples_48k > 0
  ),
  ADD COLUMN IF NOT EXISTS allows_derivatives BOOLEAN,
  ADD COLUMN IF NOT EXISTS backing_start_sample BIGINT CHECK (
    backing_start_sample IS NULL OR backing_start_sample >= 0
  ),
  ADD COLUMN IF NOT EXISTS backing_duration_samples BIGINT CHECK (
    backing_duration_samples IS NULL OR backing_duration_samples > 0
  ),
  ADD COLUMN IF NOT EXISTS retry_after_ms BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_hydration_attempt_at TIMESTAMPTZ;

ALTER TABLE community_discovery_state
  ADD COLUMN IF NOT EXISTS author_poll_seq BIGINT NOT NULL DEFAULT 0;

ALTER TABLE community_authors
  ADD COLUMN IF NOT EXISTS profile_revision BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS avatar_ref TEXT,
  ADD COLUMN IF NOT EXISTS cover_ref TEXT,
  ADD COLUMN IF NOT EXISTS last_poll_seq BIGINT NOT NULL DEFAULT 0;

CREATE TABLE community_author_tombstones (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  bound_generation TEXT NOT NULL,
  deleted_at_poll_seq BIGINT NOT NULL,
  PRIMARY KEY (deployment_id, community_id, author_id),
  FOREIGN KEY (deployment_id, community_id) REFERENCES communities(deployment_id, community_id)
);

ALTER TABLE discovery_snapshot_attempts
  ADD COLUMN IF NOT EXISTS features_json JSONB,
  ADD COLUMN IF NOT EXISTS display_json JSONB;

CREATE TABLE worker_pending_jobs (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  job_kind TEXT NOT NULL CHECK (job_kind IN ('reconcile_block', 'config_hydrate', 'post_hydrate')),
  community_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_rev NUMERIC(20,0) NOT NULL DEFAULT 0,
  block_number NUMERIC(20,0) NOT NULL,
  block_hash TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'orphaned')),
  retry_after_ms BIGINT NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (deployment_id, job_kind, community_id, target_id, target_rev, block_hash, tx_hash, log_index)
);
CREATE INDEX worker_pending_jobs_ready
  ON worker_pending_jobs (deployment_id, job_kind, status, retry_after_ms, updated_at, community_id);

CREATE TABLE worker_leases (
  lease_key TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  expires_at_ms BIGINT NOT NULL
);
