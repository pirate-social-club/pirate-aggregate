// Chain RPC abstraction, MegaETH error classifier (including pruned-state 4444),
// and adaptive bounded window log scanner (SPEC.md Section 6).
// Provenance for error classification patterns: pirate-operators commit 5f686caf7f87669ad3b0fda1333cd3aa5b2b32f9
// (packages/community/directory-log-pages.ts).

import type { Address, Hex, PublicClient } from "viem";
import { COMMUNITY_DIRECTORY_V3_ABI, COMMUNITY_POSTS_V1_ABI } from "../core/chain-abi.ts";
import { AggregateError, insist, requireBytes32, requireHexAddress } from "../core/identity.ts";

export interface RpcBlockHeader {
  readonly number: bigint;
  readonly hash: Hex;
  readonly parentHash: Hex;
  readonly timestampSec: number;
}

export interface RpcRawLog {
  readonly address: Address;
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  readonly transactionHash: Hex;
  readonly transactionIndex: number;
  readonly logIndex: number;
  readonly topics: readonly Hex[];
  readonly data: Hex;
  readonly removed?: boolean;
}

export interface RpcTxReceipt {
  readonly transactionHash: Hex;
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  readonly transactionIndex: number;
  readonly status: "success" | "reverted";
  readonly logs: readonly RpcRawLog[];
}

export interface ProofAuthorityRead {
  readonly verifier: Address;
  readonly generation: bigint;
  readonly invalidatedAtSec: number;
}

export interface DirectoryCommunityStateRead {
  readonly communityKey: Hex;
  readonly installationId: Hex;
  readonly configurationRevision: bigint;
  readonly controller: Address;
  readonly publisher: Address;
  readonly configSha256: Hex;
  readonly configUri: string;
  readonly listingRevision: bigint;
  readonly listed: boolean;
  readonly originSha256: Hex | null;
  readonly originRevision: bigint;
  readonly controllerRevision: bigint;
  readonly web2Revision: bigint;
  readonly web2OriginRevision: bigint;
  readonly web2ControllerRevision: bigint;
  readonly web2ObservedAtSec: number;
  readonly web2ValidUntilSec: number;
  readonly web2AcceptedGen: bigint;
  readonly hnsRevision: bigint;
  readonly hnsRegistry: Address | null;
  readonly hnsControllerRevision: bigint;
  readonly hnsObservedAtSec: number;
  readonly hnsValidUntilSec: number;
  readonly hnsAcceptedGen: bigint;
}

export interface PostsRevisionStateRead {
  readonly authorId: Hex;
  readonly kind: "song" | "video";
  readonly revision: bigint;
  readonly configurationRevision: bigint;
  readonly manifestSha256: Hex;
  readonly manifestUri: string;
}

export interface ChainSource {
  readonly name: string;
  /** Independent provider frontend identifier; primary and secondary must differ. */
  readonly providerGroup: string;
  getChainId(): Promise<number>;
  getBlockByNumber(blockNumber: bigint): Promise<RpcBlockHeader | null>;
  getSafeBlock(): Promise<RpcBlockHeader>;
  getLatestBlock(): Promise<RpcBlockHeader>;
  getCode(address: Address, blockNumber: bigint): Promise<Hex>;
  getLogs(params: {
    readonly address: Address;
    readonly fromBlock: bigint;
    readonly toBlock: bigint;
  }): Promise<readonly RpcRawLog[]>;
  getTransactionReceipt(txHash: Hex): Promise<RpcTxReceipt | null>;
  getPostsDirectory(postsAddress: Address, blockNumber: bigint): Promise<Address>;
  getProofAuthority(
    directoryAddress: Address,
    proofType: "web2" | "hns",
    blockNumber: bigint,
  ): Promise<ProofAuthorityRead>;
  getDirectoryCommunityState(
    directoryAddress: Address,
    communityId: Hex,
    blockNumber: bigint,
  ): Promise<DirectoryCommunityStateRead | null>;
  getPostsRevisionState(
    postsAddress: Address,
    communityId: Hex,
    postId: Hex,
    blockNumber: bigint,
  ): Promise<PostsRevisionStateRead | null>;
}

export type RpcErrorKind =
  | "pruned_4444"
  | "span"
  | "results"
  | "timeout"
  | "rate_limit"
  | "transient"
  | "fatal";

const NON_RETRYABLE_STATUSES = new Set([401, 402, 403]);
const RATE_LIMIT_STATUSES = new Set([429]);
const TIMEOUT_STATUSES = new Set([408, 504]);
const TIMEOUT_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
]);
const TRANSIENT_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ERR_SOCKET_CLOSED",
  "UND_ERR_SOCKET",
]);

