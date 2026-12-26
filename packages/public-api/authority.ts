import { readFileSync } from "node:fs";
import type { QueryResultRow } from "pg";
import { parseDeploymentRegistry } from "../core/deployments.ts";
import { communityIdFor } from "../core/chain-abi.ts";
import {
  buildCommunityUrl, evaluateCommunityEligibility, evaluateDeploymentFreshness,
  type DeploymentFreshnessState, type ProofAuthorityState,
} from "../core/eligibility.ts";
import {
  normalizePublicReportUrl, requireBytes32, requireExactKeys, requireNonZeroBytes32,
  requireUint64String, requireUuidV4, sha256Hex,
} from "../core/identity.ts";
import { SCANNER_RESUME_PREFIX, type PgClient } from "../db/store.ts";
import { deploymentId, parseCommunity, parseDeployments, parseHealth,
  type Community, type Health, type FreezeReason } from "./contract.ts";
import { batches, Capacity, maxMembers, type Head } from "./windows.ts";

const registry = parseDeploymentRegistry(readFileSync(new URL("../../config/deployments.v1.json", import.meta.url)));
export const deployments = parseDeployments({ deployments: registry.deployments.map(
  ({deploymentId, chainId, enabled, networkLabel, isTestnet}) =>
    ({deploymentId, chainId, enabled, networkLabel, isTestnet})) });
const [active] = registry.deployments;
if (!active.enabled) throw new Error("Missing testnet pins");
export const pins = active;
export const scope = { deploymentId, chainId: 6343, isTestnet: true } as const;
const ceiling = 2147483647;
export const emptyCounts = () => ({ fresh: 0, stale: 0, bare: 0 });

function matchesPins(d: QueryResultRow) {
  return Number(d.chain_id) === pins.chainId && d.is_testnet === true &&
    d.genesis_hash === pins.genesisHash && d.directory_address === pins.directory.address &&
    d.posts_address === pins.posts.address && d.directory_start_block === String(pins.directory.deploymentBlock) &&
    d.posts_start_block === String(pins.posts.deploymentBlock) &&
    d.directory_runtime_hash === pins.directory.runtimeHash && d.posts_runtime_hash === pins.posts.runtimeHash &&
    d.directory_abi_sha256 === pins.directory.abiSha256;
}

const pinFailures = new Set([
  "deployment_pin_mismatch", "chain_id_mismatch", "genesis_hash_mismatch", "directory_abi_mismatch",
  "directory_runtime_mismatch", "posts_runtime_mismatch", "posts_directory_mismatch",
  "directory_code_before_start", "posts_code_before_start", "safe_block_before_deployment",
  "safe_below_admitted_start",
]);
const historyFailures = new Set([
  "safe_anchor_walk_limit_exceeded", "scan_log_header_mismatch", "duplicate_scanned_log",
  "reverted_tx_log_rejected", "invalid_log_encoding", "invalid_log_topics", "pruned_4444",
]);
const reconciliationFailures = new Set([
  "safe_head_changed_during_scan", "safe_head_changed_during_publish", "safe_head_changed_during_recovery",
  "served_head_changed_during_recovery", "onchain_state_reconciliation_failed",
  "onchain_state_reconciliation_mismatch", "scan_parent_mismatch", "safe_header_not_canonical",
  "safe_ahead_of_scanned", "backward_publication_rejected", "conflicting_proof_baseline",
  "scan_batch_header_gap", "scan_batch_parent_mismatch", "scan_batch_start_mismatch",
  "scan_header_conflict", "scan_log_conflict", "ancestor_header_missing", "ancestor_header_mismatch",
]);

function reason(stored: string): FreezeReason {
  const code = stored.startsWith(SCANNER_RESUME_PREFIX) ? stored.slice(SCANNER_RESUME_PREFIX.length) : stored;
  if (pinFailures.has(code)) return "pins";
  if (historyFailures.has(code) || /^(history_|dual_source_|rpc_|receipt_|log_|stale_safe_anchor)/.test(code)) return "history";
  // A replacement at the pinned height requires reconciliation even when the head is recent.
  if (reconciliationFailures.has(code) ||
      /^(chain_reorg|reorg|recovery|reconciliation|rollback|scan_range|canonical_)/.test(code)) return "reconciliation";
  if (/^(tip_watcher|watcher|safe_head|stale_head|stale_safe_head|stale_watcher_|freshness|clock)/.test(code)) return "freshness";
  return "other";
}

