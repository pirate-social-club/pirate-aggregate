import { isDeepStrictEqual } from "node:util";
import { decodeAbiParameters, encodeAbiParameters, keccak256, parseAbiParameters, toBytes,
  zeroAddress, zeroHash } from "viem";
import type { Block, Edition, Hex, History, Log, Pins } from "./types.ts";

function requireHistory(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error("Replay history rejected: " + reason);
}

export function word(value: unknown): Hex {
  requireHistory(typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value) && value !== zeroHash, "identifier");
  return value as Hex;
}

export function address(value: unknown): Hex {
  requireHistory(typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value) && value !== zeroAddress, "address");
  return value.toLowerCase() as Hex;
}

export function uri(value: unknown): string {
  requireHistory(typeof value === "string" && /^ipfs:\/\/b[a-z2-7]{58}$/.test(value), "file URI");
  return value;
}

// The synthetic journey has a deterministic anchor, safe hash and empty successor.
export function blockHash(height: number): Hex {
  return `0x${height.toString(16).padStart(64, "0")}`;
}

function checkSource(pins: Pins, source: History, nowMs: number, replacing: boolean) {
  requireHistory(typeof source.providerGroup === "string" && /^[a-z0-9][a-z0-9_.-]{0,63}$/.test(source.providerGroup),
    "provider group");
  requireHistory(source.chainId === pins.chainId && source.genesisHash === word(pins.genesisHash), "chain");
  requireHistory(source.directoryCode === "0x6001600055" && source.postsCode === "0x6002600055" &&
    keccak256(source.directoryCode) === pins.directory.runtimeHash &&
    keccak256(source.postsCode) === pins.posts.runtimeHash, "runtime code");
  requireHistory(source.safe === 100n && source.tip === 101n &&
    Array.isArray(source.blocks) && source.blocks.length === 5, "coverage");

  const transactions = new Set<Hex>();
  for (const [offset, block] of source.blocks.entries()) {
    const height = 97 + offset;
    const parent = offset === 0 ? blockHash(96) : source.blocks[offset - 1].hash;
    requireHistory(block.number === BigInt(height) && block.parentHash === parent, "header");
    if (replacing && height >= 100) word(block.hash);
    else requireHistory(block.hash === blockHash(height), "header");
    const time = block.timestampSec;
    requireHistory(Number.isSafeInteger(time) && time > 0 && time * 1000 <= nowMs &&
      time === source.blocks[0].timestampSec + offset, "block time");
    const count = [0, 4, 3, 1, 0][offset];
    const receipts = replacing && height === 100 ? 1 : count ? 2 : 0;
    requireHistory(Array.isArray(block.receipts) && block.receipts.length === receipts, "receipt count");
    let index = 0;
    for (const [txIndex, receipt] of block.receipts.entries()) {
      const hash = word(receipt.transactionHash);
      requireHistory(!transactions.has(hash) && receipt.status === "success" && receipt.transactionIndex === txIndex &&
        receipt.blockNumber === block.number && receipt.blockHash === block.hash, "receipt");
      transactions.add(hash);
      requireHistory(Array.isArray(receipt.logs) && receipt.logs.length === count, "log count");
      const emitter = height === 100 ? pins.posts : pins.directory;
      for (const log of receipt.logs) {
        requireHistory(log.address === emitter.address && block.number >= emitter.deploymentBlock &&
          log.blockNumber === block.number && log.blockHash === block.hash && log.transactionHash === hash &&
          log.transactionIndex === txIndex && log.logIndex === index &&
          (log.removed === undefined || log.removed === false), "raw log position");
        requireHistory(Array.isArray(log.topics) && log.topics.length >= 2 && log.topics.length <= 4 &&
          log.topics[1] === receipt.logs[0].topics[1] && typeof log.data === "string" &&
          log.data.length <= 2048 && /^0x(?:[a-f0-9]{2})+$/.test(log.data), "raw log");
        index++;
      }
    }
  }
  requireHistory(nowMs - source.blocks[3].timestampSec * 1000 <= pins.maxSafeBlockAgeSeconds * 1000, "stale safe block");
}

