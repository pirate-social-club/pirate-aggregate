import assert from "node:assert/strict";
import type { AdmittedDeploymentConfig } from "../../packages/core/deployments.ts";
import { canonicalJson, sha256Hex } from "../../packages/core/identity.ts";
import {
  computeIpfsUnixfsUri,
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../../packages/core/manifests.ts";
import type { PgPool } from "../../packages/db/store.ts";
import type { EgressClient } from "../../packages/net/egress.ts";
import {
  type BlobStorageAdapter,
  hydratePendingConfigRevisions,
  hydratePendingPostRevisions,
} from "../../packages/worker/hydrator.ts";
import type { CommunityInput, Publication } from "./journey-inputs.ts";
import { buildCanonicalConfigManifest } from "./synthetic-chain.ts";

export async function prepareMedia(
  dep: AdmittedDeploymentConfig, inputs: CommunityInput[], artwork: Buffer[], clock: () => number,
) {
  assert.equal(dep.chainId, 6343);
  assert.equal(dep.isTestnet, true);
  assert.equal(inputs.length, 2);
  assert.equal(artwork.length, inputs.length);
  const publishedAt = Math.floor(clock() / 1000) - 10;
  const gateway = "https://gateway.invalid";
  const objects = new Map<string, Buffer>();
  async function addObject(bytes: Buffer) {
    const { uri, cid, sha256 } = await computeIpfsUnixfsUri(bytes);
    objects.set(`${gateway}/ipfs/${cid}`, bytes);
    return { uri, sha256, byteLength: bytes.length };
  }
  const egress: EgressClient = {
    async fetch({ url, policy, maxBytes }) {
      assert.equal(policy.kind, "ipfs_gateway");
      const body = objects.get(url);
      assert.ok(body && body.length <= maxBytes, "Unexpected or oversized journey object");
      return { status: 200, headers: {}, body };
    },
  };

  // Leave more than the full test timeout after seeking to the midpoint.
  // 12,500 silent MP3 frames at 48 kHz last five minutes.
  const audio = Buffer.alloc(384 * 12_500);
  for (let offset = 0; offset < audio.length; offset += 384) audio.set([255, 251, 148, 0], offset);
  const audioRef = await addObject(audio);
  const publications: Publication[] = [];
  for (const [index, input] of inputs.entries()) {
    const { communityId, postId, authorId, title, lyric } = input;
    const chainId = dep.chainId, postsContract = dep.posts.address;
    const config = buildCanonicalConfigManifest({
      ...input, chainId, directory: dep.directory.address, postsContract,
      configurationRevision: 1, catalogPolicy: false,
    });
    const configRef = await addObject(config.bytes);
    const identity = { chainId, postsContract, communityId, postId, revision: 1, language: "en" };
    const lyricsRef = await addObject(Buffer.from(canonicalJson({
      schema: "pirate.song-lyrics/1", ...identity, sourceText: lyric, sourceSha256: sha256Hex(lyric),
      lines: [{ lineId: sha256Hex(`${postId}/0`), lineVersion: 1, order: 0, text: lyric }],
    })));
    const manifest = await addObject(Buffer.from(canonicalJson({
      schema: "pirate.community-post/3", ...identity, authorId, kind: "song",
      configurationRevision: 1, publishedAt, title, rating: "general",
      registration: { status: "absent", reason: "deferred_for_launch" },
      admission: {
        policyVersion: UNREGISTERED_OWNER_POLICY_VERSION, policySha256: UNREGISTERED_OWNER_POLICY_HASH,
        decision: "publish", rating: "general", coverDisplayed: false, evidenceSha256: sha256Hex(postId),
        automatedContent: "deferred", declarationSource: "operator_declared",
      },
      media: [
        { role: "audio", mediaType: "audio/mpeg", ...audioRef },
        { role: "lyrics", mediaType: "application/json", ...lyricsRef },
      ],
    })));
    publications.push({
      ...input, configUri: configRef.uri, configSha256: configRef.sha256,
      manifestUri: manifest.uri, manifestSha256: manifest.sha256, audio, artwork: artwork[index],
    });
  }

  async function hydrate(pool: PgPool, blobStore: BlobStorageAdapter) {
    const options = { deploymentId: dep.deploymentId, gatewayOrigins: [gateway], egress, blobStore, clock };
    assert.deepEqual(await hydratePendingConfigRevisions(pool, options),
      { hydrated: publications.length, invalid: 0, deferred: 0 });
    assert.deepEqual(await hydratePendingPostRevisions(pool, options),
      { hydrated: publications.length, hidden: 0, invalidOrSuppressed: 0, deferred: 0 });
  }
  const files = new Map([...objects].map(([url, bytes]) =>
    [url.replace(gateway + "/ipfs/", "ipfs://"), Buffer.from(bytes)] as const));
  // Configurations survive the one-block rollback. Only the retained
  // publication needs hydrating again under the new block hash.
  async function rehydrate(pool: PgPool, blobStore: BlobStorageAdapter) {
    const options = { deploymentId: dep.deploymentId, gatewayOrigins: [gateway], egress, blobStore, clock };
    assert.deepEqual(await hydratePendingPostRevisions(pool, options),
      { hydrated: 1, hidden: 0, invalidOrSuppressed: 0, deferred: 0 });
  }
  return { publications, hydrate, rehydrate, files };
}
