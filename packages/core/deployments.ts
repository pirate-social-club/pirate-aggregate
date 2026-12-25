import { keccak256, toBytes, type Address, type Hex } from "viem";
import {
  AggregateError,
  GIT_COMMIT_RE,
  insist,
  isPlainObject,
  parseStrictJson,
  requireBytes32,
  requireExactKeys,
  requireFiniteInt,
  requireHexAddress,
  requireUint64String,
  sha256Hex,
} from "./identity.ts";

export const MAX_PRODUCTION_SAFE_AGE_SECONDS = 600;
export const MAX_PRODUCTION_WATCHER_STALE_SECONDS = 30;
export const MAX_PRODUCTION_LOCAL_GRANT_SECONDS = 30;
export const MAX_PRODUCTION_POLL_INTERVAL_SECONDS = 30;

// Exact CommunityDirectoryV3 event topic0 hashes from the pinned ABI.
export const DIRECTORY_TOPIC_CONFIGURATION_PUBLISHED: Hex = keccak256(
  toBytes("ConfigurationPublished(bytes32,uint64,address,address,address,address,bytes32,string)"),
);
export const DIRECTORY_TOPIC_ORIGIN_CONFIGURED: Hex = keccak256(
  toBytes("OriginConfigured(bytes32,uint64,(bytes32,uint64,uint64))"),
);

export interface DirectoryPin {
  readonly contract: "CommunityDirectoryV3";
  readonly address: Address;
  readonly deploymentBlock: bigint;
  readonly runtimeHash: Hex;
  readonly abiSha256: Hex;
  readonly sourceCommit: string;
}

export interface PostsPin {
  readonly contract: "CommunityPostsV1";
  readonly address: Address;
  readonly deploymentBlock: bigint;
  readonly runtimeHash: Hex;
}

export interface AdmittedDeploymentConfig {
  readonly deploymentId: string;
  readonly enabled: true;
  readonly networkLabel: string;
  readonly isTestnet: boolean;
  readonly chainId: number;
  readonly genesisHash: Hex;
  readonly directory: DirectoryPin;
  readonly posts: PostsPin;
  readonly maxSafeBlockAgeSeconds: number;
  readonly maxWatcherStaleSeconds: number;
  readonly maxLocalGrantAgeSeconds: number;
  readonly pollIntervalSeconds: number;
}

export interface ReservedDeploymentConfig {
  readonly deploymentId: string;
  readonly enabled: false;
  readonly networkLabel: string;
  readonly isTestnet: boolean;
  readonly chainId: number;
  readonly note: string;
}

export type DeploymentConfigEntry = AdmittedDeploymentConfig | ReservedDeploymentConfig;

export interface DeploymentRegistry {
  readonly schema: "pirate.aggregate-deployments/1";
  readonly deployments: readonly DeploymentConfigEntry[];
}

const DEPLOYMENT_ID_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;

/**
 * Production deployment registry parser.
 * Strictly enforces MegaETH testnet 6343 (isTestnet: true) as the only enabled
 * chain in v1 and enforces SPEC.md freshness ceilings. No simulation switch exists here.
 */
