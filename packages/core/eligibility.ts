import type { Address, Hex } from "viem";
import {
  MAX_PRODUCTION_SAFE_AGE_SECONDS,
  MAX_PRODUCTION_WATCHER_STALE_SECONDS,
} from "./deployments.ts";
import type { DiscoveryFeatures } from "./discovery.ts";
import { insist, requireBytes32, requireCanonicalHttpsOrigin, songKeyOf, videoPostIdOf } from "./identity.ts";

export const MAX_WEB2_PROOF_AGE_SEC = 30 * 86_400;
export const MAX_HNS_PROOF_AGE_SEC = 86_400;

export interface ProofAuthorityState {
  readonly generation: bigint;
  readonly invalidatedAtSec: number;
}

export interface ProofRecordState {
  readonly verifiedAtBlock: boolean;
  readonly acceptedGeneration: bigint;
  readonly observedAtSec: number | null;
  readonly validUntilSec: number | null;
  readonly boundControllerRevision: bigint;
  /** Web2 only: origin revision bound into the attestation. */
  readonly boundOriginRevision?: bigint;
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
  readonly currentControllerRevision: bigint;
  readonly currentOriginRevision: bigint;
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
  readonly web2ExpiresAtMs: number | null;
  readonly hnsExpiresAtMs: number | null;
  /** Earliest timestamp at which any advertised badge or deployment freshness changes. */
  readonly nextChangeAtMs: number | null;
  /** Surviving directory visibility deadline across surviving proof(s). */
  readonly directoryDeadlineMs: number | null;
  /** Surviving Web2 HTTPS + policy-ok deadline for songs/videos/Live/draws. */
  readonly httpsDeadlineMs: number | null;
  /** Conservative community-record deadline (equal to nextChangeAtMs so no advertised badge is overstated). */
  readonly deadlineMs: number | null;
}

