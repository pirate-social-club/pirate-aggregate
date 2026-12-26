// Verifier & IPFS hydrator worker (SPEC.md Sections 2 and 6):
// - Race-free content-addressed blob storage (never rewrites verified cache hits;
//   atomic temp+rename writes on cache miss or repair — Finding 21);
// - Separates deterministic manifest validation failures from retryable IPFS/backup/DB
//   errors so operational failures never invalidate valid configs (Finding 15);
// - Separates immutable video rev 1 verification from live backing-song availability so
//   transient policy gaps or song repairs recover automatically with zero video fallback (Finding 16);
// - Fair round-robin scheduling across communities with retry backoff and SPEC line 817
//   song 'missing' recovery for earlier validated editions (Finding 17);
// - Separates optional song artwork failures from core song hydration (Finding 19);
// - Enforces bounded structural JPEG/PNG/WebP/MP4 validation and pixel dimension caps (Finding 20).

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { decodeDirectoryConfigurationPublishedLog } from "../core/deployments.ts";
import { AggregateError, insist, parseStrictJson } from "../core/identity.ts";
import {
  MAX_AUDIO_BYTES,
  MAX_AUX_MEDIA_BYTES,
  MAX_CONFIG_MANIFEST_BYTES,
  MAX_POST_MANIFEST_BYTES,
  MAX_VIDEO_BYTES,
  MAX_VIDEO_MANIFEST_BYTES,
  parseAndVerifyConfigManifest,
  parseAndVerifySongManifest,
  parseAndVerifyVideoManifestImmutable,
  probeMp3Audio48k,
  verifyIpfsBytes,
  verifyIpfsUri,
} from "../core/manifests.ts";
import { validateImageBytes, validateMp4Bytes } from "../core/media-probe.ts";
import {
  commitFencedConfigHydration,
  commitFencedHydration,
  deferConfigHydrationRetry,
  deferPostHydrationRetry,
  type PgPool,
  type VerifiedBlobRefInput,
} from "../db/store.ts";
import type { EgressClient } from "../net/egress.ts";

export const DEFAULT_IPFS_GATEWAY_ORIGINS = [
  "https://ipfs.filebase.io",
  "https://gateway.pinata.cloud",
] as const;

let singleSlotPreferVideo = false;

export interface BlobStorageAdapter {
  pathOf(storageKey: string): string;
  get(storageKey: string, maxBytes?: number, expectedLength?: number): Promise<Uint8Array | null>;
  put(storageKey: string, bytes: Uint8Array): Promise<string>;
}

