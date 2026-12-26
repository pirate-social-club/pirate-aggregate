// Revision-pinned manifest, UnixFS CIDv1, and 48 kHz MP3 duration verifiers.
// Provenance: pirate-operators commit 5f686caf7f87669ad3b0fda1333cd3aa5b2b32f9
// (packages/community/web2-config-manifest.ts, packages/community/post-manifest.ts,
//  packages/community/owner-policy.ts, packages/community/ipfs.ts,
//  packages/community-media/video-post.ts, packages/moderation/mp3-frames.ts,
//  packages/moderation/mp3-windows.ts, services/dance-song-projection.ts).

import { importer } from "ipfs-unixfs-importer";
import { fixedSize } from "ipfs-unixfs-importer/chunker";
import { balanced } from "ipfs-unixfs-importer/layout";
import { CID } from "multiformats/cid";
import type { Address, Hex } from "viem";
import { communityIdFor } from "./chain-abi.ts";
import {
  AggregateError,
  assertValidUnicodeNoNul,
  canonicalJson,
  hashJson,
  insist,
  isPlainObject,
  parseStrictJson,
  requireBytes32,
  requireCanonicalHttpsOrigin,
  requireExactKeys,
  requireFiniteInt,
  requireHexAddress,
  requireNonZeroBytes32,
  requireUint64String,
  sha256Hex,
} from "./identity.ts";

export const MAX_CONFIG_MANIFEST_BYTES = 65_536;
export const MAX_POST_MANIFEST_BYTES = 1024 * 1024;
export const MAX_VIDEO_MANIFEST_BYTES = 16_384;
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 32 * 1024 * 1024;
export const MAX_AUX_MEDIA_BYTES = 1024 * 1024;
export const MAX_SONG_DURATION_MS = 15 * 60_000;
export const DANCE_SAMPLE_RATE = 48_000;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;

export const RELEASE_POLICY_VERSION = "pirate-release/2026-08-29";
export const RELEASE_POLICY_HASH: Hex =
  "0xf4355daa134e09599937e0547188046289fc598c089bc2ac1d381fb327e64e84";

export const OWNER_POLICY = {
  version: "pirate-owner-curated/2026-11-05/1",
  creatorScope: "operator-authorized owner wallet and captured creator recipient",
  lineage: "root",
  recognition: {
    required: true,
    provider: "acrcloud",
    maximumAgeSeconds: 86400,
    retainedReceipts: "original acquisition time; never reset on adoption",
    identified: "block",
    inconclusive: "hold",
  },
  contentModeration: "deferred; no automated content evidence required or claimed",
  ratingAndLanguage: "explicit operator declaration, not automated classification",
  publication:
    "verified wallet, immutable master and lyrics, both private MP3 stems, retained public artifacts, confirmed ROOT registration and MegaETH post",
  funding: "finite reviewed operator grant; amendments never replenish aggregate allowances",
} as const;
export const OWNER_POLICY_VERSION = OWNER_POLICY.version;
export const OWNER_POLICY_HASH: Hex = hashJson(OWNER_POLICY);

export const UNREGISTERED_OWNER_POLICY = {
  version: "pirate-owner-curated/2026-11-08/1",
  creatorScope: "operator-authorized owner account; no creator wallet",
  lineage: "root",
  recognition: {
    required: true,
    provider: "acrcloud",
    maximumAgeSeconds: 86400,
    retainedReceipts: "original acquisition time; never reset",
    identified: "block",
    inconclusive: "hold",
  },
  contentModeration: "deferred; no automated content evidence required or claimed",
  ratingAndLanguage: "explicit operator declaration, not automated classification",
  registration: "absent; external registration deferred for launch",
  publication:
    "authorized owner account, immutable master and lyrics, both private MP3 stems, retained public artifacts and MegaETH post",
  funding: "finite reviewed operator grant; no registration operation or registration fee",
} as const;
export const UNREGISTERED_OWNER_POLICY_VERSION = UNREGISTERED_OWNER_POLICY.version;
export const UNREGISTERED_OWNER_POLICY_HASH: Hex = hashJson(UNREGISTERED_OWNER_POLICY);

export const CATALOG_OWNER_POLICY = {
  version: "pirate-owner-catalog/2026-11-13/1",
  creatorScope: "controller-authorized owner account only; no general creator posting",
  lineage: "root",
  registration: "absent; deferred for launch",
  recognition: {
    required: true,
    provider: "pirate-shared-acrcloud",
    acceptedIntent: "fresh canonical owner, creator, sealed media and terms",
    identified: "same verified creator may reuse; other creators held",
    inconclusive: "catalog pending; never permission to publish",
    enrollment: "every accepted release, independently of derivative permission",
    originalJournal: "unknown effects and original quota acquisition never reset",
    publication: "reserve before posting; exact durable signed bytes before send; receipt before promotion",
  },
  contentModeration: "deferred; no automated content evidence required or claimed",
  ratingAndLanguage: "explicit owner declaration",
  funding: "finite owner window; replacement grants never replenish",
} as const;
export const CATALOG_OWNER_POLICY_VERSION = CATALOG_OWNER_POLICY.version;
export const CATALOG_OWNER_POLICY_HASH: Hex = hashJson(CATALOG_OWNER_POLICY);

export const SONG_CLIP_POLICY = Object.freeze({
  minSamples: 3 * DANCE_SAMPLE_RATE,
  maxSamples: 15 * DANCE_SAMPLE_RATE,
});
export const NEW_CHOREOGRAPHY_CLIP_POLICY = Object.freeze({
  minSamples: 6 * DANCE_SAMPLE_RATE,
  maxSamples: 15 * DANCE_SAMPLE_RATE,
});
export const DANCE_PRIVATE_MEDIA_POLICY = Object.freeze({
  minSamples: 288_000,
  maxSamples: 1_440_000,
});

function requireBoundedText(value: unknown, maxLen: number, label = "text"): string {
  insist(
    typeof value === "string" && value.length <= maxLen,
    "invalid_text",
    `Invalid text for ${label}`,
  );
  assertValidUnicodeNoNul(value, label);
  return value;
}

