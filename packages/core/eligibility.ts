import type { Address, Hex } from "viem";
import type { DiscoveryFeatures } from "./discovery.ts";
import { insist, requireCanonicalHttpsOrigin, songKeyOf } from "./identity.ts";

export interface ProofAuthorityState {
  readonly generation: bigint;
  readonly invalidatedAtSec: number;
}

export interface ProofRecordState {
  readonly verifiedAtBlock: boolean;
  readonly acceptedGeneration: bigint;
  readonly observedAtSec: number | null;
  readonly validUntilSec: number | null;
  readonly activeHold: boolean;
  /** HNS only: registry runtime validated at pinned safe block. */
  readonly registryValid?: boolean;
}

export interface DeploymentFreshnessState {
  readonly enabled: boolean;
  readonly frozen: boolean;
  readonly servedBlockTsSec: number;
  readonly maxSafeAgeSeconds: number;
  readonly tipWatcherLastOkAtMs: number;
  readonly maxWatcherStaleSeconds: number;
}

export interface CommunityEligibilityInput {
  readonly deployment: DeploymentFreshnessState;
  readonly policyState: "ok" | "pending" | "invalid";
  readonly listedAtBlock: boolean;
  readonly hasCommunityOrDeploymentHold: boolean;
  readonly hasCommunityHideOverride: boolean;
  readonly web2Authority: ProofAuthorityState;
  readonly web2Proof: ProofRecordState;
  readonly hnsAuthority: ProofAuthorityState;
  readonly hnsProof: ProofRecordState;
  readonly nowMs: number;
}

export interface CommunityEligibilityResult {
  readonly status: "deployment_unavailable" | "ineligible" | "bare_directory_only" | "eligible_https";
  readonly directoryVisible: boolean;
  readonly web2Valid: boolean;
  readonly hnsValid: boolean;
  readonly httpsVerified: boolean;
  readonly deadlineMs: number | null;
}

export function isProofValid(
  proof: ProofRecordState,
  authority: ProofAuthorityState,
  nowSec: number,
  isHns: boolean,
): boolean {
  if (!proof.verifiedAtBlock || proof.activeHold) return false;
  if (proof.acceptedGeneration !== authority.generation) return false;
  if (proof.observedAtSec === null || proof.validUntilSec === null) return false;
  if (authority.generation > 1n && proof.observedAtSec <= authority.invalidatedAtSec) return false;
  if (isHns && !proof.registryValid) return false;
  return nowSec < proof.validUntilSec;
}

export function evaluateDeploymentFreshness(
  deployment: DeploymentFreshnessState,
  nowMs: number,
): { readonly ok: boolean; readonly deadlineMs: number } {
  const safeDeadlineMs = (deployment.servedBlockTsSec + deployment.maxSafeAgeSeconds) * 1000;
  const watcherDeadlineMs = deployment.tipWatcherLastOkAtMs + deployment.maxWatcherStaleSeconds * 1000;
  const deadlineMs = Math.min(safeDeadlineMs, watcherDeadlineMs);
  const ok =
    deployment.enabled &&
    !deployment.frozen &&
    nowMs >= deployment.servedBlockTsSec * 1000 &&
    nowMs >= deployment.tipWatcherLastOkAtMs &&
    nowMs <= safeDeadlineMs &&
    nowMs <= watcherDeadlineMs;
  return { ok, deadlineMs };
}

export function evaluateCommunityEligibility(
  input: CommunityEligibilityInput,
): CommunityEligibilityResult {
  const dep = evaluateDeploymentFreshness(input.deployment, input.nowMs);
  if (!dep.ok) {
    return {
      status: "deployment_unavailable",
      directoryVisible: false,
      web2Valid: false,
      hnsValid: false,
      httpsVerified: false,
      deadlineMs: null,
    };
  }

  if (
    !input.listedAtBlock ||
    input.hasCommunityOrDeploymentHold ||
    input.hasCommunityHideOverride ||
    input.policyState === "invalid"
  ) {
    return {
      status: "ineligible",
      directoryVisible: false,
      web2Valid: false,
      hnsValid: false,
      httpsVerified: false,
      deadlineMs: null,
    };
  }

  const nowSec = Math.floor(input.nowMs / 1000);
  const web2Valid = isProofValid(input.web2Proof, input.web2Authority, nowSec, false);
  const hnsValid = isProofValid(input.hnsProof, input.hnsAuthority, nowSec, true);

  if (!web2Valid && !hnsValid) {
    return {
      status: "ineligible",
      directoryVisible: false,
      web2Valid: false,
      hnsValid: false,
      httpsVerified: false,
      deadlineMs: null,
    };
  }

  // Surviving proof deadline: if both valid, discovery survives until max(validUntil);
  // HTTPS eligibility specifically expires at web2 validUntil.
  const proofDeadlines: number[] = [];
  if (web2Valid && input.web2Proof.validUntilSec !== null) {
    proofDeadlines.push(input.web2Proof.validUntilSec * 1000);
  }
  if (hnsValid && input.hnsProof.validUntilSec !== null) {
    proofDeadlines.push(input.hnsProof.validUntilSec * 1000);
  }
  const survivingProofDeadlineMs = Math.max(...proofDeadlines);

  if (input.policyState === "pending" || !web2Valid) {
    return {
      status: "bare_directory_only",
      directoryVisible: true,
      web2Valid,
      hnsValid,
      httpsVerified: false,
      deadlineMs: Math.min(dep.deadlineMs, survivingProofDeadlineMs),
    };
  }

  const httpsDeadlineMs = Math.min(dep.deadlineMs, input.web2Proof.validUntilSec! * 1000);
  return {
    status: "eligible_https",
    directoryVisible: true,
    web2Valid,
    hnsValid,
    httpsVerified: true,
    deadlineMs: httpsDeadlineMs,
  };
}

