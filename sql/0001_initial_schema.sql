-- Pirate Aggregate Site Initial PostgreSQL 17 Schema (SPEC.md Revision 4)
-- Every table is scoped by deployment_id so multiple networks/deployments never collide.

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
    AND (
      reconciled_block IS NULL OR (
        scanned_block IS NOT NULL
        AND reconciled_block_hash IS NOT NULL
        AND scanned_block_hash IS NOT NULL
        AND reconciled_block_ts IS NOT NULL
        AND reconciled_block <= scanned_block
        AND (reconciled_block < scanned_block OR reconciled_block_hash = scanned_block_hash)
      )
    )
    AND (
      served_block IS NULL OR (
        reconciled_block IS NOT NULL
        AND served_block_hash IS NOT NULL
        AND reconciled_block_hash IS NOT NULL
        AND served_block_ts IS NOT NULL
        AND served_block <= reconciled_block
        AND (served_block < reconciled_block OR served_block_hash = reconciled_block_hash)
      )
    )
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
  ON block_headers (deployment_id, block_number)
  WHERE canonical = TRUE;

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
  CHECK (from_block <= to_block AND log_count >= 0)
);
CREATE INDEX scan_ranges_canonical_coverage
  ON scan_ranges (deployment_id, contract_address, from_block, to_block)
  WHERE canonical = TRUE;

CREATE TABLE projection_applied_events (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  contract_address TEXT NOT NULL,
  block_hash TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  block_number NUMERIC(20,0) NOT NULL,
  tx_index INTEGER NOT NULL,
  event_kind TEXT NOT NULL CHECK (
    event_kind IN (
      'community_delisted',
      'community_relisted',
      'community_config_updated',
      'origin_configured',
      'proof_invalidated',
      'proof_verifier_rotated',
      'proof_revoked',
      'post_revision_applied'
    )
  ),
  community_id TEXT,
  target_id TEXT,
  effect_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  reconciliation_version NUMERIC(20,0) NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (deployment_id, contract_address, block_hash, tx_hash, log_index),
  FOREIGN KEY (deployment_id, contract_address, block_hash, tx_hash, log_index)
    REFERENCES raw_logs(deployment_id, contract_address, block_hash, tx_hash, log_index)
);
CREATE INDEX projection_applied_events_community_order
  ON projection_applied_events (deployment_id, community_id, event_kind, block_number, tx_index, log_index);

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
  cleared_reason TEXT,
  CHECK (
    (scope_kind = 'deployment' AND community_id IS NULL AND target_id IS NULL AND proof_type IS NULL)
    OR (scope_kind = 'proof_type' AND proof_type IS NOT NULL AND target_id IS NULL)
    OR (scope_kind = 'community' AND community_id IS NOT NULL AND target_id IS NULL AND proof_type IS NULL)
    OR (scope_kind = 'post' AND community_id IS NOT NULL AND target_id IS NOT NULL AND proof_type IS NULL)
  )
);
CREATE UNIQUE INDEX adverse_holds_identity
  ON adverse_holds (
    deployment_id,
    scope_kind,
    COALESCE(community_id, ''),
    COALESCE(target_id, ''),
    COALESCE(proof_type, ''),
    observed_block_hash,
    log_identity
  )
  WHERE cleared_at IS NULL;
CREATE INDEX adverse_holds_active
  ON adverse_holds (deployment_id, scope_kind, community_id, target_id)
  WHERE cleared_at IS NULL;

CREATE TABLE proof_authority_baselines (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  proof_type TEXT NOT NULL CHECK (proof_type IN ('web2', 'hns')),
  verifier TEXT NOT NULL,
  generation NUMERIC(20,0) NOT NULL CHECK (generation >= 1),
  invalidated_at BIGINT NOT NULL,
  block_number NUMERIC(20,0) NOT NULL,
  PRIMARY KEY (deployment_id, proof_type)
);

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
  origin_revision NUMERIC(20,0) NOT NULL DEFAULT 0,
  controller_revision NUMERIC(20,0) NOT NULL DEFAULT 0,
  manifest_uri TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  raw_manifest_bytes BYTEA,
  parsed_manifest_json JSONB,
  verified_revocations_json JSONB CHECK (
    verified_revocations_json IS NULL OR jsonb_typeof(verified_revocations_json) = 'array'
  ),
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
  PRIMARY KEY (deployment_id, community_id, posts_address, publisher, from_block, authorized_config_rev),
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
  CHECK (
    (recovery_state = 'ok' AND displayed_rev IS NOT NULL AND displayed_rev = chain_latest_rev)
    OR (recovery_state = 'recovered' AND kind = 'song' AND displayed_rev IS NOT NULL AND displayed_rev < chain_latest_rev)
    OR (recovery_state IN ('quarantined', 'policy_pending', 'hidden', 'pending') AND displayed_rev IS NULL)
  ),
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
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (storage_key, sha256)
);

