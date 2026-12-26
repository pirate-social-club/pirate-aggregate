import type { Hex } from "viem";
import { HEX_BYTES32_RE, parseStrictJson, requireNonZeroBytes32, requireUint64String,
  sha256Hex } from "../core/identity.ts";
import { MAX_AUDIO_BYTES, MAX_CONFIG_MANIFEST_BYTES, MAX_POST_MANIFEST_BYTES,
  parseAndVerifySongManifest, probeMp3Audio48k, verifyIpfsBytes } from "../core/manifests.ts";
import { validateImageBytes } from "../core/media-probe.ts";
import type { PgClient, PgPool } from "../db/store.ts";
import { extractIssuingPolicy } from "../worker/hydrator.ts";
import { authority, directory, pins } from "./authority.ts";
import { catalog } from "./catalog.ts";
import { deploymentId, type Song } from "./contract.ts";
import { transaction } from "./database.ts";
import type { BlobReader } from "./lyrics.ts";

export type MediaRoute = { endpoint: "bytes"; communityId: string; digest: string } & (
  | { role: "avatar" | "cover" }
  | { role: "media" | "artwork"; postId: string; revision: string }
);

export function mediaRoute(parts: string[]): MediaRoute | undefined {
  const [group, communityId, third, fourth, revision, digest, role] = parts;
  if (!HEX_BYTES32_RE.test(communityId)) return;
  try {
    if (group === "communities" && parts.length === 4 && (third === "avatar" || third === "cover")
        && fourth.endsWith(".jpg")) {
      return { endpoint: "bytes", communityId, role: third, digest: requireNonZeroBytes32(fourth.slice(0,-4)) };
    }
    if (group === "posts" && parts.length === 7 && HEX_BYTES32_RE.test(third) && fourth === "r"
        && (role === "media" || role === "artwork") && revision.length <= 20 && requireUint64String(revision) > 0n) {
      return { endpoint: "bytes", communityId, postId: third, role, revision, digest: requireNonZeroBytes32(digest) };
    }
  } catch {
    return;
  }
}

type FileRef = {
  sha256: Hex;
  length: number;
  type: string;
  audio?: { uri: string; samples: number };
};

// Call only for an already authorized card. No file paths or parsed projections
// are trusted. Check the retained bytes and both scoped references together.
async function songFiles(client: PgClient, song: Song) {
  if (!song.mediaUrl) return;
  const result = await client.query(`
    SELECT p.author_id,r.config_revision,r.manifest_uri,r.raw_manifest_bytes,r.audio_duration_samples_48k,
      cfg.raw_manifest_bytes AS config, cfg.manifest_sha256 AS config_hash,
      a.cid,a.sha256,a.byte_length,art.sha256 AS artwork,art.byte_length AS art_length,art.media_type AS art_type
    FROM posts p JOIN post_revisions r USING(deployment_id,community_id,post_id)
    JOIN config_revisions cfg USING(deployment_id,community_id,config_revision)
    JOIN public_media_refs m ON m.deployment_id=p.deployment_id AND m.community_id=p.community_id
      AND m.owner_kind='post_manifest' AND m.owner_id=p.post_id AND m.owner_rev=r.revision
      AND m.sha256=r.manifest_sha256 AND 'ipfs://' || m.cid=r.manifest_uri
      AND m.byte_length=octet_length(r.raw_manifest_bytes)
    JOIN public_media_refs a ON a.deployment_id=p.deployment_id AND a.community_id=p.community_id
      AND a.owner_kind='audio' AND a.owner_id=p.post_id AND a.owner_rev=r.revision
    JOIN community_post_overlays o ON o.deployment_id=p.deployment_id AND o.community_id=p.community_id
      AND o.post_id=p.post_id AND o.chain_revision=r.revision AND o.manifest_sha256=r.manifest_sha256
    LEFT JOIN public_media_refs art ON art.deployment_id=p.deployment_id AND art.community_id=p.community_id
      AND art.owner_kind='artwork' AND art.owner_id=p.post_id AND art.owner_rev=r.revision
      AND art.picture_manifest=r.manifest_sha256 AND o.has_artwork AND o.artwork_sha256=art.sha256
    WHERE p.deployment_id=$1 AND p.community_id=$2 AND p.post_id=$3 AND r.revision=$4
      AND r.manifest_sha256=$5 AND octet_length(cfg.raw_manifest_bytes) BETWEEN 1 AND $6
      AND octet_length(r.raw_manifest_bytes) BETWEEN 1 AND $7 LIMIT 2`,
    [deploymentId, song.communityId, song.postId, song.displayedRevision, song.manifestSha256,
      MAX_CONFIG_MANIFEST_BYTES, MAX_POST_MANIFEST_BYTES]);
  if (result.rowCount !== 1) return;
  const r = result.rows[0];
  try {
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
    if (manifest.rating !== song.rating || manifest.title !== song.originalTitle || manifest.language !== song.language ||
        !Number.isSafeInteger(samples) || samples < 1 || audio.sha256 !== r.sha256 ||
        audio.uri !== "ipfs://" + r.cid || audio.byteLength !== Number(r.byte_length)) return;
    const media: FileRef = { sha256: audio.sha256, length: audio.byteLength, type: audio.mediaType,
      audio: { uri: audio.uri, samples } };
    const artwork: FileRef | undefined = song.artworkUrl && r.artwork
      ? { sha256: requireNonZeroBytes32(r.artwork), length: Number(r.art_length), type: r.art_type } : undefined;
    return { media, artwork, author: r.author_id, config: r.config_hash, revision: r.config_revision };
  } catch {
    return;
  }
}

