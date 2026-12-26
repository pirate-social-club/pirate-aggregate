import type { QueryResultRow } from "pg";
import type { Hex } from "viem";
import { HEX_BYTES32_RE, parseStrictJson, requireNonZeroBytes32, requireUint64String,
  sha256Hex, videoPostIdOf } from "../core/identity.ts";
import { MAX_CONFIG_MANIFEST_BYTES, MAX_POST_MANIFEST_BYTES, MAX_SONG_DURATION_MS,
  MAX_VIDEO_MANIFEST_BYTES, parseAndVerifySongManifest, parseAndVerifyVideoManifest,
  verifyIpfsBytes, type BackingSongFacts } from "../core/manifests.ts";
import type { PgClient } from "../db/store.ts";
import { extractIssuingPolicy } from "../worker/hydrator.ts";
import { pins, scope, type Authority } from "./authority.ts";
import { deploymentId, parsePost, type Community, type Credit, type Song, type Video } from "./contract.ts";

export type VideoStream = {
  sha256: Hex;
  length: number;
  type: "video/mp4";
  video: { uri: string; backing: { sha256: Hex; length: number; uri: string; samples: number } };
  identity: string;
};

type ResolvedVideo = { item: Video; stream?: VideoStream };
type VerifiedBacking = BackingSongFacts & {
  authorId: Hex;
  configRevision: string;
  configHash: Hex;
  manifestUri: string;
  audio: VideoStream["video"]["backing"];
};

// The caller supplies the directory, catalog and credits from this same read.
// Any successor withholds revision one, even before hydration or pointer repair.
const videoSql = `
  SELECT p.community_id,p.post_id,p.author_id,p.first_block_ts,o.video_uuid,o.item_expires_at_ms,
    r.config_revision,r.manifest_sha256,r.manifest_uri,r.raw_manifest_bytes,
    r.backing_song_post_id,r.backing_song_rev,r.backing_song_manifest_sha256,r.backing_audio_sha256,
    r.backing_start_sample,r.backing_duration_samples,f.sha256,f.cid,f.byte_length,
    cfg.manifest_sha256 AS config_hash,mods.suppressed
  FROM unnest($5::text[],$6::text[]) WITH ORDINALITY AS wanted(community_id,post_id,position)
  JOIN posts p ON p.deployment_id=$1 AND p.community_id=wanted.community_id AND p.post_id=wanted.post_id
  JOIN communities c ON c.deployment_id=p.deployment_id AND c.community_id=p.community_id
  JOIN community_discovery_state s ON s.deployment_id=p.deployment_id AND s.community_id=p.community_id
  JOIN post_revisions r ON r.deployment_id=p.deployment_id AND r.community_id=p.community_id
    AND r.post_id=p.post_id AND r.revision=1 AND r.hydration_state='ok' AND NOT r.quarantined
    AND r.rating IS NULL AND r.block_number<=$2 AND octet_length(r.raw_manifest_bytes) BETWEEN 1 AND $7
  JOIN block_headers h ON h.deployment_id=r.deployment_id AND h.block_number=r.block_number
    AND h.block_hash=r.block_hash AND h.canonical
  JOIN config_revisions cfg ON cfg.deployment_id=r.deployment_id AND cfg.community_id=r.community_id
    AND cfg.config_revision=r.config_revision AND cfg.config_revision BETWEEN 1 AND c.config_revision
    AND cfg.validation_state='ok' AND cfg.block_number<=r.block_number
  JOIN block_headers ch ON ch.deployment_id=cfg.deployment_id AND ch.block_number=cfg.block_number
    AND ch.block_hash=cfg.block_hash AND ch.canonical
  JOIN community_post_overlays o ON o.deployment_id=p.deployment_id AND o.community_id=p.community_id
    AND o.post_id=p.post_id AND o.kind=p.kind AND o.bound_generation=s.generation
    AND o.chain_revision=r.revision AND o.manifest_sha256=r.manifest_sha256
    AND o.visible AND NOT o.withdrawn AND NOT o.lost_files AND o.approved_for_display
    AND (o.item_expires_at_ms IS NULL OR o.item_expires_at_ms>$4)
  JOIN public_media_refs m ON m.deployment_id=p.deployment_id AND m.community_id=p.community_id
    AND m.owner_kind='post_manifest' AND m.owner_id=p.post_id AND m.owner_rev=r.revision
    AND m.sha256=r.manifest_sha256 AND 'ipfs://' || m.cid=r.manifest_uri
    AND m.byte_length=octet_length(r.raw_manifest_bytes)
  JOIN LATERAL (
    SELECT min(b.sha256) AS sha256,min(b.cid) AS cid,min(v.byte_length) AS byte_length
    FROM blob_refs b JOIN blob_objects v ON v.storage_key=b.storage_key AND v.sha256=b.sha256
      AND v.cid=b.cid AND v.media_type='video/mp4'
    WHERE b.deployment_id=p.deployment_id AND b.community_id=p.community_id
      AND b.owner_kind='video' AND b.owner_id=p.post_id AND b.owner_rev=r.revision
      AND b.storage_key=b.sha256
    HAVING count(*)=1
  ) f ON true
  JOIN LATERAL (
    SELECT bool_or(x.action='hide') AS hidden,bool_or(x.action='suppress_media') AS suppressed
    FROM moderation_overrides x WHERE x.deployment_id=p.deployment_id AND x.community_id=p.community_id
      AND x.cleared_at IS NULL AND (x.scope_kind='community' OR (x.scope_kind='post' AND x.target_id=p.post_id)
        OR (x.scope_kind='author' AND x.target_id=p.author_id))
  ) mods ON mods.hidden IS NOT TRUE
  WHERE p.kind='video' AND p.chain_latest_rev=1 AND p.displayed_rev=1 AND p.recovery_state='ok'
    AND NOT EXISTS (SELECT FROM post_revisions n WHERE n.deployment_id=p.deployment_id
      AND n.community_id=p.community_id AND n.post_id=p.post_id AND n.revision>1)
    AND NOT EXISTS (SELECT FROM publisher_revocations v WHERE v.deployment_id=p.deployment_id
      AND v.community_id=p.community_id AND v.posts_address=$3 AND v.publisher=cfg.publisher
      AND v.authorized_config_rev<=c.config_revision AND v.from_block<=r.block_number)
    AND NOT EXISTS (SELECT FROM adverse_holds a WHERE a.deployment_id=p.deployment_id
      AND a.community_id=p.community_id AND a.scope_kind='post' AND a.target_id=p.post_id AND a.cleared_at IS NULL)
    AND NOT EXISTS (SELECT FROM discovery_post_tombstones t WHERE t.deployment_id=p.deployment_id
      AND t.community_id=p.community_id AND t.post_id=p.post_id AND t.generation=s.generation
      AND (t.restored_at_seq IS NULL OR t.restored_at_seq<=t.removed_at_seq OR t.restored_at_seq>s.active_seq))
  ORDER BY wanted.position`;

