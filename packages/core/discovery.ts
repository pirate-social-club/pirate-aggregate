import type { Address, Hex } from "viem";
import {
  AggregateError,
  hashJson,
  insist,
  LIVE_SLUG_RE,
  liveVersionOf,
  MAX_UINT64,
  normalizePublicReportUrl,
  parseStrictJson,
  requireBytes32,
  requireCanonicalHttpsOrigin,
  requireExactKeys,
  requireFiniteInt,
  requireHexAddress,
  requireLowerUuid,
  requireUint64String,
  requireUuidV4,
  songKeyOf,
  UINT64_DECIMAL_RE,
  videoPostIdOf,
} from "./identity.ts";

/**
 * Thrown when HTTP 200 discovery binding or generation validation fails (either mismatch
 * or malformed field/type), preserving the exact AggregateError code while signaling that
 * the caller must immediately invalidate any active grant under the responseVersion guard.
 */
export class DiscoveryBindingError extends AggregateError {
  constructor(code: string, message: string, status = 400) {
    super(code, message, status);
    this.name = "DiscoveryBindingError";
  }
}

function asDiscoveryBindingError(error: unknown, fallbackCode: string): never {
  if (error instanceof DiscoveryBindingError) throw error;
  if (error instanceof AggregateError) {
    throw new DiscoveryBindingError(error.code, error.message, error.status);
  }
  throw new DiscoveryBindingError(fallbackCode, error instanceof Error ? error.message : fallbackCode);
}

export const MAX_DISCOVERY_BYTES = 1024 * 1024;
export const MAX_GRANT_SPAN_MS = 30_000;
export const MAX_PAST_CLOCK_SKEW_MS = 5_000;
export const SNAPSHOT_LIFETIME_MS = 60_000;

export interface ExpectedDiscoveryBinding {
  readonly deploymentId: string;
  readonly reconciliationVersion: bigint;
  readonly chainId: number;
  readonly isTestnet: boolean;
  readonly directoryAddress: Address;
  readonly postsAddress: Address;
  readonly communityId: Hex;
  readonly installationId: Hex;
  readonly configurationRevision: bigint;
  readonly configurationSha256: Hex;
  readonly controllerRevision: bigint;
  readonly originRevision: bigint;
  readonly canonicalOrigin: string;
}

export function bindingDigestOf(binding: ExpectedDiscoveryBinding): Hex {
  return hashJson({
    deploymentId: binding.deploymentId,
    reconciliationVersion: binding.reconciliationVersion.toString(),
    chainId: binding.chainId,
    isTestnet: binding.isTestnet,
    directoryAddress: binding.directoryAddress,
    postsAddress: binding.postsAddress,
    communityId: binding.communityId,
    installationId: binding.installationId,
    configurationRevision: binding.configurationRevision.toString(),
    configurationSha256: binding.configurationSha256,
    controllerRevision: binding.controllerRevision.toString(),
    originRevision: binding.originRevision.toString(),
    canonicalOrigin: binding.canonicalOrigin,
  });
}

export interface DiscoveryFeatures {
  readonly study: boolean;
  readonly karaoke: boolean;
  readonly dance: boolean;
  readonly rewards: boolean;
  readonly live: boolean;
  readonly videos: boolean;
}

export interface DiscoveryCommunityDisplay {
  readonly name: string;
  readonly description: string;
  readonly lang: string;
  readonly dir: "ltr" | "rtl";
  readonly avatarUrl: string | null;
  readonly coverUrl: string | null;
  readonly reportUrl: string | null;
}

export interface DiscoverySongRecord {
  readonly kind: "song";
  readonly postId: Hex;
  readonly songKey: Hex;
  readonly chainRevision: bigint;
  readonly manifestSha256: Hex;
  readonly visible: boolean;
  readonly withdrawn: boolean;
  readonly lostFiles: boolean;
  readonly catalogState: "waiting" | "published" | "unavailable";
  readonly titleOverride: string | null;
  readonly artistOverride: string | null;
  readonly hasArtwork: boolean;
  readonly artworkSha256: Hex | null;
  readonly approvedForDisplay: boolean;
  readonly activities: {
    readonly study: boolean;
    readonly karaoke: boolean;
    readonly dance: boolean;
  };
  readonly expiresAtMs: number | null;
}

export interface DiscoveryVideoRecord {
  readonly kind: "video";
  readonly postId: Hex;
  readonly chainRevision: bigint;
  readonly manifestSha256: Hex;
  readonly visible: boolean;
  readonly withdrawn: boolean;
  readonly lostFiles: boolean;
  readonly approvedForDisplay: boolean;
  readonly videoUuid: string | null;
  readonly expiresAtMs: number | null;
}

export type DiscoveryPostRecord = DiscoverySongRecord | DiscoveryVideoRecord;

