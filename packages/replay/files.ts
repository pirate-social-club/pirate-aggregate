import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { importer } from "ipfs-unixfs-importer";
import { fixedSize } from "ipfs-unixfs-importer/chunker";
import { balanced } from "ipfs-unixfs-importer/layout";
import { concatHex, keccak256, numberToHex, padHex, toBytes } from "viem";
import type { Edition, Hex, Pins, Verified } from "./types.ts";

const policyVersion = "pirate-owner-curated/2026-11-08/1";
const zero = "0x" + "0".repeat(40);
const MiB = 1024 * 1024;

function sha256(value: string | Buffer): Hex {
  return `0x${createHash("sha256").update(value).digest("hex")}`;
}

function hex(value: unknown, bytes = 32): Hex {
  assert(typeof value === "string" && value.length === 2 + 2 * bytes &&
    /^0x[0-9a-f]+$/.test(value) && !/^0x0+$/.test(value), "Invalid replay identity");
  return value as Hex;
}

function text(value: unknown, limit: number): string {
  assert(typeof value === "string" && value.length <= limit && value.trim() &&
    value.isWellFormed() && !value.includes("\0"), "Invalid replay text");
  return value;
}

function record(value: unknown): Record<string, unknown> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), "Expected replay object");
  return value as Record<string, unknown>;
}

function parse(bytes: Buffer) {
  return record(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)));
}

// Serialize only the bounded, reconstructed schema. Raw equality also rejects
// duplicate keys, unexpected fields and alternate encodings of the same value.
export function match(bytes: Buffer, expected: object) {
  const canonical = JSON.stringify(expected, (_, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const obj = record(value);
    return Object.fromEntries(Object.keys(obj).sort().map(key => [key, obj[key]]));
  });
  assert(bytes.equals(Buffer.from(canonical)), "Replay document differs from canonical publication");
}

export async function read(
  objects: ReadonlyMap<string, Buffer>, uri: string, digest: Hex, limit: number, length?: number,
) {
  assert(/^ipfs:\/\/b[a-z2-7]{58}$/.test(uri), "Expected bare CIDv1");
  const input = objects.get(uri);
  assert(Buffer.isBuffer(input) && input.length > 0 && input.length <= limit, "Missing or oversized replay file");
  assert(length === undefined || input.length === length, "Declared replay file size mismatch");
  const bytes = Buffer.from(input);
  assert(sha256(bytes) === digest, "Replay SHA-256 mismatch");
  const roots = importer([{ content: bytes }], { put: async cid => cid }, {
    cidVersion: 1, rawLeaves: true, reduceSingleLeafToSelf: true, wrapWithDirectory: false,
    chunker: fixedSize({ chunkSize: 262144 }), layout: balanced({ maxChildrenPerNode: 174 }),
    blockWriteConcurrency: 1,
  });
  let count = 0;
  for await (const root of roots) {
    assert(uri === `ipfs://${root.cid.toString()}`, "Replay UnixFS root mismatch");
    count++;
  }
  assert(count === 1, "Expected a single UnixFS file");
  return bytes;
}