export function parseDeploymentRegistry(raw: string | Uint8Array): DeploymentRegistry {
  const parsed = parseStrictJson(raw, 256 * 1024);
  const root = requireExactKeys(parsed, ["schema", "deployments"], "deployment registry");
  insist(
    root.schema === "pirate.aggregate-deployments/1",
    "invalid_deployment_schema",
    "Unsupported deployment registry schema",
  );
  insist(Array.isArray(root.deployments) && root.deployments.length > 0, "invalid_deployments", "deployments must be non-empty");

  const seenIds = new Set<string>();
  const deployments: DeploymentConfigEntry[] = [];

  for (const item of root.deployments) {
    insist(isPlainObject(item), "invalid_deployment_entry", "Deployment entry must be an object");
    insist(
      typeof item.deploymentId === "string" && DEPLOYMENT_ID_RE.test(item.deploymentId),
      "invalid_deployment_id",
      "Invalid deploymentId",
    );
    insist(!seenIds.has(item.deploymentId), "duplicate_deployment_id", `Duplicate deploymentId: ${item.deploymentId}`);
    seenIds.add(item.deploymentId);

    insist(typeof item.enabled === "boolean", "invalid_deployment_enabled", "enabled must be boolean");
    insist(
      typeof item.networkLabel === "string" && item.networkLabel.trim().length > 0 && item.networkLabel.length <= 64,
      "invalid_network_label",
      "Invalid networkLabel",
    );
    insist(typeof item.isTestnet === "boolean", "invalid_is_testnet", "isTestnet must be boolean");
    const chainId = requireFiniteInt(item.chainId, 1, Number.MAX_SAFE_INTEGER, "chainId");

    if (!item.enabled) {
      const reserved = requireExactKeys(
        item,
        ["deploymentId", "enabled", "networkLabel", "isTestnet", "chainId", "note"],
        `reserved deployment ${item.deploymentId}`,
      );
      insist(
        typeof reserved.note === "string" && reserved.note.length > 0 && reserved.note.length <= 512,
        "invalid_note",
        "Reserved deployment requires note",
      );
      if (chainId === 4326) {
        insist(item.isTestnet === false, "invalid_network_classification", "Chain 4326 must have isTestnet=false");
        insist(!/testnet/i.test(item.networkLabel), "invalid_network_label", "Mainnet 4326 label must not advertise testnet");
      }
      deployments.push({
        deploymentId: item.deploymentId,
        enabled: false,
        networkLabel: item.networkLabel,
        isTestnet: item.isTestnet,
        chainId,
        note: reserved.note,
      });
      continue;
    }

    insist(
      chainId === 6343,
      "unauthorized_chain_enabled",
      `Chain ${chainId} is not authorized in production v1 (only MegaETH testnet 6343 is enabled)`,
    );
    insist(
      item.isTestnet === true,
      "invalid_network_classification",
      "MegaETH testnet 6343 must declare isTestnet=true",
    );
    insist(
      /testnet/i.test(item.networkLabel) && !/mainnet/i.test(item.networkLabel),
      "invalid_network_label",
      "MegaETH testnet 6343 networkLabel must clearly identify testnet and not mainnet",
    );

    const admitted = requireExactKeys(
      item,
      [
        "deploymentId",
        "enabled",
        "networkLabel",
        "isTestnet",
        "chainId",
        "genesisHash",
        "directory",
        "posts",
        "maxSafeBlockAgeSeconds",
        "maxWatcherStaleSeconds",
        "maxLocalGrantAgeSeconds",
        "pollIntervalSeconds",
      ],
      `admitted deployment ${item.deploymentId}`,
    );

    const dirObj = requireExactKeys(
      admitted.directory,
      ["contract", "address", "deploymentBlock", "runtimeHash", "abiSha256", "sourceCommit"],
      `${item.deploymentId}.directory`,
    );
    insist(dirObj.contract === "CommunityDirectoryV3", "invalid_directory_contract", "Expected CommunityDirectoryV3");
    insist(
      typeof dirObj.sourceCommit === "string" && GIT_COMMIT_RE.test(dirObj.sourceCommit),
      "invalid_source_commit",
      "Invalid 40-hex sourceCommit",
    );

    const postsObj = requireExactKeys(
      admitted.posts,
      ["contract", "address", "deploymentBlock", "runtimeHash"],
      `${item.deploymentId}.posts`,
    );
    insist(postsObj.contract === "CommunityPostsV1", "invalid_posts_contract", "Expected CommunityPostsV1");

    const dirStart = requireUint64String(dirObj.deploymentBlock, "directory.deploymentBlock");
    const postsStart = requireUint64String(postsObj.deploymentBlock, "posts.deploymentBlock");
    insist(dirStart > 0n && postsStart > 0n, "invalid_deployment_block", "Deployment start blocks must be > 0");

    deployments.push({
      deploymentId: item.deploymentId,
      enabled: true,
      networkLabel: item.networkLabel,
      isTestnet: true,
      chainId: 6343,
      genesisHash: requireBytes32(admitted.genesisHash, "genesisHash"),
      directory: {
        contract: "CommunityDirectoryV3",
        address: requireHexAddress(dirObj.address, "directory.address"),
        deploymentBlock: dirStart,
        runtimeHash: requireBytes32(dirObj.runtimeHash, "directory.runtimeHash"),
        abiSha256: requireBytes32(dirObj.abiSha256, "directory.abiSha256"),
        sourceCommit: dirObj.sourceCommit,
      },
      posts: {
        contract: "CommunityPostsV1",
        address: requireHexAddress(postsObj.address, "posts.address"),
        deploymentBlock: postsStart,
        runtimeHash: requireBytes32(postsObj.runtimeHash, "posts.runtimeHash"),
      },
      maxSafeBlockAgeSeconds: requireFiniteInt(
        admitted.maxSafeBlockAgeSeconds,
        1,
        MAX_PRODUCTION_SAFE_AGE_SECONDS,
        "maxSafeBlockAgeSeconds",
      ),
      maxWatcherStaleSeconds: requireFiniteInt(
        admitted.maxWatcherStaleSeconds,
        1,
        MAX_PRODUCTION_WATCHER_STALE_SECONDS,
        "maxWatcherStaleSeconds",
      ),
      maxLocalGrantAgeSeconds: requireFiniteInt(
        admitted.maxLocalGrantAgeSeconds,
        1,
        MAX_PRODUCTION_LOCAL_GRANT_SECONDS,
        "maxLocalGrantAgeSeconds",
      ),
      pollIntervalSeconds: requireFiniteInt(
        admitted.pollIntervalSeconds,
        1,
        MAX_PRODUCTION_POLL_INTERVAL_SECONDS,
        "pollIntervalSeconds",
      ),
    });
  }

  return {
    schema: "pirate.aggregate-deployments/1",
    deployments,
  };
}