export interface DiscoveryLivePost {
  readonly postId: Hex;
  readonly slug: string;
  readonly title: string;
  readonly authorId: Hex | null;
  readonly state: "live" | "ended";
  readonly postPath: string;
  readonly interrupted: boolean;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
  readonly replayUntilMs: number | null;
  readonly replayLostAtMs: number | null;
  readonly replayState: "preparing" | "available" | "expired" | "lost" | null;
  readonly liveVersion: Hex;
  readonly effectiveExpiresAtMs: number | null;
}

export interface DiscoveryOpenDraw {
  readonly postId: Hex;
  readonly songKey: Hex;
  readonly activity: "karaoke";
  readonly mode: "quicknet-6343";
  readonly practiceOnly: true;
  readonly opensAtMs: number;
  readonly cutoffAtMs: number;
}

export type DiscoveryDeltaEvent =
  | ({ readonly seq: bigint; readonly type: "post_upsert" } & DiscoveryPostRecord)
  | {
      readonly seq: bigint;
      readonly type: "post_removed";
      readonly kind: "song" | "video";
      readonly postId: Hex;
      readonly reasonCode: "withdrawn" | "lost_files" | "expired" | "unavailable";
    }
  | {
      readonly seq: bigint;
      readonly type: "meta_replaced";
      readonly features: DiscoveryFeatures;
      readonly communityDisplay: DiscoveryCommunityDisplay;
    };

export interface ValidatedSnapshotResponse {
  readonly mode: "snapshot";
  readonly verifiedBinding: ExpectedDiscoveryBinding;
  readonly bindingDigest: Hex;
  readonly receivedAtMs: number;
  readonly generation: string;
  readonly snapshotId: string;
  readonly baseSeq: bigint;
  readonly headSeq: bigint;
  readonly compactionFloorSeq: bigint;
  readonly responseVersion: bigint;
  readonly offset: number;
  readonly totalCount: number;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly effectiveGrantExpiresAtMs: number;
  readonly complete: boolean;
  readonly nextCursor: string | null;
  readonly features: DiscoveryFeatures | null;
  readonly communityDisplay: DiscoveryCommunityDisplay | null;
  readonly posts: readonly DiscoveryPostRecord[];
  readonly livePostsComplete: boolean;
  readonly livePosts: readonly DiscoveryLivePost[];
  readonly openDrawsComplete: boolean;
  readonly openDraws: readonly DiscoveryOpenDraw[];
}

export interface ValidatedDeltaResponse {
  readonly mode: "delta";
  readonly verifiedBinding: ExpectedDiscoveryBinding;
  readonly bindingDigest: Hex;
  readonly receivedAtMs: number;
  readonly generation: string;
  readonly since: bigint;
  readonly seq: bigint;
  readonly headSeq: bigint;
  readonly compactionFloorSeq: bigint;
  readonly responseVersion: bigint;
  readonly hasMore: boolean;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly effectiveGrantExpiresAtMs: number;
  readonly features: DiscoveryFeatures | null;
  readonly communityDisplay: DiscoveryCommunityDisplay | null;
  readonly events: readonly DiscoveryDeltaEvent[];
  readonly livePostsComplete: boolean;
  readonly livePosts: readonly DiscoveryLivePost[];
  readonly openDrawsComplete: boolean;
  readonly openDraws: readonly DiscoveryOpenDraw[];
}

export interface ValidateDiscoveryContext {
  readonly expectedBinding: ExpectedDiscoveryBinding;
  readonly receivedAtMs: number;
  readonly previousIssuedAtMs?: number;
  readonly previousResponseVersion?: bigint;
  readonly expectedGeneration?: string;
  readonly expectedSince?: bigint;
  readonly expectedSnapshotId?: string;
  readonly expectedOffset: number;
}

function validateFeatures(raw: unknown): DiscoveryFeatures {
  const f = requireExactKeys(raw, ["study", "karaoke", "dance", "rewards", "live", "videos"], "features");
  for (const key of ["study", "karaoke", "dance", "rewards", "live", "videos"] as const) {
    insist(typeof f[key] === "boolean", "invalid_features", `features.${key} must be boolean`);
  }
  return {
    study: f.study as boolean,
    karaoke: f.karaoke as boolean,
    dance: f.dance as boolean,
    rewards: f.rewards as boolean,
    live: f.live as boolean,
    videos: f.videos as boolean,
  };
}