export function isProofValid(
  proof: ProofRecordState,
  authority: ProofAuthorityState,
  currentControllerRevision: bigint,
  currentOriginRevision: bigint,
  nowSec: number,
  isHns: boolean,
): boolean {
  if (!proof.verifiedAtBlock || proof.activeHold) return false;
  if (authority.generation < 1n || proof.acceptedGeneration < 1n) return false;
  if (proof.acceptedGeneration !== authority.generation) return false;
  if (proof.observedAtSec === null || proof.validUntilSec === null) return false;
  if (proof.observedAtSec <= 0 || authority.invalidatedAtSec < 0) return false;
  if (proof.observedAtSec > nowSec) return false;
  if (proof.validUntilSec <= proof.observedAtSec) return false;
  const maxAge = isHns ? MAX_HNS_PROOF_AGE_SEC : MAX_WEB2_PROOF_AGE_SEC;
  if (proof.validUntilSec - proof.observedAtSec > maxAge) return false;
  if (authority.generation > 1n && proof.observedAtSec <= authority.invalidatedAtSec) return false;
  if (proof.boundControllerRevision !== currentControllerRevision) return false;
  if (!isHns && proof.boundOriginRevision !== currentOriginRevision) return false;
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
    deployment.maxSafeAgeSeconds > 0 &&
    deployment.maxSafeAgeSeconds <= MAX_PRODUCTION_SAFE_AGE_SECONDS &&
    deployment.maxWatcherStaleSeconds > 0 &&
    deployment.maxWatcherStaleSeconds <= MAX_PRODUCTION_WATCHER_STALE_SECONDS &&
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
      web2ExpiresAtMs: null,
      hnsExpiresAtMs: null,
      nextChangeAtMs: null,
      directoryDeadlineMs: null,
      httpsDeadlineMs: null,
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
      web2ExpiresAtMs: null,
      hnsExpiresAtMs: null,
      nextChangeAtMs: null,
      directoryDeadlineMs: null,
      httpsDeadlineMs: null,
      deadlineMs: null,
    };
  }

  const nowSec = Math.floor(input.nowMs / 1000);
  const web2Valid = isProofValid(
    input.web2Proof,
    input.web2Authority,
    input.currentControllerRevision,
    input.currentOriginRevision,
    nowSec,
    false,
  );
  const hnsValid = isProofValid(
    input.hnsProof,
    input.hnsAuthority,
    input.currentControllerRevision,
    input.currentOriginRevision,
    nowSec,
    true,
  );

  if (!web2Valid && !hnsValid) {
    return {
      status: "ineligible",
      directoryVisible: false,
      web2Valid: false,
      hnsValid: false,
      httpsVerified: false,
      web2ExpiresAtMs: null,
      hnsExpiresAtMs: null,
      nextChangeAtMs: null,
      directoryDeadlineMs: null,
      httpsDeadlineMs: null,
      deadlineMs: null,
    };
  }

  const web2ExpiresAtMs = web2Valid ? input.web2Proof.validUntilSec! * 1000 : null;
  const hnsExpiresAtMs = hnsValid ? input.hnsProof.validUntilSec! * 1000 : null;

  const badgeExpiries: number[] = [dep.deadlineMs];
  if (web2ExpiresAtMs !== null) badgeExpiries.push(web2ExpiresAtMs);
  if (hnsExpiresAtMs !== null) badgeExpiries.push(hnsExpiresAtMs);
  const nextChangeAtMs = Math.min(...badgeExpiries);

  const survivingProofDeadlineMs = Math.max(
    ...(web2ExpiresAtMs !== null ? [web2ExpiresAtMs] : []),
    ...(hnsExpiresAtMs !== null ? [hnsExpiresAtMs] : []),
  );
  const directoryDeadlineMs = Math.min(dep.deadlineMs, survivingProofDeadlineMs);

  if (input.policyState === "pending" || !web2Valid) {
    return {
      status: "bare_directory_only",
      directoryVisible: true,
      web2Valid,
      hnsValid,
      httpsVerified: false,
      web2ExpiresAtMs,
      hnsExpiresAtMs,
      nextChangeAtMs,
      directoryDeadlineMs,
      httpsDeadlineMs: null,
      deadlineMs: nextChangeAtMs,
    };
  }

  const httpsDeadlineMs = Math.min(dep.deadlineMs, web2ExpiresAtMs!);
  return {
    status: "eligible_https",
    directoryVisible: true,
    web2Valid,
    hnsValid,
    httpsVerified: true,
    web2ExpiresAtMs,
    hnsExpiresAtMs,
    nextChangeAtMs,
    directoryDeadlineMs,
    httpsDeadlineMs,
    deadlineMs: nextChangeAtMs,
  };
}

export interface DeadlineInputs {
  readonly deploymentDeadlineMs: number;
  readonly proofDeadlineMs: number;
  readonly localGrantExpiresAtMs: number;
  readonly backingSongDeadlineMs?: number | null;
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
  if (inputs.backingSongDeadlineMs != null) candidates.push(inputs.backingSongDeadlineMs);
  if (inputs.itemExpiresAtMs != null) candidates.push(inputs.itemExpiresAtMs);
  if (inputs.authorExpiresAtMs != null) candidates.push(inputs.authorExpiresAtMs);
  if (inputs.replayUntilMs != null) candidates.push(inputs.replayUntilMs);
  if (inputs.replayLostAtMs != null) candidates.push(inputs.replayLostAtMs);
  if (inputs.drawCutoffAtMs != null) candidates.push(inputs.drawCutoffAtMs);
  return Math.min(...candidates);
}

export interface DiscoveryBindingSnapshot {
  readonly configurationRevision: bigint;
  readonly configurationSha256: Hex;
  readonly controllerRevision: bigint;
  readonly originRevision: bigint;
  readonly installationId: Hex;
  readonly canonicalOrigin: string;
}

export function isDiscoveryBindingCurrent(
  live: DiscoveryBindingSnapshot,
  bound: DiscoveryBindingSnapshot,
): boolean {
  return (
    live.configurationRevision === bound.configurationRevision &&
    live.configurationSha256 === bound.configurationSha256 &&
    live.controllerRevision === bound.controllerRevision &&
    live.originRevision === bound.originRevision &&
    live.installationId === bound.installationId &&
    live.canonicalOrigin === bound.canonicalOrigin
  );
}

