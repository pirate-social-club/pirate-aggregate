import assert from "node:assert/strict";
import { keccak256, padHex } from "viem";
import { digest, replay, type Evidence } from "./cold.ts";
import { verifyFiles } from "./files.ts";
import { address, blockHash, reduceHistory, unpack, word } from "./history.ts";
import { reduceLocal } from "./local.ts";
import { policies } from "./publisher.ts";
import { suffix } from "./suffix.ts";
import type { Hex, History, Page } from "./types.ts";

export type ProofInput = {
  histories: History[]; registry: Hex; code: Hex; watcherAtMs: number;
  pages: Page[]; picture: string | null;
};

// Both providers must return the same linked proof block, admission and
// generation pairs. The older Web2 lease is superseded even if it lasts longer.
function leases(input: Evidence, proof: ProofInput, id: Hex) {
  const { registry, code, histories, watcherAtMs } = proof;
  const [a, b] = histories;
  assert.equal(histories.length, 2);
  assert.deepEqual(a.blocks, b.blocks);
  for (const source of histories) {
    assert(source.safe === 106n && source.tip === 107n && source.blocks.length === 11);
  }
  const [block, tip] = a.blocks.slice(-2);
  for (const [i, h] of [block, tip].entries()) {
    assert(h.number === BigInt(106 + i) && h.hash === blockHash(106 + i) && h.parentHash === blockHash(105 + i));
    assert(h.timestampSec === a.blocks[8].timestampSec + 1 + i && h.timestampSec * 1000 <= watcherAtMs);
  }
  assert(tip.receipts.length === 0 && block.receipts.length === 2);
  const seen = new Set(a.blocks.slice(0, -2).flatMap(h => h.receipts.map(r => r.transactionHash)));
  let index = 0;
  for (const [i, r] of block.receipts.entries()) {
    assert(r.blockNumber === block.number && r.blockHash === block.hash && r.transactionIndex === i &&
      r.status === "success" && r.logs.length === (i ? 4 : 1) && !seen.has(word(r.transactionHash)));
    seen.add(r.transactionHash);
    for (const l of r.logs) {
      assert(l.blockHash === block.hash && l.blockNumber === block.number && l.transactionIndex === i &&
        l.transactionHash === r.transactionHash && l.logIndex === index++ && (l.removed === undefined || l.removed === false) &&
        l.address === input.pins.directory.address && l.data.length <= 2048 &&
        l.topics[1] === (i ? id : padHex(address(registry), { size: 32 })));
    }
  }
  const [admission, web, accepted, hns, attached] = block.receipts.flatMap(r => r.logs);
  const [runtime, commit, abi] = unpack(admission, "RegistryAdmitted", "(bytes32,bytes20,bytes32)", "address");
  assert(code === "0x6003600055" && keccak256(code) === runtime);
  assert.equal(commit, "0x" + "1".repeat(40));
  word(abi);
  const [version, origin, controller, observed, until, evidence] =
    unpack(web, "Web2Verified", "uint64,(uint64,uint64,uint64,uint64,bytes32)");
  const time = BigInt(block.timestampSec);
  assert(version === 2n && origin === 1n && controller === 1n && observed === time);
  assert(typeof until === "bigint" && until > time && until <= time + 30n * 86400n);
  word(evidence);
  assert.deepEqual(unpack(accepted, "Web2ProofGenerationAccepted", "uint64,uint64"), [version, 1n]);
  const [revision, contract, namespace, authorization, authRev, bound, height, hash, at, expires, witness] =
    unpack(hns, "HnsAttached", "uint64,(address,bytes32,bytes32,uint64,uint64,uint64,bytes32,uint64,uint64,bytes32)");
  assert(revision === 1n && address(contract) === registry && authRev === 1n && bound === controller && at === time);
  assert(typeof height === "bigint" && height > 0n && typeof expires === "bigint" && expires > at && expires <= at + 86400n);
  for (const value of [namespace, authorization, hash, witness]) word(value);
  assert.deepEqual(unpack(attached, "HnsProofGenerationAccepted", "uint64,uint64"), [revision, 1n]);
  return { webExpiry: Number(until) * 1000, hnsExpiry: Number(expires) * 1000, hash: block.hash };
}

// files contains only the bytes offered so far, including any misdelivery.
export async function authority(input: Evidence, proof: ProofInput, now: number) {
  const { pins, files, policy } = input;
  const initial = await replay(input, input.watcherAtMs);
  assert(initial.feed.length === 2 && now >= proof.watcherAtMs && now < input.watcherAtMs + 18_000);
  const [first] = reduceHistory(pins, input.histories, now);
  const { communityId: id } = first;
  const { webExpiry, hnsExpiry, hash } = leases(input, proof, id);
  const prefix = proof.histories.map(h => ({ ...h, safe: 104n, tip: 105n, blocks: h.blocks.slice(0, 9) }));
  const { configs } = suffix(input, prefix, proof.watcherAtMs, true);
  const { history } = await policies(input, { ...first, height: 98, revision: 1 }, configs, true);
  const ready = history.every(c => c.status === "ok");
  const state = { policy: ready ? "ok" : "pending", configs: history.map(c => ({
    revision: String(c.revision), status: c.status, digest: c.status === "ok" ? c.configSha256 : null,
  })) };
  const web2 = now < webExpiry, hns = now < hnsExpiry, https = ready && web2;
  const verified = await verifyFiles(pins, first, files, policy);
  let grant = 0;
  if (proof.pages.length) {
    assert(ready && proof.pages.length === 2 && proof.pages.every(p => p.atMs >= proof.watcherAtMs && p.atMs < webExpiry));
    const current = configs.at(-1)!;
    const local = reduceLocal(pins, { ...verified, proofUntilMs: webExpiry, configSha256: current.configSha256 },
      proof.pages, now, String(current.revision));
    assert.equal(proof.picture, digest(input.pictures.get(verified.origin)!));
    const post = JSON.parse(proof.pages[0].body).posts[0];
    assert(post.hasArtwork && post.artworkSha256 === proof.picture);
    grant = Math.min(local.expiresAtMs, post.expiresAtMs);
    assert(grant > hnsExpiry && hnsExpiry > webExpiry);
  } else assert.equal(proof.picture, null);

  const directory = initial.directory.map(d => {
    const communityId = d.communityId;
    const fresh = https && now < grant;
    const row = communityId !== id ? {
      policyState: "ok", web2: true, hns: false, https: true, fresh: true, origin: d.canonicalOrigin,
      url: d.communityUrl, features: true, display: true, deadlineMs: d.deadlineMs,
    } : !web2 && !hns ? null : {
      policyState: state.policy, web2, hns, https, fresh, origin: fresh ? verified.origin : null,
      url: fresh ? verified.origin + "/#/" : null, features: fresh, display: fresh,
      deadlineMs: Math.min(web2 ? webExpiry : Infinity, hns ? hnsExpiry : Infinity, proof.watcherAtMs + 30_000),
    };
    return { communityId, status: row ? 200 : 404, listed: row, detail: row };
  });
  const items = directory.map(({ communityId, listed }) => {
    const fresh = listed?.fresh ?? null, card = fresh === true;
    return { communityId, fresh, card, media: card, artwork: card, detail: card ? 200 : 404,
      detailMedia: card, detailArtwork: card, oldMedia: card ? 206 : 404, oldArtwork: card ? 206 : 404 };
  });
  const order = initial.feed.map(c => c.communityId).filter(key => items.some(i => i.communityId === key && i.card));
  return { state, access: { hash, feedStatus: 200, directoryStatus: 200, order, items }, directory };
}
