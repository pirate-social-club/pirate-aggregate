-- Stop legacy workers before applying this after 0003. Never backfill legacy references.
ALTER TABLE community_discovery_state
  ADD COLUMN picture_binding uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN avatar_binding uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN cover_binding uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN avatar_poll uuid,
  ADD COLUMN cover_poll uuid;

-- Older workers could stage restrictions without applying them to active
-- overlays. Keep the history and require fresh catch-up before serving it.
UPDATE community_discovery_state SET grant_expires_at_ms = 0;

ALTER TABLE blob_refs ADD COLUMN picture_binding uuid, ADD COLUMN picture_manifest text,
  ADD COLUMN picture_web2_generation numeric(20,0);
GRANT SELECT (picture_binding, picture_manifest, picture_web2_generation) ON blob_refs TO aggregate_reader;
GRANT SELECT (audio_duration_samples_48k) ON post_revisions TO aggregate_reader;

-- Keep verified references across ordinary renewals. Each mutable path
-- has its own binding and latest poll, independent of the artwork binding.
CREATE FUNCTION rotate_picture_binding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rebound boolean;
BEGIN
  rebound :=
    (OLD.generation, OLD.verified_origin, OLD.bound_config_rev, OLD.bound_config_sha256,
     OLD.bound_controller_rev, OLD.bound_origin_rev, OLD.installation_id,
     OLD.bound_reconciliation_version, OLD.resync_epoch, OLD.resync_required, OLD.pending_generation)
    IS DISTINCT FROM
    (NEW.generation, NEW.verified_origin, NEW.bound_config_rev, NEW.bound_config_sha256,
     NEW.bound_controller_rev, NEW.bound_origin_rev, NEW.installation_id,
     NEW.bound_reconciliation_version, NEW.resync_epoch, NEW.resync_required, NEW.pending_generation);
  IF rebound THEN
    NEW.picture_binding := gen_random_uuid();
  END IF;
  IF rebound OR (OLD.display_json->'avatarUrl') IS DISTINCT FROM (NEW.display_json->'avatarUrl') THEN
    NEW.avatar_binding := gen_random_uuid();
    NEW.avatar_poll := NULL;
  END IF;
  IF rebound OR (OLD.display_json->'coverUrl') IS DISTINCT FROM (NEW.display_json->'coverUrl') THEN
    NEW.cover_binding := gen_random_uuid();
    NEW.cover_poll := NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER rotate_picture_binding BEFORE UPDATE ON community_discovery_state
FOR EACH ROW EXECUTE FUNCTION rotate_picture_binding();

-- This view establishes storage identity only. Apply current eligibility and
-- exact community, role, owner, revision and manifest in the caller.
CREATE VIEW public_media_refs WITH (security_invoker = true) AS
SELECT b.deployment_id, b.community_id, b.owner_kind, b.owner_id, b.owner_rev,
       b.sha256, b.cid, b.picture_manifest, v.media_type, v.byte_length
  FROM blob_refs b
  JOIN blob_objects v ON v.storage_key=b.storage_key AND v.sha256=b.sha256
  JOIN community_discovery_state s USING (deployment_id,community_id)
 WHERE b.storage_key=b.sha256 AND b.sha256 ~ '^0x[0-9a-f]{64}$'
   AND b.sha256 <> '0x' || repeat('0',64) AND v.byte_length > 0 AND (
    (b.owner_kind='audio' AND b.cid=v.cid AND v.media_type='audio/mpeg' AND v.byte_length<=26214400)
    OR (b.owner_kind='post_manifest' AND b.cid=v.cid AND v.media_type='application/json' AND v.byte_length<=1048576)
    OR (b.cid IS NULL AND EXISTS (
          SELECT 1 FROM proof_authorities a
           WHERE a.deployment_id=b.deployment_id AND a.proof_type='web2'
             AND a.generation=b.picture_web2_generation
        ) AND b.picture_binding=CASE b.owner_kind
          WHEN 'community_avatar' THEN s.avatar_binding
          WHEN 'community_cover' THEN s.cover_binding
          WHEN 'artwork' THEN s.picture_binding
        END AND (
      (b.owner_kind='artwork' AND v.media_type IN ('image/jpeg','image/png','image/webp')
        AND v.byte_length<=2097152)
      OR (b.owner_kind IN ('community_avatar','community_cover') AND b.owner_id=s.community_id
        AND b.owner_rev=s.bound_config_rev AND v.media_type='image/jpeg' AND v.byte_length<=1048576)
    ))
   );
GRANT SELECT ON public_media_refs TO aggregate_reader;
