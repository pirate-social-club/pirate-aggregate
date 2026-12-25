import { createHash } from "node:crypto";
import { encodeAbiParameters, keccak256, type Address, type Hex } from "viem";

export class AggregateError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "AggregateError";
    this.code = code;
    this.status = status;
  }
}

export function insist(
  condition: unknown,
  code: string,
  message = code,
  status = 400,
): asserts condition {
  if (!condition) throw new AggregateError(code, message, status);
}

export const HEX_ADDRESS_RE = /^0x[0-9a-f]{40}$/;
export const HEX_BYTES32_RE = /^0x[0-9a-f]{64}$/;
export const GIT_COMMIT_RE = /^[0-9a-f]{40}$/;
export const LOWER_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const UINT64_DECIMAL_RE = /^(?:0|[1-9][0-9]{0,19})$/;
export const MAX_UINT64 = 18446744073709551615n;
export const LIVE_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,80}$/;

export function requireHexAddress(value: unknown, label = "address"): Address {
  insist(
    typeof value === "string" && HEX_ADDRESS_RE.test(value),
    "invalid_address",
    `Invalid lowercase 20-byte hex ${label}`,
  );
  return value as Address;
}

export function requireBytes32(value: unknown, label = "bytes32"): Hex {
  insist(
    typeof value === "string" && HEX_BYTES32_RE.test(value),
    "invalid_bytes32",
    `Invalid lowercase 32-byte hex ${label}`,
  );
  return value as Hex;
}

export function requireLowerUuid(value: unknown, label = "uuid"): string {
  insist(
    typeof value === "string" && LOWER_UUID_RE.test(value),
    "invalid_uuid",
    `Invalid lowercase UUID ${label}`,
  );
  return value;
}

export function requireUint64String(value: unknown, label = "uint64"): bigint {
  insist(
    typeof value === "string" && UINT64_DECIMAL_RE.test(value),
    "invalid_uint64",
    `Invalid uint64 decimal string ${label}`,
  );
  const parsed = BigInt(value);
  insist(parsed >= 0n && parsed <= MAX_UINT64, "invalid_uint64", `${label} out of uint64 range`);
  return parsed;
}

export function requireFiniteInt(
  value: unknown,
  min: number,
  max: number,
  label = "integer",
): number {
  insist(
    typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= min &&
      value <= max,
    "invalid_integer",
    `Invalid integer ${label}`,
  );
  return value;
}

export function requireCanonicalHttpsOrigin(value: unknown, label = "origin"): string {
  insist(
    typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\s\\]/.test(value),
    "invalid_origin",
    `Invalid HTTPS ${label}`,
  );
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AggregateError("invalid_origin", `Unparseable HTTPS ${label}`);
  }
  insist(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.origin === value &&
      url.hostname.length > 0,
    "invalid_origin",
    `Non-canonical HTTPS ${label}`,
  );
  return url.origin;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requireExactKeys(
  value: unknown,
  keys: readonly string[],
  label = "object",
): Record<string, unknown> {
  insist(isPlainObject(value), "invalid_object", `Expected object for ${label}`);
  const actual = Object.keys(value);
  insist(
    actual.length === keys.length && keys.every((k) => Object.hasOwn(value, k)),
    "invalid_object_keys",
    `Key mismatch on ${label}`,
  );
  return value;
}

/** Canonical compact JSON matching sorted-key JCS-compatible serialization for ASCII/UTF-8 payloads. */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    insist(Number.isFinite(value), "non_finite_number", "Canonical JSON forbids non-finite numbers");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  throw new AggregateError("invalid_json_value", "Unsupported canonical JSON value");
}

export function sha256Hex(input: string | Uint8Array): Hex {
  return `0x${createHash("sha256").update(input).digest("hex")}` as Hex;
}

export function hashJson(value: unknown): Hex {
  return sha256Hex(canonicalJson(value));
}

/** Exact songKey derivation matching pirate-operators packages/protocol/records.ts:songKeyOf. */
export function songKeyOf(input: {
  readonly chainId: number | bigint;
  readonly posts: Address;
  readonly communityId: Hex;
  readonly postId: Hex;
}): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "uint256" },
        { type: "address" },
        { type: "bytes32" },
        { type: "bytes32" },
      ],
      [BigInt(input.chainId), input.posts, input.communityId, input.postId],
    ),
  );
}

