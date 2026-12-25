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
export const LOWER_UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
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

const ZERO_BYTES32_LITERAL =
  "0x0000000000000000000000000000000000000000000000000000000000000000";

export function requireNonZeroBytes32(value: unknown, label = "bytes32"): Hex {
  const hex = requireBytes32(value, label);
  insist(hex !== ZERO_BYTES32_LITERAL, "invalid_bytes32", `Zero bytes32 forbidden for ${label}`);
  return hex;
}

/**
 * Rejects embedded NUL bytes (including JSON-escaped \u0000) and lone UTF-16 surrogates,
 * matching pirate-operators packages/community/common.ts:67-72 before text hits PostgreSQL.
 */
export function assertValidUnicodeNoNul(value: string, label = "text"): void {
  insist(!value.includes("\0"), "invalid_text", `NUL byte forbidden in ${label}`);
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      insist(next >= 0xdc00 && next <= 0xdfff, "invalid_text", `Lone high surrogate in ${label}`);
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new AggregateError("invalid_text", `Lone low surrogate in ${label}`);
    }
  }
}

export function requireLowerUuid(value: unknown, label = "uuid"): string {
  insist(
    typeof value === "string" && LOWER_UUID_RE.test(value),
    "invalid_uuid",
    `Invalid lowercase UUID ${label}`,
  );
  return value;
}

export function requireUuidV4(value: unknown, label = "generation"): string {
  insist(
    typeof value === "string" && LOWER_UUID_V4_RE.test(value),
    "invalid_uuid_v4",
    `Invalid lowercase UUID v4 ${label}`,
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

/**
 * Canonical HTTPS origin on default port 443 only (no custom ports, no userinfo,
 * no path/query/fragment, valid DNS hostname).
 */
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
  const labels = url.hostname.split(".");
  const validDns =
    url.hostname.length <= 253 &&
    labels.length >= 2 &&
    /^[a-z]/.test(labels.at(-1)!) &&
    labels.every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part));
  insist(
    url.protocol === "https:" &&
      url.port === "" &&
      !url.username &&
      !url.password &&
      url.origin === value &&
      validDns,
    "invalid_origin",
    `Non-canonical HTTPS ${label} (default port 443 DNS origin required)`,
  );
  return url.origin;
}

/**
 * Exact community reportUrl validator matching pirate-operators packages/community/public-report.ts:
 * HTTPS DNS destination with simple unescaped paths, no queries/fragments/userinfo/dot-segments,
 * <= 2048 chars, returning the normalized URL string.
 */
export function normalizePublicReportUrl(value: unknown): string {
  insist(
    typeof value === "string" &&
      value.length > 0 &&
      value.length <= 2048 &&
      /^https:\/\/[a-z0-9.-]+(?::[0-9]+)?(?:\/[a-z0-9._~-]*)*$/i.test(value) &&
      !value.split("/").some((part) => part === "." || part === ".."),
    "invalid_report_url",
    "Invalid public reportUrl",
  );
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AggregateError("invalid_report_url", "Unparseable public reportUrl");
  }
  const labels = url.hostname.split(".");
  insist(
    url.hostname.length <= 253 &&
      labels.length >= 2 &&
      /^[a-z]/.test(labels.at(-1)!) &&
      labels.every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) &&
      url.href.length <= 2048,
    "invalid_report_url",
    "Invalid DNS hostname in public reportUrl",
  );
  return url.href;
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
 * Strict wire JSON parser enforcing a raw UTF-8 byte cap, valid UTF-8 decoding,
 * and duplicate-key rejection (including escaped duplicate keys) at any depth.
 */
export function parseStrictJson(raw: string | Uint8Array, maxBytes = 1024 * 1024): unknown {
  insist(
    typeof raw === "string" || raw instanceof Uint8Array,
    "invalid_raw_json_input",
    "Strict JSON parser requires raw UTF-8 string or Uint8Array bytes",
  );
  const bytes = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
  insist(bytes.byteLength <= maxBytes, "payload_too_large", `JSON exceeds ${maxBytes} bytes`);
  let text: string;
  try {
    text = typeof raw === "string" ? raw : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new AggregateError("invalid_json", "Invalid UTF-8 byte sequence");
  }
  assertNoDuplicateJsonKeys(text);
  try {
    return JSON.parse(text);
  } catch {
    throw new AggregateError("invalid_json", "Malformed JSON body");
  }
}

const JSON_NUMBER_RE = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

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
        insist(i + 1 < n, "invalid_json", "Unterminated escape in JSON string");
        i += 2;
        continue;
      }
      if (ch === '"') {
        i++;
        try {
          return JSON.parse(text.slice(start, i)) as string;
        } catch {
          throw new AggregateError("invalid_json", "Invalid escape sequence in JSON string");
        }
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
    JSON_NUMBER_RE.lastIndex = i;
    const numMatch = JSON_NUMBER_RE.exec(text);
    insist(numMatch, "invalid_json", "Unexpected JSON token");
    i += numMatch[0].length;
  };

  readValue(0);
  skipWs();
  insist(i === n, "invalid_json", "Trailing bytes after JSON document");
}