export interface DeadlineInputs {
  readonly deploymentDeadlineMs: number;
  readonly proofDeadlineMs: number;
  readonly localGrantExpiresAtMs: number;
  readonly itemExpiresAtMs?: number | null;
  readonly authorExpiresAtMs?: number | null;
  readonly replayUntilMs?: number | null;
  readonly replayLostAtMs?: number | null;
  readonly drawCutoffAtMs?: number | null;
}

/** Computes one non-extending millisecond deadline across all applicable leases. */
export function computeAbsoluteDeadlineMs(inputs: DeadlineInputs): number {
  const candidates: number[] = [
    inputs.deploymentDeadlineMs,
    inputs.proofDeadlineMs,
    inputs.localGrantExpiresAtMs,
  ];
  if (inputs.itemExpiresAtMs != null) candidates.push(inputs.itemExpiresAtMs);
  if (inputs.authorExpiresAtMs != null) candidates.push(inputs.authorExpiresAtMs);
  if (inputs.replayUntilMs != null) candidates.push(inputs.replayUntilMs);
  if (inputs.replayLostAtMs != null) candidates.push(inputs.replayLostAtMs);
  if (inputs.drawCutoffAtMs != null) candidates.push(inputs.drawCutoffAtMs);
  return Math.min(...candidates);
}

export interface PostVisibilityInput {
  readonly community: CommunityEligibilityResult;
  readonly activeGeneration: string;
  readonly overlayGeneration: string;
  readonly discoveryGrantExpiresAtMs: number;
  readonly features: DiscoveryFeatures;
  readonly kind: "song" | "video";
  readonly rating: "general" | "adult" | null;
  readonly backingSongEligibleGeneral?: boolean;
  readonly displayedRev: bigint | null;
  readonly displayedManifestSha256: Hex | null;
  readonly overlayChainRev: bigint;
  readonly overlayManifestSha256: Hex;
  readonly visible: boolean;
  readonly withdrawn: boolean;
  readonly lostFiles: boolean;
  readonly approvedForDisplay: boolean;
  readonly catalogState: "waiting" | "published" | "unavailable" | null;
  readonly hasArtwork: boolean;
  readonly artworkSha256: Hex | null;
  readonly videoUuid: string | null;
  readonly itemExpiresAtMs: number | null;
  readonly hasPostHold: boolean;
  readonly hasHideOverride: boolean;
  readonly hasSuppressMediaOverride: boolean;
  readonly nowMs: number;
}

export interface PostVisibilityDecision {
  readonly visible: boolean;
  readonly mediaAllowed: boolean;
  readonly artworkAllowed: boolean;
  readonly deadlineMs: number | null;
}

