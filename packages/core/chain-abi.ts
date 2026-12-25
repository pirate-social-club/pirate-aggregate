// Pinned contract ABIs, deterministic community ID derivation, and strict log decoders.
// Provenance: pirate-operators commit 5f686caf7f87669ad3b0fda1333cd3aa5b2b32f9
// (contracts/community/CommunityDirectoryV3.sol, contracts/interfaces/community/ICommunityDirectoryV3.sol,
//  contracts/interfaces/community/ICommunityDirectoryV1.sol, contracts/community/CommunityPostsV1.sol).

import {
  decodeEventLog,
  encodeAbiParameters,
  keccak256,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import {
  AggregateError,
  HEX_BYTES32_RE,
  insist,
  requireBytes32,
  requireHexAddress,
} from "./identity.ts";
export { COMMUNITY_DIRECTORY_V3_COMPACT_ABI_JSON } from "./directory-v3-abi.ts";

const COMMUNITY_DOMAIN: Hex = keccak256(toBytes("pirate.community/2"));
const ZERO_BYTES32: Hex =
  "0x0000000000000000000000000000000000000000000000000000000000000000";

/**
 * Exact communityId derivation matching CommunityDirectoryV3.sol:10,164-166.
 */
export function communityIdFor(chainId: number | bigint, communityKey: Hex): Hex {
  const key = requireBytes32(communityKey, "communityKey");
  insist(key !== ZERO_BYTES32, "invalid_community_key", "communityKey cannot be zero");
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "uint256" }, { type: "bytes32" }],
      [COMMUNITY_DOMAIN, BigInt(chainId), key],
    ),
  ).toLowerCase() as Hex;
}

