-- Apply after 0003 in the aggregate schema. Never backfill legacy references.
ALTER TABLE community_discovery_state ADD COLUMN picture_binding uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE blob_refs ADD COLUMN picture_binding uuid, ADD COLUMN picture_manifest text;
GRANT SELECT (picture_binding, picture_manifest) ON blob_refs TO aggregate_reader;
GRANT SELECT (audio_duration_samples_48k) ON post_revisions TO aggregate_reader;

-- Even an unchanged path can name different bytes after a refresh. Rotate on
-- removal and re-addition too, so reverting a binding never revives a grant.
CREATE FUNCTION rotate_picture_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.picture_binding := gen_random_uuid();
  RETURN NEW;
END;
$$;
CREATE TRIGGER rotate_picture_binding BEFORE UPDATE ON community_discovery_state
FOR EACH ROW WHEN (
  (OLD.generation, OLD.verified_origin, OLD.bound_config_rev, OLD.bound_config_sha256,
   OLD.bound_controller_rev, OLD.bound_origin_rev, OLD.installation_id,
   OLD.bound_reconciliation_version, OLD.resync_epoch, OLD.resync_required,
   OLD.pending_generation, OLD.response_version, OLD.display_json)
  IS DISTINCT FROM
  (NEW.generation, NEW.verified_origin, NEW.bound_config_rev, NEW.bound_config_sha256,
   NEW.bound_controller_rev, NEW.bound_origin_rev, NEW.installation_id,
   NEW.bound_reconciliation_version, NEW.resync_epoch, NEW.resync_required,
   NEW.pending_generation, NEW.response_version, NEW.display_json)
) EXECUTE FUNCTION rotate_picture_binding();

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
    OR (b.picture_binding=s.picture_binding AND b.cid IS NULL AND (
      (b.owner_kind='artwork' AND v.media_type IN ('image/jpeg','image/png','image/webp')
        AND v.byte_length<=2097152)
      OR (b.owner_kind IN ('community_avatar','community_cover') AND b.owner_id=s.community_id
        AND b.owner_rev=s.bound_config_rev AND v.media_type='image/jpeg' AND v.byte_length<=1048576)
    ))
   );
GRANT SELECT ON public_media_refs TO aggregate_reader;
