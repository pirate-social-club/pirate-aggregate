import assert from "node:assert/strict";
import type { Hex } from "viem";
import { COMMUNITY_DIRECTORY_V3_ABI } from "../../packages/core/chain-abi.ts";
import type { AdmittedDeploymentConfig } from "../../packages/core/deployments.ts";
import { sha256Hex } from "../../packages/core/identity.ts";
import { admitDeployment, type PgPool } from "../../packages/db/store.ts";
import { syncDeploymentCycle } from "../../packages/ingestor/scanner.ts";
import { runTipWatcherPass } from "../../packages/ingestor/tip-watcher.ts";
import type { Publication } from "./journey-inputs.ts";
import {
  bh, encodeDirLog, encodePostsLog, SyntheticChainSource, tx, ZERO_ADDRESS, ZERO_BYTES32,
  type SyntheticBlockSpec,
} from "./synthetic-chain.ts";

export const directoryCode = "0x6001600055" as Hex;
export const postsCode = "0x6002600055" as Hex;

export async function ingest(
  pool: PgPool,
  dep: AdmittedDeploymentConfig,
  publications: Publication[],
  clock: () => number,
  singleBlocks = false,
) {
  assert.equal(dep.chainId, 6343);
  assert.equal(publications.length, 2);
  const publishedAt = Math.floor(clock() / 1000) - 10;
  await admitDeployment(pool, dep);

  function block(height: 98 | 99 | 100): SyntheticBlockSpec {
    const blockNumber = BigInt(height);
    const blockHash = bh(height);
    const timestampSec = publishedAt + height - 100;
    let logIndex = 0;
    const receipts = publications.map((p, transactionIndex) => {
      const transactionHash = tx(`a${height}0${transactionIndex + 1}`);
      const position = [blockNumber, blockHash, transactionHash, transactionIndex] as const;
      const receipt = { blockNumber, blockHash, transactionHash, transactionIndex, status: "success" } as const;
      const { communityId } = p;

      function directoryLog(name: string, ...values: unknown[]) {
        const event = COMMUNITY_DIRECTORY_V3_ABI.find((item) => item.type === "event" && item.name === name);
        assert.ok(event?.type === "event");
        const indexed = name === "CommunityRegistered" ? { communityId, registry: ZERO_ADDRESS } : { communityId };
        return encodeDirLog(dep.directory.address, ...position, logIndex++, name, indexed,
          event.inputs.filter((input) => !input.indexed), values);
      }

      if (height === 98) {
        return { ...receipt, logs: [
          directoryLog("CommunityRegistered", ZERO_BYTES32),
          directoryLog("CommunityBound", { communityKey: p.communityKey, installationId: p.installationId }),
          directoryLog("OriginConfigured", 1n, {
            sha256Digest: sha256Hex(p.origin), revision: 1n, controllerRevision: 1n,
          }),
          directoryLog("ConfigurationPublished", 1n, p.controller, p.publisher, ZERO_ADDRESS, ZERO_ADDRESS,
            p.configSha256, p.configUri),
        ] };
      }
      if (height === 99) {
        const observedAt = BigInt(timestampSec);
        return { ...receipt, logs: [
          directoryLog("ListingChanged", 1n, true, ZERO_BYTES32),
          directoryLog("Web2Verified", 1n, {
            originRevision: 1n, controllerRevision: 1n, observedAt, validUntil: observedAt + 3600n,
            evidenceSha256: sha256Hex(`web2:${p.origin}`),
          }),
          directoryLog("Web2ProofGenerationAccepted", 1n, 1n),
        ] };
      }
      return { ...receipt, logs: [
        encodePostsLog(dep.posts.address, ...position, logIndex++, {
          communityId, postId: p.postId, authorId: p.authorId,
          kindCode: 0, revision: 1n, configurationRevision: 1n,
          manifestSha256: p.manifestSha256, manifestUri: p.manifestUri,
        }),
      ] };
    });
    return { number: blockNumber, hash: blockHash, parentHash: bh(height - 1), timestampSec, receipts };
  }

  const pins = {
    chainId: dep.chainId, genesisHash: dep.genesisHash,
    directoryAddress: dep.directory.address, directoryCode, directoryStartBlock: 98n,
    postsAddress: dep.posts.address, postsCode, postsStartBlock: 99n,
  };
  const primary = new SyntheticChainSource({ ...pins, name: "primary", providerGroup: "provider-alpha" });
  const secondary = new SyntheticChainSource({ ...pins, name: "archive", providerGroup: "provider-beta" });
  for (const source of [primary, secondary]) {
    source.addBlock({ number: 97n, hash: bh(97), parentHash: bh(96), timestampSec: publishedAt - 3, receipts: [] });
    source.addBlock(block(98));
    source.addBlock(block(99));
    source.addBlock(block(100));
    source.addUnconfirmedTip(101n, bh(101), bh(100), publishedAt + 1);
  }

  // Freeze the raw source material before the first scanner call.
  const histories = [primary, secondary].map(source => ({
    providerGroup: source.providerGroup, chainId: source.chainId, genesisHash: source.blocks.get(0n)!.hash,
    directoryCode: source.defaultCodes.get(dep.directory.address)!,
    postsCode: source.defaultCodes.get(dep.posts.address)!,
    safe: source.safeBlockNumber, tip: source.latestBlockNumber,
    blocks: structuredClone([...source.blocks.values()].filter(b => b.number >= 97n)),
  }));
  const sync = await syncDeploymentCycle(pool, dep, { primary, secondary }, {
    clock, ...(singleBlocks && { scanOptions: { initialWindowBlocks: 1n } }),
  });
  assert.equal(sync.status, "synced");
  assert.equal(sync.servedBlock, 100n);
  assert.equal(sync.servedBlockHash, bh(100));
  const watcher = await runTipWatcherPass(pool, dep, primary, { clock });
  assert.equal(watcher.status, "ok");
  assert.equal(watcher.observedTipBlock, 101n);
  assert.equal(watcher.observedTipHash, bh(101));
  assert.equal(watcher.recordedHolds, 0);

  for (const { communityId, postId } of publications) {
    const pending = await pool.query(
      `SELECT job_kind FROM worker_pending_jobs
        WHERE deployment_id = $1 AND community_id = $2 AND target_rev = 1 AND status = 'pending'
          AND ((job_kind = 'config_hydrate' AND target_id = $2)
            OR (job_kind = 'post_hydrate' AND target_id = $3))
        ORDER BY job_kind`,
      [dep.deploymentId, communityId, postId],
    );
    assert.deepEqual(pending.rows, [{ job_kind: "config_hydrate" }, { job_kind: "post_hydrate" }]);
  }
  return histories;
}
