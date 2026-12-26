import type { Address, Hex } from "viem";
import { communityIdFor } from "../../packages/core/chain-abi.ts";
import { sha256Hex } from "../../packages/core/identity.ts";

export interface CommunityInput {
  communityKey: Hex;
  communityId: Hex;
  installationId: Hex;
  controller: Address;
  publisher: Address;
  origin: string;
  name: string;
  postId: Hex;
  authorId: Hex;
  title: string;
  lyric: string;
  generation: string;
}

export interface Publication extends CommunityInput {
  configUri: string;
  configSha256: Hex;
  manifestUri: string;
  manifestSha256: Hex;
  audio: Buffer;
  artwork: Buffer;
}

function publication(host: string, name: string, title: string, lyric: string, generation: string): CommunityInput {
  const id = (role: string) => sha256Hex(host + "/" + role);
  const communityKey = id("community");
  return {
    communityKey, communityId: communityIdFor(6343, communityKey), installationId: id("installation"),
    controller: id("controller").slice(0, 42) as Address, publisher: id("publisher").slice(0, 42) as Address,
    origin: "https://" + host, name, postId: id("post"), authorId: id("author"), title, lyric, generation,
  };
}

export const inputs = [
  publication("harbor.invalid", "North Harbor", "Tidal Atlas", "Two paper moons drift out to sea",
    "3bb0fc3a-f09b-4341-84b2-12fe56600824"),
  publication("sound.invalid", "Southern Sound", "Shallow Bay", "Glass boats carry quiet skies",
    "14b86e0a-eb38-40c3-ade1-be9f07cab064"),
];