function requireAddressAllowZero(value: unknown, allowZero = false, label = "address"): Address {
  const addr = requireHexAddress(value, label);
  insist(allowZero || addr !== ZERO_ADDRESS, "zero_address", `Zero address forbidden for ${label}`);
  return addr;
}

function requireNonnegativeDecimal(value: unknown, label = "decimal"): string {
  insist(
    typeof value === "string" && /^(?:0|[1-9][0-9]{0,77})$/.test(value),
    "invalid_decimal",
    `Invalid decimal integer for ${label}`,
  );
  const parsed = BigInt(value);
  insist(parsed < 2n ** 256n, "integer_overflow", `${label} exceeds uint256`);
  return parsed.toString();
}

/**
 * Validates a canonical CIDv1 raw/dag-pb SHA-256 IPFS URI (ipfs://<cid>).
 */
export function verifyIpfsUri(value: unknown): { readonly uri: string; readonly cid: string } {
  const uri = requireBoundedText(value, 512, "ipfsUri");
  insist(
    uri.startsWith("ipfs://") && !/[/?#]/.test(uri.slice(7)),
    "invalid_ipfs_reference",
    "IPFS URI must be ipfs://<cid> without path, query, or fragment",
  );
  const cidStr = uri.slice(7);
  let cid: CID;
  try {
    cid = CID.parse(cidStr);
  } catch {
    throw new AggregateError("invalid_ipfs_reference", "Unparseable IPFS CID");
  }
  insist(
    cid.version === 1 &&
      (cid.code === 0x55 || cid.code === 0x70) &&
      cid.multihash.code === 0x12 &&
      cid.multihash.digest.length === 32,
    "unsupported_cid",
    "IPFS CID must be CIDv1 raw/dag-pb with 32-byte sha2-256 multihash",
  );
  insist(uri === `ipfs://${cid.toString()}`, "noncanonical_cid", "IPFS CID string is non-canonical");
  return { uri, cid: cid.toString() };
}

/**
 * Computes the exact pinned UnixFS CIDv1 root URI matching pirate-operators preparePin.
 */
export async function computeIpfsUnixfsUri(
  bytes: Uint8Array,
  maxBytes = MAX_VIDEO_BYTES,
): Promise<{ readonly uri: string; readonly cid: string; readonly sha256: Hex }> {
  insist(
    bytes.byteLength > 0 && bytes.byteLength <= maxBytes,
    "invalid_ipfs_size",
    `IPFS blob byte length must be within 1..${maxBytes}`,
  );
  let rootCid: string | undefined;
  for await (const entry of importer(
    [{ content: bytes }],
    { put: async (cid) => cid },
    {
      cidVersion: 1,
      rawLeaves: true,
      reduceSingleLeafToSelf: true,
      wrapWithDirectory: false,
      chunker: fixedSize({ chunkSize: 262144 }),
      layout: balanced({ maxChildrenPerNode: 174 }),
      blockWriteConcurrency: 1,
    },
  )) {
    rootCid = entry.cid.toString();
  }
  const verified = verifyIpfsUri(`ipfs://${rootCid ?? ""}`);
  return {
    uri: verified.uri,
    cid: verified.cid,
    sha256: sha256Hex(bytes),
  };
}

/**
 * Verifies exact byte cap, optional exact byteLength, SHA-256 digest, and UnixFS CIDv1 root.
 * Applied identically on gateway fetches AND local content-addressed cache hits.
 */
export async function verifyIpfsBytes(input: {
  readonly uri: string;
  readonly expectedSha256: Hex;
  readonly bytes: Uint8Array;
  readonly maxBytes: number;
  readonly expectedByteLength?: number;
}): Promise<{ readonly cid: string; readonly sha256: Hex; readonly byteLength: number }> {
  const { uri, cid } = verifyIpfsUri(input.uri);
  const expectedDigest = requireBytes32(input.expectedSha256, "expectedSha256");
  insist(
    input.bytes.byteLength > 0 && input.bytes.byteLength <= input.maxBytes,
    "ipfs_content_too_large",
    `IPFS content length ${input.bytes.byteLength} outside 1..${input.maxBytes}`,
    503,
  );
  if (input.expectedByteLength !== undefined) {
    insist(
      input.bytes.byteLength === input.expectedByteLength,
      "ipfs_byte_length_mismatch",
      `Expected ${input.expectedByteLength} bytes, got ${input.bytes.byteLength}`,
      503,
    );
  }
  const actualSha = sha256Hex(input.bytes);
  insist(actualSha === expectedDigest, "ipfs_digest_mismatch", "IPFS content SHA-256 mismatch", 503);
  const computed = await computeIpfsUnixfsUri(input.bytes, input.maxBytes);
  insist(computed.uri === uri, "ipfs_root_mismatch", "IPFS UnixFS root CID mismatch", 503);
  return { cid, sha256: actualSha, byteLength: input.bytes.byteLength };
}

export interface VerifiedRecognitionProfile {
  readonly schema: "pirate.recognition-profile/1";
  readonly namespace: Hex;
  readonly origin: string;
  readonly signer: Address;
  readonly providerBindingSha256: Hex;
  readonly sha256: Hex;
}

export interface VerifiedConfigManifest {
  readonly schema: "pirate.community-config/4";
  readonly chainId: number;
  readonly directory: Address;
  readonly communityId: Hex;
  readonly communityKey: Hex;
  readonly installationId: Hex;
  readonly configurationRevision: bigint;
  readonly postsContract: Address;
  readonly controller: Address;
  readonly publisher: Address;
  readonly operatorPayments: Address;
  readonly learningRecords: Address;
  readonly app: { readonly label: string; readonly origin: string };
  readonly feed: { readonly endpoint: string; readonly signingKeyId: string };
  readonly policies: {
    readonly admission: { readonly version: string; readonly sha256: Hex };
    readonly moderationSigner: Address;
    readonly recognition?: VerifiedRecognitionProfile;
  };
  readonly publisherRevocations: readonly {
    readonly postsContract: Address;
    readonly publisher: Address;
    readonly fromBlock: bigint;
  }[];
  readonly rawCanonicalJson: string;
}

function parseRecognitionProfile(value: unknown): VerifiedRecognitionProfile {
  const v = requireExactKeys(
    value,
    ["schema", "namespace", "origin", "signer", "providerBindingSha256", "sha256"],
    "recognitionProfile",
  );
  insist(v.schema === "pirate.recognition-profile/1", "recognition_profile_invalid");
  const payload = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: requireNonZeroBytes32(v.namespace, "recognition.namespace"),
    origin: requireCanonicalHttpsOrigin(v.origin, "recognition.origin"),
    signer: requireAddressAllowZero(v.signer, false, "recognition.signer"),
    providerBindingSha256: requireNonZeroBytes32(v.providerBindingSha256, "recognition.providerBindingSha256"),
  };
  const sha = requireNonZeroBytes32(v.sha256, "recognition.sha256");
  insist(hashJson(payload) === sha, "recognition_profile_hash_changed");
  return { ...payload, sha256: sha };
}

