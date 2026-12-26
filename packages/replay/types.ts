// Data only. The replay reader consumes neither worker types nor worker decisions.
export type Hex = `0x${string}`;
export interface Pins {
  deploymentId: string; chainId: number; genesisHash: Hex;
  directory: { address: Hex; deploymentBlock: bigint; runtimeHash: Hex };
  posts: { address: Hex; deploymentBlock: bigint; runtimeHash: Hex };
  maxSafeBlockAgeSeconds: number; maxWatcherStaleSeconds: number; maxLocalGrantAgeSeconds: number;
}
export interface Position {
  blockNumber: bigint; blockHash: Hex; transactionHash: Hex; transactionIndex: number;
}
export interface Log extends Position {
  address: Hex; logIndex: number; topics: readonly Hex[]; data: Hex; removed?: boolean;
}
export interface Block {
  number: bigint; hash: Hex; parentHash: Hex; timestampSec: number;
  receipts: readonly (Position & {status: string; logs: readonly Log[]})[];
}
export interface History {
  providerGroup: string; chainId: number; genesisHash: Hex; directoryCode: Hex; postsCode: Hex;
  safe: bigint; tip: bigint; blocks: Block[];
}
export interface Edition {
  communityId: Hex; communityKey: Hex; installationId: Hex; publisher: Hex; controller: Hex;
  configUri: string; configSha256: Hex; originSha256: Hex; proofUntilMs: number;
  postId: Hex; authorId: Hex; manifestUri: string; manifestSha256: Hex;
  revision: string; publishedAt: number; txIndex: number; logIndex: number;
}
export interface Verified extends Edition {
  origin: string; songKey: Hex; title: string;
}
export interface Page { origin: string; atMs: number; body: string }
export interface Card {
  communityId: string; postId: string; displayedRevision: string; manifestSha256: string;
  songKey: string; originalTitle: string; deadlineMs: number; songUrl: string; karaokeUrl: string | null;
  media: boolean; artwork: boolean; draw: {url: string; deadlineMs: number} | null;
}
export interface Local {
  communityId: string; generation: string; seq: string; removed: boolean; expiresAtMs: number;
  card: Card | null;
}