export const COMMUNITY_DIRECTORY_V3_ABI = [
  {
    type: "event",
    name: "CommunityRegistered",
    anonymous: false,
    inputs: [
      { name: "communityId", type: "bytes32", indexed: true },
      { name: "registry", type: "address", indexed: true },
      { name: "tldHash", type: "bytes32", indexed: false },
    ],
  },
  {
    type: "event",
    name: "CommunityBound",
    anonymous: false,
    inputs: [
      { name: "communityId", type: "bytes32", indexed: true },
      {
        name: "binding",
        type: "tuple",
        indexed: false,
        components: [
          { name: "communityKey", type: "bytes32" },
          { name: "installationId", type: "bytes32" },
        ],
      },
    ],
  },
  {
    type: "event",
    name: "OriginConfigured",
    anonymous: false,
    inputs: [
      { name: "communityId", type: "bytes32", indexed: true },
      { name: "configurationRevision", type: "uint64", indexed: false },
      {
        name: "origin",
        type: "tuple",
        indexed: false,
        components: [
          { name: "sha256Digest", type: "bytes32" },
          { name: "revision", type: "uint64" },
          { name: "controllerRevision", type: "uint64" },
        ],
      },
    ],
  },
  {
    type: "event",
    name: "ConfigurationPublished",
    anonymous: false,
    inputs: [
      { name: "communityId", type: "bytes32", indexed: true },
      { name: "revision", type: "uint64", indexed: false },
      { name: "controller", type: "address", indexed: false },
      { name: "publisher", type: "address", indexed: false },
      { name: "operatorPayments", type: "address", indexed: false },
      { name: "learningRecords", type: "address", indexed: false },
      { name: "sha256Digest", type: "bytes32", indexed: false },
      { name: "uri", type: "string", indexed: false },
    ],
  },
  {
    type: "event",
    name: "ListingChanged",
    anonymous: false,
    inputs: [
      { name: "communityId", type: "bytes32", indexed: true },
      { name: "revision", type: "uint64", indexed: false },
      { name: "listed", type: "bool", indexed: false },
      { name: "reasonSha256", type: "bytes32", indexed: false },
    ],
  },
  {
    type: "event",
    name: "Web2Verified",
    anonymous: false,
    inputs: [
      { name: "communityId", type: "bytes32", indexed: true },
      { name: "verificationRevision", type: "uint64", indexed: false },
      {
        name: "verification",
        type: "tuple",
        indexed: false,
        components: [
          { name: "originRevision", type: "uint64" },
          { name: "controllerRevision", type: "uint64" },
          { name: "observedAt", type: "uint64" },
          { name: "validUntil", type: "uint64" },
          { name: "evidenceSha256", type: "bytes32" },
        ],
      },
    ],
  },
  {
    type: "event",
    name: "Web2ProofGenerationAccepted",
    anonymous: false,
    inputs: [
      { name: "communityId", type: "bytes32", indexed: true },
      { name: "verificationRevision", type: "uint64", indexed: false },
      { name: "generation", type: "uint64", indexed: false },
    ],
  },
  {
    type: "event",
    name: "Web2Revoked",
    anonymous: false,
    inputs: [
      { name: "communityId", type: "bytes32", indexed: true },
      { name: "verificationRevision", type: "uint64", indexed: false },
      { name: "reasonSha256", type: "bytes32", indexed: false },
    ],
  },
  {
    type: "event",
    name: "Web2ProofsInvalidated",
    anonymous: false,
    inputs: [
      { name: "previousVerifier", type: "address", indexed: true },
      { name: "newVerifier", type: "address", indexed: true },
      { name: "generation", type: "uint64", indexed: false },
      { name: "invalidatedAt", type: "uint64", indexed: false },
    ],
  },
  {
    type: "event",
    name: "HnsAttached",
    anonymous: false,
    inputs: [
      { name: "communityId", type: "bytes32", indexed: true },
      { name: "attachmentRevision", type: "uint64", indexed: false },
      {
        name: "attachment",
        type: "tuple",
        indexed: false,
        components: [
          { name: "registry", type: "address" },
          { name: "namespaceId", type: "bytes32" },
          { name: "namespaceAuthorizationHash", type: "bytes32" },
          { name: "namespaceAuthorizationRevision", type: "uint64" },
          { name: "controllerRevision", type: "uint64" },
          { name: "hnsHeight", type: "uint64" },
          { name: "hnsBlockHash", type: "bytes32" },
          { name: "observedAt", type: "uint64" },
          { name: "validUntil", type: "uint64" },
          { name: "evidenceSha256", type: "bytes32" },
        ],
      },
    ],
  },
  {
    type: "event",
    name: "HnsProofGenerationAccepted",
    anonymous: false,
    inputs: [
      { name: "communityId", type: "bytes32", indexed: true },
      { name: "attachmentRevision", type: "uint64", indexed: false },
      { name: "generation", type: "uint64", indexed: false },
    ],
  },
  {
    type: "event",
    name: "HnsRevoked",
    anonymous: false,
    inputs: [
      { name: "communityId", type: "bytes32", indexed: true },
      { name: "attachmentRevision", type: "uint64", indexed: false },
      { name: "reasonSha256", type: "bytes32", indexed: false },
    ],
  },
  {
    type: "event",
    name: "HnsProofsInvalidated",
    anonymous: false,
    inputs: [
      { name: "previousVerifier", type: "address", indexed: true },
      { name: "newVerifier", type: "address", indexed: true },
      { name: "generation", type: "uint64", indexed: false },
      { name: "invalidatedAt", type: "uint64", indexed: false },
    ],
  },
  {
    type: "event",
    name: "VerificationRolesChanged",
    anonymous: false,
    inputs: [
      { name: "web2Verifier", type: "address", indexed: false },
      { name: "namespaceVerifier", type: "address", indexed: false },
      { name: "listingAuthority", type: "address", indexed: false },
    ],
  },
  {
    type: "event",
    name: "RegistryAdmitted",
    anonymous: false,
    inputs: [
      { name: "registry", type: "address", indexed: true },
      {
        name: "source",
        type: "tuple",
        indexed: false,
        components: [
          { name: "runtimeCodeHash", type: "bytes32" },
          { name: "sourceCommit", type: "bytes20" },
          { name: "abiSha256", type: "bytes32" },
        ],
      },
    ],
  },
  {
    type: "event",
    name: "ControllerTransferProposed",
    anonymous: false,
    inputs: [
      { name: "communityId", type: "bytes32", indexed: true },
      {
        name: "proposal",
        type: "tuple",
        indexed: false,
        components: [
          { name: "proposalId", type: "uint64" },
          { name: "baseRevision", type: "uint64" },
          { name: "deadline", type: "uint64" },
          { name: "proposedController", type: "address" },
          { name: "configurationHash", type: "bytes32" },
        ],
      },
    ],
  },
  {
    type: "event",
    name: "ControllerTransferCleared",
    anonymous: false,
    inputs: [
      { name: "communityId", type: "bytes32", indexed: true },
      { name: "proposalId", type: "uint64", indexed: false },
    ],
  },
  {
    type: "function",
    name: "getWeb2ProofAuthority",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "verifier", type: "address" },
      { name: "generation", type: "uint64" },
      { name: "invalidatedAt", type: "uint64" },
    ],
  },
  {
    type: "function",
    name: "getHnsProofAuthority",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "verifier", type: "address" },
      { name: "generation", type: "uint64" },
      { name: "invalidatedAt", type: "uint64" },
    ],
  },
  {
    type: "function",
    name: "registrySource",
    stateMutability: "view",
    inputs: [{ name: "registry", type: "address" }],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "runtimeCodeHash", type: "bytes32" },
          { name: "sourceCommit", type: "bytes20" },
          { name: "abiSha256", type: "bytes32" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "getCommunity",
    stateMutability: "view",
    inputs: [{ name: "communityId", type: "bytes32" }],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "registry", type: "address" },
          { name: "tldHash", type: "bytes32" },
          { name: "configurationRevision", type: "uint64" },
          {
            name: "configuration",
            type: "tuple",
            components: [
              { name: "controller", type: "address" },
              { name: "publisher", type: "address" },
              { name: "operatorPayments", type: "address" },
              { name: "learningRecords", type: "address" },
              { name: "sha256Digest", type: "bytes32" },
              { name: "uri", type: "string" },
            ],
          },
          { name: "verificationRevision", type: "uint64" },
          {
            name: "verification",
            type: "tuple",
            components: [
              { name: "configurationRevision", type: "uint64" },
              { name: "hnsHeight", type: "uint64" },
              { name: "hnsBlockHash", type: "bytes32" },
              { name: "observedAt", type: "uint64" },
              { name: "validUntil", type: "uint64" },
              { name: "evidenceSha256", type: "bytes32" },
            ],
          },
          { name: "listingRevision", type: "uint64" },
          { name: "listed", type: "bool" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "getBinding",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "communityKey", type: "bytes32" },
          { name: "installationId", type: "bytes32" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "getOrigin",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "sha256Digest", type: "bytes32" },
          { name: "revision", type: "uint64" },
          { name: "controllerRevision", type: "uint64" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "getWeb2Verification",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: [
      { name: "", type: "uint64" },
      {
        name: "",
        type: "tuple",
        components: [
          { name: "originRevision", type: "uint64" },
          { name: "controllerRevision", type: "uint64" },
          { name: "observedAt", type: "uint64" },
          { name: "validUntil", type: "uint64" },
          { name: "evidenceSha256", type: "bytes32" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "getWeb2ProofGeneration",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: [{ name: "", type: "uint64" }],
  },
  {
    type: "function",
    name: "getHnsAttachment",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: [
      { name: "", type: "uint64" },
      {
        name: "",
        type: "tuple",
        components: [
          { name: "registry", type: "address" },
          { name: "namespaceId", type: "bytes32" },
          { name: "namespaceAuthorizationHash", type: "bytes32" },
          { name: "namespaceAuthorizationRevision", type: "uint64" },
          { name: "controllerRevision", type: "uint64" },
          { name: "hnsHeight", type: "uint64" },
          { name: "hnsBlockHash", type: "bytes32" },
          { name: "observedAt", type: "uint64" },
          { name: "validUntil", type: "uint64" },
          { name: "evidenceSha256", type: "bytes32" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "getHnsProofGeneration",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: [{ name: "", type: "uint64" }],
  },
  {
    type: "function",
    name: "isWeb2Verified",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "isHnsVerified",
    stateMutability: "view",
    inputs: [{ name: "id", type: "bytes32" }],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

export const COMMUNITY_POSTS_V1_ABI = [
  {
    type: "function",
    name: "directory",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "getPost",
    stateMutability: "view",
    inputs: [
      { name: "communityId", type: "bytes32" },
      { name: "postId", type: "bytes32" },
    ],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "authorId", type: "bytes32" },
          { name: "kind", type: "uint8" },
          { name: "revision", type: "uint64" },
          { name: "configurationRevision", type: "uint64" },
          { name: "manifestSha256", type: "bytes32" },
          { name: "manifestURI", type: "string" },
        ],
      },
    ],
  },
  {
    type: "event",
    name: "PostRevisionPublished",
    anonymous: false,
    inputs: [
      { name: "communityId", type: "bytes32", indexed: true },
      { name: "postId", type: "bytes32", indexed: true },
      { name: "authorId", type: "bytes32", indexed: true },
      { name: "kind", type: "uint8", indexed: false },
      { name: "revision", type: "uint64", indexed: false },
      { name: "configurationRevision", type: "uint64", indexed: false },
      { name: "manifestSha256", type: "bytes32", indexed: false },
      { name: "manifestURI", type: "string", indexed: false },
    ],
  },
] as const;

export const DIRECTORY_EVENT_TOPICS = {
  CommunityRegistered: keccak256(toBytes("CommunityRegistered(bytes32,address,bytes32)")),
  CommunityBound: keccak256(toBytes("CommunityBound(bytes32,(bytes32,bytes32))")),
  OriginConfigured: keccak256(toBytes("OriginConfigured(bytes32,uint64,(bytes32,uint64,uint64))")),
  ConfigurationPublished: keccak256(
    toBytes("ConfigurationPublished(bytes32,uint64,address,address,address,address,bytes32,string)"),
  ),
  ListingChanged: keccak256(toBytes("ListingChanged(bytes32,uint64,bool,bytes32)")),
  Web2Verified: keccak256(toBytes("Web2Verified(bytes32,uint64,(uint64,uint64,uint64,uint64,bytes32))")),
  Web2ProofGenerationAccepted: keccak256(toBytes("Web2ProofGenerationAccepted(bytes32,uint64,uint64)")),
  Web2Revoked: keccak256(toBytes("Web2Revoked(bytes32,uint64,bytes32)")),
  Web2ProofsInvalidated: keccak256(toBytes("Web2ProofsInvalidated(address,address,uint64,uint64)")),
  HnsAttached: keccak256(
    toBytes("HnsAttached(bytes32,uint64,(address,bytes32,bytes32,uint64,uint64,uint64,bytes32,uint64,uint64,bytes32))"),
  ),
  HnsProofGenerationAccepted: keccak256(toBytes("HnsProofGenerationAccepted(bytes32,uint64,uint64)")),
  HnsRevoked: keccak256(toBytes("HnsRevoked(bytes32,uint64,bytes32)")),
  HnsProofsInvalidated: keccak256(toBytes("HnsProofsInvalidated(address,address,uint64,uint64)")),
  VerificationRolesChanged: keccak256(toBytes("VerificationRolesChanged(address,address,address)")),
  RegistryAdmitted: keccak256(toBytes("RegistryAdmitted(address,(bytes32,bytes20,bytes32))")),
  ControllerTransferProposed: keccak256(
    toBytes("ControllerTransferProposed(bytes32,(uint64,uint64,uint64,address,bytes32))"),
  ),
  ControllerTransferCleared: keccak256(toBytes("ControllerTransferCleared(bytes32,uint64)")),
} as const;

export const POSTS_EVENT_TOPICS = {
  PostRevisionPublished: keccak256(
    toBytes("PostRevisionPublished(bytes32,bytes32,bytes32,uint8,uint64,uint64,bytes32,string)"),
  ),
} as const;

const KNOWN_DIRECTORY_TOPIC_SET = new Set<string>(Object.values(DIRECTORY_EVENT_TOPICS));

export interface RawLogInput {
  readonly topics: readonly string[];
  readonly data: string;
}

export type DecodedDirectoryEvent =
  | {
      readonly eventName: "CommunityRegistered";
      readonly communityId: Hex;
      readonly registry: Address;
      readonly tldHash: Hex;
    }
  | {
      readonly eventName: "CommunityBound";
      readonly communityId: Hex;
      readonly communityKey: Hex;
      readonly installationId: Hex;
    }
  | {
      readonly eventName: "OriginConfigured";
      readonly communityId: Hex;
      readonly configurationRevision: bigint;
      readonly originSha256: Hex | null;
      readonly originRevision: bigint;
      readonly controllerRevision: bigint;
    }
  | {
      readonly eventName: "ConfigurationPublished";
      readonly communityId: Hex;
      readonly revision: bigint;
      readonly controller: Address;
      readonly publisher: Address;
      readonly operatorPayments: Address;
      readonly learningRecords: Address;
      readonly sha256Digest: Hex;
      readonly uri: string;
    }
  | {
      readonly eventName: "ListingChanged";
      readonly communityId: Hex;
      readonly revision: bigint;
      readonly listed: boolean;
      readonly reasonSha256: Hex;
    }
  | {
      readonly eventName: "Web2Verified";
      readonly communityId: Hex;
      readonly verificationRevision: bigint;
      readonly originRevision: bigint;
      readonly controllerRevision: bigint;
      readonly observedAtSec: number;
      readonly validUntilSec: number;
      readonly evidenceSha256: Hex;
    }
  | {
      readonly eventName: "Web2ProofGenerationAccepted";
      readonly communityId: Hex;
      readonly verificationRevision: bigint;
      readonly generation: bigint;
    }
  | {
      readonly eventName: "Web2Revoked";
      readonly communityId: Hex;
      readonly verificationRevision: bigint;
      readonly reasonSha256: Hex;
    }
  | {
      readonly eventName: "Web2ProofsInvalidated";
      readonly previousVerifier: Address;
      readonly newVerifier: Address;
      readonly generation: bigint;
      readonly invalidatedAtSec: number;
    }
  | {
      readonly eventName: "HnsAttached";
      readonly communityId: Hex;
      readonly attachmentRevision: bigint;
      readonly registry: Address;
      readonly namespaceId: Hex;
      readonly namespaceAuthorizationHash: Hex;
      readonly namespaceAuthorizationRevision: bigint;
      readonly controllerRevision: bigint;
      readonly hnsHeight: bigint;
      readonly hnsBlockHash: Hex;
      readonly observedAtSec: number;
      readonly validUntilSec: number;
      readonly evidenceSha256: Hex;
    }
  | {
      readonly eventName: "HnsProofGenerationAccepted";
      readonly communityId: Hex;
      readonly attachmentRevision: bigint;
      readonly generation: bigint;
    }
  | {
      readonly eventName: "HnsRevoked";
      readonly communityId: Hex;
      readonly attachmentRevision: bigint;
      readonly reasonSha256: Hex;
    }
  | {
      readonly eventName: "HnsProofsInvalidated";
      readonly previousVerifier: Address;
      readonly newVerifier: Address;
      readonly generation: bigint;
      readonly invalidatedAtSec: number;
    }
  | {
      readonly eventName: "VerificationRolesChanged";
      readonly web2Verifier: Address;
      readonly namespaceVerifier: Address;
      readonly listingAuthority: Address;
    }
  | {
      readonly eventName: "RegistryAdmitted";
      readonly registry: Address;
      readonly runtimeCodeHash: Hex;
      readonly sourceCommit: string;
      readonly abiSha256: Hex;
    }
  | {
      readonly eventName: "ControllerTransferProposed";
      readonly communityId: Hex;
      readonly proposalId: bigint;
      readonly baseRevision: bigint;
      readonly deadlineSec: number;
      readonly proposedController: Address;
      readonly configurationHash: Hex;
    }
  | {
      readonly eventName: "ControllerTransferCleared";
      readonly communityId: Hex;
      readonly proposalId: bigint;
    };

export interface DecodedPostRevisionPublishedEvent {
  readonly eventName: "PostRevisionPublished";
  readonly communityId: Hex;
  readonly postId: Hex;
  readonly authorId: Hex;
  readonly kind: "song" | "video";
  readonly kindCode: 0 | 1;
  readonly revision: bigint;
  readonly configurationRevision: bigint;
  readonly manifestSha256: Hex;
  readonly manifestUri: string;
}

function normalizeTopics(topics: readonly string[]): [Hex, ...Hex[]] {
  insist(topics.length >= 1, "invalid_log_topics", "Log must carry at least topic0", 409);
  const out = topics.map((t) => {
    const low = t.toLowerCase();
    insist(HEX_BYTES32_RE.test(low), "invalid_log_topics", "Malformed 32-byte log topic", 409);
    return low as Hex;
  });
  return out as [Hex, ...Hex[]];
}

function normalizeDataHex(data: string): Hex {
  insist(
    typeof data === "string" && /^0x[0-9a-fA-F]*$/.test(data) && data.length % 2 === 0,
    "invalid_log_data",
    "Malformed hex log data",
    409,
  );
  return data.toLowerCase() as Hex;
}

function toSafeUnixSeconds(value: bigint, label: string): number {
  insist(
    value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER),
    "timestamp_overflow",
    `Invalid Unix seconds for ${label}`,
    409,
  );
  return Number(value);
}

/**
 * Decodes any known CommunityDirectoryV3 event with strict ABI checking.
 * Returns null only for unrelated informational events outside the tracked set
 * (AdminProposed, AdminAccepted, RegistrarConfigured, RegistrarConsumed).
 */
export function decodeDirectoryRawLog(raw: RawLogInput): DecodedDirectoryEvent | null {
  const topics = normalizeTopics(raw.topics);
  const topic0 = topics[0];
  if (!KNOWN_DIRECTORY_TOPIC_SET.has(topic0)) {
    return null;
  }
  const data = normalizeDataHex(raw.data);
  let decoded;
  try {
    decoded = decodeEventLog({
      abi: COMMUNITY_DIRECTORY_V3_ABI,
      topics,
      data,
      strict: true,
    });
  } catch {
    throw new AggregateError(
      "invalid_directory_log_encoding",
      `Failed to ABI-decode CommunityDirectoryV3 log for topic0 ${topic0}`,
      409,
    );
  }

  switch (decoded.eventName) {
    case "CommunityRegistered":
      return {
        eventName: "CommunityRegistered",
        communityId: requireBytes32(decoded.args.communityId.toLowerCase()),
        registry: requireHexAddress(decoded.args.registry.toLowerCase()),
        tldHash: requireBytes32(decoded.args.tldHash.toLowerCase()),
      };
    case "CommunityBound":
      return {
        eventName: "CommunityBound",
        communityId: requireBytes32(decoded.args.communityId.toLowerCase()),
        communityKey: requireBytes32(decoded.args.binding.communityKey.toLowerCase()),
        installationId: requireBytes32(decoded.args.binding.installationId.toLowerCase()),
      };
    case "OriginConfigured": {
      const digest = requireBytes32(decoded.args.origin.sha256Digest.toLowerCase());
      return {
        eventName: "OriginConfigured",
        communityId: requireBytes32(decoded.args.communityId.toLowerCase()),
        configurationRevision: decoded.args.configurationRevision,
        originSha256: digest === ZERO_BYTES32 ? null : digest,
        originRevision: decoded.args.origin.revision,
        controllerRevision: decoded.args.origin.controllerRevision,
      };
    }
    case "ConfigurationPublished":
      return {
        eventName: "ConfigurationPublished",
        communityId: requireBytes32(decoded.args.communityId.toLowerCase()),
        revision: decoded.args.revision,
        controller: requireHexAddress(decoded.args.controller.toLowerCase()),
        publisher: requireHexAddress(decoded.args.publisher.toLowerCase()),
        operatorPayments: requireHexAddress(decoded.args.operatorPayments.toLowerCase()),
        learningRecords: requireHexAddress(decoded.args.learningRecords.toLowerCase()),
        sha256Digest: requireBytes32(decoded.args.sha256Digest.toLowerCase()),
        uri: decoded.args.uri,
      };
    case "ListingChanged":
      return {
        eventName: "ListingChanged",
        communityId: requireBytes32(decoded.args.communityId.toLowerCase()),
        revision: decoded.args.revision,
        listed: decoded.args.listed,
        reasonSha256: requireBytes32(decoded.args.reasonSha256.toLowerCase()),
      };
    case "Web2Verified":
      return {
        eventName: "Web2Verified",
        communityId: requireBytes32(decoded.args.communityId.toLowerCase()),
        verificationRevision: decoded.args.verificationRevision,
        originRevision: decoded.args.verification.originRevision,
        controllerRevision: decoded.args.verification.controllerRevision,
        observedAtSec: toSafeUnixSeconds(decoded.args.verification.observedAt, "web2.observedAt"),
        validUntilSec: toSafeUnixSeconds(decoded.args.verification.validUntil, "web2.validUntil"),
        evidenceSha256: requireBytes32(decoded.args.verification.evidenceSha256.toLowerCase()),
      };
    case "Web2ProofGenerationAccepted":
      return {
        eventName: "Web2ProofGenerationAccepted",
        communityId: requireBytes32(decoded.args.communityId.toLowerCase()),
        verificationRevision: decoded.args.verificationRevision,
        generation: decoded.args.generation,
      };
    case "Web2Revoked":
      return {
        eventName: "Web2Revoked",
        communityId: requireBytes32(decoded.args.communityId.toLowerCase()),
        verificationRevision: decoded.args.verificationRevision,
        reasonSha256: requireBytes32(decoded.args.reasonSha256.toLowerCase()),
      };
    case "Web2ProofsInvalidated":
      return {
        eventName: "Web2ProofsInvalidated",
        previousVerifier: requireHexAddress(decoded.args.previousVerifier.toLowerCase()),
        newVerifier: requireHexAddress(decoded.args.newVerifier.toLowerCase()),
        generation: decoded.args.generation,
        invalidatedAtSec: toSafeUnixSeconds(decoded.args.invalidatedAt, "web2.invalidatedAt"),
      };
    case "HnsAttached":
      return {
        eventName: "HnsAttached",
        communityId: requireBytes32(decoded.args.communityId.toLowerCase()),
        attachmentRevision: decoded.args.attachmentRevision,
        registry: requireHexAddress(decoded.args.attachment.registry.toLowerCase()),
        namespaceId: requireBytes32(decoded.args.attachment.namespaceId.toLowerCase()),
        namespaceAuthorizationHash: requireBytes32(
          decoded.args.attachment.namespaceAuthorizationHash.toLowerCase(),
        ),
        namespaceAuthorizationRevision: decoded.args.attachment.namespaceAuthorizationRevision,
        controllerRevision: decoded.args.attachment.controllerRevision,
        hnsHeight: decoded.args.attachment.hnsHeight,
        hnsBlockHash: requireBytes32(decoded.args.attachment.hnsBlockHash.toLowerCase()),
        observedAtSec: toSafeUnixSeconds(decoded.args.attachment.observedAt, "hns.observedAt"),
        validUntilSec: toSafeUnixSeconds(decoded.args.attachment.validUntil, "hns.validUntil"),
        evidenceSha256: requireBytes32(decoded.args.attachment.evidenceSha256.toLowerCase()),
      };
    case "HnsProofGenerationAccepted":
      return {
        eventName: "HnsProofGenerationAccepted",
        communityId: requireBytes32(decoded.args.communityId.toLowerCase()),
        attachmentRevision: decoded.args.attachmentRevision,
        generation: decoded.args.generation,
      };
    case "HnsRevoked":
      return {
        eventName: "HnsRevoked",
        communityId: requireBytes32(decoded.args.communityId.toLowerCase()),
        attachmentRevision: decoded.args.attachmentRevision,
        reasonSha256: requireBytes32(decoded.args.reasonSha256.toLowerCase()),
      };
    case "HnsProofsInvalidated":
      return {
        eventName: "HnsProofsInvalidated",
        previousVerifier: requireHexAddress(decoded.args.previousVerifier.toLowerCase()),
        newVerifier: requireHexAddress(decoded.args.newVerifier.toLowerCase()),
        generation: decoded.args.generation,
        invalidatedAtSec: toSafeUnixSeconds(decoded.args.invalidatedAt, "hns.invalidatedAt"),
      };
    case "VerificationRolesChanged":
      return {
        eventName: "VerificationRolesChanged",
        web2Verifier: requireHexAddress(decoded.args.web2Verifier.toLowerCase()),
        namespaceVerifier: requireHexAddress(decoded.args.namespaceVerifier.toLowerCase()),
        listingAuthority: requireHexAddress(decoded.args.listingAuthority.toLowerCase()),
      };
    case "RegistryAdmitted": {
      const commitHex = decoded.args.source.sourceCommit.toLowerCase();
      insist(/^0x[0-9a-f]{40}$/.test(commitHex), "invalid_registry_source_commit");
      return {
        eventName: "RegistryAdmitted",
        registry: requireHexAddress(decoded.args.registry.toLowerCase()),
        runtimeCodeHash: requireBytes32(decoded.args.source.runtimeCodeHash.toLowerCase()),
        sourceCommit: commitHex.slice(2),
        abiSha256: requireBytes32(decoded.args.source.abiSha256.toLowerCase()),
      };
    }
    case "ControllerTransferProposed":
      return {
        eventName: "ControllerTransferProposed",
        communityId: requireBytes32(decoded.args.communityId.toLowerCase()),
        proposalId: decoded.args.proposal.proposalId,
        baseRevision: decoded.args.proposal.baseRevision,
        deadlineSec: toSafeUnixSeconds(decoded.args.proposal.deadline, "transfer.deadline"),
        proposedController: requireHexAddress(decoded.args.proposal.proposedController.toLowerCase()),
        configurationHash: requireBytes32(decoded.args.proposal.configurationHash.toLowerCase()),
      };
    case "ControllerTransferCleared":
      return {
        eventName: "ControllerTransferCleared",
        communityId: requireBytes32(decoded.args.communityId.toLowerCase()),
        proposalId: decoded.args.proposalId,
      };
  }
}

/**
 * Decodes a CommunityPostsV1 log strictly. Returns null only for unrelated topic0 values.
 */
export function decodePostsRawLog(raw: RawLogInput): DecodedPostRevisionPublishedEvent | null {
  const topics = normalizeTopics(raw.topics);
  if (topics[0] !== POSTS_EVENT_TOPICS.PostRevisionPublished) {
    return null;
  }
  const data = normalizeDataHex(raw.data);
  let decoded;
  try {
    decoded = decodeEventLog({
      abi: COMMUNITY_POSTS_V1_ABI,
      eventName: "PostRevisionPublished",
      topics,
      data,
      strict: true,
    });
  } catch {
    throw new AggregateError(
      "invalid_posts_log_encoding",
      "Failed to ABI-decode CommunityPostsV1 PostRevisionPublished log",
      409,
    );
  }
  insist(
    decoded.args.kind === 0 || decoded.args.kind === 1,
    "unsupported_post_kind",
    `Unsupported CommunityPostsV1 kind ${decoded.args.kind}`,
    409,
  );
  return {
    eventName: "PostRevisionPublished",
    communityId: requireBytes32(decoded.args.communityId.toLowerCase()),
    postId: requireBytes32(decoded.args.postId.toLowerCase()),
    authorId: requireBytes32(decoded.args.authorId.toLowerCase()),
    kind: decoded.args.kind === 0 ? "song" : "video",
    kindCode: decoded.args.kind,
    revision: decoded.args.revision,
    configurationRevision: decoded.args.configurationRevision,
    manifestSha256: requireBytes32(decoded.args.manifestSha256.toLowerCase()),
    manifestUri: decoded.args.manifestURI,
  };
}

export interface ExtractedTipAdverseHold {
  readonly scopeKind: "proof_type" | "community" | "post";
  readonly communityId?: Hex;
  readonly targetId?: Hex;
  readonly proofType?: "web2" | "hns";
  readonly reasonCode: string;
}

/**
 * Exact SPEC.md:810 adverse-hold classifier for unconfirmed tip logs.
 * ControllerTransferCleared alone never emits a hold (acceptance emits ListingChanged +
 * OriginConfigured + ConfigurationPublished). PostRevisionPublished holds only (communityId, postId).
 */
export function extractAdverseHoldFromTipLog(
  contractKind: "directory" | "posts",
  raw: RawLogInput,
): ExtractedTipAdverseHold | null {
  if (contractKind === "posts") {
    const evt = decodePostsRawLog(raw);
    if (!evt) return null;
    return {
      scopeKind: "post",
      communityId: evt.communityId,
      targetId: evt.postId,
      reasonCode: "post_update_tip",
    };
  }
  const evt = decodeDirectoryRawLog(raw);
  if (!evt) return null;
  switch (evt.eventName) {
    case "ListingChanged":
      if (evt.listed) return null;
      return {
        scopeKind: "community",
        communityId: evt.communityId,
        reasonCode: "delist_tip",
      };
    case "Web2ProofsInvalidated":
      return {
        scopeKind: "proof_type",
        proofType: "web2",
        reasonCode: "web2_invalidated",
      };
    case "HnsProofsInvalidated":
      return {
        scopeKind: "proof_type",
        proofType: "hns",
        reasonCode: "hns_invalidated",
      };
    case "Web2Revoked":
      return {
        scopeKind: "proof_type",
        communityId: evt.communityId,
        proofType: "web2",
        reasonCode: "web2_revoked",
      };
    case "HnsRevoked":
      return {
        scopeKind: "proof_type",
        communityId: evt.communityId,
        proofType: "hns",
        reasonCode: "hns_revoked",
      };
    case "OriginConfigured":
      return {
        scopeKind: "community",
        communityId: evt.communityId,
        reasonCode: "origin_configured_tip",
      };
    case "ControllerTransferCleared":
    case "ControllerTransferProposed":
    case "CommunityRegistered":
    case "CommunityBound":
    case "ConfigurationPublished":
    case "Web2Verified":
    case "Web2ProofGenerationAccepted":
    case "HnsAttached":
    case "HnsProofGenerationAccepted":
    case "VerificationRolesChanged":
    case "RegistryAdmitted":
      return null;
  }
}
