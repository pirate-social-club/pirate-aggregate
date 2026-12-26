import assert from "node:assert/strict";
import type { History, Pins } from "../../packages/replay/types.ts";
import { bh, SyntheticChainSource } from "./synthetic-chain.ts";

// Keep the first transaction in the new block. Its position, payload and
// transaction hash are identical but the old block is no longer canonical.
export function fork(histories: History[]) {
  const replacement = structuredClone(histories);
  for (const { blocks } of replacement) {
    const blockHash = bh(100, "f");
    const receipt = blocks[3].receipts[0];
    const logs = receipt.logs.map(log => ({ ...log, blockHash }));
    blocks[3] = { ...blocks[3], hash: blockHash, receipts: [{ ...receipt, blockHash, logs }] };
    blocks[4] = { ...blocks[4], hash: bh(101, "f"), parentHash: blockHash };
  }
  return replacement;
}

export function source(pins: Pins, h: History) {
  const provider = new SyntheticChainSource({
    name: h.providerGroup, providerGroup: h.providerGroup,
    chainId: h.chainId, genesisHash: h.genesisHash, directoryAddress: pins.directory.address,
    directoryCode: h.directoryCode, directoryStartBlock: pins.directory.deploymentBlock,
    postsAddress: pins.posts.address, postsCode: h.postsCode, postsStartBlock: pins.posts.deploymentBlock,
  });
  for (const b of structuredClone(h.blocks)) {
    const receipts = b.receipts.map(r => {
      assert.equal(r.status, "success");
      return { ...r, status: "success" as const };
    });
    provider.addBlock({ ...b, receipts }, b.number <= h.safe);
  }
  return provider;
}