// Verify the retained edition independently of permission to stream its audio.
// Fetch a shared backing song once, in small batches to bound manifest memory.
const songSql = `
  SELECT p.community_id,p.post_id,p.author_id,r.config_revision,r.manifest_uri,r.raw_manifest_bytes,
    r.audio_duration_samples_48k,cfg.raw_manifest_bytes AS config,cfg.manifest_sha256 AS config_hash,
    a.sha256,a.cid,a.byte_length
  FROM unnest($2::text[],$3::text[],$4::numeric[],$5::text[]) AS wanted(community_id,post_id,rev,digest)
  JOIN posts p ON p.deployment_id=$1 AND p.community_id=wanted.community_id AND p.post_id=wanted.post_id
    AND p.kind='song' AND p.displayed_rev=wanted.rev
  JOIN post_revisions r ON r.deployment_id=p.deployment_id AND r.community_id=p.community_id
    AND r.post_id=p.post_id AND r.revision=wanted.rev AND r.manifest_sha256=wanted.digest
    AND r.hydration_state='ok' AND NOT r.quarantined AND r.rating='general' AND r.allows_derivatives
    AND octet_length(r.raw_manifest_bytes) BETWEEN 1 AND $6
  JOIN config_revisions cfg ON cfg.deployment_id=r.deployment_id AND cfg.community_id=r.community_id
    AND cfg.config_revision=r.config_revision AND octet_length(cfg.raw_manifest_bytes) BETWEEN 1 AND $7
  JOIN block_headers ch ON ch.deployment_id=cfg.deployment_id AND ch.block_number=cfg.block_number
    AND ch.block_hash=cfg.block_hash AND ch.canonical
  JOIN public_media_refs m ON m.deployment_id=p.deployment_id AND m.community_id=p.community_id
    AND m.owner_kind='post_manifest' AND m.owner_id=p.post_id AND m.owner_rev=r.revision
    AND m.sha256=r.manifest_sha256 AND 'ipfs://' || m.cid=r.manifest_uri
    AND m.byte_length=octet_length(r.raw_manifest_bytes)
  JOIN LATERAL (
    SELECT min(b.sha256) AS sha256,min(b.cid) AS cid,min(b.byte_length) AS byte_length
    FROM public_media_refs b WHERE b.deployment_id=p.deployment_id AND b.community_id=p.community_id
      AND b.owner_kind='audio' AND b.owner_id=p.post_id AND b.owner_rev=r.revision
    HAVING count(*)=1
  ) a ON true`;