export function evaluatePostVisibility(input: PostVisibilityInput): PostVisibilityDecision {
  if (
    input.community.status !== "eligible_https" ||
    input.community.deadlineMs === null ||
    input.activeGeneration !== input.overlayGeneration ||
    input.discoveryGrantExpiresAtMs <= input.nowMs ||
    input.displayedRev === null ||
    input.displayedManifestSha256 === null ||
    input.overlayChainRev !== input.displayedRev ||
    input.overlayManifestSha256 !== input.displayedManifestSha256 ||
    !input.visible ||
    input.withdrawn ||
    input.lostFiles ||
    !input.approvedForDisplay ||
    input.hasPostHold ||
    input.hasHideOverride
  ) {
    return { visible: false, mediaAllowed: false, artworkAllowed: false, deadlineMs: null };
  }

  if (input.kind === "song") {
    if (input.rating !== "general") {
      return { visible: false, mediaAllowed: false, artworkAllowed: false, deadlineMs: null };
    }
    if (input.catalogState !== "waiting" && input.catalogState !== "published") {
      return { visible: false, mediaAllowed: false, artworkAllowed: false, deadlineMs: null };
    }
  } else {
    if (!input.features.videos || !input.backingSongEligibleGeneral || input.videoUuid === null) {
      return { visible: false, mediaAllowed: false, artworkAllowed: false, deadlineMs: null };
    }
  }

  const deadlineMs = computeAbsoluteDeadlineMs({
    deploymentDeadlineMs: input.community.deadlineMs,
    proofDeadlineMs: input.community.deadlineMs,
    localGrantExpiresAtMs: input.discoveryGrantExpiresAtMs,
    itemExpiresAtMs: input.itemExpiresAtMs,
  });

  if (deadlineMs <= input.nowMs) {
    return { visible: false, mediaAllowed: false, artworkAllowed: false, deadlineMs: null };
  }

  const mediaAllowed = !input.hasSuppressMediaOverride;
  const artworkAllowed =
    input.kind === "song" &&
    mediaAllowed &&
    input.hasArtwork &&
    input.artworkSha256 !== null;

  return { visible: true, mediaAllowed, artworkAllowed, deadlineMs };
}

export interface OutboundLinkContext {
  readonly canonicalOrigin: string;
  readonly httpsVerified: boolean;
  readonly chainId: number;
  readonly postsAddress: Address;
  readonly communityId: Hex;
  readonly features: DiscoveryFeatures;
}

export function buildCommunityUrl(ctx: OutboundLinkContext): string | null {
  if (!ctx.httpsVerified) return null;
  const origin = requireCanonicalHttpsOrigin(ctx.canonicalOrigin);
  return `${origin}/#/`;
}

export function buildSongUrl(ctx: OutboundLinkContext, postId: Hex, visible: boolean): string | null {
  if (!ctx.httpsVerified || !visible) return null;
  const origin = requireCanonicalHttpsOrigin(ctx.canonicalOrigin);
  return `${origin}/#song-${postId}`;
}

export function buildAuthorUrl(ctx: OutboundLinkContext, authorId: Hex, visible: boolean): string | null {
  if (!ctx.httpsVerified || !visible) return null;
  const origin = requireCanonicalHttpsOrigin(ctx.canonicalOrigin);
  return `${origin}/#profile-${authorId}`;
}

export function buildVideoUrl(
  ctx: OutboundLinkContext,
  videoUuid: string | null,
  visible: boolean,
): string | null {
  if (!ctx.httpsVerified || !ctx.features.videos || !visible || !videoUuid) return null;
  const origin = requireCanonicalHttpsOrigin(ctx.canonicalOrigin);
  return `${origin}/#video-${videoUuid}`;
}

export function buildLiveUrl(ctx: OutboundLinkContext, postPath: string, freshLive: boolean): string | null {
  if (!ctx.httpsVerified || !ctx.features.live || !freshLive) return null;
  insist(/^\/posts\/[a-z0-9][a-z0-9-]{1,80}\/$/.test(postPath), "invalid_live_post_path");
  const origin = requireCanonicalHttpsOrigin(ctx.canonicalOrigin);
  return `${origin}${postPath}`;
}

export function buildPracticeUrls(
  ctx: OutboundLinkContext,
  input: {
    readonly postId: Hex;
    readonly visible: boolean;
    readonly catalogState: "waiting" | "published" | "unavailable";
    readonly activities: { readonly study: boolean; readonly karaoke: boolean; readonly dance: boolean };
    readonly activeQuicknetDraw: boolean;
  },
): {
  readonly karaokeUrl: string | null;
  readonly rewardPillUrl: string | null;
  readonly studyUrl: string | null;
  readonly danceUrl: string | null;
} {
  if (!ctx.httpsVerified || !input.visible || input.catalogState !== "published") {
    return { karaokeUrl: null, rewardPillUrl: null, studyUrl: null, danceUrl: null };
  }
  const origin = requireCanonicalHttpsOrigin(ctx.canonicalOrigin);
  const karaokeUrl =
    ctx.features.karaoke && input.activities.karaoke ? `${origin}/?sing=${input.postId}` : null;
  const rewardPillUrl =
    karaokeUrl !== null && ctx.features.rewards && input.activeQuicknetDraw ? karaokeUrl : null;
  const studyUrl =
    ctx.features.study && input.activities.study ? `${origin}/?study=${input.postId}` : null;
  const derivedSongKey = songKeyOf({
    chainId: ctx.chainId,
    posts: ctx.postsAddress,
    communityId: ctx.communityId,
    postId: input.postId,
  });
  const danceUrl =
    ctx.features.dance && input.activities.dance
      ? `${origin}/dance/${ctx.communityId}/songs/${derivedSongKey}`
      : null;

  return { karaokeUrl, rewardPillUrl, studyUrl, danceUrl };
}
