-- Phase 1 PR #2 additive migration: HNS registry admission history, expanded
-- applied-event checkpoints for registration/proofs/registries, and verified
-- backing-song audio bounds on post_revisions.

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

ALTER TABLE post_revisions
  ADD COLUMN IF NOT EXISTS audio_duration_samples_48k BIGINT CHECK (
    audio_duration_samples_48k IS NULL OR audio_duration_samples_48k > 0
  ),
  ADD COLUMN IF NOT EXISTS allows_derivatives BOOLEAN;