function validateCommunityDisplay(raw: unknown): DiscoveryCommunityDisplay {
  const d = requireExactKeys(
    raw,
    ["name", "description", "lang", "dir", "avatarUrl", "coverUrl", "reportUrl"],
    "communityDisplay",
  );
  insist(typeof d.name === "string" && d.name.trim().length > 0 && d.name.length <= 120, "invalid_display_name");
  insist(typeof d.description === "string" && d.description.length <= 500, "invalid_display_description");
  insist(typeof d.lang === "string" && /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/.test(d.lang), "invalid_display_lang");
  insist(d.dir === "ltr" || d.dir === "rtl", "invalid_display_dir");
  insist(d.avatarUrl === null || d.avatarUrl === "/api/public/community/avatar.jpg", "invalid_avatar_url");
  insist(d.coverUrl === null || d.coverUrl === "/api/public/community/cover.jpg", "invalid_cover_url");
  return {
    name: d.name,
    description: d.description,
    lang: d.lang,
    dir: d.dir,
    avatarUrl: d.avatarUrl,
    coverUrl: d.coverUrl,
    reportUrl: d.reportUrl === null ? null : normalizePublicReportUrl(d.reportUrl),
  };
}

function validateBinding(raw: unknown, expected: ExpectedDiscoveryBinding): void {
  const b = requireExactKeys(
    raw,
    [
      "chainId",
      "directoryAddress",
      "postsAddress",
      "communityId",
      "installationId",
      "configurationRevision",
      "configurationSha256",
      "controllerRevision",
      "originRevision",
      "canonicalOrigin",
    ],
    "binding",
  );
  insist(b.chainId === expected.chainId, "binding_chain_mismatch");
  insist(requireHexAddress(b.directoryAddress, "binding.directoryAddress") === expected.directoryAddress, "binding_directory_mismatch");
  insist(requireHexAddress(b.postsAddress, "binding.postsAddress") === expected.postsAddress, "binding_posts_mismatch");
  insist(requireBytes32(b.communityId, "binding.communityId") === expected.communityId, "binding_community_mismatch");
  insist(requireBytes32(b.installationId, "binding.installationId") === expected.installationId, "binding_installation_mismatch");
  insist(requireUint64String(b.configurationRevision, "binding.configurationRevision") === expected.configurationRevision, "binding_config_rev_mismatch");
  insist(requireBytes32(b.configurationSha256, "binding.configurationSha256") === expected.configurationSha256, "binding_config_hash_mismatch");
  insist(requireUint64String(b.controllerRevision, "binding.controllerRevision") === expected.controllerRevision, "binding_controller_rev_mismatch");
  insist(requireUint64String(b.originRevision, "binding.originRevision") === expected.originRevision, "binding_origin_rev_mismatch");
  insist(requireCanonicalHttpsOrigin(b.canonicalOrigin, "binding.canonicalOrigin") === expected.canonicalOrigin, "binding_origin_mismatch");
}

