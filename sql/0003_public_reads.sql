-- Apply once as the schema administrator, in one transaction, after 0002.
-- The service cannot run migrations. Old windows have no reconciliation fence.
-- Require fresh cluster roles before touching legacy windows. Any collision
-- aborts the migration, including a role with inherited or direct privileges.
CREATE ROLE aggregate_reader NOLOGIN NOINHERIT;
CREATE ROLE aggregate_snapshot_writer NOLOGIN NOINHERIT;

DELETE FROM feed_snapshots;
ALTER TABLE feed_snapshots
  ADD COLUMN reconciliation_version numeric(20,0) NOT NULL,
  ADD COLUMN nonce uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN slot integer NOT NULL UNIQUE CHECK (slot BETWEEN 1 AND 256),
  ADD COLUMN members_hash text NOT NULL CHECK (members_hash ~ '^0x[0-9a-f]{64}$'),
  ADD COLUMN member_count integer NOT NULL CHECK (member_count BETWEEN 0 AND 4096),
  ADD CONSTRAINT public_window_lifetime CHECK (expires_at_ms = created_at_ms + 300000),
  ADD CONSTRAINT public_window_scope CHECK (
    deployment_id = 'megaeth-6343-v1' AND endpoint IN ('communities','songs')
    AND filters_hash ~ '^0x[0-9a-f]{64}$' AND block_hash ~ '^0x[0-9a-f]{64}$'
  );
ALTER TABLE feed_snapshot_items
  ADD CONSTRAINT public_window_member CHECK (
    ordinal BETWEEN 0 AND 4095 AND item_kind IN ('community','song')
    AND community_id ~ '^0x[0-9a-f]{64}$'
    AND (item_kind = 'community' OR (
      post_id ~ '^0x[0-9a-f]{64}$' AND displayed_rev > 0
      AND manifest_sha256 ~ '^0x[0-9a-f]{64}$'
    ))
  );
CREATE INDEX feed_snapshots_expiry ON feed_snapshots(expires_at_ms);

DO $roles$
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO aggregate_reader, aggregate_snapshot_writer', current_schema());
END;
$roles$;

GRANT SELECT ON deployments, block_headers, proof_authorities, communities,
  community_discovery_state, community_generation_watermarks, community_post_overlays,
  discovery_post_tombstones, community_open_draws, community_author_tombstones,
  posts, publisher_revocations, feed_snapshots, feed_snapshot_items TO aggregate_reader;
GRANT SELECT (deployment_id, last_ok_at) ON tip_watcher_state TO aggregate_reader;
GRANT SELECT (deployment_id, scope_kind, community_id, target_id, proof_type, cleared_at)
  ON adverse_holds TO aggregate_reader;
GRANT SELECT (deployment_id, scope_kind, community_id, target_id, action, cleared_at)
  ON moderation_overrides TO aggregate_reader;
GRANT SELECT (deployment_id, community_id, config_revision, publisher, block_number,
  validation_state, manifest_sha256, raw_manifest_bytes) ON config_revisions TO aggregate_reader;
GRANT SELECT (deployment_id, community_id, post_id, revision, config_revision, block_number,
  block_hash, manifest_uri, manifest_sha256, rating, language, original_title,
  raw_manifest_bytes, quarantined, hydration_state) ON post_revisions TO aggregate_reader;
GRANT SELECT (deployment_id, community_id, author_id, bound_generation, display_name,
  expires_at_ms, last_poll_seq, fetched_at) ON community_authors TO aggregate_reader;
GRANT SELECT (deployment_id, community_id, owner_kind, owner_id, owner_rev, sha256, cid,
  storage_key) ON blob_refs TO aggregate_reader;
GRANT SELECT (storage_key, sha256, cid, media_type, byte_length) ON blob_objects TO aggregate_reader;

GRANT SELECT, INSERT, DELETE ON feed_snapshots TO aggregate_snapshot_writer;
GRANT INSERT ON feed_snapshot_items TO aggregate_snapshot_writer;