// Only the three static tuples in these signatures are supported. Their ABI
// payloads are consecutive words. Keep tuple delimiters in the topic hash.
export function unpack(log: Log, name: string, fields: string, indexed = "bytes32") {
  const signature = `${name}(${indexed},${fields})`;
  requireHistory(log.topics.length === indexed.split(",").length + 1 &&
    log.topics[0] === keccak256(toBytes(signature)), name);
  const params = parseAbiParameters(fields.replace(/[()]/g, ""));
  const values = decodeAbiParameters(params, log.data);
  requireHistory(encodeAbiParameters(params, values) === log.data, "noncanonical " + name);
  return values;
}

function registration(logs: readonly Log[], chainId: number) {
  const [registered, bound, origin, config] = logs;
  const communityId = word(registered.topics[1]);
  const [tld] = unpack(registered, "CommunityRegistered", "bytes32", "bytes32,address");
  requireHistory(registered.topics[2] === zeroHash && tld === zeroHash, "registry");
  const [key, installation] = unpack(bound, "CommunityBound", "(bytes32,bytes32)");
  const communityKey = word(key);
  const derived = keccak256(encodeAbiParameters(parseAbiParameters("bytes32,uint256,bytes32"),
    [keccak256(toBytes("pirate.community/2")), BigInt(chainId), communityKey]));
  requireHistory(communityId === derived, "community binding");
  const [revision, digest, originRev, controllerRev] =
    unpack(origin, "OriginConfigured", "uint64,(bytes32,uint64,uint64)");
  const [configRev, controller, publisher, payments, records, configHash, configUri] =
    unpack(config, "ConfigurationPublished", "uint64,address,address,address,address,bytes32,string");
  requireHistory(revision === 1n && configRev === revision && originRev === 1n && controllerRev === 1n &&
    payments === zeroAddress && records === zeroAddress, "initial configuration");
  return { communityId, communityKey, installationId: word(installation), originSha256: word(digest),
    controller: address(controller), publisher: address(publisher), configSha256: word(configHash), configUri: uri(configUri) };
}

function proof(logs: readonly Log[], timestampSec: number, nowMs: number) {
  const [listing, verified, accepted] = logs;
  const [listingRev, listed, reason] = unpack(listing, "ListingChanged", "uint64,bool,bytes32");
  requireHistory(listingRev === 1n && listed === true && reason === zeroHash, "listing");
  const [revision, originRev, controllerRev, observed, until, evidence] =
    unpack(verified, "Web2Verified", "uint64,(uint64,uint64,uint64,uint64,bytes32)");
  const [acceptedRev, generation] = unpack(accepted, "Web2ProofGenerationAccepted", "uint64,uint64");
  requireHistory(revision === 1n && originRev === 1n && controllerRev === 1n &&
    acceptedRev === revision && generation === 1n, "proof binding");
  word(evidence);
  requireHistory(typeof observed === "bigint" && observed === BigInt(timestampSec) && typeof until === "bigint" &&
    until > observed && until <= observed + 30n * 86400n, "proof interval");
  const proofUntilMs = Number(until) * 1000;
  requireHistory(Number.isSafeInteger(proofUntilMs) && nowMs < proofUntilMs, "proof expiry");
  return proofUntilMs;
}

function publication(log: Log, block: Block) {
  const [kind, revision, configRev, digest, file] =
    unpack(log, "PostRevisionPublished", "uint8,uint64,uint64,bytes32,string", "bytes32,bytes32,bytes32");
  requireHistory(kind === 0 && revision === 1n && configRev === 1n, "song revision");
  return { postId: word(log.topics[2]), authorId: word(log.topics[3]), manifestSha256: word(digest),
    manifestUri: uri(file), revision: String(revision), publishedAt: block.timestampSec,
    txIndex: log.transactionIndex, logIndex: log.logIndex };
}