const PRUNED_4444_RE =
  /(?:rpc\s+error|error\s+code|code)\s*[:=#]?\s*4444\b|historical\s+state.*4444|4444.*pruned|pruned historical|missing trie node|state has been pruned/i;
const NON_RETRYABLE_RE = /quota|unauthori[sz]ed|forbidden/i;
const RATE_LIMIT_RE = /too many requests|rate[ -]?limit/i;
const TIMEOUT_RE = /timed?\s*out|took too long to respond|\btimeout\b|etimedout/i;
const TRANSIENT_RE =
  /service unavailable|bad gateway|internal server error|gateway error|fetch failed|socket hang up|connection reset|connection refused/i;
const RESULT_LIMIT_RES = [
  /too many (?:logs|results)|(?:more than|limit of) [\d,]+ (?:logs|results)/i,
  /(?:log response|response body|response|result set|result)(?: size)? (?:is )?too large/i,
  /(?:response(?: body)?|result) size (?:limit )?exceed|response body exceeded the size limit/i,
];
const SPAN_LIMIT_RES = [
  /block (?:range|span) (?:is )?(?:too (?:wide|large)|exceed|limited to|limit)/i,
  /(?:max(?:imum)?|allowed) block range|(?:smaller|narrower) block range/i,
  /(?:limit(?:ed)? to|at most|up to) (?:an? )?[\d,]+ (?:blocks?\b|range of blocks)/i,
];

/**
 * Classifies RPC / transport errors, explicitly distinguishing MegaETH 4444
 * pruned historical state from window-span/result limits and transient failures.
 */
export function classifyRpcError(error: unknown): RpcErrorKind {
  const seen = new Set<object>();
  const messages: string[] = [];
  let sawPruned = false;
  let sawRateLimit = false;
  let sawTimeout = false;
  let sawTransient = false;
  let sawNonRetryable = false;

  let cur: unknown = error;
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    const rec = cur as Record<string, unknown>;
    const code = rec.code;
    const status = rec.status;
    if (code === 4444 || code === "4444") {
      sawPruned = true;
    }
    if (
      (typeof code === "number" && NON_RETRYABLE_STATUSES.has(code)) ||
      (typeof status === "number" && NON_RETRYABLE_STATUSES.has(status))
    ) {
      sawNonRetryable = true;
    }
    if (
      (typeof code === "number" && RATE_LIMIT_STATUSES.has(code)) ||
      (typeof status === "number" && RATE_LIMIT_STATUSES.has(status))
    ) {
      sawRateLimit = true;
    }
    if (
      rec.name === "TimeoutError" ||
      rec.name === "AbortError" ||
      (typeof code === "string" && TIMEOUT_CODES.has(code)) ||
      (typeof status === "number" && TIMEOUT_STATUSES.has(status))
    ) {
      sawTimeout = true;
    }
    if (
      (typeof code === "string" && TRANSIENT_CODES.has(code)) ||
      (typeof status === "number" && status >= 500 && status <= 599)
    ) {
      sawTransient = true;
    }
    for (const field of [rec.name, rec.shortMessage ?? rec.message, rec.details]) {
      if (typeof field === "string") messages.push(field);
    }
    cur = rec.cause;
  }

  const combined = messages.join("\n");
  if (sawPruned || PRUNED_4444_RE.test(combined)) return "pruned_4444";
  if (sawNonRetryable || NON_RETRYABLE_RE.test(combined)) return "fatal";
  if (RESULT_LIMIT_RES.some((r) => r.test(combined))) return "results";
  if (SPAN_LIMIT_RES.some((r) => r.test(combined))) return "span";
  if (sawRateLimit || RATE_LIMIT_RE.test(combined)) return "rate_limit";
  if (sawTimeout || TIMEOUT_RE.test(combined)) return "timeout";
  if (sawTransient || TRANSIENT_RE.test(combined)) return "transient";
  return "fatal";
}

export interface AdaptiveScannedRange {
  readonly fromBlock: bigint;
  readonly toBlock: bigint;
  readonly logs: readonly RpcRawLog[];
}