// Check only the returned ordinals. Lyrics have their own authenticated reference.
export async function withMediaLinks(client: PgClient, song: Song): Promise<Song> {
  const files = await songFiles(client, song);
  return { ...song, mediaUrl: files ? song.mediaUrl : null, artworkUrl: files?.artwork ? song.artworkUrl : null };
}

export class MissingMedia extends Error {}
export class Superseded extends Error {}

async function authorize(client: PgClient, route: MediaRoute, now: number) {
  const { head } = await authority(client, now);
  if (!head) throw new Error("Authority unavailable");
  const { communityId, role } = route;
  const communities = await directory(client, head, [communityId]);
  const community = communities.get(communityId);
  if (!community?.discoveryFresh || !community.httpsVerified) throw new MissingMedia();
  const state = await client.query(`
    SELECT generation,verified_origin,bound_config_rev,bound_config_sha256,bound_controller_rev,
      bound_origin_rev,installation_id,bound_reconciliation_version,resync_epoch,
      CASE $3::text WHEN 'avatar' THEN avatar_binding WHEN 'cover' THEN cover_binding
        WHEN 'artwork' THEN picture_binding END AS picture_binding
    FROM community_discovery_state WHERE deployment_id=$1 AND community_id=$2`, [deploymentId,communityId,role]);
  if (state.rowCount !== 1) throw new MissingMedia();
  const { picture_binding, ...binding } = state.rows[0];
  let file: FileRef, current: boolean, edition: unknown;
  let deadline = community.deadlineMs;
  if ("postId" in route) {
    const target = { community_id: communityId, post_id: route.postId };
    const { songs } = await catalog(client, head, communities, [target], communityId);
    const song = songs[0];
    if (!song || song.postId !== route.postId || song.communityId !== communityId) throw new MissingMedia();
    const files = await songFiles(client, song);
    const selected = files?.[route.role];
    if (!files || !selected) throw new MissingMedia();
    file = selected;
    current = route.revision === song.displayedRevision && route.digest === song.manifestSha256;
    edition = [song.displayedRevision, song.manifestSha256, files.author, files.config, files.revision];
    deadline = song.deadlineMs;
  } else {
    const image = community.display?.[route.role];
    if (!image) throw new MissingMedia();
    const result = await client.query(`
      SELECT byte_length FROM public_media_refs WHERE deployment_id=$1 AND community_id=$2
        AND owner_kind=$3 AND owner_id=$2 AND sha256=$4 LIMIT 2`,
      [deploymentId,communityId,"community_" + route.role,image.sha256]);
    if (result.rowCount !== 1) throw new MissingMedia();
    file = { sha256: image.sha256, type: "image/jpeg", length: Number(result.rows[0].byte_length) };
    current = image.sha256 === route.digest;
  }
  const identity = JSON.stringify([binding, picture_binding,
    head.web2.generation.toString(), community.proofs.web2, edition, file]);
  return { file, current, identity, deadline, snapshot: head.snapshot };
}

async function verifiedBytes(reader: BlobReader, file: FileRef, role: MediaRoute["role"]) {
  try {
    const cap = role === "media" ? MAX_AUDIO_BYTES : role === "artwork" ? 2097152 : 1048576;
    if (!Number.isSafeInteger(file.length) || file.length < 1 || file.length > cap) return;
    const bytes = await reader.get(file.sha256, cap, file.length);
    if (!bytes || bytes.length !== file.length) return;
    if (file.audio) {
      await verifyIpfsBytes({ bytes, expectedSha256: file.sha256, uri: file.audio.uri,
        expectedByteLength: file.length, maxBytes: cap });
      if (probeMp3Audio48k(bytes).samples48k !== file.audio.samples) return;
    } else {
      if (sha256Hex(bytes) !== file.sha256) return;
      const image = validateImageBytes(bytes, { allowedTypes: ["image/jpeg","image/png","image/webp"] });
      if (image.mediaType !== file.type) return;
    }
    return bytes;
  } catch {
    return;
  }
}

export async function readMedia(pool: PgPool, reader: BlobReader, route: MediaRoute, sample: () => number) {
  const check = () => transaction(pool, "reader", client => authorize(client, route, sample()));
  const initial = await check();
  const bytes = await verifiedBytes(reader, initial.file, route.role);
  // End the original transaction before I/O. A second statement in the
  // original repeatable-read view would miss withdrawal during verification.
  const latest = await check();
  if (!bytes) throw new MissingMedia();
  const deadline = Math.min(initial.deadline, latest.deadline);
  if (sample() >= deadline) throw new Error("Expired grant");
  if (!latest.current) throw new Superseded();
  if (!initial.current || initial.identity !== latest.identity) throw new MissingMedia();
  return { bytes, file: initial.file, snapshot: latest.snapshot, deadline };
}