function validatePostRecord(
  raw: unknown,
  binding: ExpectedDiscoveryBinding,
  extraKeys: readonly string[] = [],
): DiscoveryPostRecord {
  insist(typeof raw === "object" && raw !== null && !Array.isArray(raw), "invalid_post_record");
  const kind = (raw as Record<string, unknown>).kind;
  if (kind === "song") {
    const o = requireExactKeys(
      raw,
      [
        ...extraKeys,
        "postId",
        "songKey",
        "kind",
        "chainRevision",
        "manifestSha256",
        "visible",
        "withdrawn",
        "lostFiles",
        "catalogState",
        "titleOverride",
        "artistOverride",
        "hasArtwork",
        "artworkSha256",
        "approvedForDisplay",
        "activities",
        "expiresAtMs",
      ],
      "song record",
    );
    const postId = requireBytes32(o.postId, "song.postId");
    const songKey = requireBytes32(o.songKey, "song.songKey");
    const expectedSongKey = songKeyOf({
      chainId: binding.chainId,
      posts: binding.postsAddress,
      communityId: binding.communityId,
      postId,
    });
    insist(songKey === expectedSongKey, "song_key_mismatch", "Song key does not match songKeyOf");

    const chainRevision = requireUint64String(o.chainRevision, "song.chainRevision");
    insist(chainRevision >= 1n, "invalid_chain_revision");
    const manifestSha256 = requireBytes32(o.manifestSha256, "song.manifestSha256");
    insist(typeof o.visible === "boolean" && typeof o.withdrawn === "boolean" && typeof o.lostFiles === "boolean", "invalid_song_flags");
    insist(o.catalogState === "waiting" || o.catalogState === "published" || o.catalogState === "unavailable", "invalid_catalog_state");
    insist(o.titleOverride === null || (typeof o.titleOverride === "string" && o.titleOverride.trim().length > 0 && o.titleOverride.length <= 200), "invalid_title_override");
    insist(o.artistOverride === null || (typeof o.artistOverride === "string" && o.artistOverride.trim().length > 0 && o.artistOverride.length <= 200), "invalid_artist_override");
    insist(typeof o.hasArtwork === "boolean", "invalid_has_artwork");
    const artworkSha256 = o.artworkSha256 === null ? null : requireBytes32(o.artworkSha256, "song.artworkSha256");
    insist(o.hasArtwork ? artworkSha256 !== null : artworkSha256 === null, "artwork_hash_flag_mismatch");
    insist(typeof o.approvedForDisplay === "boolean", "invalid_approved_for_display");
    const act = requireExactKeys(o.activities, ["study", "karaoke", "dance"], "song.activities");
    insist(typeof act.study === "boolean" && typeof act.karaoke === "boolean" && typeof act.dance === "boolean", "invalid_activities");
    const expiresAtMs =
      o.expiresAtMs === null ? null : requireFiniteInt(o.expiresAtMs, 1, Number.MAX_SAFE_INTEGER, "song.expiresAtMs");

    return {
      kind: "song",
      postId,
      songKey,
      chainRevision,
      manifestSha256,
      visible: o.visible,
      withdrawn: o.withdrawn,
      lostFiles: o.lostFiles,
      catalogState: o.catalogState,
      titleOverride: o.titleOverride,
      artistOverride: o.artistOverride,
      hasArtwork: o.hasArtwork,
      artworkSha256,
      approvedForDisplay: o.approvedForDisplay,
      activities: { study: act.study, karaoke: act.karaoke, dance: act.dance },
      expiresAtMs,
    };
  }

  if (kind === "video") {
    const o = requireExactKeys(
      raw,
      [
        ...extraKeys,
        "postId",
        "kind",
        "chainRevision",
        "manifestSha256",
        "visible",
        "withdrawn",
        "lostFiles",
        "approvedForDisplay",
        "videoUuid",
        "expiresAtMs",
      ],
      "video record",
    );
    const postId = requireBytes32(o.postId, "video.postId");
    const chainRevision = requireUint64String(o.chainRevision, "video.chainRevision");
    insist(chainRevision >= 1n, "invalid_chain_revision");
    const manifestSha256 = requireBytes32(o.manifestSha256, "video.manifestSha256");
    insist(typeof o.visible === "boolean" && typeof o.withdrawn === "boolean" && typeof o.lostFiles === "boolean", "invalid_video_flags");
    insist(typeof o.approvedForDisplay === "boolean", "invalid_approved_for_display");

    let videoUuid: string | null = null;
    if (o.videoUuid !== null) {
      const candidate = requireLowerUuid(o.videoUuid, "video.videoUuid");
      const derived = videoPostIdOf(binding.communityId, candidate);
      if (derived === postId) {
        videoUuid = candidate;
      }
    }
    const expiresAtMs =
      o.expiresAtMs === null ? null : requireFiniteInt(o.expiresAtMs, 1, Number.MAX_SAFE_INTEGER, "video.expiresAtMs");

    return {
      kind: "video",
      postId,
      chainRevision,
      manifestSha256,
      visible: o.visible && videoUuid !== null,
      withdrawn: o.withdrawn,
      lostFiles: o.lostFiles,
      approvedForDisplay: o.approvedForDisplay,
      videoUuid,
      expiresAtMs,
    };
  }

  throw new AggregateError("invalid_post_kind", `Unsupported post kind: ${String(kind)}`);
}

