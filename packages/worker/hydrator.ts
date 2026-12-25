// Verifier & IPFS hydrator worker (SPEC.md Sections 2 and 6):
// - Fetches immutable IPFS config manifests, song manifests/media, and video manifests/media
//   strictly through the SSRF-hardened egress client against configured IPFS gateways;
// - Re-verifies SHA-256, byte length, and UnixFS CIDv1 root on EVERY fetch and cache hit;
// - Authenticates pirate.community-config/4 raw bytes (with optional off-host permanent backup);
// - Validates song /1../4 manifests + pure-TS 48 kHz MP3 probing;
// - Validates video /1 manifests (rev 1 public with backing-song check, rev 2 confirmed hide,
//   suppressing any invalid/unsupported revision with zero fallback);
// - Commits results exclusively via fenced store writes bound to reconciliation_version.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { decodeDirectoryConfigurationPublishedLog } from "../core/deployments.ts";
import { AggregateError, insist, parseStrictJson, sha256Hex } from "../core/identity.ts";
import {
  MAX_AUDIO_BYTES,
  MAX_AUX_MEDIA_BYTES,
  MAX_CONFIG_MANIFEST_BYTES,
  MAX_POST_MANIFEST_BYTES,
  MAX_VIDEO_BYTES,
  MAX_VIDEO_MANIFEST_BYTES,
  parseAndVerifyConfigManifest,
  parseAndVerifySongManifest,
  parseAndVerifyVideoManifest,
  probeMp3Audio48k,
  verifyIpfsBytes,
  verifyIpfsUri,
  type BackingSongFacts,
} from "../core/manifests.ts";
import {
  commitFencedConfigHydration,
  commitFencedHydration,
  type PgPool,
  type VerifiedBlobRefInput,
} from "../db/store.ts";
import type { EgressClient } from "../net/egress.ts";

export const DEFAULT_IPFS_GATEWAY_ORIGINS = [
  "https://ipfs.filebase.io",
  "https://gateway.pinata.cloud",
] as const;

export interface BlobStorageAdapter {
  get(storageKey: string): Promise<Uint8Array | null>;
  put(storageKey: string, bytes: Uint8Array): Promise<string>;
}

/** In-memory content-addressed blob storage for deterministic tests and ephemeral caches. */
export function createMemoryBlobStorage(): BlobStorageAdapter {
  const store = new Map<string, Uint8Array>();
  return {
    async get(storageKey) {
      const hit = store.get(storageKey);
      return hit ? hit.slice() : null;
    },
    async put(storageKey, bytes) {
      store.set(storageKey, bytes.slice());
      return `mem://${storageKey}`;
    },
  };
}