/** In-memory content-addressed blob storage for deterministic tests and ephemeral caches. */
export function createMemoryBlobStorage(): BlobStorageAdapter {
  const store = new Map<string, Uint8Array>();
  return {
    pathOf(storageKey) {
      return `mem://${storageKey}`;
    },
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

/**
 * Local filesystem content-addressed blob storage (two-char shard prefix under rootDir)
 * publishing new or repaired files atomically via unique temp file + rename (Finding 21).
 */
export function createFileBlobStorage(rootDir: string): BlobStorageAdapter {
  const resolvePath = (storageKey: string): { readonly dir: string; readonly path: string } => {
    insist(/^0x[0-9a-f]{64}$/.test(storageKey), "invalid_storage_key");
    const hex = storageKey.slice(2);
    const dir = join(rootDir, hex.slice(0, 2));
    return { dir, path: join(dir, hex) };
  };
  return {
    pathOf(storageKey) {
      return resolvePath(storageKey).path;
    },
    async get(storageKey, maxBytes = MAX_VIDEO_BYTES, expectedLength) {
      const { dir, path } = resolvePath(storageKey);
      if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_VIDEO_BYTES) return null;
      try {
        // The configured root is trusted. Reject symlink shards, links at the
        // leaf and non-files. Never read a growing file to unbounded EOF.
        if (!(await lstat(dir)).isDirectory()) return null;
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes ||
              (expectedLength !== undefined && stat.size !== expectedLength)) return null;
          const bytes = new Uint8Array(stat.size);
          let offset = 0;
          while (offset < bytes.length) {
            const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
            if (!bytesRead) return null;
            offset += bytesRead;
          }
          return (await file.stat()).size === bytes.length ? bytes : null;
        } finally {
          await file.close();
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
    },
    async put(storageKey, bytes) {
      const { dir, path } = resolvePath(storageKey);
      await mkdir(dir, { recursive: true });
      const tmpPath = `${path}.tmp.${process.pid}.${randomUUID()}`;
      try {
        await writeFile(tmpPath, bytes, { flag: "wx" });
        await rename(tmpPath, path);
        return path;
      } catch (error) {
        await unlink(tmpPath).catch(() => {});
        throw error;
      }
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
 * and on gateway downloads (SPEC.md:820), WITHOUT rewriting verified files on cache hit (Finding 21).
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

  // 1. Check content-addressed cache; ALWAYS re-verify digest + length + CID root on hit,
  //    and reuse existing verified path without rewriting the file!
  const cached = await input.blobStore.get(storageKey, input.maxBytes, input.expectedByteLength);
  if (cached !== null) {
    try {
      const checked = await verifyIpfsBytes({
        uri: input.uri,
        expectedSha256: input.expectedSha256,
        bytes: cached,
        maxBytes: input.maxBytes,
        ...(input.expectedByteLength !== undefined ? { expectedByteLength: input.expectedByteLength } : {}),
      });
      return {
        bytes: cached,
        cid: checked.cid,
        sha256: checked.sha256,
        byteLength: checked.byteLength,
        storageKey,
        storagePath: input.blobStore.pathOf(storageKey),
        fromCache: true,
      };
    } catch {
      // Corrupt cache entry is never trusted; fall through to gateways and atomically replace.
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

export interface HydrateConfigsResult {
  readonly hydrated: number;
  readonly invalid: number;
  readonly deferred: number;
}

/**
 * Fair round-robin per-community config manifest hydrator (Findings 15, 17, 18):
 * - Selects ready missing config revisions (retry_after_ms <= nowMs) rotating fairly
 *   across communities (rn ASC, last_hydration_attempt_at ASC NULLS FIRST, community_id ASC);
 * - Separates deterministic parseAndVerifyConfigManifest failures (validationState='invalid')
 *   from transient IPFS, off-host backup, or DB failures (deferConfigHydrationRetry).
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
    readonly clock?: () => number;
    readonly nowMs?: number;
    readonly retryBackoffMs?: number;
  },
): Promise<HydrateConfigsResult> {
  const clock = input.clock ?? (input.nowMs !== undefined ? () => input.nowMs! : () => Date.now());
  const nowMs = clock();
  const retryBackoffMs = input.retryBackoffMs ?? 15_000;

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
              cr.last_hydration_attempt_at,
              rl.topic0,
              rl.topics_json,
              rl.data_hex,
              ROW_NUMBER() OVER (
                PARTITION BY cr.community_id
                ORDER BY cr.last_hydration_attempt_at ASC NULLS FIRST, cr.config_revision ASC
              ) AS rn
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
          AND cr.retry_after_ms <= $5
     )
     SELECT community_id, community_key, installation_id, config_revision,
            block_number, block_hash, tx_hash, log_index, publisher, controller,
            origin_sha256, manifest_uri, manifest_sha256, topic0, topics_json, data_hex
       FROM ranked
      WHERE rn <= $3
      ORDER BY last_hydration_attempt_at ASC NULLS FIRST, rn ASC, community_id ASC, config_revision::numeric ASC
      LIMIT $4`,
    [input.deploymentId, dep.directory_address, maxPerCommunity, limit, nowMs],
  );

  let hydrated = 0;
  let invalid = 0;
  let deferred = 0;

  for (const row of pendingRes.rows) {
    const cfgRev = BigInt(row.config_revision);
    const deferCfg = async (lastError: string): Promise<void> => {
      await deferConfigHydrationRetry(pool, {
        deploymentId: input.deploymentId,
        expectedReconciliationVersion: fenceVersion,
        expectedBlockHash: row.block_hash,
        expectedTxHash: row.tx_hash,
        expectedLogIndex: row.log_index,
        communityId: row.community_id,
        configRevision: cfgRev,
        retryAfterMs: clock() + retryBackoffMs,
        lastError,
      }).catch(() => {});
      deferred++;
    };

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
      await deferCfg("public_ipfs_unavailable");
      continue;
    }

    let decodedLog;
    try {
      decodedLog = decodeDirectoryConfigurationPublishedLog({
        topic0: row.topic0,
        topicsJson: row.topics_json,
        dataHex: row.data_hex,
      });
    } catch {
      await deferCfg("config_log_decode_error");
      continue;
    }

    // Deterministic validation ONLY (strictly isolated from backup and DB writes — Finding 15).
    let verified;
    let parsedJson: Record<string, unknown>;
    try {
      verified = parseAndVerifyConfigManifest(fetched.bytes, {
        chainId,
        directoryAddress: dep.directory_address,
        postsAddress: dep.posts_address,
        communityId: row.community_id,
        communityKey: row.community_key,
        installationId: row.installation_id,
        configRevision: cfgRev,
        controller: decodedLog.controller,
        publisher: decodedLog.publisher,
        operatorPayments: decodedLog.operatorPayments,
        learningRecords: decodedLog.learningRecords,
        originSha256: row.origin_sha256,
        manifestSha256: row.manifest_sha256,
        eventBlockNumber: BigInt(row.block_number),
      });
      parsedJson = parseStrictJson(verified.rawCanonicalJson, MAX_CONFIG_MANIFEST_BYTES) as Record<
        string,
        unknown
      >;
    } catch {
      try {
        const invRes = await commitFencedConfigHydration(pool, {
          deploymentId: input.deploymentId,
          expectedReconciliationVersion: fenceVersion,
          expectedBlockHash: row.block_hash,
          expectedTxHash: row.tx_hash,
          expectedLogIndex: row.log_index,
          communityId: row.community_id,
          configRevision: cfgRev,
          rawManifestBytes: fetched.bytes,
          validationState: "invalid",
          revocations: [],
        });
        if (invRes.applied) invalid++;
        else await deferCfg("config_invalid_commit_fenced");
      } catch {
        await deferCfg("config_invalid_commit_transient_error");
      }
      continue;
    }

    // Off-host permanent backup is operational: transient failure defers without invalidating!
    if (input.backupConfigManifest) {
      try {
        await input.backupConfigManifest({
          deploymentId: input.deploymentId,
          communityId: row.community_id,
          configRevision: cfgRev,
          manifestSha256: row.manifest_sha256,
          cid: fetched.cid,
          rawBytes: fetched.bytes,
        });
      } catch {
        await deferCfg("config_backup_unavailable");
        continue;
      }
    }

    // Fenced positive commit is operational: transient DB failure defers without invalidating!
    try {
      const commitRes = await commitFencedConfigHydration(pool, {
        deploymentId: input.deploymentId,
        expectedReconciliationVersion: fenceVersion,
        expectedBlockHash: row.block_hash,
        expectedTxHash: row.tx_hash,
        expectedLogIndex: row.log_index,
        communityId: row.community_id,
        configRevision: cfgRev,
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
          ownerRev: cfgRev,
          storageKey: fetched.storageKey,
          sha256: fetched.sha256,
          cid: fetched.cid,
          mediaType: "application/json",
          byteLength: fetched.byteLength,
          storagePath: fetched.storagePath,
          pinnedPermanent: true,
        },
      });
      if (commitRes.applied && commitRes.validationState === "ok") {
        hydrated++;
      } else if (commitRes.applied && commitRes.validationState === "invalid") {
        invalid++;
      } else {
        await deferCfg("config_commit_fenced");
      }
    } catch (error) {
      const errCode = error instanceof AggregateError ? error.code : "config_commit_transient_error";
      await deferCfg(errCode);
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

export function extractIssuingPolicy(parsedConfig: unknown): {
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
 * Fair round-robin per-community post manifest & media hydrator (Findings 16, 17, 19, 20):
 * - Songs: validates /1../4 against issuing config policy, verifies audio & optional lyrics
 *   IPFS blobs, probes MP3 into 48 kHz samples; optional IPFS artwork failure NEVER blocks
 *   or invalidates the song (local covers are fetched separately via pollSongArtwork);
 *   unavailable newest song bytes mark 'missing' with retry backoff so SPEC line 817 can
 *   select an earlier validated edition while continuing to retry.
 * - Videos: rev > 2 suppresses immediately; rev 2 validates exact hidden manifest;
 *   rev 1 validates immutable video manifest + structural MP4 container + dimensions and
 *   commits 'ok' with full backing-song reference + clip bounds so live recomputePostEditionSelectionInTx
 *   evaluates transient backing-song availability and recovers cleanly on policy repair!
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
    readonly clock?: () => number;
    readonly nowMs?: number;
    readonly retryBackoffMs?: number;
  },
): Promise<HydratePostsResult> {
  const clock = input.clock ?? (input.nowMs !== undefined ? () => input.nowMs! : () => Date.now());
  const nowMs = clock();
  const retryBackoffMs = input.retryBackoffMs ?? 15_000;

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

  // Non-starving fair scheduling (PR2-R2 #14):
  // 1) Rank due work by last_hydration_attempt_at ASC NULLS FIRST BEFORE applying per-community caps
  //    so a permanently missing prefix never excludes later untouched work on slow passes;
  // 2) Fetch up to `limit` due songs and `limit` due videos separately, then interleave with reserved
  //    progress for BOTH kinds (songs first, reserving at least 25% of slots for due videos) so 64
  //    first-ranked songs across communities never starve an untouched video indefinitely.
  interface PendingPostRow {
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
    attempt_ms: string | null;
    cfg_validation_state: string;
    cfg_parsed_json: unknown;
  }
  const selectKindDue = async (kind: "song" | "video"): Promise<PendingPostRow[]> => {
    const res = await pool.query<PendingPostRow>(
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
                pr.last_hydration_attempt_at,
                (EXTRACT(EPOCH FROM pr.last_hydration_attempt_at) * 1000)::bigint::text AS attempt_ms,
                cr.validation_state AS cfg_validation_state,
                cr.parsed_manifest_json AS cfg_parsed_json,
                ROW_NUMBER() OVER (
                  PARTITION BY pr.community_id
                  ORDER BY pr.last_hydration_attempt_at ASC NULLS FIRST, pr.block_number ASC, pr.revision ASC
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
            AND p.kind = $5
            AND pr.hydration_state IN ('pending', 'missing')
            AND pr.retry_after_ms <= $4
            AND (p.kind = 'video' OR cr.validation_state = 'ok')
       )
       SELECT community_id, post_id, author_id, kind, revision, config_revision,
              block_hash, tx_hash, log_index, manifest_uri, manifest_sha256,
              attempt_ms, cfg_validation_state, cfg_parsed_json
         FROM ranked
        WHERE rn <= $2
        ORDER BY last_hydration_attempt_at ASC NULLS FIRST, rn ASC, community_id ASC, revision::numeric ASC
        LIMIT $3`,
      [input.deploymentId, maxPerCommunity, limit, nowMs, kind],
    );
    return res.rows;
  };
  const [dueSongs, dueVideos] = await Promise.all([selectKindDue("song"), selectKindDue("video")]);

  // Enforce a strict COMBINED per-community cap (songs + videos <= maxPerCommunity) AND
  // fair cross-kind progress even when limit = 1 (rotating single-slot preference when both
  // kinds have ready work, and reserving >= 25% of slots for due videos when limit >= 2) (PR2-R3 #12).
  const perCommCount = new Map<string, number>();
  const selectedIds = new Set<string>();
  const selectedRows: PendingPostRow[] = [];
  const trySelect = (row: PendingPostRow): boolean => {
    if (selectedRows.length >= limit) return false;
    const key = `${row.community_id}:${row.post_id}:${row.revision}`;
    if (selectedIds.has(key)) return false;
    const cur = perCommCount.get(row.community_id) ?? 0;
    if (cur >= maxPerCommunity) return false;
    selectedIds.add(key);
    perCommCount.set(row.community_id, cur + 1);
    selectedRows.push(row);
    return true;
  };

  const preferVideo = singleSlotPreferVideo;
  if (dueSongs.length && dueVideos.length && (limit === 1 || maxPerCommunity === 1)) {
    singleSlotPreferVideo = !singleSlotPreferVideo;
  }
  const videoFirst = (song: PendingPostRow, video: PendingPostRow): boolean => {
    const songMs = song.attempt_ms === null ? -Infinity : Number(song.attempt_ms);
    const videoMs = video.attempt_ms === null ? -Infinity : Number(video.attempt_ms);
    return songMs === videoMs ? preferVideo : videoMs < songMs;
  };
  if (limit === 1 && dueSongs.length && dueVideos.length) {
    trySelect(videoFirst(dueSongs[0]!, dueVideos[0]!) ? dueVideos[0]! : dueSongs[0]!);
  } else {
    const songsByCommunity = new Map<string, PendingPostRow>();
    for (const song of dueSongs) {
      if (!songsByCommunity.has(song.community_id)) songsByCommunity.set(song.community_id, song);
    }
    // Share the community cap before filling spare slots. A global video
    // reservation of 16 must never consume a mixed community's entire cap.
    const reservedVideoQuota = Math.max(1, Math.floor(limit / 4));
    let pickedVideos = 0;
    for (const video of dueVideos) {
      if (pickedVideos >= reservedVideoQuota) break;
      const song = songsByCommunity.get(video.community_id);
      if (song) {
        if (maxPerCommunity === 1 && !videoFirst(song, video)) continue;
        if ((perCommCount.get(video.community_id) ?? 0) >= Math.ceil(maxPerCommunity / 2)) continue;
      }
      if (trySelect(video)) pickedVideos++;
    }
    for (const song of dueSongs) trySelect(song);
    for (const video of dueVideos) trySelect(video);
  }

  let hydrated = 0;
  let hidden = 0;
  let invalidOrSuppressed = 0;
  let deferred = 0;

  for (const row of selectedRows) {
    const rev = BigInt(row.revision);
    const cfgRev = BigInt(row.config_revision);

    const deferPost = async (lastError: string): Promise<void> => {
      await deferPostHydrationRetry(pool, {
        deploymentId: input.deploymentId,
        expectedReconciliationVersion: fenceVersion,
        expectedBlockHash: row.block_hash,
        expectedTxHash: row.tx_hash,
        expectedLogIndex: row.log_index,
        communityId: row.community_id,
        postId: row.post_id,
        revision: rev,
        retryAfterMs: clock() + retryBackoffMs,
        lastError,
      }).catch(() => {});
      deferred++;
    };

    const commitPostIsolated = async (
      payload: Parameters<typeof commitFencedHydration>[1],
      onApplied: () => void,
    ): Promise<void> => {
      try {
        const res = await commitFencedHydration(pool, payload);
        if (res.applied) onApplied();
        else await deferPost("post_commit_fenced");
      } catch (err) {
        const code = err instanceof AggregateError ? err.code : "post_commit_transient_error";
        await deferPost(code);
      }
    };

    if (row.kind === "song") {
      if (row.cfg_validation_state !== "ok") {
        await deferPost("issuing_config_pending");
        continue;
      }
      const issuingPolicy = extractIssuingPolicy(row.cfg_parsed_json);
      if (issuingPolicy === null) {
        await deferPost("issuing_config_policy_missing");
        continue;
      }

      const markSongMissing = async (reason: string) => {
        try {
          const res = await commitFencedHydration(pool, {
            deploymentId: input.deploymentId,
            expectedReconciliationVersion: fenceVersion,
            expectedBlockHash: row.block_hash,
            expectedTxHash: row.tx_hash,
            expectedLogIndex: row.log_index,
            communityId: row.community_id,
            postId: row.post_id,
            revision: rev,
            hydrationState: "missing",
            hydrationReason: reason,
            retryAfterMs: clock() + retryBackoffMs,
          });
          if (!res.applied) {
            await deferPost(reason);
          } else {
            deferred++;
          }
        } catch {
          await deferPost(reason);
        }
      };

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
        await markSongMissing("song_manifest_unavailable");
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
        await commitPostIsolated(
          {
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
          },
          () => {
            invalidOrSuppressed++;
          },
        );
        continue;
      }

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
        await markSongMissing("song_audio_unavailable");
        continue;
      }

      let audioDurationSamples48k: number;
      try {
        const probed = probeMp3Audio48k(audioBlob.bytes);
        audioDurationSamples48k = probed.samples48k;
      } catch (err) {
        const reason = err instanceof AggregateError ? err.code : "dance_song_audio_unsupported";
        await commitPostIsolated(
          {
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
          },
          () => {
            invalidOrSuppressed++;
          },
        );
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

      if (songManifest.lyrics !== null) {
        let lyricsBlob: VerifiedFetchedBlob;
        try {
          lyricsBlob = await fetchVerifiedIpfsBlob({
            uri: songManifest.lyrics.uri,
            expectedSha256: songManifest.lyrics.sha256,
            maxBytes: MAX_AUX_MEDIA_BYTES,
            expectedByteLength: songManifest.lyrics.byteLength,
            egress: input.egress,
            blobStore: input.blobStore,
            ...(input.gatewayOrigins !== undefined ? { gatewayOrigins: input.gatewayOrigins } : {}),
          });
        } catch {
          await markSongMissing("song_lyrics_unavailable");
          continue;
        }
        try {
          parseStrictJson(lyricsBlob.bytes, MAX_AUX_MEDIA_BYTES);
        } catch {
          await commitPostIsolated(
            {
              deploymentId: input.deploymentId,
              expectedReconciliationVersion: fenceVersion,
              expectedBlockHash: row.block_hash,
              expectedTxHash: row.tx_hash,
              expectedLogIndex: row.log_index,
              communityId: row.community_id,
              postId: row.post_id,
              revision: rev,
              hydrationState: "invalid",
              hydrationReason: "lyrics_json_invalid",
            },
            () => {
              invalidOrSuppressed++;
            },
          );
          continue;
        }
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

      // Optional embedded IPFS artwork (/1../2): unavailable or corrupt optional cover NEVER
      // blocks or invalidates the core song; omit unverified artwork cleanly (Finding 19 & 20).
      if (songManifest.artwork !== null) {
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
          validateImageBytes(artBlob.bytes, { allowedTypes: ["image/jpeg"] });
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
        } catch {
          // Omit unavailable/invalid optional artwork; core song still hydrates cleanly.
        }
      }

      await commitPostIsolated(
        {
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
        },
        () => {
          hydrated++;
        },
      );
      continue;
    }

    // Video hydration path (Finding 16 & 20):
    if (rev > 2n) {
      await commitPostIsolated(
        {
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
        },
        () => {
          invalidOrSuppressed++;
        },
      );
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
      await deferPost("video_manifest_unavailable");
      continue;
    }

    const immutableVerdict = parseAndVerifyVideoManifestImmutable(videoManifestBlob.bytes, {
      chainId,
      postsContract: dep.posts_address,
      communityId: row.community_id,
      postId: row.post_id,
      authorId: row.author_id,
      revision: rev,
      configurationRevision: cfgRev,
      manifestSha256: row.manifest_sha256,
      manifestUri: row.manifest_uri,
    });

    if (immutableVerdict.kind === "hidden") {
      await commitPostIsolated(
        {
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
        },
        () => {
          hidden++;
        },
      );
      continue;
    }

    if (immutableVerdict.kind === "suppressed") {
      await commitPostIsolated(
        {
          deploymentId: input.deploymentId,
          expectedReconciliationVersion: fenceVersion,
          expectedBlockHash: row.block_hash,
          expectedTxHash: row.tx_hash,
          expectedLogIndex: row.log_index,
          communityId: row.community_id,
          postId: row.post_id,
          revision: rev,
          hydrationState: "suppressed",
          hydrationReason: immutableVerdict.reason,
        },
        () => {
          invalidOrSuppressed++;
        },
      );
      continue;
    }

    // Verified immutable revision 1 video: fetch and structurally validate MP4 container + dimensions!
    let mp4Blob: VerifiedFetchedBlob;
    try {
      mp4Blob = await fetchVerifiedIpfsBlob({
        uri: immutableVerdict.manifest.video.uri,
        expectedSha256: immutableVerdict.manifest.video.sha256,
        maxBytes: MAX_VIDEO_BYTES,
        expectedByteLength: immutableVerdict.manifest.video.byteLength,
        egress: input.egress,
        blobStore: input.blobStore,
        ...(input.gatewayOrigins !== undefined ? { gatewayOrigins: input.gatewayOrigins } : {}),
      });
    } catch {
      await deferPost("video_mp4_unavailable");
      continue;
    }

    try {
      validateMp4Bytes(mp4Blob.bytes);
    } catch (err) {
      const reason = err instanceof AggregateError ? err.code : "video_mp4_container_invalid";
      await commitPostIsolated(
        {
          deploymentId: input.deploymentId,
          expectedReconciliationVersion: fenceVersion,
          expectedBlockHash: row.block_hash,
          expectedTxHash: row.tx_hash,
          expectedLogIndex: row.log_index,
          communityId: row.community_id,
          postId: row.post_id,
          revision: rev,
          hydrationState: "suppressed",
          hydrationReason: reason,
        },
        () => {
          invalidOrSuppressed++;
        },
      );
      continue;
    }

    // Persist verified immutable video revision with complete backing-song reference & clip bounds.
    // Live visibility (posts.displayed_rev) is evaluated dynamically by recomputePostEditionSelectionInTx
    // against live backing-song state, so transient policy gaps suppress and recover cleanly (Finding 16)!
    await commitPostIsolated(
      {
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
        parsedManifestJson: immutableVerdict.manifest.parsedJson,
        backingSongPostId: immutableVerdict.manifest.song.postId,
        backingSongRev: immutableVerdict.manifest.song.revision,
        backingSongManifestSha256: immutableVerdict.manifest.song.manifestSha256,
        backingAudioSha256: immutableVerdict.manifest.song.audioSha256,
        backingStartSample: immutableVerdict.manifest.song.startSample,
        backingDurationSamples: immutableVerdict.manifest.song.durationSamples,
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
      },
      () => {
        hydrated++;
      },
    );
  }

  return { hydrated, hidden, invalidOrSuppressed, deferred };
}
