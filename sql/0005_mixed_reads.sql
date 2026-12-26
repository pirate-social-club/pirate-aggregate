-- Apply in one transaction after 0004. Preserve all existing ordinals and
-- nonces. Older song and directory tokens retain their filter hashes.
-- Require fresh catch-up before exposing data staged by older workers.
UPDATE community_discovery_state SET grant_expires_at_ms = 0;

ALTER TABLE feed_snapshots
  DROP CONSTRAINT public_window_scope,
  ADD CONSTRAINT public_window_scope CHECK (
    deployment_id = 'megaeth-6343-v1' AND endpoint IN ('communities','songs','feed','authors')
    AND filters_hash ~ '^0x[0-9a-f]{64}$' AND block_hash ~ '^0x[0-9a-f]{64}$'
  );

-- The original shape check continues to enforce mutually exclusive fields.
ALTER TABLE feed_snapshot_items
  DROP CONSTRAINT public_window_member,
  ADD CONSTRAINT public_window_member CHECK (
    ordinal BETWEEN 0 AND 4095
    AND community_id ~ '^0x[0-9a-f]{64}$'
    AND (item_kind = 'community' OR (
      post_id ~ '^0x[0-9a-f]{64}$' AND sort_ts_ms > 0 AND (
        (item_kind = 'live' AND live_version ~ '^0x[0-9a-f]{64}$') OR
        (item_kind IN ('song','video') AND displayed_rev > 0
          AND manifest_sha256 ~ '^0x[0-9a-f]{64}$')
      )
    ))
  );

GRANT SELECT (bio) ON community_authors TO aggregate_reader;
GRANT SELECT (deployment_id, community_id, post_id, slug, bound_generation, live_version,
  title, author_id, state, post_path, interrupted, started_at_ms, ended_at_ms,
  replay_until_ms, replay_lost_at_ms, replay_state, grant_expires_at_ms)
  ON community_live_cards TO aggregate_reader;
GRANT SELECT (block_hash) ON config_revisions TO aggregate_reader;
GRANT SELECT (backing_song_post_id, backing_song_rev, backing_song_manifest_sha256,
  backing_audio_sha256, backing_start_sample, backing_duration_samples, allows_derivatives)
  ON post_revisions TO aggregate_reader;