export type AdmissionPolicyKind = "release" | "owner_curated" | "unregistered_owner" | "catalog_owner";

export function classifyAdmissionPolicy(policy: {
  readonly version: string;
  readonly sha256: string;
}): AdmissionPolicyKind | null {
  if (policy.version === RELEASE_POLICY_VERSION && policy.sha256 === RELEASE_POLICY_HASH) {
    return "release";
  }
  if (policy.version === OWNER_POLICY_VERSION && policy.sha256 === OWNER_POLICY_HASH) {
    return "owner_curated";
  }
  if (
    policy.version === UNREGISTERED_OWNER_POLICY_VERSION &&
    policy.sha256 === UNREGISTERED_OWNER_POLICY_HASH
  ) {
    return "unregistered_owner";
  }
  if (policy.version === CATALOG_OWNER_POLICY_VERSION && policy.sha256 === CATALOG_OWNER_POLICY_HASH) {
    return "catalog_owner";
  }
  return null;
}

/**
 * Authenticates canonical raw bytes of a pirate.community-config/4 manifest against
 * the on-chain deployment profile, ConfigurationPublished event, and OriginConfigured digest.
 */
export function parseAndVerifyConfigManifest(
  rawBytes: Uint8Array,
  expected: {
    readonly chainId: number;
    readonly directoryAddress: Address;
    readonly postsAddress: Address;
    readonly communityId: Hex;
    readonly communityKey: Hex;
    readonly installationId: Hex;
    readonly configRevision: bigint;
    readonly controller: Address;
    readonly publisher: Address;
    readonly operatorPayments: Address;
    readonly learningRecords: Address;
    readonly originSha256: Hex | null;
    readonly manifestSha256: Hex;
    readonly eventBlockNumber: bigint;
  },
): VerifiedConfigManifest {
  insist(
    rawBytes.byteLength > 0 && rawBytes.byteLength <= MAX_CONFIG_MANIFEST_BYTES,
    "config_manifest_too_large",
  );
  insist(
    sha256Hex(rawBytes) === requireBytes32(expected.manifestSha256, "manifestSha256"),
    "config_manifest_sha256_mismatch",
  );
  let document: string;
  try {
    document = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBytes);
  } catch {
    throw new AggregateError("invalid_config_utf8", "Config manifest is not valid UTF-8");
  }
  assertValidUnicodeNoNul(document, "configManifest");
  const parsed = parseStrictJson(document, MAX_CONFIG_MANIFEST_BYTES);
  insist(document === canonicalJson(parsed), "configuration_not_canonical");

  const o = requireExactKeys(
    parsed,
    [
      "schema",
      "chainId",
      "directory",
      "communityId",
      "communityKey",
      "installationId",
      "configurationRevision",
      "postsContract",
      "controller",
      "publisher",
      "operatorPayments",
      "learningRecords",
      "app",
      "feed",
      "policies",
      "publisherRevocations",
    ],
    "configManifest",
  );
  insist(o.schema === "pirate.community-config/4", "wrong_configuration_schema");
  insist(o.chainId === expected.chainId, "configuration_chain_mismatch");

  const directory = requireAddressAllowZero(o.directory, false, "directory");
  const communityKey = requireNonZeroBytes32(o.communityKey, "communityKey");
  const communityId = requireNonZeroBytes32(o.communityId, "communityId");
  const installationId = requireNonZeroBytes32(o.installationId, "installationId");
  insist(
    communityId === communityIdFor(expected.chainId, communityKey),
    "community_identity_mismatch",
  );
  const configRevisionNum = requireFiniteInt(
    o.configurationRevision,
    1,
    Number.MAX_SAFE_INTEGER,
    "configurationRevision",
  );
  const configRevision = BigInt(configRevisionNum);
  const postsContract = requireAddressAllowZero(o.postsContract, false, "postsContract");
  const controller = requireAddressAllowZero(o.controller, false, "controller");
  const publisher = requireAddressAllowZero(o.publisher, false, "publisher");
  const operatorPayments = requireAddressAllowZero(o.operatorPayments, true, "operatorPayments");
  const learningRecords = requireAddressAllowZero(o.learningRecords, true, "learningRecords");

  insist(
    directory === expected.directoryAddress &&
      postsContract === expected.postsAddress &&
      communityId === expected.communityId &&
      communityKey === expected.communityKey &&
      installationId === expected.installationId &&
      configRevision === expected.configRevision &&
      controller === expected.controller &&
      publisher === expected.publisher &&
      operatorPayments === expected.operatorPayments &&
      learningRecords === expected.learningRecords,
    "configuration_event_mismatch",
  );

  const app = requireExactKeys(o.app, ["label", "origin"], "app");
  const feed = requireExactKeys(o.feed, ["endpoint", "signingKeyId"], "feed");
  const origin = requireCanonicalHttpsOrigin(app.origin, "app.origin");
  const label = requireBoundedText(app.label, 63, "app.label");
  insist(
    label.trim().length > 0 && feed.endpoint === `${origin}/api/feed`,
    "invalid_web2_application",
  );
  const signingKeyId = requireBoundedText(feed.signingKeyId, 128, "feed.signingKeyId");
  const expectedOrigin = expected.originSha256;
  if (expectedOrigin !== null) {
    insist(sha256Hex(origin) === requireNonZeroBytes32(expectedOrigin, "originSha256"), "configuration_origin_mismatch");
  }

  insist(isPlainObject(o.policies), "invalid_policies");
  const admissionObj = requireExactKeys(o.policies.admission, ["version", "sha256"], "admission");
  const admission = {
    version: requireBoundedText(admissionObj.version, 128, "admission.version"),
    sha256: requireNonZeroBytes32(admissionObj.sha256, "admission.sha256"),
  };
  const policyKind = classifyAdmissionPolicy(admission);
  insist(policyKind !== null, "unsupported_admission_policy");
  const isCatalog = policyKind === "catalog_owner";
  requireExactKeys(
    o.policies,
    ["admission", "moderationSigner", ...(isCatalog ? ["recognition"] : [])],
    "policies",
  );
  const moderationSigner = requireAddressAllowZero(o.policies.moderationSigner, false, "moderationSigner");
  const recognition = isCatalog ? parseRecognitionProfile(o.policies.recognition) : undefined;
  if (recognition) {
    insist(
      recognition.signer !== controller &&
        recognition.signer !== publisher &&
        recognition.signer !== moderationSigner,
      "recognition_signer_role_collision",
    );
  }

  insist(Array.isArray(o.publisherRevocations), "invalid_revocations");
  const seenRev = new Set<string>();
  const publisherRevocations: {
    readonly postsContract: Address;
    readonly publisher: Address;
    readonly fromBlock: bigint;
  }[] = [];
  for (const item of o.publisherRevocations) {
    const r = requireExactKeys(item, ["postsContract", "publisher", "fromBlock"], "revocation");
    const revPosts = requireAddressAllowZero(r.postsContract, false, "revocation.postsContract");
    const revPub = requireAddressAllowZero(r.publisher, false, "revocation.publisher");
    const fromBlock = requireUint64String(r.fromBlock, "revocation.fromBlock");
    insist(
      revPosts === postsContract &&
        revPub !== publisher &&
        fromBlock <= expected.eventBlockNumber,
      "invalid_publisher_revocation",
    );
    const key = `${revPosts}:${revPub}:${fromBlock.toString()}`;
    insist(!seenRev.has(key), "duplicate_revocation");
    seenRev.add(key);
    publisherRevocations.push({ postsContract: revPosts, publisher: revPub, fromBlock });
  }

  return {
    schema: "pirate.community-config/4",
    chainId: expected.chainId,
    directory,
    communityId,
    communityKey,
    installationId,
    configurationRevision: configRevision,
    postsContract,
    controller,
    publisher,
    operatorPayments,
    learningRecords,
    app: { label, origin },
    feed: { endpoint: `${origin}/api/feed`, signingKeyId },
    policies: {
      admission,
      moderationSigner,
      ...(recognition ? { recognition } : {}),
    },
    publisherRevocations,
    rawCanonicalJson: document,
  };
}