async function songFacts(r: QueryResultRow, song: Song): Promise<VerifiedBacking | undefined> {
  if (sha256Hex(r.config) !== r.config_hash) return;
  const issuingConfig = extractIssuingPolicy(parseStrictJson(r.config, MAX_CONFIG_MANIFEST_BYTES));
  if (!issuingConfig) return;
  await verifyIpfsBytes({ bytes: r.raw_manifest_bytes, expectedSha256: song.manifestSha256,
    uri: r.manifest_uri, maxBytes: MAX_POST_MANIFEST_BYTES });
  const manifest = parseAndVerifySongManifest(r.raw_manifest_bytes, {
    chainId: pins.chainId, postsContract: pins.posts.address, communityId: song.communityId,
    postId: song.postId, authorId: requireNonZeroBytes32(r.author_id), revision: BigInt(song.displayedRevision),
    configurationRevision: requireUint64String(r.config_revision), manifestSha256: song.manifestSha256,
    manifestUri: r.manifest_uri, issuingConfig,
  });
  const { audio } = manifest;
  const samples = Number(r.audio_duration_samples_48k);
  if (!manifest.allowsDerivatives || manifest.rating !== song.rating || manifest.title !== song.originalTitle ||
      manifest.language !== song.language || audio.sha256 !== r.sha256 || audio.uri !== "ipfs://" + r.cid ||
      audio.byteLength !== Number(r.byte_length) || !Number.isSafeInteger(samples) ||
      samples < 1 || samples > MAX_SONG_DURATION_MS * 48) return;
  return { communityId: song.communityId, postId: song.postId, revision: manifest.revision,
    manifestSha256: song.manifestSha256, audioSha256: audio.sha256, rating: manifest.rating,
    allowsDerivatives: manifest.allowsDerivatives, durationSamples48k: samples,
    hydrationState: "ok", quarantined: false, authorId: manifest.authorId,
    configRevision: manifest.configurationRevision.toString(), configHash: r.config_hash, manifestUri: r.manifest_uri,
    audio: { sha256: audio.sha256, length: audio.byteLength, uri: audio.uri, samples } };
}

async function candidate(r: QueryResultRow, head: Authority, community: Community, song: Song,
  facts: VerifiedBacking, credit?: Credit): Promise<ResolvedVideo | undefined> {
  const { snapshot } = head;
  const communityId = community.communityId, postId = requireNonZeroBytes32(r.post_id);
  const authorId = requireNonZeroBytes32(r.author_id);
  const manifestSha256 = requireNonZeroBytes32(r.manifest_sha256);
  const configurationRevision = requireUint64String(r.config_revision);
  if (configurationRevision > BigInt(Number.MAX_SAFE_INTEGER) || videoPostIdOf(communityId, r.video_uuid) !== postId ||
      r.backing_audio_sha256 !== facts.audioSha256) return;
  await verifyIpfsBytes({ bytes: r.raw_manifest_bytes, expectedSha256: manifestSha256,
    uri: r.manifest_uri, maxBytes: MAX_VIDEO_MANIFEST_BYTES });
  const checked = parseAndVerifyVideoManifest(r.raw_manifest_bytes, {
    chainId: pins.chainId, postsContract: pins.posts.address, communityId, postId, authorId,
    revision: 1n, configurationRevision, manifestSha256, manifestUri: r.manifest_uri,
  }, facts);
  if (checked.kind !== "public") return;
  const { video, song: clip } = checked.manifest;
  if (video.sha256 !== r.sha256 || video.uri !== "ipfs://" + r.cid || video.byteLength !== Number(r.byte_length) ||
      String(clip.startSample) !== r.backing_start_sample || String(clip.durationSamples) !== r.backing_duration_samples) return;
  const deadlineMs = Math.min(community.deadlineMs, song.deadlineMs, Number(r.item_expires_at_ms ?? community.deadlineMs));
  // The catalog checks backing post and author moderation even without a public credit.
  const mediaUrl = song.mediaUrl && !r.suppressed
    ? `/v1/${deploymentId}/posts/${communityId}/${postId}/r/1/${manifestSha256}/media` : null;
  const item = {
    kind: "video", communityId, postId, authorId: credit ? authorId : null, sortTsMs: Number(r.first_block_ts)*1000,
    deadlineMs, chainRevision: "1", displayedRevision: "1", recoveryState: "ok", manifestSha256, mediaUrl,
    backingSongPostId: song.postId, backingSongRev: song.displayedRevision, backingSongManifestSha256: song.manifestSha256,
    backingSongTitle: song.titleOverride ?? song.originalTitle, videoUuid: r.video_uuid,
    videoUrl: community.canonicalOrigin + "/#video-" + r.video_uuid,
  };
  const parsed = parsePost({ ...scope, snapshot, communities: [community], authors: credit ? [credit] : [], item },
    { deploymentId, communityId, postId, nowMs: snapshot.evaluatedAtMs });
  if (parsed.item.kind !== "video") return;
  if (!mediaUrl) return { item: parsed.item };
  const identity = JSON.stringify([
    deploymentId, communityId, postId, "1", authorId, configurationRevision.toString(), r.config_hash,
    manifestSha256, r.manifest_uri, r.video_uuid, video, clip.startSample, clip.durationSamples,
    song.postId, song.displayedRevision, facts.authorId, facts.configRevision, facts.configHash,
    song.manifestSha256, facts.manifestUri, facts.audio,
  ]);
  return { item: parsed.item, stream: {
    sha256: video.sha256, length: video.byteLength, type: video.mediaType,
    video: { uri: video.uri, backing: facts.audio }, identity,
  } };
}