/** Local filesystem content-addressed blob storage (two-char shard prefix under rootDir). */
export function createFileBlobStorage(rootDir: string): BlobStorageAdapter {
  return {
    async get(storageKey) {
      insist(/^0x[0-9a-f]{64}$/.test(storageKey), "invalid_storage_key");
      const hex = storageKey.slice(2);
      const path = join(rootDir, hex.slice(0, 2), hex);
      try {
        const buf = await readFile(path);
        return new Uint8Array(buf);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
    },
    async put(storageKey, bytes) {
      insist(/^0x[0-9a-f]{64}$/.test(storageKey), "invalid_storage_key");
      const hex = storageKey.slice(2);
      const dir = join(rootDir, hex.slice(0, 2));
      const path = join(dir, hex);
      await mkdir(dir, { recursive: true });
      await writeFile(path, bytes);
      return path;
    },
  };
}

export interface VerifiedFetchedBlob {
  readonly bytes: Uint8Array;
  readonly cid: string;
  readonly sha256: Hex;
  readonly byteLength: number;
  readonly storageKey: Hex;
  readonly storagePath: string;
  readonly fromCache: boolean;
}

/**
 * Fetches and verifies immutable IPFS content by URI + expected SHA-256 + byte cap.
 * Re-verifies byte length, SHA-256, and UnixFS CIDv1 root identically on cache hits
 * and on gateway downloads (SPEC.md:820).
 */
export async function fetchVerifiedIpfsBlob(input: {
  readonly uri: string;
  readonly expectedSha256: Hex;
  readonly maxBytes: number;
  readonly expectedByteLength?: number;
  readonly egress: EgressClient;
  readonly blobStore: BlobStorageAdapter;
  readonly gatewayOrigins?: readonly string[];
  readonly primaryTimeoutMs?: number;
  readonly finalTimeoutMs?: number;
}): Promise<VerifiedFetchedBlob> {
  const { cid } = verifyIpfsUri(input.uri);
  const storageKey = input.expectedSha256;
  const gateways = input.gatewayOrigins ?? DEFAULT_IPFS_GATEWAY_ORIGINS;
  insist(gateways.length > 0, "ipfs_gateways_empty", "At least one IPFS gateway origin required");

  // 1. Check content-addressed cache; ALWAYS re-verify digest + length + CID root on hit!
  const cached = await input.blobStore.get(storageKey);
  if (cached !== null) {
    try {
      const checked = await verifyIpfsBytes({
        uri: input.uri,
        expectedSha256: input.expectedSha256,
        bytes: cached,
        maxBytes: input.maxBytes,
        ...(input.expectedByteLength !== undefined ? { expectedByteLength: input.expectedByteLength } : {}),
      });
      const storagePath = await input.blobStore.put(storageKey, cached);
      return {
        bytes: cached,
        cid: checked.cid,
        sha256: checked.sha256,
        byteLength: checked.byteLength,
        storageKey,
        storagePath,
        fromCache: true,
      };
    } catch {
      // Corrupt cache entry is never trusted; fall through to gateways.
    }
  }

  // 2. Fetch through allowlisted IPFS gateways via SSRF-guarded egress client.
  const primaryTimeoutMs = input.primaryTimeoutMs ?? 2_000;
  const finalTimeoutMs = input.finalTimeoutMs ?? 30_000;

  for (let i = 0; i < gateways.length; i++) {
    const origin = gateways[i]!;
    const timeoutMs = i < gateways.length - 1 ? primaryTimeoutMs : finalTimeoutMs;
    try {
      const res = await input.egress.fetch({
        url: `${origin}/ipfs/${cid}`,
        policy: { kind: "ipfs_gateway", allowedGatewayOrigins: gateways },
        maxBytes: input.maxBytes,
        timeoutMs,
        headers: { "cache-control": "no-cache" },
      });
      if (res.status !== 200) continue;
      const checked = await verifyIpfsBytes({
        uri: input.uri,
        expectedSha256: input.expectedSha256,
        bytes: res.body,
        maxBytes: input.maxBytes,
        ...(input.expectedByteLength !== undefined ? { expectedByteLength: input.expectedByteLength } : {}),
      });
      const storagePath = await input.blobStore.put(storageKey, res.body);
      return {
        bytes: res.body,
        cid: checked.cid,
        sha256: checked.sha256,
        byteLength: checked.byteLength,
        storageKey,
        storagePath,
        fromCache: false,
      };
    } catch {
      // Try next gateway; unavailable or mismatched gateway response never becomes valid content.
    }
  }

  throw new AggregateError("public_ipfs_unavailable", `Unable to fetch verified IPFS blob ${input.uri}`, 503);
}

export type ConfigBackupSink = (entry: {
  readonly deploymentId: string;
  readonly communityId: Hex;
  readonly configRevision: bigint;
  readonly manifestSha256: Hex;
  readonly cid: string;
  readonly rawBytes: Uint8Array;
}) => Promise<void>;

function isJpegBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

function mayBeMp4Bytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 8) return false;
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.byteLength, 64 * 1024)));
  const tailStart = Math.max(0, bytes.byteLength - 64 * 1024);
  const tail = new TextDecoder("latin1").decode(bytes.subarray(tailStart));
  return head.includes("ftyp") || head.includes("moov") || head.includes("moof") || tail.includes("moov");
}

export interface HydrateConfigsResult {
  readonly hydrated: number;
  readonly invalid: number;
  readonly deferred: number;
}

/**
 * Bounded per-community config manifest hydrator:
 * Fetches missing config_revisions raw bytes from IPFS, authenticates pirate.community-config/4
 * against the canonical ConfigurationPublished log and OriginConfigured digest, replicates raw
 * bytes to the optional off-host backup sink, stores permanent blob_refs, and commits fenced
 * via commitFencedConfigHydration.
 */