export interface StartupPinProbe {
  getChainId(): Promise<number>;
  getBlockHash(blockNumber: bigint): Promise<Hex | null>;
  getCodeAt(address: Address, blockNumber: bigint): Promise<Hex>;
  getPostsDirectoryAt(postsAddress: Address, blockNumber: bigint): Promise<Address>;
  getDirectoryCompactAbiJson(): string;
}

/**
 * Verifies every pinned invariant at startup or periodic recheck against a pinned safe block.
 * Throws AggregateError with a coarse freeze code on any mismatch.
 */
export async function verifyDeploymentPinsAtSafeBlock(
  deployment: AdmittedDeploymentConfig,
  safeBlockNumber: bigint,
  probe: StartupPinProbe,
): Promise<void> {
  insist(
    safeBlockNumber >= deployment.directory.deploymentBlock &&
      safeBlockNumber >= deployment.posts.deploymentBlock,
    "safe_block_before_deployment",
    "Safe block predates deployment blocks",
    503,
  );

  const chainId = await probe.getChainId();
  insist(chainId === deployment.chainId, "chain_id_mismatch", `Expected chain ${deployment.chainId}, got ${chainId}`, 503);

  const genesis = await probe.getBlockHash(0n);
  insist(genesis?.toLowerCase() === deployment.genesisHash, "genesis_hash_mismatch", "Genesis block hash mismatch", 503);

  const abiDigest = sha256Hex(probe.getDirectoryCompactAbiJson());
  insist(abiDigest === deployment.directory.abiSha256, "directory_abi_mismatch", "Directory ABI SHA-256 mismatch", 503);

  const dirBefore = await probe.getCodeAt(deployment.directory.address, deployment.directory.deploymentBlock - 1n);
  insist(dirBefore === "0x", "directory_code_before_start", "Directory bytecode exists before deploymentBlock", 503);

  const dirAtStart = await probe.getCodeAt(deployment.directory.address, deployment.directory.deploymentBlock);
  insist(dirAtStart !== "0x" && keccak256(dirAtStart) === deployment.directory.runtimeHash, "directory_runtime_mismatch", "Directory runtime Keccak mismatch at start", 503);

  const dirAtSafe = await probe.getCodeAt(deployment.directory.address, safeBlockNumber);
  insist(dirAtSafe !== "0x" && keccak256(dirAtSafe) === deployment.directory.runtimeHash, "directory_runtime_mismatch", "Directory runtime Keccak mismatch at safe block", 503);

  const postsBefore = await probe.getCodeAt(deployment.posts.address, deployment.posts.deploymentBlock - 1n);
  insist(postsBefore === "0x", "posts_code_before_start", "Posts bytecode exists before deploymentBlock", 503);

  const postsAtStart = await probe.getCodeAt(deployment.posts.address, deployment.posts.deploymentBlock);
  insist(postsAtStart !== "0x" && keccak256(postsAtStart) === deployment.posts.runtimeHash, "posts_runtime_mismatch", "Posts runtime Keccak mismatch at start", 503);

  const postsAtSafe = await probe.getCodeAt(deployment.posts.address, safeBlockNumber);
  insist(postsAtSafe !== "0x" && keccak256(postsAtSafe) === deployment.posts.runtimeHash, "posts_runtime_mismatch", "Posts runtime Keccak mismatch at safe block", 503);

  const postsDirectory = (await probe.getPostsDirectoryAt(deployment.posts.address, safeBlockNumber)).toLowerCase();
  if (postsDirectory !== deployment.directory.address) {
    throw new AggregateError("posts_directory_mismatch", "Posts.directory() does not match pinned Directory address", 503);
  }
}