export interface ExpectedBackingSongRef {
  readonly postId: Hex;
  readonly revision: bigint;
  readonly manifestSha256: Hex;
  readonly audioSha256: Hex;
}

export interface BackingSongEligibility {
  readonly deploymentId: string;
  readonly communityId: Hex;
  readonly postId: Hex;
  readonly revision: bigint;
  readonly manifestSha256: Hex;
  readonly audioSha256: Hex;
  readonly rating: "general" | "adult";
  readonly approvedForDisplay: boolean;
  readonly visible: boolean;
  readonly deadlineMs: number | null;
}

export interface PostVisibilityInput {
  readonly deploymentId: string;
  readonly communityId: Hex;
  readonly postId: Hex;
  readonly community: CommunityEligibilityResult;
  readonly liveBinding: DiscoveryBindingSnapshot;
  readonly discoveryBinding: DiscoveryBindingSnapshot;
  readonly activeGeneration: string;
  readonly overlayGeneration: string;
  readonly overlayDeploymentId: string;
  readonly overlayCommunityId: Hex;
  readonly overlayPostId: Hex;
  readonly overlayKind: "song" | "video";
  readonly overlayChainRev: bigint;
  readonly overlayManifestSha256: Hex;
  readonly discoveryGrantExpiresAtMs: number;
  readonly features: DiscoveryFeatures;
  readonly kind: "song" | "video";
  readonly rating: "general" | "adult" | null;
  readonly recoveryState: "ok" | "recovered" | "quarantined" | "policy_pending" | "hidden" | "pending";
  readonly hydrationState: "pending" | "ok" | "invalid" | "missing" | "hidden" | "suppressed";
  readonly chainLatestRev: bigint;
  readonly displayedRev: bigint | null;
  readonly displayedManifestSha256: Hex | null;
  readonly visible: boolean;
  readonly withdrawn: boolean;
  readonly lostFiles: boolean;
  readonly approvedForDisplay: boolean;
  readonly catalogState: "waiting" | "published" | "unavailable" | null;
  readonly hasArtwork: boolean;
  readonly artworkSha256: Hex | null;
  readonly videoUuid: string | null;
  readonly expectedBackingSong?: ExpectedBackingSongRef | null;
  readonly backingSong?: BackingSongEligibility | null;
  readonly itemExpiresAtMs: number | null;
  readonly hasPostHold: boolean;
  readonly hasHideOverride: boolean;
  readonly hasSuppressMediaOverride: boolean;
  readonly nowMs: number;
}

export interface PostVisibilityDecision {
  readonly deploymentId: string;
  readonly communityId: Hex;
  readonly postId: Hex;
  readonly kind: "song" | "video";
  readonly displayedRev: bigint | null;
  readonly manifestSha256: Hex | null;
  readonly visible: boolean;
  readonly mediaAllowed: boolean;
  readonly artworkAllowed: boolean;
  readonly deadlineMs: number | null;
}

function hiddenPostDecision(input: PostVisibilityInput): PostVisibilityDecision {
  return {
    deploymentId: input.deploymentId,
    communityId: input.communityId,
    postId: input.postId,
    kind: input.kind,
    displayedRev: null,
    manifestSha256: null,
    visible: false,
    mediaAllowed: false,
    artworkAllowed: false,
    deadlineMs: null,
  };
}

