import assert from "node:assert/strict";
import { COMMUNITY_DIRECTORY_V3_ABI } from "../../packages/core/chain-abi.ts";
import { canonicalJson, sha256Hex } from "../../packages/core/identity.ts";
import { computeIpfsUnixfsUri } from "../../packages/core/manifests.ts";
import type { Evidence } from "../../packages/replay/cold.ts";
import type { Block, History } from "../../packages/replay/types.ts";
import type { Publication } from "./journey-inputs.ts";
import { bh, encodeDirLog, encodePostsLog, tx, ZERO_ADDRESS } from "./synthetic-chain.ts";

export async function publicationHistory(input: Evidence, publication: Publication): Promise<{
  histories: History[]; files: Map<string, Buffer>; manifests: string[]; configs: string[];
}> {
  const { directory, posts } = input.pins;
  const { communityId, controller, origin, postId, authorId } = publication;
  const publisherB = `0x${"b".repeat(40)}`;
  const publisherC = `0x${"c".repeat(40)}`;
  const initial = input.histories[0].blocks.find(b => b.number === 100n);
  assert.ok(initial);
  const files = new Map(input.files);

  function read(uri: string): Record<string, unknown> {
    const bytes = input.files.get(uri);
    assert.ok(bytes);
    return JSON.parse(bytes.toString("utf8"));
  }

  async function store(document: object) {
    const bytes = Buffer.from(canonicalJson(document));
    const { uri, sha256 } = await computeIpfsUnixfsUri(bytes);
    files.set(uri, bytes);
    return { uri, sha256, byteLength: bytes.length };
  }

  const config = read(publication.configUri);
  const manifest = read(publication.manifestUri);
  assert.ok(Array.isArray(manifest.media) && manifest.media.length === 2);
  const [audio, lyrics] = manifest.media;
  assert.equal(audio.role, "audio");
  assert.equal(lyrics.role, "lyrics");
  const words = read(lyrics.uri);
  const manifests: string[] = [publication.manifestSha256];
  const configs: string[] = [publication.configSha256];
  const extension: Block[] = [];
  for (let height = 102; height <= 109; height++) {
    const blockNumber = BigInt(height), blockHash = bh(height);
    const timestampSec = initial.timestampSec + height - 100;
    const receipts: Block["receipts"][number][] = [];
    let logIndex = 0;

    if (height === 102 || height === 104 || height === 108) {
      const configurationRevision = height === 102 ? 2 : height === 104 ? 3 : 4;
      const publisher = height === 102 ? publisherB : publisherC;
      // Revision 4 deliberately drops the inclusive revocation from revision 3.
      const publisherRevocations = height === 104
        ? [{ postsContract: posts.address, publisher: publisherB, fromBlock: "102" }] : [];
      const ref = await store({ ...config, configurationRevision, publisher, publisherRevocations });
      configs.push(ref.sha256);
      const transactionHash = tx(`b${height}01`);
      const position = [blockNumber, blockHash, transactionHash, 0] as const;
      function directoryLog(name: "OriginConfigured" | "ConfigurationPublished", ...values: unknown[]) {
        const event = COMMUNITY_DIRECTORY_V3_ABI.find(item => item.type === "event" && item.name === name);
        assert.ok(event?.type === "event");
        return encodeDirLog(directory.address, ...position, logIndex++, name, { communityId },
          event.inputs.filter(input => !input.indexed), values);
      }
      const revision = BigInt(configurationRevision);
      receipts.push({ blockNumber, blockHash, transactionHash, transactionIndex: 0, status: "success", logs: [
        directoryLog("OriginConfigured", revision, {
          sha256Digest: sha256Hex(origin), revision: 1n, controllerRevision: 1n,
        }),
        directoryLog("ConfigurationPublished", revision, controller, publisher, ZERO_ADDRESS, ZERO_ADDRESS,
          ref.sha256, ref.uri),
      ] });
    }

    if (height === 102 || height === 106) {
      const revision = height === 102 ? 2 : 3;
      const lyricsRef = await store({ ...words, revision });
      const ref = await store({
        ...manifest, revision, configurationRevision: revision, publishedAt: timestampSec,
        media: [audio, { ...lyrics, ...lyricsRef }],
      });
      manifests.push(ref.sha256);
      const transactionIndex = receipts.length, transactionHash = tx(`c${height}01`);
      receipts.push({ blockNumber, blockHash, transactionHash, transactionIndex, status: "success", logs: [
        encodePostsLog(posts.address, blockNumber, blockHash, transactionHash, transactionIndex, logIndex++, {
          communityId, postId, authorId, kindCode: 0, revision: BigInt(revision), configurationRevision: BigInt(revision),
          manifestSha256: ref.sha256, manifestUri: ref.uri,
        }),
      ] });
    }
    extension.push({ number: blockNumber, hash: blockHash, parentHash: bh(height - 1), timestampSec, receipts });
  }

  const histories = input.histories.map(history => ({
    ...history, safe: 108n, tip: 109n, blocks: structuredClone([...history.blocks, ...extension]),
  }));
  return { histories, files, manifests, configs };
}