export type SongPostSchema =
  | "pirate.community-post/1"
  | "pirate.community-post/2"
  | "pirate.community-post/3"
  | "pirate.community-post/4";

export interface VerifiedMediaReference {
  readonly role: "audio" | "lyrics" | "artwork";
  readonly uri: string;
  readonly sha256: Hex;
  readonly byteLength: number;
  readonly mediaType: "audio/mpeg" | "application/json" | "image/jpeg";
}

export interface VerifiedSongManifest {
  readonly schema: SongPostSchema;
  readonly chainId: number;
  readonly postsContract: Address;
  readonly communityId: Hex;
  readonly postId: Hex;
  readonly authorId: Hex;
  readonly kind: "song";
  readonly revision: bigint;
  readonly configurationRevision: bigint;
  readonly publishedAt: number;
  readonly title: string;
  readonly language: string;
  readonly rating: "general" | "adult";
  readonly media: readonly VerifiedMediaReference[];
  readonly audio: VerifiedMediaReference;
  readonly lyrics: VerifiedMediaReference | null;
  readonly artwork: VerifiedMediaReference | null;
  readonly allowsDerivatives: boolean;
  readonly parsedJson: Record<string, unknown>;
}

/**
 * Authenticates a song post manifest (/1, /2, /3, or /4) against the on-chain
 * PostRevisionPublished event and issuing community configuration policy.
 */
