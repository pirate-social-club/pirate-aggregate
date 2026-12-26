import type { RequestListener, ServerResponse } from "node:http";
import { HEX_BYTES32_RE } from "../core/identity.ts";
import { guardPool, transaction } from "./database.ts";
import type { PgPool, PgClient } from "../db/store.ts";
import { authority, countCommunities, deployments, directory, frozenHealth, scope } from "./authority.ts";
import { catalog } from "./catalog.ts";
import { deploymentId, parseCommunities, parseCommunity, parseHealth, parsePost, parseSongs,
  type Community, type Snapshot } from "./contract.ts";
import { mediaRoute, MissingMedia, readMedia, Superseded, withMediaLinks, type MediaRoute } from "./media.ts";
import { sendMedia } from "./media-response.ts";
import { lyrics, type BlobReader } from "./lyrics.ts";
import { Capacity, InvalidCursor, resume, windowOf, type Page } from "./windows.ts";

type Route = Page | { endpoint: "deployments" | "health" }
  | { endpoint: "community"; communityId: string }
  | { endpoint: "post"; communityId: string; postId: string };

function route(raw: string): Route | MediaRoute | undefined {
  if (raw.length > 1024 || /[^a-zA-Z0-9_?=&/.-]/.test(raw)) return;
  const [path, query, ...extra] = raw.split("?");
  if (extra.length || query === "") return;
  if (path === "/v1/deployments" && !query) return { endpoint: "deployments" };
  const prefix = "/v1/" + deploymentId + "/";
  if (!path.startsWith(prefix)) return;
  const parts = path.slice(prefix.length).split("/");
  if (parts.length > 3) return query ? undefined : mediaRoute(parts);
  const [endpoint, id, postId] = parts;
  if (id !== undefined && !HEX_BYTES32_RE.test(id)) return;
  if (endpoint === "posts" && id && postId && HEX_BYTES32_RE.test(postId) && !query) {
    return { endpoint: "post", communityId: id, postId };
  }
  if (postId !== undefined) return;
  if (endpoint === "communities" && id && !query) return { endpoint: "community", communityId: id };
  if (id !== undefined) return;
  if (endpoint === "health" && !query) return { endpoint };
  if (endpoint !== "communities" && endpoint !== "songs") return;
  const params = new Map<string,string>();
  for (const part of query?.split("&") ?? []) {
    const [key, value, ...tail] = part.split("=");
    if (!value || tail.length || params.has(key)) return;
    if (key !== "cursor" && key !== "limit" && !(endpoint === "songs" && key === "community")) return;
    params.set(key, value);
  }
  const cursor = params.get("cursor"), communityId = params.get("community");
  const limit = params.get("limit") ?? (endpoint === "songs" ? "30" : "50");
  if (cursor && !/^[A-Za-z0-9_-]{16,256}$/.test(cursor)) return;
  if (communityId && !HEX_BYTES32_RE.test(communityId)) return;
  if (!/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > (endpoint === "songs" ? 50 : 100)) return;
  return { endpoint, limit: Number(limit), cursor, communityId };
}

export interface ReadService {
  reader: PgPool;
  writer: PgPool;
  blobs: BlobReader;
  clock?: () => number;
}

class Missing extends Error {}
class Unavailable extends Error {}

type Reply = { body: unknown; snapshot?: Snapshot; deadline?: number; expires?: number };

async function read(client: PgClient, service: ReadService, request: Route,
  nowMs: number, method: string): Promise<Reply> {
  const { head, health } = await authority(client, nowMs);
  if (!head) {
    if (request.endpoint === "health") return { body: health };
    throw new Unavailable();
  }
  const { snapshot } = head;
  if (request.endpoint === "health") {
    const { counts, deadline } = await countCommunities(client, head);
    return { body: parseHealth({ ...health, communityCounts: counts }, deploymentId), deadline };
  }
  const renewed = "cursor" in request && request.cursor ? await resume(client, request, head) : undefined;
  const filter = "communityId" in request ? request.communityId : undefined;
  const ids = renewed ? [...new Set(renewed.members.map(m => m.community_id))] : filter ? [filter] : undefined;
  const firstSongs = request.endpoint === "songs" && !renewed;
  const communities = firstSongs && !filter
    ? new Map<string, Community>() : await directory(client, head, ids);
  if (firstSongs && filter && !communities.has(filter)) throw new Missing();

  // A new directory window freezes all eligible IDs. Only its first page
  // needs counts. For renewals the original ordinal slice is already loaded.
  const visible = request.endpoint === "communities" && !renewed
    ? new Map([...communities].slice(0, request.limit)) : communities;
  const targets = renewed?.members ?? (request.endpoint === "songs" ? undefined :
    request.endpoint === "post" ? [{ community_id: request.communityId, post_id: request.postId }] : []);
  const { songs, references } = await catalog(client, head, visible, targets, filter);
  const ctx = { deploymentId, nowMs };
  const envelope = { ...scope, snapshot };
  switch (request.endpoint) {
    case "community": {
      const item = communities.get(request.communityId);
      if (!item) throw new Missing();
      return { snapshot, body: parseCommunity({ ...envelope, item }, { ...ctx, communityId: request.communityId }) };
    }
    case "post": {
      const song = songs.find(s => s.communityId === request.communityId && s.postId === request.postId);
      if (!song) throw new Missing();
      const item = { ...await withMediaLinks(client, song), lyrics: await lyrics(client, service.blobs, song) };
      return { snapshot, body: parsePost({ ...envelope, ...references([song]), item }, { ...ctx, ...request }) };
    }
    case "songs":
    case "communities": {
      if (method === "OPTIONS" && !request.cursor) return { snapshot, body: null };
      const writer = method === "GET" ? service.writer : undefined;
      if (request.endpoint === "songs") {
        const page = await windowOf(writer, request, head, songs, renewed);
        for (const [i,song] of page.items.entries()) page.items[i] = await withMediaLinks(client, song);
        return { snapshot, expires: page.snapshotExpiresAtMs, body: parseSongs(
          { ...envelope, ...page, ...references(page.items) }, { ...ctx, ...request }) };
      }
      const page = await windowOf(writer, request, head, [...communities.values()], renewed);
      return { snapshot, expires: page.snapshotExpiresAtMs,
        body: parseCommunities({ ...envelope, ...page }, { ...ctx, ...request }) };
    }
    default: throw new Unavailable();
  }
}