export function evaluatePostVisibility(input: PostVisibilityInput): PostVisibilityDecision {
  if (
    input.community.status !== "eligible_https" ||
    input.community.httpsDeadlineMs === null ||
    !isDiscoveryBindingCurrent(input.liveBinding, input.discoveryBinding) ||
    input.activeGeneration !== input.overlayGeneration ||
    input.discoveryGrantExpiresAtMs <= input.nowMs ||
    input.overlayDeploymentId !== input.deploymentId ||
    input.overlayCommunityId !== input.communityId ||
    input.overlayPostId !== input.postId ||
    input.overlayKind !== input.kind ||
    input.hydrationState !== "ok" ||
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
    return hiddenPostDecision(input);
  }

  let backingDeadlineMs: number | null = null;
  if (input.kind === "song") {
    const validSongRecovery =
      (input.recoveryState === "ok" && input.displayedRev === input.chainLatestRev) ||
      (input.recoveryState === "recovered" && input.displayedRev < input.chainLatestRev);
    if (
      !validSongRecovery ||
      input.rating !== "general" ||
      (input.catalogState !== "waiting" && input.catalogState !== "published")
    ) {
      return hiddenPostDecision(input);
    }
  } else {
    // SPEC.md Section 6: Videos require unrated verified public revision 1 with no unresolved/hidden successor,
    // features.videos enabled, verified UUID reproducing postId, and exact matching general backing song edition.
    const ref = input.expectedBackingSong;
    const bs = input.backingSong;
    if (
      !input.features.videos ||
      input.recoveryState !== "ok" ||
      input.rating !== null ||
      input.displayedRev !== 1n ||
      input.chainLatestRev !== 1n ||
      input.videoUuid === null ||
      !ref ||
      !bs ||
      bs.deploymentId !== input.deploymentId ||
      bs.communityId !== input.communityId ||
      bs.postId !== ref.postId ||
      bs.revision !== ref.revision ||
      bs.manifestSha256 !== ref.manifestSha256 ||
      bs.audioSha256 !== ref.audioSha256 ||
      !bs.visible ||
      !bs.approvedForDisplay ||
      bs.rating !== "general" ||
      bs.deadlineMs === null ||
      bs.deadlineMs <= input.nowMs
    ) {
      return hiddenPostDecision(input);
    }
    try {
      if (videoPostIdOf(input.communityId, input.videoUuid) !== input.postId) {
        return hiddenPostDecision(input);
      }
    } catch {
      return hiddenPostDecision(input);
    }
    backingDeadlineMs = bs.deadlineMs;
  }

  const deadlineMs = computeAbsoluteDeadlineMs({
    deploymentDeadlineMs: input.community.httpsDeadlineMs,
    proofDeadlineMs: input.community.httpsDeadlineMs,
    localGrantExpiresAtMs: input.discoveryGrantExpiresAtMs,
    backingSongDeadlineMs: backingDeadlineMs,
    itemExpiresAtMs: input.itemExpiresAtMs,
  });

  if (deadlineMs <= input.nowMs) {
    return hiddenPostDecision(input);
  }

  const mediaAllowed = !input.hasSuppressMediaOverride;
  const artworkAllowed =
    input.kind === "song" &&
    mediaAllowed &&
    input.hasArtwork &&
    input.artworkSha256 !== null;

  return {
    deploymentId: input.deploymentId,
    communityId: input.communityId,
    postId: input.postId,
    kind: input.kind,
    displayedRev: input.displayedRev,
    manifestSha256: input.displayedManifestSha256,
    visible: true,
    mediaAllowed,
    artworkAllowed,
    deadlineMs,
  };
}

export interface LiveCardVisibilityInput {
  readonly deploymentId: string;
  readonly communityId: Hex;
  readonly postId: Hex;
  readonly postPath: string;
  readonly community: CommunityEligibilityResult;
  readonly liveBinding: DiscoveryBindingSnapshot;
  readonly discoveryBinding: DiscoveryBindingSnapshot;
  readonly activeGeneration: string;
  readonly cardGeneration: string;
  readonly features: DiscoveryFeatures;
  readonly grantExpiresAtMs: number;
  readonly state: "live" | "ended";
  readonly startedAtMs: number;
  readonly replayState: "preparing" | "available" | "expired" | "lost" | null;
  readonly replayUntilMs: number | null;
  readonly replayLostAtMs: number | null;
  readonly hasLiveHideOverride: boolean;
  readonly nowMs: number;
}

export interface LiveCardVisibilityDecision {
  readonly deploymentId: string;
  readonly communityId: Hex;
  readonly postId: Hex;
  readonly postPath: string;
  readonly visible: boolean;
  readonly deadlineMs: number | null;
}