function age(now: number, then: number) {
  return Number.isSafeInteger(then) && then > 0 && then <= now ?
    Math.min(ceiling, Math.floor((now - then) / 1000)) : null;
}

export function frozenHealth(freezeReason: FreezeReason): Health {
  return parseHealth({ ...scope, servedBlock: null, servedBlockHash: null, reconciledBlock: null,
    scannedBlock: null, blockAgeSeconds: null, watcherAgeSeconds: null, frozen: true,
    freezeReason, communityCounts: emptyCounts() }, deploymentId);
}

export type Authority = Head & {
  deployment: DeploymentFreshnessState;
  web2: ProofAuthorityState;
  hns: ProofAuthorityState;
  grantSpan: number;
};

export async function authority(client: PgClient, now: number): Promise<{health: Health; head?: Authority}> {
  const { rows: [d] } = await client.query(`
    SELECT d.*, floor(extract(epoch FROM t.last_ok_at)*1000) AS watcher_ms,
      EXISTS (SELECT FROM block_headers b WHERE b.deployment_id=d.deployment_id AND b.canonical
        AND b.block_hash=d.served_block_hash AND b.block_number=d.served_block
        AND b.block_timestamp=d.served_block_ts) AS anchored,
      EXISTS (SELECT FROM adverse_holds h WHERE h.deployment_id=d.deployment_id
        AND h.scope_kind='deployment' AND h.cleared_at IS NULL) AS held
    FROM deployments d LEFT JOIN tip_watcher_state t USING(deployment_id)
    WHERE d.deployment_id=$1`, [deploymentId]);
  if (!d) return { health: frozenHealth("other") };

  const deployment: DeploymentFreshnessState = {
    enabled: d.enabled, frozen: d.freeze_reason !== null || d.held,
    servedBlockTsSec: Number(d.served_block_ts), tipWatcherLastOkAtMs: Number(d.watcher_ms),
    maxSafeAgeSeconds: d.max_safe_age_seconds, maxWatcherStaleSeconds: d.max_watcher_stale_seconds,
  };
  const blockAgeSeconds = age(now, deployment.servedBlockTsSec * 1000);
  const watcherAgeSeconds = age(now, deployment.tipWatcherLastOkAtMs);
  const fresh = evaluateDeploymentFreshness(deployment, now);
  const deadlineMs = Math.min(fresh.deadlineMs, now + 30000);
  const authorities = await client.query(`SELECT proof_type,generation,invalidated_at
    FROM proof_authorities WHERE deployment_id=$1 AND generation >= 1
      AND block_number <= $2 AND invalidated_at BETWEEN 0 AND $3`,
    [deploymentId, d.served_block, Math.floor(now / 1000)]);
  const read = (type: string) => {
    const a = authorities.rows.find(r => r.proof_type === type);
    return a && { generation: requireUint64String(a.generation), invalidatedAtSec: Number(a.invalidated_at) };
  };
  const web2 = read("web2"), hns = read("hns");
  let freezeReason: FreezeReason | null = null;
  if (!matchesPins(d)) freezeReason = "pins";
  else if (d.freeze_reason !== null) freezeReason = reason(d.freeze_reason);
  else if (!d.enabled || d.held) freezeReason = "other";
  else if (blockAgeSeconds === null || watcherAgeSeconds === null || !fresh.ok || deadlineMs <= now ||
    d.max_local_grant_seconds < 1 || d.max_local_grant_seconds > pins.maxLocalGrantAgeSeconds) freezeReason = "freshness";
  else if (!d.anchored) freezeReason = "reconciliation";
  else if (!web2 || !hns) freezeReason = "other";
  const health = parseHealth({ ...scope, servedBlock: blockAgeSeconds === null ? null : d.served_block,
    servedBlockHash: blockAgeSeconds === null ? null : d.served_block_hash,
    reconciledBlock: d.reconciled_block, scannedBlock: d.scanned_block,
    blockAgeSeconds, watcherAgeSeconds, frozen: freezeReason !== null, freezeReason,
    communityCounts: emptyCounts() }, deploymentId);
  if (freezeReason || !web2 || !hns) return { health };
  return { health, head: {
    deployment, web2, hns, grantSpan: d.max_local_grant_seconds * 1000,
    reconciliation: d.reconciliation_version, projection: d.projection_version,
    snapshot: { blockNumber: d.served_block, blockHash: d.served_block_hash,
      blockTimestampSec: deployment.servedBlockTsSec, evaluatedAtMs: now, deadlineMs },
  }};
}

