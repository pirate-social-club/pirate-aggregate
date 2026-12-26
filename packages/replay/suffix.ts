import assert from "node:assert/strict";
import { zeroAddress } from "viem";
import type { Evidence } from "./cold.ts";
import { address, blockHash, reduceHistory, unpack, uri, word } from "./history.ts";
import type { Edition, Hex, History, Log } from "./types.ts";

export interface Config {
  height: number; revision: number; publisher: Hex; configUri: string; configSha256: Hex;
}
export interface Song {
  height: number; revision: number; config: number; manifestSha256: Hex; manifestUri: string;
}

const schedule: Record<number, readonly ("config" | "song")[]> = {
  102: ["config", "song"], 104: ["config"], 106: ["song"], 108: ["config"],
};

function configuration(height: number, [origin, config]: readonly Log[], first: Edition, prior: Config[]): Config {
  const [revision, digest, originRev, controllerRev] =
    unpack(origin, "OriginConfigured", "uint64,(bytes32,uint64,uint64)");
  const [configRev, controller, signer, payments, records, hash, file] =
    unpack(config, "ConfigurationPublished", "uint64,address,address,address,address,bytes32,string");
  assert(revision === BigInt(prior.length + 2) && configRev === revision &&
    digest === first.originSha256 && originRev === 1n && controllerRev === 1n &&
    address(controller) === first.controller && payments === zeroAddress && records === zeroAddress,
    "Configuration binding");
  const publisher = address(signer);
  if (revision === 4n) assert.equal(publisher, prior[1].publisher, "Publisher retention");
  else assert(publisher !== first.publisher && !prior.some(c => c.publisher === publisher), "Publisher rotation");
  return { height, revision: Number(revision), publisher, configUri: uri(file), configSha256: word(hash) };
}

export function suffix(input: Evidence, histories: History[], nowMs: number, configOnly = false): { configs: Config[]; songs: Song[] } {
  const { pins } = input;
  const [first] = reduceHistory(pins, input.histories, nowMs);
  assert(Array.isArray(histories) && histories.length === 2 &&
    histories[0].providerGroup !== histories[1].providerGroup, "Independent providers");
  const { safe, tip, blocks } = histories[0];
  if (configOnly) assert.equal(safe, 104n);
  assert([100n, 102n, 104n, 106n, 108n].includes(safe) && tip === safe + 1n, "Safe pin");
  for (const source of histories) {
    const original = input.histories.find(h => h.providerGroup === source.providerGroup);
    assert(original && source.safe === safe && source.tip === tip &&
      Array.isArray(source.blocks) && source.blocks.length === Number(tip) - 96, "History coverage");
    assert.deepEqual({ ...source, safe: 100n, tip: 101n, blocks: source.blocks.slice(0, 5) }, original,
      "Changed initial history");
  }
  assert.deepEqual(blocks, histories[1].blocks, "Source disagreement");

  const configs: Config[] = [], songs: Song[] = [];
  const seen = new Set(input.histories[0].blocks.flatMap(b => b.receipts.map(r => r.transactionHash)));
  for (let i = 5; i < blocks.length; i++) {
    const block = blocks[i], height = 97 + i;
    assert(block.number === BigInt(height) && block.hash === blockHash(height) &&
      block.parentHash === blocks[i - 1].hash && block.timestampSec === blocks[i - 1].timestampSec + 1 &&
      block.timestampSec * 1000 <= nowMs, "Extension header");
    const events = (schedule[height] ?? []).filter(e => !configOnly || e === "config");
    assert(Array.isArray(block.receipts) && block.receipts.length === events.length, "Receipt count");
    let index = 0;
    for (const [tx, event] of events.entries()) {
      const receipt = block.receipts[tx], hash = word(receipt.transactionHash);
      assert(!seen.has(hash) && receipt.status === "success" && receipt.transactionIndex === tx &&
        receipt.blockNumber === block.number && receipt.blockHash === block.hash, "Receipt binding");
      seen.add(hash);
      const emitter = event === "config" ? pins.directory : pins.posts;
      const { logs } = receipt;
      assert(Array.isArray(logs) && logs.length === (event === "config" ? 2 : 1), "Log count");
      for (const log of logs) {
        assert(log.address === emitter.address && log.blockNumber === block.number && log.blockHash === block.hash &&
          log.transactionHash === hash && log.transactionIndex === tx && log.logIndex === index &&
          (log.removed === undefined || log.removed === false), "Log position");
        assert(Array.isArray(log.topics) && log.topics[1] === first.communityId && typeof log.data === "string" &&
          log.data.length <= 2048 && /^0x(?:[a-f0-9]{2})+$/.test(log.data), "Raw log");
        index++;
      }
      if (event === "config") {
        configs.push(configuration(height, logs, first, configs));
        continue;
      }
      const [log] = logs;
      const [kind, revision, config, digest, file] =
        unpack(log, "PostRevisionPublished", "uint8,uint64,uint64,bytes32,string", "bytes32,bytes32,bytes32");
      assert(log.topics[2] === first.postId && log.topics[3] === first.authorId && kind === 0 &&
        revision === BigInt(songs.length + 2) && config === BigInt(configs.at(-1)!.revision), "Song binding");
      songs.push({ height, revision: Number(revision), config: Number(config),
        manifestSha256: word(digest), manifestUri: uri(file) });
    }
  }
  return { configs, songs };
}