/** Exact video postId derivation matching pirate-operators services/community-video-publication.ts. */
export function videoPostIdOf(communityId: Hex, mediaId: string): Hex {
  requireBytes32(communityId, "communityId");
  requireLowerUuid(mediaId, "mediaId");
  return hashJson({
    schema: "pirate.video-id/1",
    communityId,
    mediaId,
  });
}

export interface LiveVersionInput {
  readonly generation: string;
  readonly communityId: Hex;
  readonly postId: Hex;
  readonly slug: string;
  readonly title: string;
  readonly authorId: Hex | null;
  readonly state: "live" | "ended";
  readonly postPath: string;
  readonly interrupted: boolean;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
  readonly replayUntilMs: number | null;
  readonly replayLostAtMs: number | null;
  readonly replayState: "preparing" | "available" | "expired" | "lost" | null;
}

/** Stable Live card version hash excluding poll counters and renewed grant deadlines. */
export function liveVersionOf(input: LiveVersionInput): Hex {
  return hashJson({
    generation: input.generation,
    communityId: input.communityId,
    postId: input.postId,
    slug: input.slug,
    title: input.title,
    authorId: input.authorId,
    state: input.state,
    postPath: input.postPath,
    interrupted: input.interrupted,
    startedAtMs: input.startedAtMs,
    endedAtMs: input.endedAtMs,
    replayUntilMs: input.replayUntilMs,
    replayLostAtMs: input.replayLostAtMs,
    replayState: input.replayState,
  });
}

/**
 * Strict JSON parser enforcing a raw UTF-8 byte cap and rejecting duplicate keys
 * at any nesting depth before delegating decoding to JSON.parse.
 */
export function parseStrictJson(raw: string | Uint8Array, maxBytes = 1024 * 1024): unknown {
  const bytes = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
  insist(bytes.byteLength <= maxBytes, "payload_too_large", `JSON exceeds ${maxBytes} bytes`);
  const text = typeof raw === "string" ? raw : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  assertNoDuplicateJsonKeys(text);
  try {
    return JSON.parse(text);
  } catch {
    throw new AggregateError("invalid_json", "Malformed JSON body");
  }
}

function assertNoDuplicateJsonKeys(text: string): void {
  let i = 0;
  const n = text.length;

  const skipWs = () => {
    while (i < n && (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n")) i++;
  };

  const readString = (): string => {
    insist(text[i] === '"', "invalid_json", "Expected JSON string");
    const start = i;
    i++;
    while (i < n) {
      const ch = text[i]!;
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i++;
        return JSON.parse(text.slice(start, i)) as string;
      }
      if (ch.charCodeAt(0) < 0x20) {
        throw new AggregateError("invalid_json", "Unescaped control character in JSON string");
      }
      i++;
    }
    throw new AggregateError("invalid_json", "Unterminated JSON string");
  };

  const readValue = (depth: number): void => {
    insist(depth <= 64, "json_too_deep", "JSON nesting exceeds limit");
    skipWs();
    insist(i < n, "invalid_json", "Unexpected end of JSON");
    const ch = text[i]!;
    if (ch === "{") {
      i++;
      skipWs();
      const seen = new Set<string>();
      if (text[i] === "}") {
        i++;
        return;
      }
      while (true) {
        skipWs();
        const key = readString();
        insist(!seen.has(key), "duplicate_json_key", `Duplicate JSON key: ${key}`);
        seen.add(key);
        skipWs();
        insist(text[i] === ":", "invalid_json", "Expected colon after JSON key");
        i++;
        readValue(depth + 1);
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        insist(text[i] === "}", "invalid_json", "Expected closing brace in JSON object");
        i++;
        return;
      }
    }
    if (ch === "[") {
      i++;
      skipWs();
      if (text[i] === "]") {
        i++;
        return;
      }
      while (true) {
        readValue(depth + 1);
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        insist(text[i] === "]", "invalid_json", "Expected closing bracket in JSON array");
        i++;
        return;
      }
    }
    if (ch === '"') {
      readString();
      return;
    }
    if (ch === "t" && text.startsWith("true", i)) {
      i += 4;
      return;
    }
    if (ch === "f" && text.startsWith("false", i)) {
      i += 5;
      return;
    }
    if (ch === "n" && text.startsWith("null", i)) {
      i += 4;
      return;
    }
    const numMatch = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(i));
    insist(numMatch, "invalid_json", "Unexpected JSON token");
    i += numMatch[0].length;
  };

  readValue(0);
  skipWs();
  insist(i === n, "invalid_json", "Trailing bytes after JSON document");
}