export function evaluateLiveVisibility(input: LiveCardVisibilityInput): LiveCardVisibilityDecision {
  const hidden: LiveCardVisibilityDecision = {
    deploymentId: input.deploymentId,
    communityId: input.communityId,
    postId: input.postId,
    postPath: input.postPath,
    visible: false,
    deadlineMs: null,
  };
  if (
    input.community.status !== "eligible_https" ||
    input.community.httpsDeadlineMs === null ||
    !isDiscoveryBindingCurrent(input.liveBinding, input.discoveryBinding) ||
    !input.features.live ||
    input.activeGeneration !== input.cardGeneration ||
    input.hasLiveHideOverride ||
    input.startedAtMs > input.nowMs ||
    input.replayState === "expired" ||
    input.replayState === "lost" ||
    (input.state === "ended" && input.replayUntilMs === null && input.replayLostAtMs === null) ||
    input.grantExpiresAtMs <= input.nowMs
  ) {
    return hidden;
  }
  const deadlineMs = computeAbsoluteDeadlineMs({
    deploymentDeadlineMs: input.community.httpsDeadlineMs,
    proofDeadlineMs: input.community.httpsDeadlineMs,
    localGrantExpiresAtMs: input.grantExpiresAtMs,
    replayUntilMs: input.replayUntilMs,
    replayLostAtMs: input.replayLostAtMs,
  });
  if (deadlineMs <= input.nowMs) {
    return hidden;
  }
  return {
    deploymentId: input.deploymentId,
    communityId: input.communityId,
    postId: input.postId,
    postPath: input.postPath,
    visible: true,
    deadlineMs,
  };
}

export interface OpenDrawVisibilityInput {
  readonly deploymentId: string;
  readonly chainId: number;
  readonly isTestnet: boolean;
  readonly postsAddress: Address;
  readonly communityId: Hex;
  readonly postId: Hex;
  readonly songDecision: PostVisibilityDecision;
  readonly catalogState: "waiting" | "published" | "unavailable";
  readonly karaokeActivity: boolean;
  readonly features: DiscoveryFeatures;
  readonly activeGeneration: string;
  readonly drawGeneration: string;
  readonly drawSongKey: Hex;
  readonly mode: string;
  readonly practiceOnly: boolean;
  readonly opensAtMs: number;
  readonly cutoffAtMs: number;
  readonly grantExpiresAtMs: number;
  readonly nowMs: number;
}

export interface OpenDrawVisibilityDecision {
  readonly deploymentId: string;
  readonly communityId: Hex;
  readonly postId: Hex;
  readonly songKey: Hex;
  readonly visible: boolean;
  readonly deadlineMs: number | null;
}

export function evaluateOpenDrawVisibility(input: OpenDrawVisibilityInput): OpenDrawVisibilityDecision {
  const hidden: OpenDrawVisibilityDecision = {
    deploymentId: input.deploymentId,
    communityId: input.communityId,
    postId: input.postId,
    songKey: input.drawSongKey,
    visible: false,
    deadlineMs: null,
  };
  if (
    !input.isTestnet ||
    input.chainId !== 6343 ||
    !input.songDecision.visible ||
    input.songDecision.kind !== "song" ||
    input.songDecision.deploymentId !== input.deploymentId ||
    input.songDecision.communityId !== input.communityId ||
    input.songDecision.postId !== input.postId ||
    input.songDecision.displayedRev === null ||
    input.songDecision.manifestSha256 === null ||
    input.songDecision.deadlineMs === null ||
    input.songDecision.deadlineMs <= input.nowMs ||
    input.catalogState !== "published" ||
    !input.karaokeActivity ||
    !input.features.rewards ||
    !input.features.karaoke ||
    input.activeGeneration !== input.drawGeneration ||
    input.mode !== "quicknet-6343" ||
    input.practiceOnly !== true ||
    !(input.opensAtMs <= input.nowMs && input.nowMs < input.cutoffAtMs) ||
    input.grantExpiresAtMs <= input.nowMs
  ) {
    return hidden;
  }
  const expectedKey = songKeyOf({
    chainId: input.chainId,
    posts: input.postsAddress,
    communityId: input.communityId,
    postId: input.postId,
  });
  if (input.drawSongKey !== expectedKey) {
    return hidden;
  }
  const deadlineMs = Math.min(input.songDecision.deadlineMs, input.grantExpiresAtMs, input.cutoffAtMs);
  if (deadlineMs <= input.nowMs) {
    return hidden;
  }
  return {
    deploymentId: input.deploymentId,
    communityId: input.communityId,
    postId: input.postId,
    songKey: expectedKey,
    visible: true,
    deadlineMs,
  };
}