function validateLivePosts(
  raw: unknown,
  generation: string,
  binding: ExpectedDiscoveryBinding,
  nowMs: number,
  complete: boolean,
): readonly DiscoveryLivePost[] {
  insist(Array.isArray(raw) && raw.length <= 200, "invalid_live_posts");
  const slugs = new Set<string>();
  const postIds = new Set<string>();
  const out: DiscoveryLivePost[] = [];

  for (const item of raw) {
    const o = requireExactKeys(
      item,
      [
        "postId",
        "slug",
        "title",
        "authorId",
        "state",
        "postPath",
        "interrupted",
        "startedAtMs",
        "endedAtMs",
        "replayUntilMs",
        "replayLostAtMs",
        "replayState",
      ],
      "livePost",
    );
    const postId = requireBytes32(o.postId, "live.postId");
    insist(!postIds.has(postId), "duplicate_live_post_id");
    postIds.add(postId);

    insist(typeof o.slug === "string" && LIVE_SLUG_RE.test(o.slug), "invalid_live_slug");
    insist(!slugs.has(o.slug), "duplicate_live_slug");
    slugs.add(o.slug);

    insist(o.postPath === `/posts/${o.slug}/`, "invalid_live_post_path");
    insist(typeof o.title === "string" && o.title.trim().length > 0 && o.title.length <= 200, "invalid_live_title");
    const authorId = o.authorId === null ? null : requireBytes32(o.authorId, "live.authorId");
    insist(o.state === "live" || o.state === "ended", "invalid_live_state");
    insist(typeof o.interrupted === "boolean", "invalid_live_interrupted");
    const startedAtMs = requireFiniteInt(o.startedAtMs, 1, Number.MAX_SAFE_INTEGER, "live.startedAtMs");
    insist(startedAtMs <= nowMs, "future_live_started_at", "Live startedAtMs cannot be in the future");
    const endedAtMs = o.endedAtMs === null ? null : requireFiniteInt(o.endedAtMs, startedAtMs, Number.MAX_SAFE_INTEGER, "live.endedAtMs");
    if (endedAtMs !== null) {
      insist(endedAtMs <= nowMs, "future_live_ended_at", "Live endedAtMs cannot be in the future");
    }
    const replayUntilMs =
      o.replayUntilMs === null ? null : requireFiniteInt(o.replayUntilMs, startedAtMs, Number.MAX_SAFE_INTEGER, "live.replayUntilMs");
    const replayLostAtMs =
      o.replayLostAtMs === null ? null : requireFiniteInt(o.replayLostAtMs, startedAtMs, Number.MAX_SAFE_INTEGER, "live.replayLostAtMs");
    insist(
      o.replayState === null ||
        o.replayState === "preparing" ||
        o.replayState === "available" ||
        o.replayState === "expired" ||
        o.replayState === "lost",
      "invalid_replay_state",
    );

    if (!complete) continue;

    // Ended Live cards require a bounded retention deadline; omit cards with expired/lost replays
    // or ended cards lacking any retention deadline so they can never renew indefinitely.
    const deadlines: number[] = [];
    if (replayUntilMs !== null) deadlines.push(replayUntilMs);
    if (replayLostAtMs !== null) deadlines.push(replayLostAtMs);
    const effectiveExpiresAtMs = deadlines.length > 0 ? Math.min(...deadlines) : null;
    if (
      o.replayState === "expired" ||
      o.replayState === "lost" ||
      (o.state === "ended" && effectiveExpiresAtMs === null) ||
      (effectiveExpiresAtMs !== null && effectiveExpiresAtMs <= nowMs)
    ) {
      continue;
    }

    const liveVersion = liveVersionOf({
      generation,
      communityId: binding.communityId,
      postId,
      slug: o.slug,
      title: o.title,
      authorId,
      state: o.state,
      postPath: o.postPath,
      interrupted: o.interrupted,
      startedAtMs,
      endedAtMs,
      replayUntilMs,
      replayLostAtMs,
      replayState: o.replayState,
    });

    out.push({
      postId,
      slug: o.slug,
      title: o.title,
      authorId,
      state: o.state,
      postPath: o.postPath,
      interrupted: o.interrupted,
      startedAtMs,
      endedAtMs,
      replayUntilMs,
      replayLostAtMs,
      replayState: o.replayState,
      liveVersion,
      effectiveExpiresAtMs,
    });
  }
  return complete ? out : [];
}

function validateOpenDraws(
  raw: unknown,
  binding: ExpectedDiscoveryBinding,
  nowMs: number,
  complete: boolean,
): readonly DiscoveryOpenDraw[] {
  insist(Array.isArray(raw) && raw.length <= 200, "invalid_open_draws");
  const bestByPost = new Map<Hex, DiscoveryOpenDraw>();

  for (const item of raw) {
    const o = requireExactKeys(
      item,
      ["postId", "songKey", "activity", "mode", "practiceOnly", "opensAtMs", "cutoffAtMs"],
      "openDraw",
    );
    const postId = requireBytes32(o.postId, "draw.postId");
    const songKey = requireBytes32(o.songKey, "draw.songKey");
    const expectedSongKey = songKeyOf({
      chainId: binding.chainId,
      posts: binding.postsAddress,
      communityId: binding.communityId,
      postId,
    });
    insist(songKey === expectedSongKey, "draw_song_key_mismatch");
    insist(o.activity === "karaoke", "unsupported_draw_activity");
    insist(binding.isTestnet && binding.chainId === 6343, "draw_not_allowed_on_network");
    insist(o.mode === "quicknet-6343" && o.practiceOnly === true, "unsupported_draw_mode");

    const opensAtMs = requireFiniteInt(o.opensAtMs, 1, Number.MAX_SAFE_INTEGER, "draw.opensAtMs");
    const cutoffAtMs = requireFiniteInt(o.cutoffAtMs, opensAtMs + 1, Number.MAX_SAFE_INTEGER, "draw.cutoffAtMs");
    if (!complete || !(opensAtMs <= nowMs && nowMs < cutoffAtMs)) continue;

    const candidate: DiscoveryOpenDraw = {
      postId,
      songKey,
      activity: "karaoke",
      mode: "quicknet-6343",
      practiceOnly: true,
      opensAtMs,
      cutoffAtMs,
    };

    const existing = bestByPost.get(postId);
    if (
      !existing ||
      candidate.cutoffAtMs < existing.cutoffAtMs ||
      (candidate.cutoffAtMs === existing.cutoffAtMs && candidate.opensAtMs < existing.opensAtMs)
    ) {
      bestByPost.set(postId, candidate);
    }
  }

  return complete ? [...bestByPost.values()] : [];
}