const directorySql = `
  SELECT c.*, s.generation,s.issued_at_ms,s.grant_expires_at_ms,s.display_json,s.features_json,
    floor(extract(epoch FROM s.last_ok_at)*1000) AS receipt_ms,
    (SELECT min(b.sha256) FROM public_media_refs b WHERE b.deployment_id=c.deployment_id
      AND b.community_id=c.community_id AND b.owner_kind='community_avatar' HAVING count(*)=1) AS avatar,
    (SELECT min(b.sha256) FROM public_media_refs b WHERE b.deployment_id=c.deployment_id
      AND b.community_id=c.community_id AND b.owner_kind='community_cover' HAVING count(*)=1) AS cover,
    EXISTS (SELECT FROM adverse_holds h WHERE h.deployment_id=c.deployment_id
      AND h.cleared_at IS NULL AND h.scope_kind='community' AND h.community_id=c.community_id) AS held,
    ARRAY(SELECT h.proof_type FROM adverse_holds h WHERE h.deployment_id=c.deployment_id
      AND h.scope_kind='proof_type' AND h.cleared_at IS NULL
      AND (h.community_id IS NULL OR h.community_id=c.community_id)) AS blocked,
    ARRAY(SELECT m.action FROM moderation_overrides m WHERE m.deployment_id=c.deployment_id
      AND m.community_id=c.community_id AND m.cleared_at IS NULL AND m.scope_kind='community') AS actions,
    (SELECT count(*)=c.config_revision AND min(r.config_revision)=1
      AND bool_and(r.validation_state='ok' AND r.raw_manifest_bytes IS NOT NULL
        AND octet_length(r.raw_manifest_bytes) BETWEEN 1 AND 65536
        AND ('0x' || encode(sha256(r.raw_manifest_bytes),'hex'))=r.manifest_sha256
        AND r.block_number <= $3 AND (r.config_revision<>c.config_revision OR
          (r.manifest_sha256=c.config_sha256 AND r.publisher=c.publisher)))
      FROM config_revisions r WHERE r.deployment_id=c.deployment_id AND r.community_id=c.community_id
        AND r.config_revision <= c.config_revision) AS policy_ok
  FROM communities c LEFT JOIN community_discovery_state s
    ON s.deployment_id=c.deployment_id AND s.community_id=c.community_id
    AND NOT s.resync_required AND s.pending_generation IS NULL
    AND s.active_seq=s.highest_head_seq AND s.compaction_floor_seq<=s.active_seq
    AND s.verified_origin=c.origin_url AND s.bound_config_rev=c.config_revision
    AND s.bound_config_sha256=c.config_sha256 AND s.bound_origin_rev=c.origin_revision
    AND s.bound_controller_rev=c.controller_revision AND s.installation_id=c.installation_id
    AND s.bound_reconciliation_version=$2
    AND NOT EXISTS (SELECT FROM community_generation_watermarks w
      WHERE w.deployment_id=s.deployment_id AND w.community_id=s.community_id
        AND w.generation=s.generation AND w.retired)
  WHERE c.deployment_id=$1 AND c.listed_at_block AND c.policy_state<>'invalid'
    AND ($4::text[] IS NULL OR c.community_id=ANY($4))
  ORDER BY c.community_id COLLATE "C"`;