CREATE TABLE blob_refs (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('config', 'post_manifest', 'audio', 'lyrics', 'video', 'artwork', 'community_avatar', 'community_cover')),
  owner_id TEXT NOT NULL,
  owner_rev NUMERIC(20,0) NOT NULL,
  sha256 TEXT NOT NULL,
  cid TEXT,
  storage_key TEXT NOT NULL,
  pinned_permanent BOOLEAN NOT NULL DEFAULT FALSE,
  last_accessed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (deployment_id, community_id, owner_kind, owner_id, owner_rev, sha256),
  FOREIGN KEY (storage_key, sha256) REFERENCES blob_objects(storage_key, sha256)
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
  bound_reconciliation_version NUMERIC(20,0) NOT NULL DEFAULT 0,
  generation TEXT NOT NULL,
  active_seq NUMERIC(20,0) NOT NULL,
  highest_head_seq NUMERIC(20,0) NOT NULL,
  compaction_floor_seq NUMERIC(20,0) NOT NULL,
  response_version NUMERIC(20,0) NOT NULL,
  issued_at_ms BIGINT NOT NULL,
  grant_expires_at_ms BIGINT NOT NULL,
  resync_required BOOLEAN NOT NULL DEFAULT FALSE,
  resync_epoch NUMERIC(20,0) NOT NULL DEFAULT 0,
  pending_generation TEXT,
  features_json JSONB NOT NULL,
  display_json JSONB NOT NULL,
  last_ok_at TIMESTAMPTZ NOT NULL,
  last_error TEXT,
  PRIMARY KEY (deployment_id, community_id),
  FOREIGN KEY (deployment_id, community_id) REFERENCES communities(deployment_id, community_id)
);

CREATE TABLE community_generation_watermarks (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  max_response_version NUMERIC(20,0) NOT NULL,
  max_issued_at_ms BIGINT NOT NULL,
  max_head_seq NUMERIC(20,0) NOT NULL,
  max_compaction_floor_seq NUMERIC(20,0) NOT NULL,
  retired BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (deployment_id, community_id, generation),
  FOREIGN KEY (deployment_id, community_id) REFERENCES communities(deployment_id, community_id)
);

CREATE TABLE discovery_snapshot_attempts (
  attempt_id UUID PRIMARY KEY,
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  binding_digest TEXT NOT NULL,
  reconciliation_version NUMERIC(20,0) NOT NULL,
  resync_epoch NUMERIC(20,0) NOT NULL DEFAULT 0,
  base_seq NUMERIC(20,0) NOT NULL,
  highest_head_seq NUMERIC(20,0) NOT NULL,
  compaction_floor_seq NUMERIC(20,0) NOT NULL,
  total_count INTEGER NOT NULL CHECK (total_count >= 0),
  next_offset INTEGER NOT NULL CHECK (next_offset >= 0 AND next_offset <= total_count),
  last_order_key TEXT,
  last_response_version NUMERIC(20,0) NOT NULL,
  last_issued_at_ms BIGINT NOT NULL,
  started_at_ms BIGINT NOT NULL,
  expires_at_ms BIGINT NOT NULL,
  terminal_received BOOLEAN NOT NULL DEFAULT FALSE,
  retired BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (deployment_id, community_id, generation, snapshot_id),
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
  attempt_id UUID NOT NULL REFERENCES discovery_snapshot_attempts(attempt_id) ON DELETE CASCADE,
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  base_seq NUMERIC(20,0) NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('song', 'video')),
  post_id TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  PRIMARY KEY (attempt_id, post_id)
);

CREATE TABLE discovery_delta_chains (
  chain_id UUID PRIMARY KEY,
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  attempt_id UUID REFERENCES discovery_snapshot_attempts(attempt_id) ON DELETE CASCADE,
  generation TEXT NOT NULL,
  binding_digest TEXT NOT NULL,
  reconciliation_version NUMERIC(20,0) NOT NULL,
  resync_epoch NUMERIC(20,0) NOT NULL DEFAULT 0,
  start_since NUMERIC(20,0) NOT NULL,
  next_since NUMERIC(20,0) NOT NULL,
  highest_head_seq NUMERIC(20,0) NOT NULL,
  compaction_floor_seq NUMERIC(20,0) NOT NULL,
  last_response_version NUMERIC(20,0) NOT NULL,
  last_issued_at_ms BIGINT NOT NULL,
  retired BOOLEAN NOT NULL DEFAULT FALSE,
  FOREIGN KEY (deployment_id, community_id) REFERENCES communities(deployment_id, community_id)
);

CREATE TABLE staged_delta_events (
  chain_id UUID NOT NULL REFERENCES discovery_delta_chains(chain_id) ON DELETE CASCADE,
  event_seq NUMERIC(20,0) NOT NULL,
  event_json JSONB NOT NULL,
  PRIMARY KEY (chain_id, event_seq)
);

CREATE TABLE discovery_observed_event_digests (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  event_seq NUMERIC(20,0) NOT NULL,
  event_sha256 TEXT NOT NULL,
  PRIMARY KEY (deployment_id, community_id, generation, event_seq),
  FOREIGN KEY (deployment_id, community_id) REFERENCES communities(deployment_id, community_id)
);

CREATE TABLE discovery_post_tombstones (
  deployment_id TEXT NOT NULL REFERENCES deployments(deployment_id),
  community_id TEXT NOT NULL,
  generation TEXT NOT NULL,
  post_id TEXT NOT NULL,
  removed_at_seq NUMERIC(20,0) NOT NULL,
  restored_at_seq NUMERIC(20,0),
  PRIMARY KEY (deployment_id, community_id, generation, post_id),
  FOREIGN KEY (deployment_id, community_id) REFERENCES communities(deployment_id, community_id)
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
  live_version TEXT NOT NULL,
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
  target_id TEXT NOT NULL,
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