export function parseAndVerifySongManifest(
  rawBytes: Uint8Array,
  expected: {
    readonly chainId: number;
    readonly postsContract: Address;
    readonly communityId: Hex;
    readonly postId: Hex;
    readonly authorId: Hex;
    readonly revision: bigint;
    readonly configurationRevision: bigint;
    readonly manifestSha256: Hex;
    readonly manifestUri: string;
    readonly issuingConfig: {
      readonly admissionVersion: string;
      readonly admissionSha256: Hex;
      readonly recognitionNamespace?: Hex;
      readonly recognitionProfileSha256?: Hex;
    };
  },
): VerifiedSongManifest {
  verifyIpfsUri(expected.manifestUri);
  insist(
    rawBytes.byteLength > 0 && rawBytes.byteLength <= MAX_POST_MANIFEST_BYTES,
    "post_manifest_too_large",
  );
  insist(
    sha256Hex(rawBytes) === requireBytes32(expected.manifestSha256, "manifestSha256"),
    "post_manifest_hash_mismatch",
  );
  const parsed = parseStrictJson(rawBytes, MAX_POST_MANIFEST_BYTES);
  insist(isPlainObject(parsed), "invalid_post_manifest");

  const schemaName = parsed.schema;
  insist(
    schemaName === "pirate.community-post/1" ||
      schemaName === "pirate.community-post/2" ||
      schemaName === "pirate.community-post/3" ||
      schemaName === "pirate.community-post/4",
    "unknown_post_schema",
  );
  const isCatalog = schemaName === "pirate.community-post/4";
  const isUnregistered = isCatalog || schemaName === "pirate.community-post/3";
  const isCurated = isUnregistered || schemaName === "pirate.community-post/2";

  const expectedPolicyVersion = isCatalog
    ? CATALOG_OWNER_POLICY_VERSION
    : isUnregistered
      ? UNREGISTERED_OWNER_POLICY_VERSION
      : isCurated
        ? OWNER_POLICY_VERSION
        : RELEASE_POLICY_VERSION;
  const expectedPolicyHash = isCatalog
    ? CATALOG_OWNER_POLICY_HASH
    : isUnregistered
      ? UNREGISTERED_OWNER_POLICY_HASH
      : isCurated
        ? OWNER_POLICY_HASH
        : RELEASE_POLICY_HASH;

  insist(
    expected.issuingConfig.admissionVersion === expectedPolicyVersion &&
      expected.issuingConfig.admissionSha256 === expectedPolicyHash,
    "post_admission_policy_mismatch",
  );

  const o = requireExactKeys(
    parsed,
    [
      "schema",
      "chainId",
      "postsContract",
      "communityId",
      "postId",
      "authorId",
      "kind",
      "revision",
      "configurationRevision",
      "publishedAt",
      "title",
      "language",
      "rating",
      "media",
      "admission",
      "registration",
      ...(isCatalog ? ["terms", "recognition"] : []),
    ],
    "songManifest",
  );

  insist(o.kind === "song", "unsupported_post_kind");
  insist(o.rating === "general" || o.rating === "adult", "unsupported_post_rating");
  insist(o.chainId === expected.chainId, "post_event_identity_mismatch");
  insist(
    requireAddressAllowZero(o.postsContract) === expected.postsContract &&
      requireBytes32(o.communityId) === expected.communityId &&
      requireBytes32(o.postId) === expected.postId &&
      requireBytes32(o.authorId) === expected.authorId &&
      BigInt(requireFiniteInt(o.revision, 1, Number.MAX_SAFE_INTEGER, "revision")) === expected.revision &&
      BigInt(
        requireFiniteInt(o.configurationRevision, 1, Number.MAX_SAFE_INTEGER, "configurationRevision"),
      ) === expected.configurationRevision,
    "post_event_identity_mismatch",
  );

  let allowsDerivatives = true;
  if (isCatalog) {
    const terms = requireExactKeys(o.terms, ["revision", "allowsDerivatives"], "terms");
    insist(
      terms.revision === 1 && typeof terms.allowsDerivatives === "boolean",
      "invalid_song_terms",
    );
    allowsDerivatives = terms.allowsDerivatives;
    const rec = requireExactKeys(
      o.recognition,
      ["namespace", "profileSha256", "intentSha256", "reservationId", "recordingId"],
      "recognition",
    );
    const ns = requireNonZeroBytes32(rec.namespace, "recognition.namespace");
    const profileSha = requireNonZeroBytes32(rec.profileSha256, "recognition.profileSha256");
    requireNonZeroBytes32(rec.intentSha256, "recognition.intentSha256");
    requireNonZeroBytes32(rec.reservationId, "recognition.reservationId");
    requireNonZeroBytes32(rec.recordingId, "recognition.recordingId");
    insist(
      ns === expected.issuingConfig.recognitionNamespace &&
        profileSha === expected.issuingConfig.recognitionProfileSha256,
      "post_admission_policy_mismatch",
    );
  }

  const admission = requireExactKeys(
    o.admission,
    [
      "policyVersion",
      "policySha256",
      "decision",
      "rating",
      "coverDisplayed",
      "evidenceSha256",
      ...(isCurated ? ["automatedContent", "declarationSource"] : []),
    ],
    "admission",
  );
  insist(
    admission.policyVersion === expectedPolicyVersion &&
      admission.policySha256 === expectedPolicyHash &&
      admission.decision === "publish" &&
      admission.rating === o.rating &&
      typeof admission.coverDisplayed === "boolean" &&
      (!isCurated ||
        (admission.automatedContent === "deferred" &&
          admission.declarationSource === "operator_declared")),
    "invalid_admission_summary",
  );
  requireNonZeroBytes32(admission.evidenceSha256, "admission.evidenceSha256");

  insist(Array.isArray(o.media) && o.media.length >= 1 && o.media.length <= 3, "invalid_media");
  const media: VerifiedMediaReference[] = [];
  const seenRoles = new Set<string>();
  for (const item of o.media) {
    const m = requireExactKeys(item, ["role", "uri", "sha256", "byteLength", "mediaType"], "media");
    insist(
      m.role === "audio" || m.role === "lyrics" || m.role === "artwork",
      "invalid_media_role",
    );
    insist(!seenRoles.has(m.role), "duplicate_or_missing_media");
    seenRoles.add(m.role);
    const expectedType =
      m.role === "audio"
        ? "audio/mpeg"
        : m.role === "lyrics"
          ? "application/json"
          : "image/jpeg";
    insist(m.mediaType === expectedType, "unsupported_media_type");
    const maxLen = m.role === "audio" ? MAX_AUDIO_BYTES : MAX_AUX_MEDIA_BYTES;
    media.push({
      role: m.role,
      uri: verifyIpfsUri(m.uri).uri,
      sha256: requireNonZeroBytes32(m.sha256, "media.sha256"),
      byteLength: requireFiniteInt(m.byteLength, 1, maxLen, "media.byteLength"),
      mediaType: expectedType,
    });
  }
  const audio = media.find((m) => m.role === "audio");
  const lyrics = media.find((m) => m.role === "lyrics") ?? null;
  const artwork = media.find((m) => m.role === "artwork") ?? null;
  insist(audio !== undefined, "duplicate_or_missing_media");
  insist((artwork !== null) === admission.coverDisplayed, "cover_policy_mismatch");

  if (isUnregistered) {
    const reg = requireExactKeys(o.registration, ["status", "reason"], "registration");
    insist(
      reg.status === "absent" && reg.reason === "deferred_for_launch",
      "invalid_absent_registration",
    );
  } else {
    const reg = requireExactKeys(
      o.registration,
      [
        "protocol",
        "network",
        "chainId",
        "assetId",
        "nftContract",
        "tokenId",
        "recipient",
        "transactionHash",
        "blockHash",
        "blockNumber",
        "metadataUri",
        "metadataSha256",
        "contentSha256",
        "status",
      ],
      "registration",
    );
    insist(
      reg.protocol === "story" &&
        reg.network === "aeneid" &&
        reg.chainId === 1315 &&
        reg.status === "confirmed",
      "unconfirmed_or_wrong_registration",
    );
    requireAddressAllowZero(reg.assetId, false, "registration.assetId");
    requireAddressAllowZero(reg.nftContract, false, "registration.nftContract");
    requireNonnegativeDecimal(reg.tokenId, "registration.tokenId");
    requireAddressAllowZero(reg.recipient, false, "registration.recipient");
    requireNonZeroBytes32(reg.transactionHash, "registration.transactionHash");
    requireNonZeroBytes32(reg.blockHash, "registration.blockHash");
    requireNonnegativeDecimal(reg.blockNumber, "registration.blockNumber");
    verifyIpfsUri(reg.metadataUri);
    requireNonZeroBytes32(reg.metadataSha256, "registration.metadataSha256");
    insist(
      requireNonZeroBytes32(reg.contentSha256, "registration.contentSha256") === audio.sha256,
      "registration_content_mismatch",
    );
  }

  const title = requireBoundedText(o.title, 200, "title");
  const language = requireBoundedText(o.language, 35, "language");
  insist(
    title.trim().length > 0 && /^(und|[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)$/.test(language),
    "invalid_post_text",
  );
  const publishedAt = requireFiniteInt(o.publishedAt, 0, Number.MAX_SAFE_INTEGER, "publishedAt");

  insist(hashJson(o) === expected.manifestSha256, "post_manifest_hash_mismatch");

  return {
    schema: schemaName,
    chainId: expected.chainId,
    postsContract: expected.postsContract,
    communityId: expected.communityId,
    postId: expected.postId,
    authorId: expected.authorId,
    kind: "song",
    revision: expected.revision,
    configurationRevision: expected.configurationRevision,
    publishedAt,
    title,
    language,
    rating: o.rating,
    media,
    audio,
    lyrics,
    artwork,
    allowsDerivatives,
    parsedJson: o,
  };
}

interface Mp3FrameInfo {
  readonly version: 1 | 2 | 2.5;
  readonly sampleRateHz: number;
  readonly channels: 1 | 2;
  readonly bitrateBps: number;
  readonly byteLength: number;
  readonly durationMs: number;
}

const MPEG1_BITRATES_KBPS = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320] as const;
const MPEG2_BITRATES_KBPS = [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] as const;
const BASE_SAMPLE_RATES = [44_100, 48_000, 32_000] as const;