export async function resolveVideos(client: PgClient, head: Authority, communities: Map<string, Community>,
  targets: { community_id: string; post_id: string }[], backing: Map<string, Song>,
  credits: Map<string, Credit>): Promise<ResolvedVideo[]> {
  if (targets.length > 256) throw new RangeError("Too many video targets");
  const pairs = new Map<string, typeof targets[number]>();
  for (const t of targets) {
    const c = communities.get(t.community_id);
    if (c?.discoveryFresh && c.httpsVerified && c.features?.videos && c.communityId === t.community_id &&
        HEX_BYTES32_RE.test(t.post_id)) pairs.set(t.community_id + t.post_id, t);
  }
  if (!pairs.size) return [];
  const wanted = [...pairs.values()];
  const { rows } = await client.query(videoSql, [deploymentId, head.snapshot.blockNumber, pins.posts.address,
    head.snapshot.evaluatedAtMs, wanted.map(t => t.community_id), wanted.map(t => t.post_id), MAX_VIDEO_MANIFEST_BYTES]);
  const songs = new Map<string, Song>();
  const candidates = rows.filter(r => {
    const key = r.community_id + r.backing_song_post_id;
    const song = backing.get(key);
    if (!song || song.communityId !== r.community_id || song.postId !== r.backing_song_post_id ||
        song.displayedRevision !== r.backing_song_rev || song.manifestSha256 !== r.backing_song_manifest_sha256) return false;
    songs.set(key, song);
    return true;
  });
  const facts = new Map<string, VerifiedBacking>();
  const dependencies = [...songs.values()];
  for (let i = 0; i < dependencies.length; i += 16) {
    const batch = dependencies.slice(i, i + 16);
    const result = await client.query(songSql, [deploymentId, batch.map(s => s.communityId), batch.map(s => s.postId),
      batch.map(s => s.displayedRevision), batch.map(s => s.manifestSha256), MAX_POST_MANIFEST_BYTES, MAX_CONFIG_MANIFEST_BYTES]);
    for (const r of result.rows) {
      const key = r.community_id + r.post_id;
      try {
        const verified = await songFacts(r, songs.get(key)!);
        if (verified) facts.set(key, verified);
      } catch { continue; }
    }
  }
  const items: ResolvedVideo[] = [];
  for (const r of candidates) {
    const key = r.community_id + r.backing_song_post_id;
    const song = songs.get(key), verified = facts.get(key);
    if (!song || !verified) continue;
    try {
      const item = await candidate(r, head, communities.get(r.community_id)!, song, verified,
        credits.get(r.community_id + r.author_id));
      if (item) items.push(item);
    } catch { continue; }
  }
  return items;
}

export async function videos(...args: Parameters<typeof resolveVideos>): Promise<Video[]> {
  return (await resolveVideos(...args)).map(entry => entry.item);
}
