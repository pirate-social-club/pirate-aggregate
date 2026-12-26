import assert from "node:assert/strict";
import { keccak256 } from "viem";
import { COMMUNITY_DIRECTORY_V3_ABI } from "../../packages/core/chain-abi.ts";
import { sha256Hex } from "../../packages/core/identity.ts";
import type { Block, Hex, Pins, Position } from "../../packages/replay/types.ts";
import { bh, encodeDirLog, tx } from "./synthetic-chain.ts";

export function proofBlock(pins: Pins, communityId: Hex, start: number): {
  block: Block; registry: Hex; code: Hex;
} {
  const registry = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const code = "0x6003600055";
  const blockNumber = 106n, blockHash = bh(106);
  const timestampSec = start / 1000 - 4;
  const observedAt = BigInt(timestampSec);
  const startSec = BigInt(start / 1000);
  const admission = { blockNumber, blockHash, transactionHash: tx("d10601"), transactionIndex: 0 };
  const proofs = { blockNumber, blockHash, transactionHash: tx("d10602"), transactionIndex: 1 };

  function directoryLog(position: Position, logIndex: number, name: string, ...values: unknown[]) {
    const event = COMMUNITY_DIRECTORY_V3_ABI.find(item => item.type === "event" && item.name === name);
    assert.ok(event?.type === "event");
    const indexed = name === "RegistryAdmitted" ? { registry } : { communityId };
    return encodeDirLog(pins.directory.address, blockNumber, blockHash, position.transactionHash,
      position.transactionIndex, logIndex, name, indexed, event.inputs.filter(input => !input.indexed), values);
  }

  const block: Block = {
    number: blockNumber, hash: blockHash, parentHash: bh(105), timestampSec,
    receipts: [
      { ...admission, status: "success", logs: [
        directoryLog(admission, 0, "RegistryAdmitted", {
          runtimeCodeHash: keccak256(code), sourceCommit: `0x${"1".repeat(40)}`, abiSha256: sha256Hex("registry-abi"),
        }),
      ] },
      { ...proofs, status: "success", logs: [
        directoryLog(proofs, 1, "Web2Verified", 2n, {
          originRevision: 1n, controllerRevision: 1n, observedAt, validUntil: startSec + 14n,
          evidenceSha256: sha256Hex(`web2:${communityId}:2`),
        }),
        directoryLog(proofs, 2, "Web2ProofGenerationAccepted", 2n, 1n),
        directoryLog(proofs, 3, "HnsAttached", 1n, {
          registry, namespaceId: sha256Hex(`namespace:${communityId}`),
          namespaceAuthorizationHash: sha256Hex(`authorization:${communityId}`),
          namespaceAuthorizationRevision: 1n, controllerRevision: 1n,
          hnsHeight: 1000n, hnsBlockHash: sha256Hex("hns:1000"),
          observedAt, validUntil: startSec + 16n, evidenceSha256: sha256Hex(`hns:${communityId}:1`),
        }),
        directoryLog(proofs, 4, "HnsProofGenerationAccepted", 1n, 1n),
      ] },
    ],
  };
  return { block, registry, code };
}
