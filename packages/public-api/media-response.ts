import type { IncomingMessage, ServerResponse } from "node:http";
import type { readMedia } from "./media.ts";

// Keep arbitrarily long decimal fields exact up to the only useful bound.
// The length itself is a sentinel for any offset at or beyond EOF.
function offset(digits: string, length: number) {
  let n = 0;
  for (const digit of digits) {
    n = n * 10 + Number(digit);
    if (n >= length) return length;
  }
  return n;
}

function singleRange(value: string, length: number) {
  const match = /^bytes=([0-9]*)-([0-9]*)$/i.exec(value);
  if (!match) return;
  const [, left, right] = match;
  if (!left) {
    const count = offset(right, length);
    if (count > 0) return { first: length-count, last: length-1 };
    return;
  }
  const first = offset(left, length);
  const last = right ? Math.min(length-1, offset(right, length)) : length-1;
  if (first <= last) return { first, last };
}

function matches(value: string, tag: string, weak: boolean) {
  if (value === "*") return true;
  // Opaque tags can contain commas. Consume whole quoted fields.
  const field = /[ \t]*(W\/)?"([\x21\x23-\x7e\x80-\xff]*)"[ \t]*(,|$)/y;
  let found = false;
  while (field.lastIndex < value.length) {
    const m = field.exec(value);
    if (!m) return false;
    if ((weak || !m[1]) && '"' + m[2] + '"' === tag) found = true;
    if (!m[3]) return found;
  }
  return false;
}

function selection(req: IncomingMessage, tag: string, length: number):
  { status: number; slice?: { first: number; last: number } } {
  const match = req.headers["if-match"], none = req.headers["if-none-match"];
  if (match !== undefined && !matches(match, tag, false)) return { status: 412 };
  if (none !== undefined && matches(none, tag, true)) return { status: 304 };
  if (req.method !== "GET") return { status: 200 };
  const range = req.headers.range;
  const validator = req.headersDistinct["if-range"];
  if (range === undefined || (validator && (validator.length !== 1 || validator[0] !== tag))) {
    return { status: 200 };
  }
  const slice = singleRange(range, length);
  return slice ? { status: 206, slice } : { status: 416 };
}

export function sendMedia(req: IncomingMessage, res: ServerResponse,
  result: Awaited<ReturnType<typeof readMedia>>, sample: () => number) {
  const { bytes, file, snapshot, deadline } = result;
  const tag = '"' + file.sha256 + '"';
  const { status, slice } = req.method === "OPTIONS" ? { status: 204, slice: undefined }
    : selection(req, tag, bytes.length);
  // No representation headers are set until this final trusted clock sample.
  if (sample() >= deadline) throw new Error("Expired grant");
  if (status === 204) {
    res.writeHead(204);
    res.end();
    return;
  }
  res.setHeader("X-Pirate-Snapshot-Block", snapshot.blockNumber);
  res.setHeader("X-Pirate-Evaluated-At", snapshot.evaluatedAtMs);
  res.setHeader("X-Pirate-Deadline-Ms", deadline);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("ETag", tag);
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (status === 304) {
    res.writeHead(304);
    res.end();
    return;
  }
  let data: Uint8Array = bytes;
  let type = file.type;
  if (status === 416 || status === 412) {
    if (status === 416) res.setHeader("Content-Range", "bytes */" + bytes.length);
    type = "application/json; charset=utf-8";
    data = Buffer.from(JSON.stringify({ error: status === 416 ? "invalid_range" : "precondition_failed",
      message: status === 416 ? "Invalid range." : "Precondition failed.", retryable: false }));
  } else if (slice) {
    res.setHeader("Content-Range", `bytes ${slice.first}-${slice.last}/${bytes.length}`);
    data = bytes.subarray(slice.first,slice.last+1);
  }
  res.writeHead(status, { "Content-Type": type, "Content-Length": data.length });
  res.end(req.method === "HEAD" ? undefined : data);
}