export async function hydratePendingConfigRevisions(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly egress: EgressClient;
    readonly blobStore: BlobStorageAdapter;
    readonly gatewayOrigins?: readonly string[];
    readonly backupConfigManifest?: ConfigBackupSink;
    readonly maxPerCommunity?: number;
    readonly limit?: number;
  },
): Promise<HydrateConfigsResult> {
  const depRes = await pool.query<{
    chain_id: string;
    directory_address: Address;
    posts_address: Address;
    reconciliation_version: string;
    freeze_reason: string | null;
  }>(
    `SELECT chain_id::text AS chain_id, directory_address, posts_address,
            reconciliation_version::text AS reconciliation_version, freeze_reason
       FROM deployments
      WHERE deployment_id = $1`,
    [input.deploymentId],
  );
  insist(depRes.rowCount === 1, "deployment_not_found", `Unknown deployment ${input.deploymentId}`, 404);
  const dep = depRes.rows[0]!;
  if (dep.freeze_reason !== null) {
    return { hydrated: 0, invalid: 0, deferred: 0 };
  }
  const fenceVersion = BigInt(dep.reconciliation_version);
  const chainId = Number(dep.chain_id);
  const maxPerCommunity = input.maxPerCommunity ?? 8;
  const limit = input.limit ?? 32;

  const pendingRes = await pool.query<{
    community_id: Hex;
    community_key: Hex;
    installation_id: Hex;
    config_revision: string;
    block_number: string;
    block_hash: Hex;
    tx_hash: Hex;
    log_index: number;
    publisher: Address;
    controller: Address;
    origin_sha256: Hex | null;
    manifest_uri: string;
    manifest_sha256: Hex;
    topic0: Hex;
    topics_json: unknown;
    data_hex: Hex;
  }>(
    `WITH ranked AS (
       SELECT cr.community_id,
              c.community_key,
              c.installation_id,
              cr.config_revision::text AS config_revision,
              cr.block_number::text AS block_number,
              cr.block_hash,
              cr.tx_hash,
              cr.log_index,
              cr.publisher,
              cr.controller,
              cr.origin_sha256,
              cr.manifest_uri,
              cr.manifest_sha256,
              rl.topic0,
              rl.topics_json,
              rl.data_hex,
              ROW_NUMBER() OVER (PARTITION BY cr.community_id ORDER BY cr.config_revision ASC) AS rn
         FROM config_revisions cr
         JOIN communities c
           ON c.deployment_id = cr.deployment_id
          AND c.community_id = cr.community_id
         JOIN raw_logs rl
           ON rl.deployment_id = cr.deployment_id
          AND rl.contract_address = $2
          AND rl.block_hash = cr.block_hash
          AND rl.block_number = cr.block_number
          AND rl.tx_hash = cr.tx_hash
          AND rl.log_index = cr.log_index
          AND rl.canonical = TRUE
        WHERE cr.deployment_id = $1
          AND cr.validation_state = 'missing'
     )
     SELECT community_id, community_key, installation_id, config_revision,
            block_number, block_hash, tx_hash, log_index, publisher, controller,
            origin_sha256, manifest_uri, manifest_sha256, topic0, topics_json, data_hex
       FROM ranked
      WHERE rn <= $3
      ORDER BY community_id ASC, config_revision::numeric ASC
      LIMIT $4`,
    [input.deploymentId, dep.directory_address, maxPerCommunity, limit],
  );

  let hydrated = 0;
  let invalid = 0;
  let deferred = 0;

  for (const row of pendingRes.rows) {
    let fetched: VerifiedFetchedBlob;
    try {
      fetched = await fetchVerifiedIpfsBlob({
        uri: row.manifest_uri,
        expectedSha256: row.manifest_sha256,
        maxBytes: MAX_CONFIG_MANIFEST_BYTES,
        egress: input.egress,
        blobStore: input.blobStore,
        ...(input.gatewayOrigins !== undefined ? { gatewayOrigins: input.gatewayOrigins } : {}),
      });
    } catch {
      deferred++;
      continue;
    }

    const decodedLog = decodeDirectoryConfigurationPublishedLog({
      topic0: row.topic0,
      topicsJson: row.topics_json,
      dataHex: row.data_hex,
    });

    try {
      const verified = parseAndVerifyConfigManifest(fetched.bytes, {
        chainId,
        directoryAddress: dep.directory_address,
        postsAddress: dep.posts_address,
        communityId: row.community_id,
        communityKey: row.community_key,
        installationId: row.installation_id,
        configRevision: BigInt(row.config_revision),
        controller: decodedLog.controller,
        publisher: decodedLog.publisher,
        operatorPayments: decodedLog.operatorPayments,
        learningRecords: decodedLog.learningRecords,
        originSha256: row.origin_sha256,
        manifestSha256: row.manifest_sha256,
        eventBlockNumber: BigInt(row.block_number),
      });

      if (input.backupConfigManifest) {
        await input.backupConfigManifest({
          deploymentId: input.deploymentId,
          communityId: row.community_id,
          configRevision: BigInt(row.config_revision),
          manifestSha256: row.manifest_sha256,
          cid: fetched.cid,
          rawBytes: fetched.bytes,
        });
      }

      const parsedJson = parseStrictJson(verified.rawCanonicalJson, MAX_CONFIG_MANIFEST_BYTES) as Record<
        string,
        unknown
      >;
      const commitRes = await commitFencedConfigHydration(pool, {
        deploymentId: input.deploymentId,
        expectedReconciliationVersion: fenceVersion,
        expectedBlockHash: row.block_hash,
        expectedTxHash: row.tx_hash,
        expectedLogIndex: row.log_index,
        communityId: row.community_id,
        configRevision: BigInt(row.config_revision),
        originUrl: verified.app.origin,
        rawManifestBytes: fetched.bytes,
        parsedManifestJson: parsedJson,
        validationState: "ok",
        revocations: verified.publisherRevocations.map((r) => ({
          publisher: r.publisher,
          fromBlock: r.fromBlock,
        })),
        blob: {
          ownerKind: "config",
          ownerId: row.community_id,
          ownerRev: BigInt(row.config_revision),
          storageKey: fetched.storageKey,
          sha256: fetched.sha256,
          cid: fetched.cid,
          mediaType: "application/json",
          byteLength: fetched.byteLength,
          storagePath: fetched.storagePath,
          pinnedPermanent: true,
        },
      });
      if (commitRes.applied) hydrated++;
      else deferred++;
    } catch {
      const invRes = await commitFencedConfigHydration(pool, {
        deploymentId: input.deploymentId,
        expectedReconciliationVersion: fenceVersion,
        expectedBlockHash: row.block_hash,
        expectedTxHash: row.tx_hash,
        expectedLogIndex: row.log_index,
        communityId: row.community_id,
        configRevision: BigInt(row.config_revision),
        rawManifestBytes: fetched.bytes,
        validationState: "invalid",
        revocations: [],
      });
      if (invRes.applied) invalid++;
      else deferred++;
    }
  }

  return { hydrated, invalid, deferred };
}