function readHistory(pins: Pins, histories: History[], nowMs: number, replacing: boolean): Edition[] {
  requireHistory(pins.chainId === 6343 && pins.deploymentId === "megaeth-6343-v1" &&
    pins.directory.deploymentBlock === 98n && pins.posts.deploymentBlock === 99n &&
    address(pins.directory.address) !== address(pins.posts.address), "deployment");
  requireHistory(Number.isSafeInteger(nowMs) && Number.isSafeInteger(pins.maxSafeBlockAgeSeconds) &&
    pins.maxSafeBlockAgeSeconds > 0 && pins.maxSafeBlockAgeSeconds <= 600, "clock");
  requireHistory(Array.isArray(histories) && histories.length === 2 &&
    histories[0].providerGroup !== histories[1].providerGroup, "independent providers");
  for (const history of histories) checkSource(pins, history, nowMs, replacing);
  const [primary, secondary] = histories;
  requireHistory(isDeepStrictEqual(primary.blocks, secondary.blocks), "source disagreement");

  const [, directory, listings, posts] = primary.blocks;
  const communities = new Map<Hex, ReturnType<typeof registration>>();
  const proofs = new Map<Hex, number>();
  for (const { logs } of directory.receipts) {
    const community = registration(logs, pins.chainId);
    requireHistory(!communities.has(community.communityId), "duplicate registration");
    communities.set(community.communityId, community);
  }
  for (const { logs } of listings.receipts) {
    const id = word(logs[0].topics[1]);
    requireHistory(communities.has(id) && !proofs.has(id), "unexpected proof");
    proofs.set(id, proof(logs, listings.timestampSec, nowMs));
  }
  return posts.receipts.map(({ logs }) => {
    const id = word(logs[0].topics[1]);
    const community = communities.get(id);
    const proofUntilMs = proofs.get(id);
    requireHistory(community && proofUntilMs !== undefined, "unverified or repeated publication");
    proofs.delete(id);
    return { ...community, proofUntilMs, ...publication(logs[0], posts) };
  });
}

export function reduceHistory(pins: Pins, histories: History[], nowMs: number): Edition[] {
  return readHistory(pins, histories, nowMs, false);
}

export function replacement(
  pins: Pins, before: History[], after: History[], nowMs: number,
): { ancestor: Block; editions: Edition[] } {
  reduceHistory(pins, before, nowMs);
  const editions = readHistory(pins, after, nowMs, true);
  requireHistory(after.every(source => before.some(old => old.providerGroup === source.providerGroup)),
    "replacement providers");

  // Both pairs agree internally. Find the fork by header hash, then require the
  // entire shared prefix, including receipt evidence, to be identical.
  const previous = before[0].blocks, current = after[0].blocks;
  const fork = previous.findIndex((block, i) => block.hash !== current[i].hash);
  const ancestor = previous[fork - 1];
  requireHistory(ancestor?.number === 99n &&
    isDeepStrictEqual(previous.slice(0, fork), current.slice(0, fork)), "replacement prefix");

  const seen = new Set([pins.genesisHash, previous[0].parentHash, ...previous.map(block => block.hash)]);
  for (let i = fork; i < current.length; i++) {
    const block = current[i];
    requireHistory(!seen.has(block.hash) && block.timestampSec === previous[i].timestampSec, "replacement header");
    seen.add(block.hash);
  }

  // Only the block binding of the first transaction and its log may change.
  const first = previous[fork].receipts[0];
  const blockHash = current[fork].hash;
  requireHistory(isDeepStrictEqual(current[fork].receipts, [
    { ...first, blockHash, logs: [{ ...first.logs[0], blockHash }] },
  ]), "replacement publication");
  return { ancestor, editions };
}