const errors = {
  400: ["invalid_request", "Invalid request.", false],
  404: ["not_found", "Item unavailable.", false],
  409: ["cursor_invalidated", "Restart this list.", false],
  429: ["rate_limited", "Try again later.", true],
  503: ["unavailable", "Discovery unavailable.", true],
} as const;

function send(res: ServerResponse, method: string, status: number, data: string) {
  if (method === "OPTIONS" && status === 200) {
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(data) });
  res.end(method === "HEAD" ? undefined : data);
}

export function createReadHandler(service: ReadService): RequestListener {
  guardPool(service.reader);
  guardPool(service.writer);
  let last = 0;
  function sample() {
    const value = (service.clock ?? Date.now)();
    if (!Number.isSafeInteger(value) || value <= 0 || value < last || value > Number.MAX_SAFE_INTEGER - 300000) {
      throw new Unavailable();
    }
    last = value;
    return value;
  }
  return async (req, res) => {
    const method = req.method ?? "";
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Range, If-Range");
    res.setHeader("Access-Control-Expose-Headers",
      "Content-Range, Accept-Ranges, ETag, X-Pirate-Snapshot-Block, X-Pirate-Evaluated-At, X-Pirate-Deadline-Ms");
    const fail = (status: keyof typeof errors) => {
      const [error, message, retryable] = errors[status];
      send(res, method, status, JSON.stringify({ error, message, retryable }));
    };
    const request = route(req.url ?? "");
    if (!request || !["GET","HEAD","OPTIONS"].includes(method) || req.headers.authorization !== undefined ||
        req.headers.cookie !== undefined || req.headers["transfer-encoding"] !== undefined ||
        (req.headers["content-length"] ?? "0") !== "0") return fail(400);
    if (request.endpoint === "deployments") return send(res, method, 200, JSON.stringify(deployments));
    try {
      if (request.endpoint === "bytes") {
        const media = await readMedia(service.reader, service.blobs, request, sample);
        return sendMedia(req, res, media, sample);
      }
      const result = await transaction(service.reader, "reader",
        client => read(client, service, request, sample(), method));
      let deadline = result.deadline ?? result.snapshot?.deadlineMs ?? Infinity;
      // Include off-page count cutoffs and separately expiring credits and draws.
      const data = JSON.stringify(result.body, (key, value) => {
        if ((key === "deadlineMs" || key === "countDeadlineMs") && value !== null) {
          deadline = Math.min(deadline, value);
        }
        return value;
      });
      const sent = sample();
      if (sent >= deadline) throw new Unavailable();
      if (result.expires !== undefined && sent >= result.expires) throw new InvalidCursor();
      if (result.snapshot) {
        res.setHeader("X-Pirate-Snapshot-Block", result.snapshot.blockNumber);
        res.setHeader("X-Pirate-Evaluated-At", result.snapshot.evaluatedAtMs);
        res.setHeader("X-Pirate-Deadline-Ms", result.snapshot.deadlineMs);
      }
      send(res, method, 200, data);
    } catch (err) {
      if (res.headersSent || res.destroyed) return;
      if (request.endpoint === "health") return send(res, method, 200,
        JSON.stringify(frozenHealth(err instanceof Unavailable ? "freshness" : "other")));
      if (err instanceof Missing || err instanceof MissingMedia) return fail(404);
      if (err instanceof Superseded) return send(res, method, 409,
        JSON.stringify({ error: "edition_superseded", message: "Edition changed.", retryable: false }));
      if (err instanceof InvalidCursor) return fail(409);
      if (err instanceof Capacity) return fail(429);
      fail(503);
    }
  };
}
