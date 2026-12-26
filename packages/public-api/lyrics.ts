import type { PgClient } from "../db/store.ts";
import { assertValidUnicodeNoNul, canonicalJson, isPlainObject, parseStrictJson, requireExactKeys,
  requireFiniteInt, requireNonZeroBytes32, sha256Hex } from "../core/identity.ts";
import { MAX_AUX_MEDIA_BYTES, MAX_POST_MANIFEST_BYTES, verifyIpfsBytes } from "../core/manifests.ts";
import type { BlobStorageAdapter } from "../worker/hydrator.ts";
import { pins } from "./authority.ts";
import { deploymentId, type Song } from "./contract.ts";

export type BlobReader = Pick<BlobStorageAdapter, "get">;

// Independent implementation of the lyric document rules in pirate-operators
// 5f686caf7f87669ad3b0fda1333cd3aa5b2b32f9, packages/community/{lyric-manifest,manifest-core,common}.ts
// and services/community-public.ts (public lyrics lookup).
function sourceOf(bytes: Uint8Array, song: Song, manifest: Record<string, unknown>, author: unknown) {
  const doc = requireExactKeys(parseStrictJson(bytes, MAX_AUX_MEDIA_BYTES), [
    "schema", "chainId", "postsContract", "communityId", "postId", "revision",
    "language", "sourceText", "sourceSha256", "lines",
  ], "lyrics");
  if (!Buffer.from(canonicalJson(doc), "utf8").equals(bytes)) return null;
  if (doc.schema !== "pirate.song-lyrics/1" || manifest.authorId !== requireNonZeroBytes32(author)) return null;
  // A song edit may retain an older lyric document. Its exact bytes are
  // authenticated by the displayed manifest's media reference.
  requireFiniteInt(doc.revision, 1, Number.MAX_SAFE_INTEGER, "lyrics.revision");
  if (manifest.revision !== requireFiniteInt(Number(song.displayedRevision), 1, Number.MAX_SAFE_INTEGER)) return null;
  const identity = { chainId: pins.chainId, postsContract: pins.posts.address,
    communityId: requireNonZeroBytes32(song.communityId), postId: requireNonZeroBytes32(song.postId) };
  for (const [key, value] of Object.entries(identity)) {
    if (manifest[key] !== value || doc[key] !== value) return null;
  }
  const { language, sourceText, lines } = doc;
  if (typeof language !== "string" || language.length > 35 ||
      !/^(und|[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)$/.test(language)) return null;
  if (typeof sourceText !== "string" || sourceText.length > 32768) return null;
  assertValidUnicodeNoNul(sourceText);
  if (requireNonZeroBytes32(doc.sourceSha256) !== sha256Hex(sourceText)) return null;

  const occurrences = sourceText.split(/\r?\n/).filter(line => line.trim().length > 0);
  if (!Array.isArray(lines) || lines.length > 2000 || lines.length !== occurrences.length) return null;
  const seen = new Set<string>();
  for (const [order, entry] of lines.entries()) {
    const line = requireExactKeys(entry, ["lineId", "lineVersion", "order", "text"], "lyric line");
    const id = requireNonZeroBytes32(line.lineId);
    if (seen.has(id) || line.order !== order || line.text !== occurrences[order]) return null;
    requireFiniteInt(line.lineVersion, 1, 1_000_000, "lineVersion");
    seen.add(id);
  }
  return sourceText;
}

export async function lyrics(client: PgClient, blobs: BlobReader, song: Song) {
  if (!song.mediaUrl) return null;
  const result = await client.query(`
    SELECT p.author_id, r.manifest_uri, r.raw_manifest_bytes, b.sha256, b.cid, v.byte_length
    FROM posts p JOIN post_revisions r USING(deployment_id,community_id,post_id)
    JOIN blob_refs b ON b.deployment_id=p.deployment_id AND b.community_id=p.community_id
      AND b.owner_kind='lyrics' AND b.owner_id=p.post_id AND b.owner_rev=r.revision
    JOIN blob_objects v ON v.storage_key=b.storage_key AND v.sha256=b.sha256 AND b.storage_key=b.sha256
      AND v.cid=b.cid AND v.media_type='application/json' AND v.byte_length BETWEEN 1 AND $6
    WHERE p.deployment_id=$1 AND p.community_id=$2 AND p.post_id=$3 AND r.revision=$4
      AND r.manifest_sha256=$5 AND r.hydration_state='ok' AND NOT r.quarantined
      AND octet_length(r.raw_manifest_bytes) BETWEEN 1 AND $7 LIMIT 2`,
    [deploymentId, song.communityId, song.postId, song.displayedRevision, song.manifestSha256,
      MAX_AUX_MEDIA_BYTES, MAX_POST_MANIFEST_BYTES]);
  if (result.rowCount !== 1) return null;
  const r = result.rows[0];
  try {
    await verifyIpfsBytes({ bytes: r.raw_manifest_bytes, expectedSha256: song.manifestSha256,
      uri: r.manifest_uri, maxBytes: MAX_POST_MANIFEST_BYTES });
    const manifest = parseStrictJson(r.raw_manifest_bytes, MAX_POST_MANIFEST_BYTES);
    if (!isPlainObject(manifest) || !Array.isArray(manifest.media) || manifest.kind !== "song") return null;
    const refs = manifest.media.filter(m => isPlainObject(m) && m.role === "lyrics");
    const [ref] = refs;
    if (refs.length !== 1 || ref.uri !== "ipfs://" + r.cid || ref.sha256 !== r.sha256 ||
      ref.mediaType !== "application/json" || ref.byteLength !== Number(r.byte_length)) return null;
    const bytes = await blobs.get(r.sha256, MAX_AUX_MEDIA_BYTES, ref.byteLength);
    if (!bytes) return null;
    await verifyIpfsBytes({ bytes, uri: ref.uri, expectedSha256: r.sha256,
      expectedByteLength: ref.byteLength, maxBytes: MAX_AUX_MEDIA_BYTES });
    return sourceOf(bytes, song, manifest, r.author_id);
  } catch {
    return null;
  }
}