function directoryEntry(r: QueryResultRow, head: Authority): Community | undefined {
  const { snapshot } = head;
  const nowMs = snapshot.evaluatedAtMs;
  const communityId = requireBytes32(r.community_id);
  if (communityIdFor(6343, requireBytes32(r.community_key)) !== communityId) return;
  const policyState = r.policy_state === "ok" && r.policy_ok ? "ok" : "pending";
  const proof = (p: "web2" | "hns") => ({
    verifiedAtBlock: r[p + "_verified_at_block"],
    acceptedGeneration: BigInt(r[p + "_accepted_gen"]),
    observedAtSec: Number(r[p + "_observed_at"]), validUntilSec: Number(r[p + "_valid_until"]),
    boundControllerRevision: BigInt(r[p + "_bound_controller_rev"]),
    boundOriginRevision: BigInt(r.web2_bound_origin_rev), registryValid: r.hns_registry_valid,
    activeHold: r.blocked.includes(p),
  });
  const eligibility = evaluateCommunityEligibility({
    deployment: head.deployment, nowMs, policyState, listedAtBlock: r.listed_at_block,
    currentControllerRevision: BigInt(r.controller_revision), currentOriginRevision: BigInt(r.origin_revision),
    hasCommunityOrDeploymentHold: r.held, hasCommunityHideOverride: r.actions.includes("hide"),
    web2Authority: head.web2, hnsAuthority: head.hns, web2Proof: proof("web2"), hnsProof: proof("hns"),
  });
  if (!eligibility.directoryVisible || eligibility.deadlineMs === null) return;
  const base: Community = {
    kind: "community", communityId, policyState,
    proofs: { web2: eligibility.web2Valid, hns: eligibility.hnsValid },
    httpsVerified: eligibility.httpsVerified, discoveryFresh: false, canonicalOrigin: null,
    communityUrl: null, features: null, display: null, openDrawCount: null, countDeadlineMs: null,
    deadlineMs: Math.min(snapshot.deadlineMs, eligibility.deadlineMs),
  };
  const validate = (item: unknown) => parseCommunity({ ...scope, snapshot, item },
    { deploymentId, communityId, nowMs }).item;
  if (!base.httpsVerified || !r.generation) return validate(base);
  try {
    requireUuidV4(r.generation);
    requireBytes32(r.installation_id);
    requireNonZeroBytes32(r.config_sha256);
    const issued = Number(r.issued_at_ms), receipt = Number(r.receipt_ms);
    const grant = Number(r.grant_expires_at_ms);
    if (sha256Hex(r.origin_url) !== r.origin_sha256 || ![issued, receipt, grant].every(Number.isSafeInteger)
      || issued <= 0 || issued > nowMs || receipt <= 0 || receipt > nowMs || issued >= grant) return validate(base);
    const deadlineMs = Math.min(base.deadlineMs, grant, issued + head.grantSpan, receipt + head.grantSpan);
    if (deadlineMs <= nowMs) return validate(base);
    const display = requireExactKeys(r.display_json,
      ["name","description","lang","dir","reportUrl","avatarUrl","coverUrl"], "display");
    if (display.reportUrl !== null) normalizePublicReportUrl(display.reportUrl);
    for (const role of ["avatar", "cover"]) {
      const path = display[role + "Url"];
      if (path !== null && path !== "/api/public/community/" + role + ".jpg") return validate(base);
    }
    const picture = (role: "avatar" | "cover") => {
      if (!display[role + "Url"] || !r[role] || r.actions.includes("suppress_media")) return null;
      const sha256 = requireNonZeroBytes32(r[role]);
      const url = `/v1/${deploymentId}/communities/${communityId}/${role}/${sha256}.jpg`;
      return { sha256, url };
    };
    const fresh = { ...base, discoveryFresh: true, canonicalOrigin: r.origin_url, features: r.features_json,
      display: { name: display.name, description: display.description, lang: display.lang, dir: display.dir,
        avatar: picture("avatar"), cover: picture("cover") },
      deadlineMs, countDeadlineMs: deadlineMs, openDrawCount: 0 };
    const communityUrl = fresh.httpsVerified && fresh.discoveryFresh ? buildCommunityUrl({
      ...scope, communityId, canonicalOrigin: fresh.canonicalOrigin, httpsVerified: true,
      postsAddress: pins.posts.address, features: fresh.features,
    }) : null;
    return validate({ ...fresh, communityUrl });
  } catch {
    return validate(base);
  }
}

async function* entries(client: PgClient, head: Authority, ids?: string[]) {
  if (ids?.length === 0) return;
  const params = [deploymentId, head.reconciliation, head.snapshot.blockNumber, ids ?? null];
  for await (const rows of batches(client, "directory_scan", directorySql, params)) {
    for (const row of rows) {
      let item;
      try { item = directoryEntry(row, head); } catch { continue; }
      if (item) yield item;
    }
  }
}

export async function directory(client: PgClient, head: Authority, ids?: string[]) {
  const communities = new Map<string, Community>();
  for await (const item of entries(client, head, ids)) {
    if (communities.size >= maxMembers) throw new Capacity();
    communities.set(item.communityId, item);
  }
  return communities;
}

export async function countCommunities(client: PgClient, head: Authority) {
  const counts = emptyCounts();
  let deadline = head.snapshot.deadlineMs;
  for await (const c of entries(client, head)) {
    const key = c.discoveryFresh ? "fresh" : c.httpsVerified ? "stale" : "bare";
    counts[key] = Math.min(ceiling, counts[key] + 1);
    deadline = Math.min(deadline, c.deadlineMs);
  }
  return { counts, deadline };
}
