import { parseStrictJson } from "../../../../packages/core/wire.ts";
import type { Kind, LibraryList, Page } from "./library.ts";
import {
  deploymentId, parseAuthor, parseCommunities, parseCommunity, parseFeed, parseLive, parsePost, parseSongs,
  type ReadContext,
} from "../../../../packages/public-api/contract.ts";

export interface Options {
  signal?: AbortSignal;
  minEvaluatedAtMs?: number;
  cursor?: string;
  snapshotExpiresAtMs?: number;
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status = 0) {
    super("Public read unavailable");
    this.status = status;
  }
}

// A response valid when evaluated lost at least one permission in transit.
// Its evidence can only restrict an existing view, never supply new content.
export class ExpiredRead extends ApiError {
  readonly evidence: Page;
  readonly upper: number;
  constructor(evidence: Page, upper: number) {
    super("items" in evidence && upper >= evidence.snapshotExpiresAtMs ? 409 : 0);
    this.evidence = evidence;
    this.upper = upper;
  }
}

const maxBytes = 1024 * 1024;
const timeoutMs = 12_000;

function ensure(ok: unknown): asserts ok {
  if (!ok) throw new ApiError();
}

function id(value: string) {
  ensure(/^0x[0-9a-f]{64}$/.test(value));
  return value;
}

// Limit decoded bytes, even for compressed, chunked or incorrectly sized bodies.
async function json(response: Response) {
  ensure(response.body && /^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? ""));
  const length = response.headers.get("content-length");
  if (length !== null) ensure(/^\d+$/.test(length) && Number(length) <= maxBytes);
  const reader = response.body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      ensure(size + value.byteLength <= maxBytes);
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return parseStrictJson(bytes.subarray(0, size), maxBytes);
}

const browser = {
  fetch: (url: string, init: RequestInit) => fetch(url, init),
  monotonic: () => performance.now(),
  wall: () => Date.now(),
};

export function createClient(origin: string, platform = browser) {
  const base = origin + "/v1/" + deploymentId;
  let lifecycle = new AbortController();
  let lastTick = 0;
  let accepted: { upper: number; tick: number } | undefined;

  function suspend() {
    const previous = lifecycle;
    lifecycle = new AbortController();
    previous.abort();
  }

  function sample() {
    const tick = platform.monotonic();
    ensure(Number.isFinite(tick) && tick >= lastTick);
    lastTick = tick;
    return tick;
  }

  function estimate(tick: number) {
    if (!accepted) return 0;
    const upper = accepted.upper + Math.ceil(tick - accepted.tick);
    ensure(Number.isSafeInteger(upper));
    return upper;
  }

  async function read<T extends Page>(path: string, options: Options, parse: (data: unknown, context: ReadContext) => T) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signals = [lifecycle.signal, timeout];
    if (options.signal) signals.push(options.signal);
    const signal = AbortSignal.any(signals);
    const url = base + path;
    let response: Response | undefined;
    try {
      signal.throwIfAborted();
      const wall = platform.wall();
      const sent = sample();
      response = await platform.fetch(url, {
        method: "GET", mode: "cors", credentials: "omit", cache: "no-store",
        redirect: "error", referrerPolicy: "no-referrer", signal,
      });
      signal.throwIfAborted();
      ensure(!response.redirected && response.url === url);
      if (response.status !== 200) throw new ApiError(response.status);
      const data = await json(response);
      signal.throwIfAborted();
      const evaluated = (data as { snapshot?: { evaluatedAtMs?: unknown } } | null)?.snapshot?.evaluatedAtMs;
      ensure(typeof evaluated === "number" && Number.isSafeInteger(evaluated) && evaluated > 0);
      const tick = sample();
      const elapsed = tick - sent;
      // The device clock can signal a sleep gap but never grants time.
      ensure(elapsed < timeoutMs && Math.abs(platform.wall() - wall - elapsed) < 1000);
      const upper = Math.max(evaluated + Math.ceil(elapsed), estimate(tick));
      ensure(Number.isSafeInteger(upper));
      const context = { deploymentId, nowMs: upper, minEvaluatedAtMs: options.minEvaluatedAtMs };
      let result: T;
      try {
        result = parse(data, context);
      } catch (error) {
        if (upper === evaluated) throw error;
        // Recheck the complete contract, including identity and ordering.
        // Even a window expiring in transit can also report a withdrawal.
        const evidence = parse(data, { ...context, nowMs: evaluated });
        throw new ExpiredRead(evidence, upper);
      }
      signal.throwIfAborted();
      // The parser must have verified the entire response before advancing time.
      accepted = { upper, tick };
      return result;
    } catch (error) {
      if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
      if (error instanceof ApiError && !signal.aborted) throw error;
      throw new ApiError();
    }
  }

  function page(limit: number, options: Options, filter?: string) {
    const { cursor, snapshotExpiresAtMs } = options;
    ensure((cursor === undefined) === (snapshotExpiresAtMs === undefined));
    const query = new URLSearchParams({ limit: String(limit) });
    if (filter !== undefined) query.set("community", id(filter));
    if (cursor !== undefined) {
      ensure(/^[A-Za-z0-9_-]{16,256}$/.test(cursor));
      query.set("cursor", cursor);
    }
    return { query, request: { limit, cursor, snapshotExpiresAtMs } };
  }

  return {
    now: () => estimate(sample()),
    suspend,
    async communities(options: Options = {}) {
      const { query, request } = page(50, options);
      return read("/communities?" + query, options, (value, ctx) =>
        parseCommunities(value, { ...ctx, ...request }));
    },
    async songs(communityId?: string, options: Options = {}) {
      const { query, request } = page(30, options, communityId);
      return read("/songs?" + query, options, (value, ctx) =>
        parseSongs(value, { ...ctx, ...request, communityId }));
    },
    async community(communityId: string, options: Options = {}) {
      return read("/communities/" + id(communityId), options, (value, ctx) =>
        parseCommunity(value, { ...ctx, communityId }));
    },
    async feed(kind: Kind = "all", communityId?: string, options: Options = {}): Promise<LibraryList> {
      ensure(["all","song","video","live"].includes(kind));
      const { query, request } = page(30, options, communityId);
      query.set("kind", kind);
      return read("/feed?" + query, options, (value, ctx) => ({
        ...parseFeed(value, { ...ctx, ...request, kind, communityId }),
        feed: { kind, communityId },
      }));
    },
    async author(communityId: string, authorId: string, options: Options = {}): Promise<LibraryList> {
      const { query, request } = page(30, options);
      return read("/authors/" + id(communityId) + "/" + id(authorId) + "?" + query, options, (value, ctx) => {
        const { community, author, ...list } = parseAuthor(value, { ...ctx, ...request, communityId, authorId });
        // Share the same credit object so any restriction also reaches the profile.
        return { ...list, communities: [community], authors: [author], profile: author };
      });
    },
    async live(communityId: string, postId: string, options: Options = {}) {
      return read("/live/" + id(communityId) + "/" + id(postId), options, (value, ctx) =>
        parseLive(value, { ...ctx, communityId, postId }));
    },
    async post(communityId: string, postId: string, options: Options = {}) {
      return read("/posts/" + id(communityId) + "/" + id(postId), options, (value, ctx) =>
        parsePost(value, { ...ctx, communityId, postId }));
    },
  };
}