function validateTiming(
  issuedAtMs: unknown,
  expiresAtMs: unknown,
  ctx: ValidateDiscoveryContext,
): { issuedAtMs: number; expiresAtMs: number; effectiveGrantExpiresAtMs: number } {
  const issued = requireFiniteInt(issuedAtMs, 1, Number.MAX_SAFE_INTEGER, "issuedAtMs");
  const expires = requireFiniteInt(expiresAtMs, issued + 1, Number.MAX_SAFE_INTEGER, "expiresAtMs");
  insist(expires - issued <= MAX_GRANT_SPAN_MS, "grant_span_too_long");
  // Strictly refuse future issuance and bounded past skew > 5 s.
  insist(issued <= ctx.receivedAtMs, "discovery_future_issued_at");
  insist(ctx.receivedAtMs - issued <= MAX_PAST_CLOCK_SKEW_MS, "clock_skew_exceeded");
  insist(expires > ctx.receivedAtMs, "discovery_already_expired");
  if (ctx.previousIssuedAtMs !== undefined) {
    insist(issued >= ctx.previousIssuedAtMs, "discovery_clock_regressed");
  }
  const effectiveGrantExpiresAtMs = Math.min(
    issued + MAX_GRANT_SPAN_MS,
    expires,
    ctx.receivedAtMs + MAX_GRANT_SPAN_MS,
  );
  insist(effectiveGrantExpiresAtMs > ctx.receivedAtMs, "discovery_already_expired");
  return { issuedAtMs: issued, expiresAtMs: expires, effectiveGrantExpiresAtMs };
}

/**
 * Validates raw wire bytes/string from GET /api/public/discovery/v1.
 * Refuses pre-parsed objects so raw byte limits and duplicate-key checks always execute.
 */