export interface AdaptiveScanOptions {
  readonly initialWindowBlocks?: bigint;
  readonly maxRetriesPerWindow?: number;
  readonly maxTimeoutHalvings?: number;
  readonly retryDelaysMs?: readonly number[];
  readonly sleep?: (ms: number) => Promise<void>;
  readonly expectedAddress?: Address;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Scans [fromBlock, toBlock] across bounded adaptive windows without assuming
 * any fixed provider window limit. Splits cleanly on span/result/timeout errors,
 * preserves exact contiguous sub-ranges (including empty zero-log sub-ranges),
 * and immediately surfaces pruned_4444 or fatal errors without advancing coverage.
 */
export async function scanLogsAdaptive(
  fromBlock: bigint,
  toBlock: bigint,
  fetchWindow: (from: bigint, to: bigint) => Promise<readonly RpcRawLog[]>,
  options: AdaptiveScanOptions = {},
): Promise<readonly AdaptiveScannedRange[]> {
  if (fromBlock > toBlock) return [];
  const initialWindow = options.initialWindowBlocks ?? 10_000n;
  insist(initialWindow >= 1n, "invalid_scan_window", "initialWindowBlocks must be >= 1");
  const maxRetries = options.maxRetriesPerWindow ?? 2;
  const maxTimeoutHalvings = options.maxTimeoutHalvings ?? 6;
  const retryDelaysMs = options.retryDelaysMs ?? [200, 800];
  const sleep = options.sleep ?? defaultSleep;

  const ranges: AdaptiveScannedRange[] = [];
  let maxWindow = initialWindow;

  async function scanSubrange(rangeStart: bigint, rangeEnd: bigint): Promise<void> {
    let cursor = rangeStart;
    while (cursor <= rangeEnd) {
      let currentEnd = cursor + maxWindow - 1n < rangeEnd ? cursor + maxWindow - 1n : rangeEnd;
      let attempt = 0;
      let timeoutHalvings = 0;

      for (;;) {
        try {
          const logs = await fetchWindow(cursor, currentEnd);
          const expectedAddrLower = options.expectedAddress?.toLowerCase();
          for (const log of logs) {
            insist(log.removed !== true, "removed_log_in_scan", "RPC returned removed=true log", 503);
            if (expectedAddrLower !== undefined) {
              insist(
                log.address.toLowerCase() === expectedAddrLower,
                "log_emitter_mismatch",
                `Log emitter ${log.address} does not match requested contract ${expectedAddrLower}`,
                503,
              );
            }
            insist(
              log.blockNumber >= cursor && log.blockNumber <= currentEnd,
              "log_outside_scanned_window",
              `Log block ${log.blockNumber} outside requested window [${cursor}, ${currentEnd}]`,
              503,
            );
          }
          ranges.push({ fromBlock: cursor, toBlock: currentEnd, logs });
          cursor = currentEnd + 1n;
          break;
        } catch (error) {
          const kind = classifyRpcError(error);
          const span = currentEnd - cursor + 1n;
          if (kind === "span") {
            if (span <= 1n) throw error;
            const nextSpan = span / 2n;
            if (nextSpan < maxWindow) maxWindow = nextSpan;
            currentEnd = cursor + nextSpan - 1n;
            attempt = 0;
            continue;
          }
          if (kind === "results") {
            if (span <= 1n) throw error;
            const mid = cursor + span / 2n - 1n;
            await scanSubrange(cursor, mid);
            await scanSubrange(mid + 1n, currentEnd);
            cursor = currentEnd + 1n;
            break;
          }
          if (kind === "timeout") {
            if (timeoutHalvings === 0 && attempt < maxRetries) {
              const delay = retryDelaysMs[attempt] ?? retryDelaysMs.at(-1) ?? 0;
              attempt++;
              if (delay > 0) await sleep(delay);
              continue;
            }
            if (span > 1n && timeoutHalvings < maxTimeoutHalvings) {
              timeoutHalvings++;
              const nextSpan = span / 2n;
              if (nextSpan < maxWindow) maxWindow = nextSpan;
              currentEnd = cursor + nextSpan - 1n;
              attempt = 0;
              continue;
            }
            throw error;
          }
          if (kind === "transient" || kind === "rate_limit") {
            if (attempt < maxRetries) {
              const delay = retryDelaysMs[attempt] ?? retryDelaysMs.at(-1) ?? 0;
              attempt++;
              if (delay > 0) await sleep(delay);
              continue;
            }
            throw error;
          }
          throw error;
        }
      }
    }
  }

  await scanSubrange(fromBlock, toBlock);
  return ranges;
}

/**
 * Wraps a viem PublicClient into a ChainSource with strict hex normalization.
 */
export function createViemChainSource(input: {
  readonly name: string;
  readonly providerGroup: string;
  readonly client: PublicClient;
}): ChainSource {
  const { name, providerGroup, client } = input;

  const toHeader = (block: {
    readonly number: bigint | null;
    readonly hash: Hex | null;
    readonly parentHash: Hex;
    readonly timestamp: bigint;
  }): RpcBlockHeader => {
    insist(block.number !== null && block.hash !== null, "pending_block_rejected", "Block missing number or hash", 503);
    return {
      number: block.number,
      hash: requireBytes32(block.hash.toLowerCase(), "block.hash"),
      parentHash: requireBytes32(block.parentHash.toLowerCase(), "block.parentHash"),
      timestampSec: Number(block.timestamp),
    };
  };

  const toLog = (log: {
    readonly address: Address;
    readonly blockNumber: bigint | null;
    readonly blockHash: Hex | null;
    readonly transactionHash: Hex | null;
    readonly transactionIndex: number | null;
    readonly logIndex: number | null;
    readonly topics: readonly Hex[];
    readonly data: Hex;
    readonly removed?: boolean;
  }): RpcRawLog => {
    insist(
      log.blockNumber !== null &&
        log.blockHash !== null &&
        log.transactionHash !== null &&
        log.transactionIndex !== null &&
        log.logIndex !== null,
      "pending_log_rejected",
      "RPC returned incomplete log metadata",
      503,
    );
    return {
      address: requireHexAddress(log.address.toLowerCase()),
      blockNumber: log.blockNumber,
      blockHash: requireBytes32(log.blockHash.toLowerCase()),
      transactionHash: requireBytes32(log.transactionHash.toLowerCase()),
      transactionIndex: log.transactionIndex,
      logIndex: log.logIndex,
      topics: log.topics.map((t) => requireBytes32(t.toLowerCase())),
      data: log.data.toLowerCase() as Hex,
      ...(log.removed !== undefined ? { removed: log.removed } : {}),
    };
  };

  return {
    name,
    providerGroup,
    async getChainId() {
      return client.getChainId();
    },
    async getBlockByNumber(blockNumber) {
      try {
        const block = await client.getBlock({ blockNumber });
        return toHeader(block);
      } catch (error) {
        if (error instanceof Error && error.name === "BlockNotFoundError") return null;
        throw error;
      }
    },
    async getSafeBlock() {
      const block = await client.getBlock({ blockTag: "safe" });
      return toHeader(block);
    },
    async getLatestBlock() {
      const block = await client.getBlock({ blockTag: "latest" });
      return toHeader(block);
    },
    async getCode(address, blockNumber) {
      const code = await client.getCode({ address, blockNumber });
      return (code ?? "0x").toLowerCase() as Hex;
    },
    async getLogs({ address, fromBlock, toBlock }) {
      const logs = await client.getLogs({ address, fromBlock, toBlock });
      return logs.map(toLog);
    },
    async getTransactionReceipt(txHash) {
      try {
        const r = await client.getTransactionReceipt({ hash: txHash });
        return {
          transactionHash: requireBytes32(r.transactionHash.toLowerCase()),
          blockNumber: r.blockNumber,
          blockHash: requireBytes32(r.blockHash.toLowerCase()),
          transactionIndex: r.transactionIndex,
          status: r.status === "success" ? "success" : "reverted",
          logs: r.logs.map(toLog),
        };
      } catch (error) {
        if (error instanceof Error && error.name === "TransactionReceiptNotFoundError") return null;
        throw error;
      }
    },
    async getPostsDirectory(postsAddress, blockNumber) {
      const dir = await client.readContract({
        address: postsAddress,
        abi: COMMUNITY_POSTS_V1_ABI,
        functionName: "directory",
        blockNumber,
      });
      return requireHexAddress(dir.toLowerCase());
    },
    async getProofAuthority(directoryAddress, proofType, blockNumber) {
      const fnName = proofType === "web2" ? "getWeb2ProofAuthority" : "getHnsProofAuthority";
      const [verifier, generation, invalidatedAt] = await client.readContract({
        address: directoryAddress,
        abi: COMMUNITY_DIRECTORY_V3_ABI,
        functionName: fnName,
        blockNumber,
      });
      return {
        verifier: requireHexAddress(verifier.toLowerCase()),
        generation,
        invalidatedAtSec: Number(invalidatedAt),
      };
    },
    async getDirectoryCommunityState(directoryAddress, communityId, blockNumber) {
      const zeroBytes32 = "0x0000000000000000000000000000000000000000000000000000000000000000";
      const zeroAddr = "0x0000000000000000000000000000000000000000";
      let community;
      try {
        community = await client.readContract({
          address: directoryAddress,
          abi: COMMUNITY_DIRECTORY_V3_ABI,
          functionName: "getCommunity",
          args: [communityId],
          blockNumber,
        });
      } catch (error) {
        const msg = error instanceof Error ? `${error.name} ${error.message}` : String(error);
        if (/UnknownCommunity/i.test(msg)) return null;
        throw error;
      }
      const [binding, origin, web2Pair, web2AcceptedGen, hnsPair, hnsAcceptedGen] = await Promise.all([
        client.readContract({
          address: directoryAddress,
          abi: COMMUNITY_DIRECTORY_V3_ABI,
          functionName: "getBinding",
          args: [communityId],
          blockNumber,
        }),
        client.readContract({
          address: directoryAddress,
          abi: COMMUNITY_DIRECTORY_V3_ABI,
          functionName: "getOrigin",
          args: [communityId],
          blockNumber,
        }),
        client.readContract({
          address: directoryAddress,
          abi: COMMUNITY_DIRECTORY_V3_ABI,
          functionName: "getWeb2Verification",
          args: [communityId],
          blockNumber,
        }),
        client.readContract({
          address: directoryAddress,
          abi: COMMUNITY_DIRECTORY_V3_ABI,
          functionName: "getWeb2ProofGeneration",
          args: [communityId],
          blockNumber,
        }),
        client.readContract({
          address: directoryAddress,
          abi: COMMUNITY_DIRECTORY_V3_ABI,
          functionName: "getHnsAttachment",
          args: [communityId],
          blockNumber,
        }),
        client.readContract({
          address: directoryAddress,
          abi: COMMUNITY_DIRECTORY_V3_ABI,
          functionName: "getHnsProofGeneration",
          args: [communityId],
          blockNumber,
        }),
      ]);
      const originShaRaw = origin.sha256Digest.toLowerCase();
      const hnsRegRaw = hnsPair[1].registry.toLowerCase();
      return {
        communityKey: requireBytes32(binding.communityKey.toLowerCase()),
        installationId: requireBytes32(binding.installationId.toLowerCase()),
        configurationRevision: community.configurationRevision,
        controller: requireHexAddress(community.configuration.controller.toLowerCase()),
        publisher: requireHexAddress(community.configuration.publisher.toLowerCase()),
        configSha256: requireBytes32(community.configuration.sha256Digest.toLowerCase()),
        configUri: community.configuration.uri,
        listingRevision: community.listingRevision,
        listed: community.listed,
        originSha256: originShaRaw === zeroBytes32 ? null : requireBytes32(originShaRaw),
        originRevision: origin.revision,
        controllerRevision: origin.controllerRevision,
        web2Revision: web2Pair[0],
        web2OriginRevision: web2Pair[1].originRevision,
        web2ControllerRevision: web2Pair[1].controllerRevision,
        web2ObservedAtSec: Number(web2Pair[1].observedAt),
        web2ValidUntilSec: Number(web2Pair[1].validUntil),
        web2AcceptedGen,
        hnsRevision: hnsPair[0],
        hnsRegistry: hnsRegRaw === zeroAddr ? null : requireHexAddress(hnsRegRaw),
        hnsControllerRevision: hnsPair[1].controllerRevision,
        hnsObservedAtSec: Number(hnsPair[1].observedAt),
        hnsValidUntilSec: Number(hnsPair[1].validUntil),
        hnsAcceptedGen,
      };
    },
    async getPostsRevisionState(postsAddress, communityId, postId, blockNumber) {
      try {
        const post = await client.readContract({
          address: postsAddress,
          abi: COMMUNITY_POSTS_V1_ABI,
          functionName: "getPost",
          args: [communityId, postId],
          blockNumber,
        });
        insist(post.kind === 0 || post.kind === 1, "unsupported_post_kind", `Unsupported kind ${post.kind}`, 409);
        return {
          authorId: requireBytes32(post.authorId.toLowerCase()),
          kind: post.kind === 0 ? "song" : "video",
          revision: post.revision,
          configurationRevision: post.configurationRevision,
          manifestSha256: requireBytes32(post.manifestSha256.toLowerCase()),
          manifestUri: post.manifestURI,
        };
      } catch (error) {
        const msg = error instanceof Error ? `${error.name} ${error.message}` : String(error);
        if (/UnknownPost/i.test(msg)) return null;
        throw error;
      }
    },
  };
}