export async function verifyFiles(
  pins: Pins, edition: Edition, objects: ReadonlyMap<string, Buffer>, policySha256: Hex,
  later?: { revision: number; config: number; revocations: readonly object[] },
): Promise<Verified> {
  edition = { ...edition };
  const { chainId } = pins;
  const directory = hex(pins.directory.address, 20);
  const { communityId, communityKey, installationId, controller, publisher, postId, authorId, publishedAt } = edition;
  const revision = later?.revision ?? 1, configurationRevision = later?.config ?? 1;
  assert(chainId === 6343 && edition.revision === String(revision), "Unsupported replay edition");
  assert(Number.isSafeInteger(publishedAt) && publishedAt >= 0 && publishedAt <= 253402300799,
    "Expected UTC publication seconds");
  const chain = numberToHex(chainId, { size: 32 });
  const postsContract = hex(pins.posts.address, 20);
  const domain = keccak256(toBytes("pirate.community/2"));
  assert(communityId === keccak256(concatHex([domain, chain, hex(communityKey)])), "Wrong community");
  const songKey = keccak256(concatHex([chain, padHex(postsContract, { size: 32 }), communityId, hex(postId)]));

  const config = await read(objects, edition.configUri, edition.configSha256, 65536);
  const doc = parse(config);
  const app = record(doc.app);
  const origin = text(app.origin, 256);
  const url = new URL(origin);
  const labels = url.hostname.split(".");
  assert(url.protocol === "https:" && url.port === "" && url.origin === origin && labels.length >= 2 &&
    /^[a-z]/.test(labels.at(-1)!) && labels.every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)) &&
    sha256(origin) === edition.originSha256, "Invalid replay origin");
  match(config, {
    schema: "pirate.community-config/4", chainId, directory,
    communityId, communityKey, installationId: hex(installationId), configurationRevision,
    postsContract, controller: hex(controller, 20), publisher: hex(publisher, 20),
    operatorPayments: zero, learningRecords: zero, publisherRevocations: later?.revocations ?? [],
    app: { origin, label: text(app.label, 63) },
    feed: { endpoint: `${origin}/api/feed`, signingKeyId: text(record(doc.feed).signingKeyId, 128) },
    policies: {
      admission: { version: policyVersion, sha256: hex(policySha256) },
      moderationSigner: hex(record(doc.policies).moderationSigner, 20),
    },
  });

  const manifest = await read(objects, edition.manifestUri, edition.manifestSha256, MiB);
  const post = parse(manifest);
  const title = text(post.title, 200);
  const identity = { chainId, postsContract, communityId, postId, revision, language: "en" };
  assert(Array.isArray(post.media) && post.media.length === 2, "Expected audio and lyrics");
  function reference(entry: unknown, role: string, mediaType: string) {
    const { uri, sha256, byteLength } = record(entry);
    assert(typeof uri === "string" && typeof byteLength === "number" && Number.isSafeInteger(byteLength));
    return { role, mediaType, uri, sha256: hex(sha256), byteLength };
  }
  const audio = reference(post.media[0], "audio", "audio/mpeg");
  const lyrics = reference(post.media[1], "lyrics", "application/json");
  match(manifest, {
    schema: "pirate.community-post/3", ...identity, authorId: hex(authorId), kind: "song",
    configurationRevision, publishedAt, title, rating: "general", media: [audio, lyrics],
    registration: { status: "absent", reason: "deferred_for_launch" },
    admission: {
      policyVersion, policySha256, decision: "publish", rating: "general", coverDisplayed: false,
      evidenceSha256: sha256(postId), automatedContent: "deferred", declarationSource: "operator_declared",
    },
  });

  // The journey uses five minutes of fixed 48 kHz MPEG-1 Layer III frames.
  const audioSize = 384 * 12_500;
  assert(audio.byteLength === audioSize, "Invalid replay audio size");
  const mp3 = await read(objects, audio.uri, audio.sha256, audioSize, audio.byteLength);
  const frame = Buffer.alloc(384);
  frame.writeUInt32BE(0xfffb9400);
  for (let i = 0; i < mp3.length; i += frame.length) {
    assert(frame.equals(mp3.subarray(i, i + frame.length)), "Unsupported replay audio frame");
  }

  const words = await read(objects, lyrics.uri, lyrics.sha256, MiB, lyrics.byteLength);
  const sourceText = text(parse(words).sourceText, 32768);
  assert(!/[\r\n]/.test(sourceText), "Expected a single lyric line");
  match(words, {
    schema: "pirate.song-lyrics/1", ...identity, sourceText, sourceSha256: sha256(sourceText),
    lines: [{ lineId: sha256(`${postId}/0`), lineVersion: 1, order: 0, text: sourceText }],
  });
  return { ...edition, origin, songKey, title };
}