export function validateDiscoveryResponse(
  rawWire: string | Uint8Array,
  ctx: ValidateDiscoveryContext,
): ValidatedSnapshotResponse | ValidatedDeltaResponse {
  const parsed = parseStrictJson(rawWire, MAX_DISCOVERY_BYTES);
  insist(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed), "invalid_discovery_body");
  const rec = parsed as Record<string, unknown>;
  insist(rec.schema === "pirate.community-discovery/1", "invalid_discovery_schema");
  const digest = bindingDigestOf(ctx.expectedBinding);

  if (rec.mode === "snapshot") {
    const o = requireExactKeys(
      rec,
      [
        "schema",
        "mode",
        "binding",
        "generation",
        "snapshotId",
        "baseSeq",
        "headSeq",
        "compactionFloorSeq",
        "responseVersion",
        "offset",
        "totalCount",
        "issuedAtMs",
        "expiresAtMs",
        "complete",
        "nextCursor",
        "features",
        "communityDisplay",
        "posts",
        "livePostsComplete",
        "livePosts",
        "openDrawsComplete",
        "openDraws",
      ],
      "discovery snapshot",
    );
    try {
      validateBinding(o.binding, ctx.expectedBinding);
    } catch (error) {
      asDiscoveryBindingError(error, "binding_malformed");
    }
    let generation: string;
    try {
      generation = requireUuidV4(o.generation, "generation");
      if (ctx.expectedGeneration !== undefined) {
        insist(generation === ctx.expectedGeneration, "generation_mismatch");
      }
    } catch (error) {
      asDiscoveryBindingError(error, "generation_malformed");
    }
    insist(typeof o.snapshotId === "string" && o.snapshotId.length > 0 && o.snapshotId.length <= 128, "invalid_snapshot_id");
    if (ctx.expectedSnapshotId !== undefined) {
      insist(o.snapshotId === ctx.expectedSnapshotId, "snapshot_id_mismatch");
    }
    const baseSeq = requireUint64String(o.baseSeq, "baseSeq");
    const headSeq = requireUint64String(o.headSeq, "headSeq");
    const compactionFloorSeq = requireUint64String(o.compactionFloorSeq, "compactionFloorSeq");
    insist(compactionFloorSeq <= baseSeq && baseSeq <= headSeq, "invalid_snapshot_seq_bounds");
    const responseVersion = requireUint64String(o.responseVersion, "responseVersion");
    if (ctx.previousResponseVersion !== undefined && ctx.expectedGeneration === generation) {
      insist(responseVersion > ctx.previousResponseVersion, "stale_response_version");
    }

    const offset = requireFiniteInt(o.offset, 0, 1_000_000, "offset");
    const totalCount = requireFiniteInt(o.totalCount, 0, 1_000_000, "totalCount");
    insist(offset === ctx.expectedOffset, "snapshot_offset_mismatch");

    const timing = validateTiming(o.issuedAtMs, o.expiresAtMs, ctx);
    insist(typeof o.complete === "boolean", "invalid_complete");
    insist(
      o.complete ? o.nextCursor === null : typeof o.nextCursor === "string" && o.nextCursor.length > 0 && o.nextCursor.length <= 512,
      "invalid_next_cursor",
    );

    insist(Array.isArray(o.posts) && o.posts.length <= 100, "invalid_posts_array");
    if (!o.complete) {
      insist(o.posts.length > 0, "empty_nonterminal_snapshot_page");
      insist(offset + o.posts.length < totalCount, "snapshot_nonterminal_reached_total");
    }
    insist(offset + o.posts.length <= totalCount, "snapshot_exceeds_total_count");
    if (o.complete) {
      insist(offset + o.posts.length === totalCount, "snapshot_incomplete_total_count");
    }

    const posts: DiscoveryPostRecord[] = [];
    const seenPostIds = new Set<string>();
    let prevOrderKey: string | null = null;
    for (const item of o.posts) {
      const validated = validatePostRecord(item, ctx.expectedBinding);
      insist(!seenPostIds.has(validated.postId), "duplicate_snapshot_post_id");
      seenPostIds.add(validated.postId);
      const orderKey = `${validated.kind}:${validated.postId}`;
      insist(prevOrderKey === null || orderKey > prevOrderKey, "snapshot_order_violation");
      prevOrderKey = orderKey;
      posts.push(validated);
    }

    const features = o.complete
      ? validateFeatures(o.features)
      : o.features === null
        ? null
        : validateFeatures(o.features);
    const communityDisplay = o.complete
      ? validateCommunityDisplay(o.communityDisplay)
      : o.communityDisplay === null
        ? null
        : validateCommunityDisplay(o.communityDisplay);

    insist(typeof o.livePostsComplete === "boolean", "invalid_live_posts_complete");
    insist(typeof o.openDrawsComplete === "boolean", "invalid_open_draws_complete");
    const livePosts = validateLivePosts(o.livePosts, generation, ctx.expectedBinding, ctx.receivedAtMs, o.livePostsComplete);
    const openDraws = validateOpenDraws(o.openDraws, ctx.expectedBinding, ctx.receivedAtMs, o.openDrawsComplete);

    return {
      mode: "snapshot",
      verifiedBinding: ctx.expectedBinding,
      bindingDigest: digest,
      receivedAtMs: ctx.receivedAtMs,
      generation,
      snapshotId: o.snapshotId,
      baseSeq,
      headSeq,
      compactionFloorSeq,
      responseVersion,
      offset,
      totalCount,
      ...timing,
      complete: o.complete,
      nextCursor: o.nextCursor as string | null,
      features,
      communityDisplay,
      posts,
      livePostsComplete: o.livePostsComplete,
      livePosts,
      openDrawsComplete: o.openDrawsComplete,
      openDraws,
    };
  }

  if (rec.mode === "delta") {
    // Reject stale same-generation replies BEFORE checking missing/malformed binding or
    // generation so an older reply arriving after a newer success never triggers spurious
    // grant invalidation (PR2-R2 #10, PR2-R3 #8).
    if (
      ctx.previousResponseVersion !== undefined &&
      ctx.expectedGeneration !== undefined &&
      rec.generation === ctx.expectedGeneration &&
      typeof rec.responseVersion === "string" &&
      UINT64_DECIMAL_RE.test(rec.responseVersion)
    ) {
      const rv = BigInt(rec.responseVersion);
      if (rv <= MAX_UINT64 && rv <= ctx.previousResponseVersion) {
        throw new AggregateError("stale_response_version", "Stale delta responseVersion");
      }
    }
    // Check top-level presence and validity of binding and generation BEFORE requireExactKeys
    // so an HTTP 200 delta omitting top-level binding or generation classifies as
    // DiscoveryBindingError and immediately revokes the active grant, while unrelated
    // missing payload keys still fail through the generic path (PR2-R3 #8, Neon-R3 #6).
    if (!Object.prototype.hasOwnProperty.call(rec, "binding")) {
      throw new DiscoveryBindingError("binding_malformed", "Discovery delta response is missing binding");
    }
    try {
      validateBinding(rec.binding, ctx.expectedBinding);
    } catch (error) {
      asDiscoveryBindingError(error, "binding_malformed");
    }
    if (!Object.prototype.hasOwnProperty.call(rec, "generation")) {
      throw new DiscoveryBindingError("generation_malformed", "Discovery delta response is missing generation");
    }
    let generation: string;
    try {
      generation = requireUuidV4(rec.generation, "generation");
      if (ctx.expectedGeneration !== undefined) {
        insist(generation === ctx.expectedGeneration, "generation_mismatch");
      }
    } catch (error) {
      asDiscoveryBindingError(error, "generation_malformed");
    }
    const o = requireExactKeys(
      rec,
      [
        "schema",
        "mode",
        "binding",
        "generation",
        "since",
        "seq",
        "headSeq",
        "compactionFloorSeq",
        "responseVersion",
        "hasMore",
        "issuedAtMs",
        "expiresAtMs",
        "features",
        "communityDisplay",
        "events",
        "livePostsComplete",
        "livePosts",
        "openDrawsComplete",
        "openDraws",
      ],
      "discovery delta",
    );
    const since = requireUint64String(o.since, "since");
    if (ctx.expectedSince !== undefined) {
      insist(since === ctx.expectedSince, "delta_since_mismatch");
    }
    const seq = requireUint64String(o.seq, "seq");
    const headSeq = requireUint64String(o.headSeq, "headSeq");
    const compactionFloorSeq = requireUint64String(o.compactionFloorSeq, "compactionFloorSeq");
    insist(compactionFloorSeq <= since && since <= seq && seq <= headSeq, "invalid_delta_seq_bounds");
    insist(typeof o.hasMore === "boolean", "invalid_has_more");
    insist(o.hasMore === (seq < headSeq), "delta_has_more_mismatch");

    const responseVersion = requireUint64String(o.responseVersion, "responseVersion");
    if (ctx.previousResponseVersion !== undefined && ctx.expectedGeneration === generation) {
      insist(responseVersion > ctx.previousResponseVersion, "stale_response_version");
    }

    const timing = validateTiming(o.issuedAtMs, o.expiresAtMs, ctx);

    insist(Array.isArray(o.events) && o.events.length <= 200, "invalid_delta_events");
    if (o.hasMore) {
      insist(o.events.length > 0 && seq > since, "empty_nonterminal_delta_page");
    } else if (o.events.length === 0) {
      insist(since === seq && seq === headSeq, "empty_delta_seq_mismatch");
    }

    const events: DiscoveryDeltaEvent[] = [];
    let expectedEventSeq = since + 1n;
    for (const rawEvt of o.events) {
      insist(typeof rawEvt === "object" && rawEvt !== null && !Array.isArray(rawEvt), "invalid_delta_event");
      const evtObj = rawEvt as Record<string, unknown>;
      const evtSeq = requireUint64String(evtObj.seq, "event.seq");
      insist(evtSeq === expectedEventSeq, "non_contiguous_delta_seq");
      expectedEventSeq += 1n;

      if (evtObj.type === "post_upsert") {
        const post = validatePostRecord(evtObj, ctx.expectedBinding, ["seq", "type"]);
        events.push({ seq: evtSeq, type: "post_upsert", ...post });
      } else if (evtObj.type === "post_removed") {
        const rm = requireExactKeys(evtObj, ["seq", "type", "kind", "postId", "reasonCode"], "post_removed");
        insist(rm.kind === "song" || rm.kind === "video", "invalid_removed_kind");
        insist(
          rm.reasonCode === "withdrawn" ||
            rm.reasonCode === "lost_files" ||
            rm.reasonCode === "expired" ||
            rm.reasonCode === "unavailable",
          "invalid_removed_reason",
        );
        events.push({
          seq: evtSeq,
          type: "post_removed",
          kind: rm.kind,
          postId: requireBytes32(rm.postId, "post_removed.postId"),
          reasonCode: rm.reasonCode,
        });
      } else if (evtObj.type === "meta_replaced") {
        const meta = requireExactKeys(evtObj, ["seq", "type", "features", "communityDisplay"], "meta_replaced");
        events.push({
          seq: evtSeq,
          type: "meta_replaced",
          features: validateFeatures(meta.features),
          communityDisplay: validateCommunityDisplay(meta.communityDisplay),
        });
      } else {
        throw new AggregateError("invalid_delta_event_type", "Unsupported delta event type");
      }
    }
    if (o.events.length > 0) {
      insist(expectedEventSeq - 1n === seq, "delta_final_seq_mismatch");
    }

    const features = !o.hasMore
      ? validateFeatures(o.features)
      : o.features === null
        ? null
        : validateFeatures(o.features);
    const communityDisplay = !o.hasMore
      ? validateCommunityDisplay(o.communityDisplay)
      : o.communityDisplay === null
        ? null
        : validateCommunityDisplay(o.communityDisplay);

    insist(typeof o.livePostsComplete === "boolean", "invalid_live_posts_complete");
    insist(typeof o.openDrawsComplete === "boolean", "invalid_open_draws_complete");
    const livePosts = validateLivePosts(o.livePosts, generation, ctx.expectedBinding, ctx.receivedAtMs, o.livePostsComplete);
    const openDraws = validateOpenDraws(o.openDraws, ctx.expectedBinding, ctx.receivedAtMs, o.openDrawsComplete);

    return {
      mode: "delta",
      verifiedBinding: ctx.expectedBinding,
      bindingDigest: digest,
      receivedAtMs: ctx.receivedAtMs,
      generation,
      since,
      seq,
      headSeq,
      compactionFloorSeq,
      responseVersion,
      hasMore: o.hasMore,
      ...timing,
      features,
      communityDisplay,
      events,
      livePostsComplete: o.livePostsComplete,
      livePosts,
      openDrawsComplete: o.openDrawsComplete,
      openDraws,
    };
  }

  throw new AggregateError("invalid_discovery_mode", "Unsupported discovery mode");
}