function parseMp3FrameHeader(bytes: Uint8Array, offset: number): Mp3FrameInfo | null {
  if (offset + 4 > bytes.byteLength) return null;
  const b0 = bytes[offset]!;
  const b1 = bytes[offset + 1]!;
  const b2 = bytes[offset + 2]!;
  const b3 = bytes[offset + 3]!;
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  if (versionBits === 1 || layerBits !== 1) return null;
  const bitrateIndex = (b2 >> 4) & 0x0f;
  const sampleRateIndex = (b2 >> 2) & 0x03;
  if (bitrateIndex === 0 || bitrateIndex === 15 || sampleRateIndex === 3) return null;
  const version: 1 | 2 | 2.5 = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 2.5;
  const bitrateKbps = (version === 1 ? MPEG1_BITRATES_KBPS : MPEG2_BITRATES_KBPS)[bitrateIndex - 1];
  const baseRate = BASE_SAMPLE_RATES[sampleRateIndex];
  if (bitrateKbps === undefined || baseRate === undefined) return null;
  const sampleRateHz = version === 1 ? baseRate : version === 2 ? baseRate / 2 : baseRate / 4;
  const padding = (b2 >> 1) & 1;
  const byteLength = Math.floor(((version === 1 ? 144 : 72) * bitrateKbps * 1_000) / sampleRateHz) + padding;
  if (byteLength < 4) return null;
  const samplesPerFrame = version === 1 ? 1_152 : 576;
  return {
    version,
    sampleRateHz,
    channels: ((b3 >> 6) & 0x03) === 3 ? 1 : 2,
    bitrateBps: bitrateKbps * 1_000,
    byteLength,
    durationMs: (samplesPerFrame * 1_000) / sampleRateHz,
  };
}

export interface ProbedMp3Audio48k {
  readonly sourceSampleRateHz: number;
  readonly sampleRate: 48_000;
  readonly frames: number;
  readonly durationMs: number;
  readonly samples48k: number;
}

/**
 * Pure TypeScript MP3 frame walker normalizing any valid Layer III sample rate
 * onto the 48,000 Hz clock, matching pirate-operators probeDanceSongAudio exactly.
 */