export interface HydratePostsResult {
  readonly hydrated: number;
  readonly hidden: number;
  readonly invalidOrSuppressed: number;
  readonly deferred: number;
}

function extractIssuingPolicy(parsedConfig: unknown): {
  readonly admissionVersion: string;
  readonly admissionSha256: Hex;
  readonly recognitionNamespace?: Hex;
  readonly recognitionProfileSha256?: Hex;
} | null {
  if (typeof parsedConfig !== "object" || parsedConfig === null) return null;
  const policies = (parsedConfig as Record<string, unknown>).policies;
  if (typeof policies !== "object" || policies === null) return null;
  const admission = (policies as Record<string, unknown>).admission;
  if (typeof admission !== "object" || admission === null) return null;
  const version = (admission as Record<string, unknown>).version;
  const sha256 = (admission as Record<string, unknown>).sha256;
  if (typeof version !== "string" || typeof sha256 !== "string") return null;
  const rec = (policies as Record<string, unknown>).recognition;
  const recognitionNamespace =
    typeof rec === "object" && rec !== null && typeof (rec as Record<string, unknown>).namespace === "string"
      ? ((rec as Record<string, unknown>).namespace as Hex)
      : undefined;
  const recognitionProfileSha256 =
    typeof rec === "object" && rec !== null && typeof (rec as Record<string, unknown>).sha256 === "string"
      ? ((rec as Record<string, unknown>).sha256 as Hex)
      : undefined;
  return {
    admissionVersion: version,
    admissionSha256: sha256 as Hex,
    ...(recognitionNamespace !== undefined ? { recognitionNamespace } : {}),
    ...(recognitionProfileSha256 !== undefined ? { recognitionProfileSha256 } : {}),
  };
}

/**
 * Bounded per-community post manifest & media hydrator (songs first, then videos):
 * - Songs: validates /1../4 against issuing config policy, verifies audio/lyrics/artwork IPFS
 *   blobs, probes MP3 into normalized 48 kHz samples, and commits fenced with blob_refs.
 * - Videos: revision > 2 suppresses immediately; revision 2 validates exact hidden manifest;
 *   revision 1 validates public manifest + backing song bounds + video/mp4 IPFS blob.
 */