export interface OutboundLinkContext {
  readonly deploymentId: string;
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

export function buildSongUrl(
  ctx: OutboundLinkContext,
  postId: Hex,
  decision: PostVisibilityDecision,
  nowMs: number,
): string | null {
  requireBytes32(postId, "postId");
  if (
    !ctx.httpsVerified ||
    !decision.visible ||
    decision.kind !== "song" ||
    decision.deploymentId !== ctx.deploymentId ||
    decision.communityId !== ctx.communityId ||
    decision.postId !== postId ||
    decision.deadlineMs === null ||
    decision.deadlineMs <= nowMs
  ) {
    return null;
  }
  const origin = requireCanonicalHttpsOrigin(ctx.canonicalOrigin);
  return `${origin}/#song-${postId}`;
}

export interface AuthorVisibilityInput {
  readonly deploymentId: string;
  readonly communityId: Hex;
  readonly authorId: Hex;
  readonly community: CommunityEligibilityResult;
  readonly liveBinding: DiscoveryBindingSnapshot;
  readonly discoveryBinding: DiscoveryBindingSnapshot;
  readonly activeGeneration: string;
  readonly authorGeneration: string;
  readonly discoveryGrantExpiresAtMs: number;
  readonly authorExpiresAtMs: number | null;
  readonly hasAuthorHideOverride: boolean;
  readonly nowMs: number;
}

export interface AuthorVisibilityDecision {
  readonly deploymentId: string;
  readonly communityId: Hex;
  readonly authorId: Hex;
  readonly visible: boolean;
  readonly deadlineMs: number | null;
}

export function evaluateAuthorVisibility(input: AuthorVisibilityInput): AuthorVisibilityDecision {
  const hidden: AuthorVisibilityDecision = {
    deploymentId: input.deploymentId,
    communityId: input.communityId,
    authorId: input.authorId,
    visible: false,
    deadlineMs: null,
  };
  if (
    input.community.status !== "eligible_https" ||
    input.community.httpsDeadlineMs === null ||
    !isDiscoveryBindingCurrent(input.liveBinding, input.discoveryBinding) ||
    input.activeGeneration !== input.authorGeneration ||
    input.hasAuthorHideOverride ||
    input.discoveryGrantExpiresAtMs <= input.nowMs
  ) {
    return hidden;
  }
  const deadlineMs = computeAbsoluteDeadlineMs({
    deploymentDeadlineMs: input.community.httpsDeadlineMs,
    proofDeadlineMs: input.community.httpsDeadlineMs,
    localGrantExpiresAtMs: input.discoveryGrantExpiresAtMs,
    authorExpiresAtMs: input.authorExpiresAtMs,
  });
  if (deadlineMs <= input.nowMs) return hidden;
  return {
    deploymentId: input.deploymentId,
    communityId: input.communityId,
    authorId: input.authorId,
    visible: true,
    deadlineMs,
  };
}

export function buildAuthorUrl(
  ctx: OutboundLinkContext,
  authorId: Hex,
  decision: AuthorVisibilityDecision,
  nowMs: number,
): string | null {
  requireBytes32(authorId, "authorId");
  if (
    !ctx.httpsVerified ||
    !decision.visible ||
    decision.deploymentId !== ctx.deploymentId ||
    decision.communityId !== ctx.communityId ||
    decision.authorId !== authorId ||
    decision.deadlineMs === null ||
    decision.deadlineMs <= nowMs
  ) {
    return null;
  }
  const origin = requireCanonicalHttpsOrigin(ctx.canonicalOrigin);
  return `${origin}/#profile-${authorId}`;
}

export function buildVideoUrl(
  ctx: OutboundLinkContext,
  postId: Hex,
  videoUuid: string | null,
  decision: PostVisibilityDecision,
  nowMs: number,
): string | null {
  if (
    !ctx.httpsVerified ||
    !ctx.features.videos ||
    !decision.visible ||
    decision.kind !== "video" ||
    decision.deploymentId !== ctx.deploymentId ||
    decision.communityId !== ctx.communityId ||
    decision.postId !== postId ||
    decision.deadlineMs === null ||
    decision.deadlineMs <= nowMs ||
    !videoUuid
  ) {
    return null;
  }
  if (videoPostIdOf(ctx.communityId, videoUuid) !== postId) return null;
  const origin = requireCanonicalHttpsOrigin(ctx.canonicalOrigin);
  return `${origin}/#video-${videoUuid}`;
}

export function buildLiveUrl(
  ctx: OutboundLinkContext,
  postId: Hex,
  postPath: string,
  liveDecision: LiveCardVisibilityDecision,
  nowMs: number,
): string | null {
  if (
    !ctx.httpsVerified ||
    !ctx.features.live ||
    !liveDecision.visible ||
    liveDecision.deploymentId !== ctx.deploymentId ||
    liveDecision.communityId !== ctx.communityId ||
    liveDecision.postId !== postId ||
    liveDecision.postPath !== postPath ||
    liveDecision.deadlineMs === null ||
    liveDecision.deadlineMs <= nowMs
  ) {
    return null;
  }
  insist(/^\/posts\/[a-z0-9][a-z0-9-]{1,80}\/$/.test(postPath), "invalid_live_post_path");
  const origin = requireCanonicalHttpsOrigin(ctx.canonicalOrigin);
  return `${origin}${postPath}`;
}

export function buildPracticeUrls(
  ctx: OutboundLinkContext,
  input: {
    readonly postId: Hex;
    readonly songDecision: PostVisibilityDecision;
    readonly catalogState: "waiting" | "published" | "unavailable";
    readonly activities: { readonly study: boolean; readonly karaoke: boolean; readonly dance: boolean };
    readonly drawDecision: OpenDrawVisibilityDecision;
    readonly nowMs: number;
  },
): {
  readonly karaokeUrl: string | null;
  readonly rewardPillUrl: string | null;
  readonly studyUrl: string | null;
  readonly danceUrl: string | null;
} {
  requireBytes32(input.postId, "postId");
  if (
    !ctx.httpsVerified ||
    !input.songDecision.visible ||
    input.songDecision.kind !== "song" ||
    input.songDecision.deploymentId !== ctx.deploymentId ||
    input.songDecision.communityId !== ctx.communityId ||
    input.songDecision.postId !== input.postId ||
    input.songDecision.deadlineMs === null ||
    input.songDecision.deadlineMs <= input.nowMs ||
    input.catalogState !== "published"
  ) {
    return { karaokeUrl: null, rewardPillUrl: null, studyUrl: null, danceUrl: null };
  }
  const origin = requireCanonicalHttpsOrigin(ctx.canonicalOrigin);
  const derivedSongKey = songKeyOf({
    chainId: ctx.chainId,
    posts: ctx.postsAddress,
    communityId: ctx.communityId,
    postId: input.postId,
  });
  const karaokeUrl =
    ctx.features.karaoke && input.activities.karaoke ? `${origin}/?sing=${input.postId}` : null;
  const drawMatches =
    input.drawDecision.visible &&
    input.drawDecision.deploymentId === ctx.deploymentId &&
    input.drawDecision.communityId === ctx.communityId &&
    input.drawDecision.postId === input.postId &&
    input.drawDecision.songKey === derivedSongKey &&
    input.drawDecision.deadlineMs !== null &&
    input.drawDecision.deadlineMs > input.nowMs;
  const rewardPillUrl =
    karaokeUrl !== null && ctx.features.rewards && drawMatches ? karaokeUrl : null;
  const studyUrl =
    ctx.features.study && input.activities.study ? `${origin}/?study=${input.postId}` : null;
  const danceUrl =
    ctx.features.dance && input.activities.dance
      ? `${origin}/dance/${ctx.communityId}/songs/${derivedSongKey}`
      : null;

  return { karaokeUrl, rewardPillUrl, studyUrl, danceUrl };
}