export function probeMp3Audio48k(bytes: Uint8Array): ProbedMp3Audio48k {
  let offset = 0;
  if (
    bytes.byteLength >= 10 &&
    bytes[0] === 0x49 &&
    bytes[1] === 0x44 &&
    bytes[2] === 0x33
  ) {
    const s0 = bytes[6]!;
    const s1 = bytes[7]!;
    const s2 = bytes[8]!;
    const s3 = bytes[9]!;
    insist(
      s0 <= 0x7f && s1 <= 0x7f && s2 <= 0x7f && s3 <= 0x7f,
      "dance_song_audio_unsupported",
      "Malformed ID3v2 synchsafe header",
    );
    const tagSize = ((s0 * 128 + s1) * 128 + s2) * 128 + s3;
    const footerBytes = (bytes[5]! & 0x10) === 0 ? 0 : 10;
    offset = 10 + tagSize + footerBytes;
    insist(offset < bytes.byteLength, "dance_song_audio_unsupported", "Truncated ID3v2 tag");
  }

  let scanned = 0;
  const maxInitialScan = 64 * 1024;
  while (offset + 4 <= bytes.byteLength && parseMp3FrameHeader(bytes, offset) === null) {
    offset += 1;
    scanned += 1;
    insist(scanned <= maxInitialScan, "dance_song_audio_unsupported", "No MP3 frame found");
  }

  let first: Mp3FrameInfo | null = null;
  let frames = 0;
  let durationMs = 0;

  while (offset < bytes.byteLength) {
    if (offset + 4 > bytes.byteLength) {
      throw new AggregateError("dance_song_audio_unsupported", "Truncated trailing MP3 bytes");
    }
    const frame = parseMp3FrameHeader(bytes, offset);
    if (frame === null) {
      if (
        bytes[offset] === 0x54 &&
        bytes[offset + 1] === 0x41 &&
        bytes[offset + 2] === 0x47 &&
        offset + 128 === bytes.byteLength
      ) {
        break;
      }
      throw new AggregateError("dance_song_audio_unsupported", "Corrupt MP3 frame boundary");
    }
    if (first !== null) {
      insist(
        frame.version === first.version &&
          frame.sampleRateHz === first.sampleRateHz &&
          frame.channels === first.channels,
        "dance_song_audio_unsupported",
        "Inconsistent MP3 stream parameters",
      );
    } else {
      first = frame;
    }
    insist(
      offset + frame.byteLength <= bytes.byteLength,
      "dance_song_audio_unsupported",
      "Truncated MP3 frame payload",
    );
    offset += frame.byteLength;
    frames += 1;
    durationMs += frame.durationMs;
    insist(durationMs <= MAX_SONG_DURATION_MS, "dance_song_audio_unsupported", "MP3 exceeds 15 minutes");
  }

  insist(first !== null && frames > 0 && durationMs > 0, "dance_song_audio_unsupported");
  const samplesPerFrame = first.sampleRateHz >= 32_000 ? 1_152 : 576;
  const roundedMs = Math.round(durationMs);
  const samples48k = Number(
    (BigInt(frames) * BigInt(samplesPerFrame) * BigInt(DANCE_SAMPLE_RATE)) / BigInt(first.sampleRateHz),
  );
  insist(Number.isSafeInteger(samples48k) && samples48k > 0, "dance_song_audio_unsupported");
  return {
    sourceSampleRateHz: first.sampleRateHz,
    sampleRate: 48_000,
    frames,
    durationMs: roundedMs,
    samples48k,
  };
}

export interface BackingSongFacts {
  readonly communityId: Hex;
  readonly postId: Hex;
  readonly revision: bigint;
  readonly manifestSha256: Hex;
  readonly audioSha256: Hex;
  readonly rating: string | null;
  readonly allowsDerivatives: boolean | null;
  readonly durationSamples48k: number | null;
  readonly hydrationState: string;
  readonly quarantined: boolean;
}

export interface VerifiedPublicVideoManifest {
  readonly schema: "pirate.community-video/1";
  readonly visibility: "public";
  readonly video: {
    readonly uri: string;
    readonly byteLength: number;
    readonly sha256: Hex;
    readonly mediaType: "video/mp4";
  };
  readonly song: {
    readonly postId: Hex;
    readonly manifestSha256: Hex;
    readonly revision: bigint;
    readonly audioSha256: Hex;
    readonly startSample: number;
    readonly durationSamples: number;
    readonly sampleRate: 48_000;
  };
  readonly clip: "song" | "routine" | "performance";
  readonly referenceId: Hex | null;
  readonly parsedJson: Record<string, unknown>;
}

export type VideoManifestVerificationResult =
  | { readonly kind: "public"; readonly manifest: VerifiedPublicVideoManifest }
  | { readonly kind: "hidden" }
  | {
      readonly kind: "suppressed";
      readonly reason: "unsupported_revision" | "video_manifest_invalid" | "video_song_changed";
    };

export type VideoManifestImmutableResult =
  | { readonly kind: "public"; readonly manifest: VerifiedPublicVideoManifest }
  | { readonly kind: "hidden" }
  | {
      readonly kind: "suppressed";
      readonly reason: "unsupported_revision" | "video_manifest_invalid";
    };

/**
 * Validates the immutable pirate.community-video/1 manifest structure, cryptographic hash,
 * exact canonical JSON bytes, and clip-class duration policy WITHOUT conflating transient
 * backing-song availability (which is evaluated dynamically against live song state).
 */