export async function hydratePendingPostRevisions(
  pool: PgPool,
  input: {
    readonly deploymentId: string;
    readonly egress: EgressClient;
    readonly blobStore: BlobStorageAdapter;
    readonly gatewayOrigins?: readonly string[];
    readonly maxPerCommunity?: number;
    readonly limit?: number;
  },
): Promise<HydratePostsResult> {
  const depRes = await pool.query<{
    chain_id: string;
    posts_address: Address;
    reconciliation_version: string;
    freeze_reason: string | null;
  }>(
    `SELECT chain_id::text AS chain_id, posts_address,
            reconciliation_version::text AS reconciliation_version, freeze_reason
       FROM deployments
      WHERE deployment_id = $1`,
    [input.deploymentId],
  );
  insist(depRes.rowCount === 1, "deployment_not_found", `Unknown deployment ${input.deploymentId}`, 404);
  const dep = depRes.rows[0]!;
  if (dep.freeze_reason !== null) {
    return { hydrated: 0, hidden: 0, invalidOrSuppressed: 0, deferred: 0 };
  }
  const fenceVersion = BigInt(dep.reconciliation_version);
  const chainId = Number(dep.chain_id);
  const maxPerCommunity = input.maxPerCommunity ?? 16;
  const limit = input.limit ?? 64;

  const pendingRes = await pool.query<{
    community_id: Hex;
    post_id: Hex;
    author_id: Hex;
    kind: "song" | "video";
    revision: string;
    config_revision: string;
    block_hash: Hex;
    tx_hash: Hex;
    log_index: number;
    manifest_uri: string;
    manifest_sha256: Hex;
    cfg_validation_state: string;
    cfg_parsed_json: unknown;
  }>(
    `WITH ranked AS (
       SELECT pr.community_id,
              pr.post_id,
              p.author_id,
              p.kind,
              pr.revision::text AS revision,
              pr.config_revision::text AS config_revision,
              pr.block_hash,
              pr.tx_hash,
              pr.log_index,
              pr.manifest_uri,
              pr.manifest_sha256,
              cr.validation_state AS cfg_validation_state,
              cr.parsed_manifest_json AS cfg_parsed_json,
              ROW_NUMBER() OVER (
                PARTITION BY pr.community_id
                ORDER BY CASE WHEN p.kind = 'song' THEN 0 ELSE 1 END, pr.block_number ASC, pr.revision ASC
              ) AS rn
         FROM post_revisions pr
         JOIN posts p
           ON p.deployment_id = pr.deployment_id
          AND p.community_id = pr.community_id
          AND p.post_id = pr.post_id
         JOIN config_revisions cr
           ON cr.deployment_id = pr.deployment_id
          AND cr.community_id = pr.community_id
          AND cr.config_revision = pr.config_revision
         JOIN block_headers bh
           ON bh.deployment_id = pr.deployment_id
          AND bh.block_hash = pr.block_hash
          AND bh.block_number = pr.block_number
          AND bh.canonical = TRUE
        WHERE pr.deployment_id = $1
          AND pr.hydration_state = 'pending'
     )
     SELECT community_id, post_id, author_id, kind, revision, config_revision,
            block_hash, tx_hash, log_index, manifest_uri, manifest_sha256,
            cfg_validation_state, cfg_parsed_json
       FROM ranked
      WHERE rn <= $2
      ORDER BY CASE WHEN kind = 'song' THEN 0 ELSE 1 END, community_id ASC, revision::numeric ASC
      LIMIT $3`,
    [input.deploymentId, maxPerCommunity, limit],
  );

  let hydrated = 0;
  let hidden = 0;
  let invalidOrSuppressed = 0;
  let deferred = 0;

  for (const row of pendingRes.rows) {
    const rev = BigInt(row.revision);
    const cfgRev = BigInt(row.config_revision);

    if (row.kind === "song") {
      if (row.cfg_validation_state !== "ok") {
        deferred++;
        continue;
      }
      const issuingPolicy = extractIssuingPolicy(row.cfg_parsed_json);
      if (issuingPolicy === null) {
        deferred++;
        continue;
      }
      let manifestBlob: VerifiedFetchedBlob;
      try {
        manifestBlob = await fetchVerifiedIpfsBlob({
          uri: row.manifest_uri,
          expectedSha256: row.manifest_sha256,
          maxBytes: MAX_POST_MANIFEST_BYTES,
          egress: input.egress,
          blobStore: input.blobStore,
          ...(input.gatewayOrigins !== undefined ? { gatewayOrigins: input.gatewayOrigins } : {}),
        });
      } catch {
        deferred++;
        continue;
      }

      let songManifest;
      try {
        songManifest = parseAndVerifySongManifest(manifestBlob.bytes, {
          chainId,
          postsContract: dep.posts_address,
          communityId: row.community_id,
          postId: row.post_id,
          authorId: row.author_id,
          revision: rev,
          configurationRevision: cfgRev,
          manifestSha256: row.manifest_sha256,
          manifestUri: row.manifest_uri,
          issuingConfig: issuingPolicy,
        });
      } catch (err) {
        const reason = err instanceof AggregateError ? err.code : "song_manifest_invalid";
        const res = await commitFencedHydration(pool, {
          deploymentId: input.deploymentId,
          expectedReconciliationVersion: fenceVersion,
          expectedBlockHash: row.block_hash,
          expectedTxHash: row.tx_hash,
          expectedLogIndex: row.log_index,
          communityId: row.community_id,
          postId: row.post_id,
          revision: rev,
          hydrationState: "invalid",
          hydrationReason: reason,
        });
        if (res.applied) invalidOrSuppressed++;
        else deferred++;
        continue;
      }

      // Fetch and verify audio (+ optional lyrics and artwork) through IPFS gateways.
      const blobs: VerifiedBlobRefInput[] = [
        {
          ownerKind: "post_manifest",
          ownerId: row.post_id,
          ownerRev: rev,
          storageKey: manifestBlob.storageKey,
          sha256: manifestBlob.sha256,
          cid: manifestBlob.cid,
          mediaType: "application/json",
          byteLength: manifestBlob.byteLength,
          storagePath: manifestBlob.storagePath,
        },
      ];

      let audioBlob: VerifiedFetchedBlob;
      try {
        audioBlob = await fetchVerifiedIpfsBlob({
          uri: songManifest.audio.uri,
          expectedSha256: songManifest.audio.sha256,
          maxBytes: MAX_AUDIO_BYTES,
          expectedByteLength: songManifest.audio.byteLength,
          egress: input.egress,
          blobStore: input.blobStore,
          ...(input.gatewayOrigins !== undefined ? { gatewayOrigins: input.gatewayOrigins } : {}),
        });
      } catch {
        deferred++;
        continue;
      }

      let audioDurationSamples48k: number;
      try {
        const probed = probeMp3Audio48k(audioBlob.bytes);
        audioDurationSamples48k = probed.samples48k;
      } catch (err) {
        const reason = err instanceof AggregateError ? err.code : "dance_song_audio_unsupported";
        const res = await commitFencedHydration(pool, {
          deploymentId: input.deploymentId,
          expectedReconciliationVersion: fenceVersion,
          expectedBlockHash: row.block_hash,
          expectedTxHash: row.tx_hash,
          expectedLogIndex: row.log_index,
          communityId: row.community_id,
          postId: row.post_id,
          revision: rev,
          hydrationState: "invalid",
          hydrationReason: reason,
        });
        if (res.applied) invalidOrSuppressed++;
        else deferred++;
        continue;
      }

      blobs.push({
        ownerKind: "audio",
        ownerId: row.post_id,
        ownerRev: rev,
        storageKey: audioBlob.storageKey,
        sha256: audioBlob.sha256,
        cid: audioBlob.cid,
        mediaType: "audio/mpeg",
        byteLength: audioBlob.byteLength,
        storagePath: audioBlob.storagePath,
      });

      let auxFailedTransient = false;
      let auxInvalidReason: string | null = null;
      if (songManifest.lyrics !== null) {
        try {
          const lyricsBlob = await fetchVerifiedIpfsBlob({
            uri: songManifest.lyrics.uri,
            expectedSha256: songManifest.lyrics.sha256,
            maxBytes: MAX_AUX_MEDIA_BYTES,
            expectedByteLength: songManifest.lyrics.byteLength,
            egress: input.egress,
            blobStore: input.blobStore,
            ...(input.gatewayOrigins !== undefined ? { gatewayOrigins: input.gatewayOrigins } : {}),
          });
          try {
            parseStrictJson(lyricsBlob.bytes, MAX_AUX_MEDIA_BYTES);
          } catch {
            auxInvalidReason = "lyrics_json_invalid";
          }
          if (auxInvalidReason === null) {
            blobs.push({
              ownerKind: "lyrics",
              ownerId: row.post_id,
              ownerRev: rev,
              storageKey: lyricsBlob.storageKey,
              sha256: lyricsBlob.sha256,
              cid: lyricsBlob.cid,
              mediaType: "application/json",
              byteLength: lyricsBlob.byteLength,
              storagePath: lyricsBlob.storagePath,
            });
          }
        } catch {
          auxFailedTransient = true;
        }
      }
      if (!auxFailedTransient && auxInvalidReason === null && songManifest.artwork !== null) {
        try {
          const artBlob = await fetchVerifiedIpfsBlob({
            uri: songManifest.artwork.uri,
            expectedSha256: songManifest.artwork.sha256,
            maxBytes: MAX_AUX_MEDIA_BYTES,
            expectedByteLength: songManifest.artwork.byteLength,
            egress: input.egress,
            blobStore: input.blobStore,
            ...(input.gatewayOrigins !== undefined ? { gatewayOrigins: input.gatewayOrigins } : {}),
          });
          if (!isJpegBytes(artBlob.bytes)) {
            auxInvalidReason = "artwork_not_jpeg";
          } else {
            blobs.push({
              ownerKind: "artwork",
              ownerId: row.post_id,
              ownerRev: rev,
              storageKey: artBlob.storageKey,
              sha256: artBlob.sha256,
              cid: artBlob.cid,
              mediaType: "image/jpeg",
              byteLength: artBlob.byteLength,
              storagePath: artBlob.storagePath,
            });
          }
        } catch {
          auxFailedTransient = true;
        }
      }

      if (auxFailedTransient) {
        deferred++;
        continue;
      }
      if (auxInvalidReason !== null) {
        const res = await commitFencedHydration(pool, {
          deploymentId: input.deploymentId,
          expectedReconciliationVersion: fenceVersion,
          expectedBlockHash: row.block_hash,
          expectedTxHash: row.tx_hash,
          expectedLogIndex: row.log_index,
          communityId: row.community_id,
          postId: row.post_id,
          revision: rev,
          hydrationState: "invalid",
          hydrationReason: auxInvalidReason,
        });
        if (res.applied) invalidOrSuppressed++;
        else deferred++;
        continue;
      }

      const committed = await commitFencedHydration(pool, {
        deploymentId: input.deploymentId,
        expectedReconciliationVersion: fenceVersion,
        expectedBlockHash: row.block_hash,
        expectedTxHash: row.tx_hash,
        expectedLogIndex: row.log_index,
        communityId: row.community_id,
        postId: row.post_id,
        revision: rev,
        hydrationState: "ok",
        hydrationReason: null,
        schemaName: songManifest.schema,
        rating: songManifest.rating,
        language: songManifest.language,
        originalTitle: songManifest.title,
        rawManifestBytes: Buffer.from(manifestBlob.bytes),
        parsedManifestJson: songManifest.parsedJson,
        audioDurationSamples48k,
        allowsDerivatives: songManifest.allowsDerivatives,
        blobs,
      });
      if (committed.applied) hydrated++;
      else deferred++;
      continue;
    }

    // Video hydration path
    if (rev > 2n) {
      const supRes = await commitFencedHydration(pool, {
        deploymentId: input.deploymentId,
        expectedReconciliationVersion: fenceVersion,
        expectedBlockHash: row.block_hash,
        expectedTxHash: row.tx_hash,
        expectedLogIndex: row.log_index,
        communityId: row.community_id,
        postId: row.post_id,
        revision: rev,
        hydrationState: "suppressed",
        hydrationReason: "unsupported_revision",
      });
      if (supRes.applied) invalidOrSuppressed++;
      else deferred++;
      continue;
    }

    let videoManifestBlob: VerifiedFetchedBlob;
    try {
      videoManifestBlob = await fetchVerifiedIpfsBlob({
        uri: row.manifest_uri,
        expectedSha256: row.manifest_sha256,
        maxBytes: MAX_VIDEO_MANIFEST_BYTES,
        egress: input.egress,
        blobStore: input.blobStore,
        ...(input.gatewayOrigins !== undefined ? { gatewayOrigins: input.gatewayOrigins } : {}),
      });
    } catch {
      deferred++;
      continue;
    }

    let backingFacts: BackingSongFacts | null = null;
    let parsedSongPostId: Hex | null = null;
    let parsedSongRev: bigint | null = null;
    let parsedSongManifestSha: Hex | null = null;
    let parsedSongAudioSha: Hex | null = null;

    if (rev === 1n) {
      try {
        const preliminary = parseStrictJson(videoManifestBlob.bytes, MAX_VIDEO_MANIFEST_BYTES) as Record<
          string,
          unknown
        >;
        const sObj = preliminary.song as Record<string, unknown> | undefined;
        if (
          sObj &&
          typeof sObj.postId === "string" &&
          /^0x[0-9a-f]{64}$/.test(sObj.postId) &&
          typeof sObj.revision === "number" &&
          Number.isSafeInteger(sObj.revision) &&
          sObj.revision >= 1 &&
          typeof sObj.manifestSha256 === "string" &&
          /^0x[0-9a-f]{64}$/.test(sObj.manifestSha256) &&
          typeof sObj.audioSha256 === "string" &&
          /^0x[0-9a-f]{64}$/.test(sObj.audioSha256)
        ) {
          parsedSongPostId = sObj.postId as Hex;
          parsedSongRev = BigInt(sObj.revision);
          parsedSongManifestSha = sObj.manifestSha256 as Hex;
          parsedSongAudioSha = sObj.audioSha256 as Hex;

          const bsRes = await pool.query<{
            displayed_rev: string | null;
            manifest_sha256: Hex;
            rating: string | null;
            allows_derivatives: boolean | null;
            audio_duration_samples_48k: string | null;
            hydration_state: string;
            quarantined: boolean;
            audio_sha256: Hex | null;
          }>(
            `SELECT p.displayed_rev::text AS displayed_rev,
                    pr.manifest_sha256,
                    pr.rating,
                    pr.allows_derivatives,
                    pr.audio_duration_samples_48k::text AS audio_duration_samples_48k,
                    pr.hydration_state,
                    pr.quarantined,
                    (
                      SELECT br.sha256 FROM blob_refs br
                       WHERE br.deployment_id = pr.deployment_id
                         AND br.community_id = pr.community_id
                         AND br.owner_kind = 'audio'
                         AND br.owner_id = pr.post_id
                         AND br.owner_rev = pr.revision
                       LIMIT 1
                    ) AS audio_sha256
               FROM posts p
               JOIN post_revisions pr
                 ON pr.deployment_id = p.deployment_id
                AND pr.community_id = p.community_id
                AND pr.post_id = p.post_id
                AND pr.revision = $4::numeric
              WHERE p.deployment_id = $1
                AND p.community_id = $2
                AND p.post_id = $3
                AND p.kind = 'song'`,
            [input.deploymentId, row.community_id, parsedSongPostId, parsedSongRev.toString()],
          );
          if (bsRes.rowCount === 1) {
            const bs = bsRes.rows[0]!;
            // Wait if backing song is still pending hydration (do not falsely suppress before song hydrates).
            if (bs.hydration_state === "pending") {
              deferred++;
              continue;
            }
            if (bs.audio_sha256 !== null && bs.displayed_rev === parsedSongRev.toString()) {
              backingFacts = {
                communityId: row.community_id,
                postId: parsedSongPostId,
                revision: parsedSongRev,
                manifestSha256: bs.manifest_sha256,
                audioSha256: bs.audio_sha256,
                rating: bs.rating,
                allowsDerivatives: bs.allows_derivatives,
                durationSamples48k:
                  bs.audio_duration_samples_48k !== null ? Number(bs.audio_duration_samples_48k) : null,
                hydrationState: bs.hydration_state,
                quarantined: bs.quarantined,
              };
            }
          }
        }
      } catch {
        // Malformed JSON falls through to parseAndVerifyVideoManifest which suppresses as video_manifest_invalid.
      }
    }

    const verdict = parseAndVerifyVideoManifest(
      videoManifestBlob.bytes,
      {
        chainId,
        postsContract: dep.posts_address,
        communityId: row.community_id,
        postId: row.post_id,
        authorId: row.author_id,
        revision: rev,
        configurationRevision: cfgRev,
        manifestSha256: row.manifest_sha256,
        manifestUri: row.manifest_uri,
      },
      backingFacts,
    );

    if (verdict.kind === "hidden") {
      const hiddenRes = await commitFencedHydration(pool, {
        deploymentId: input.deploymentId,
        expectedReconciliationVersion: fenceVersion,
        expectedBlockHash: row.block_hash,
        expectedTxHash: row.tx_hash,
        expectedLogIndex: row.log_index,
        communityId: row.community_id,
        postId: row.post_id,
        revision: rev,
        hydrationState: "hidden",
        hydrationReason: "confirmed_video_hide",
        schemaName: "pirate.community-video/1",
        rawManifestBytes: Buffer.from(videoManifestBlob.bytes),
        parsedManifestJson: parseStrictJson(videoManifestBlob.bytes, MAX_VIDEO_MANIFEST_BYTES) as Record<
          string,
          unknown
        >,
      });
      if (hiddenRes.applied) hidden++;
      else deferred++;
      continue;
    }

    if (verdict.kind === "suppressed") {
      const supRes = await commitFencedHydration(pool, {
        deploymentId: input.deploymentId,
        expectedReconciliationVersion: fenceVersion,
        expectedBlockHash: row.block_hash,
        expectedTxHash: row.tx_hash,
        expectedLogIndex: row.log_index,
        communityId: row.community_id,
        postId: row.post_id,
        revision: rev,
        hydrationState: "suppressed",
        hydrationReason: verdict.reason,
        backingSongPostId: parsedSongPostId,
        backingSongRev: parsedSongRev,
        backingSongManifestSha256: parsedSongManifestSha,
        backingAudioSha256: parsedSongAudioSha,
      });
      if (supRes.applied) invalidOrSuppressed++;
      else deferred++;
      continue;
    }

    // Verified public revision 1 video: fetch and verify the MP4 blob!
    let mp4Blob: VerifiedFetchedBlob;
    try {
      mp4Blob = await fetchVerifiedIpfsBlob({
        uri: verdict.manifest.video.uri,
        expectedSha256: verdict.manifest.video.sha256,
        maxBytes: MAX_VIDEO_BYTES,
        expectedByteLength: verdict.manifest.video.byteLength,
        egress: input.egress,
        blobStore: input.blobStore,
        ...(input.gatewayOrigins !== undefined ? { gatewayOrigins: input.gatewayOrigins } : {}),
      });
    } catch {
      deferred++;
      continue;
    }

    if (!mayBeMp4Bytes(mp4Blob.bytes)) {
      const invRes = await commitFencedHydration(pool, {
        deploymentId: input.deploymentId,
        expectedReconciliationVersion: fenceVersion,
        expectedBlockHash: row.block_hash,
        expectedTxHash: row.tx_hash,
        expectedLogIndex: row.log_index,
        communityId: row.community_id,
        postId: row.post_id,
        revision: rev,
        hydrationState: "suppressed",
        hydrationReason: "video_mp4_container_invalid",
      });
      if (invRes.applied) invalidOrSuppressed++;
      else deferred++;
      continue;
    }

    const okRes = await commitFencedHydration(pool, {
      deploymentId: input.deploymentId,
      expectedReconciliationVersion: fenceVersion,
      expectedBlockHash: row.block_hash,
      expectedTxHash: row.tx_hash,
      expectedLogIndex: row.log_index,
      communityId: row.community_id,
      postId: row.post_id,
      revision: rev,
      hydrationState: "ok",
      hydrationReason: null,
      schemaName: "pirate.community-video/1",
      rawManifestBytes: Buffer.from(videoManifestBlob.bytes),
      parsedManifestJson: verdict.manifest.parsedJson,
      backingSongPostId: verdict.manifest.song.postId,
      backingSongRev: verdict.manifest.song.revision,
      backingSongManifestSha256: verdict.manifest.song.manifestSha256,
      backingAudioSha256: verdict.manifest.song.audioSha256,
      blobs: [
        {
          ownerKind: "post_manifest",
          ownerId: row.post_id,
          ownerRev: rev,
          storageKey: videoManifestBlob.storageKey,
          sha256: videoManifestBlob.sha256,
          cid: videoManifestBlob.cid,
          mediaType: "application/json",
          byteLength: videoManifestBlob.byteLength,
          storagePath: videoManifestBlob.storagePath,
        },
        {
          ownerKind: "video",
          ownerId: row.post_id,
          ownerRev: rev,
          storageKey: mp4Blob.storageKey,
          sha256: mp4Blob.sha256,
          cid: mp4Blob.cid,
          mediaType: "video/mp4",
          byteLength: mp4Blob.byteLength,
          storagePath: mp4Blob.storagePath,
        },
      ],
    });
    if (okRes.applied) hydrated++;
    else deferred++;
  }

  return { hydrated, hidden, invalidOrSuppressed, deferred };
}
