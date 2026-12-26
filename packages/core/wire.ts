// Shared by the browser and Node. Keep native crypto and filesystem imports out.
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
  const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : raw;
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