export function parseAndVerifyVideoManifestImmutable(
  rawBytes: Uint8Array,
  expected: {
    readonly chainId: number;
    readonly postsContract: Address;
    readonly communityId: Hex;
    readonly postId: Hex;
    readonly authorId: Hex;
    readonly revision: bigint;
    readonly configurationRevision: bigint;
    readonly manifestSha256: Hex;
    readonly manifestUri: string;
  },
): VideoManifestImmutableResult {
  if (expected.revision !== 1n && expected.revision !== 2n) {
    return { kind: "suppressed", reason: "unsupported_revision" };
  }
  try {
    verifyIpfsUri(expected.manifestUri);
    insist(
      rawBytes.byteLength > 0 && rawBytes.byteLength <= MAX_VIDEO_MANIFEST_BYTES,
      "video_manifest_invalid",
    );
    insist(
      sha256Hex(rawBytes) === requireNonZeroBytes32(expected.manifestSha256),
      "video_manifest_invalid",
    );
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBytes);
    assertValidUnicodeNoNul(text, "videoManifest");
    const body = parseStrictJson(text, MAX_VIDEO_MANIFEST_BYTES);
    insist(isPlainObject(body), "video_manifest_invalid");

    const baseIdentity = {
      chainId: expected.chainId,
      postsContract: expected.postsContract,
      communityId: requireNonZeroBytes32(expected.communityId, "communityId"),
      postId: requireNonZeroBytes32(expected.postId, "postId"),
      authorId: requireNonZeroBytes32(expected.authorId, "authorId"),
      kind: 1,
      revision: Number(expected.revision),
      configurationRevision: Number(expected.configurationRevision),
    };

    if (expected.revision === 2n) {
      const expectedHidden = {
        ...baseIdentity,
        schema: "pirate.community-video/1",
        visibility: "hidden",
      };
      insist(canonicalJson(expectedHidden) === text, "video_manifest_invalid");
      return { kind: "hidden" };
    }

    const videoObj = requireExactKeys(
      body.video,
      ["uri", "byteLength", "sha256", "mediaType"],
      "video",
    );
    const songObj = requireExactKeys(
      body.song,
      [
        "postId",
        "manifestSha256",
        "revision",
        "audioSha256",
        "startSample",
        "durationSamples",
        "sampleRate",
      ],
      "song",
    );
    const rawClip = body.clip;
    insist(
      (rawClip === "song" || rawClip === "routine" || rawClip === "performance") &&
        videoObj.mediaType === "video/mp4" &&
        songObj.sampleRate === DANCE_SAMPLE_RATE,
      "video_manifest_invalid",
    );
    const clip: "song" | "routine" | "performance" = rawClip;
    const policy =
      clip === "song"
        ? SONG_CLIP_POLICY
        : clip === "routine"
          ? NEW_CHOREOGRAPHY_CLIP_POLICY
          : DANCE_PRIVATE_MEDIA_POLICY;
    const durationSamples = requireFiniteInt(
      songObj.durationSamples,
      policy.minSamples,
      policy.maxSamples,
      "song.durationSamples",
    );
    const referenceId = body.referenceId === null ? null : requireNonZeroBytes32(body.referenceId, "referenceId");
    insist(
      (clip === "song" || durationSamples % 48 === 0) &&
        (clip !== "routine" || referenceId !== null) &&
        (clip !== "song" || referenceId === null),
      "video_manifest_invalid",
    );
    const songRevNum = requireFiniteInt(songObj.revision, 1, Number.MAX_SAFE_INTEGER, "song.revision");
    // Bound startSample + durationSamples against the 15-minute 48 kHz maximum song duration
    // (43,200,000 samples) before DB storage so impossible clips fail closed as invalid/suppressed.
    const maxSongSamples48k = MAX_SONG_DURATION_MS * 48;
    const startSample = requireFiniteInt(
      songObj.startSample,
      0,
      maxSongSamples48k - durationSamples,
      "song.startSample",
    );
    const normalized = {
      ...baseIdentity,
      schema: "pirate.community-video/1" as const,
      visibility: "public" as const,
      video: {
        uri: verifyIpfsUri(videoObj.uri).uri,
        byteLength: requireFiniteInt(videoObj.byteLength, 1, MAX_VIDEO_BYTES, "video.byteLength"),
        sha256: requireNonZeroBytes32(videoObj.sha256, "video.sha256"),
        mediaType: "video/mp4" as const,
      },
      song: {
        postId: requireNonZeroBytes32(songObj.postId, "song.postId"),
        manifestSha256: requireNonZeroBytes32(songObj.manifestSha256, "song.manifestSha256"),
        revision: songRevNum,
        audioSha256: requireNonZeroBytes32(songObj.audioSha256, "song.audioSha256"),
        startSample,
        durationSamples,
        sampleRate: 48_000 as const,
      },
      clip,
      referenceId,
    };
    insist(canonicalJson(normalized) === text, "video_manifest_invalid");

    return {
      kind: "public",
      manifest: {
        schema: "pirate.community-video/1",
        visibility: "public",
        video: normalized.video,
        song: {
          ...normalized.song,
          revision: BigInt(normalized.song.revision),
        },
        clip,
        referenceId: normalized.referenceId,
        parsedJson: body,
      },
    };
  } catch {
    return { kind: "suppressed", reason: "video_manifest_invalid" };
  }
}

export function checkVideoBackingSong(
  manifest: VerifiedPublicVideoManifest,
  expectedCommunityId: Hex,
  backingSong: BackingSongFacts | null,
): boolean {
  if (
    backingSong === null ||
    backingSong.hydrationState !== "ok" ||
    backingSong.quarantined ||
    backingSong.rating !== "general" ||
    backingSong.allowsDerivatives === false ||
    backingSong.communityId !== expectedCommunityId ||
    backingSong.postId !== manifest.song.postId ||
    backingSong.revision !== manifest.song.revision ||
    backingSong.manifestSha256 !== manifest.song.manifestSha256 ||
    backingSong.audioSha256 !== manifest.song.audioSha256 ||
    backingSong.durationSamples48k === null ||
    !Number.isSafeInteger(backingSong.durationSamples48k) ||
    manifest.song.startSample > backingSong.durationSamples48k - manifest.song.durationSamples
  ) {
    return false;
  }
  return true;
}

/**
 * Verifies a pirate.community-video/1 manifest against the on-chain event and
 * its backing song facts (exact revision, manifest digest, audio digest, general
 * rating, derivative permission, and 48 kHz clip bounds). Only verified revision 1
 * can publish and only verified revision 2 confirms a hide; everything else suppresses.
 */
export function parseAndVerifyVideoManifest(
  rawBytes: Uint8Array,
  expected: {
    readonly chainId: number;
    readonly postsContract: Address;
    readonly communityId: Hex;
    readonly postId: Hex;
    readonly authorId: Hex;
    readonly revision: bigint;
    readonly configurationRevision: bigint;
    readonly manifestSha256: Hex;
    readonly manifestUri: string;
  },
  backingSong: BackingSongFacts | null,
): VideoManifestVerificationResult {
  const immutable = parseAndVerifyVideoManifestImmutable(rawBytes, expected);
  if (immutable.kind !== "public") return immutable;
  if (!checkVideoBackingSong(immutable.manifest, expected.communityId, backingSong)) {
    return { kind: "suppressed", reason: "video_song_changed" };
  }
  return immutable;
}
