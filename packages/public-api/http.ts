import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RequestListener, ServerResponse } from "node:http";
import { documentPolicy, renderShare, renderUnavailable } from "./html.ts";
import { HEX_BYTES32_RE, requireCanonicalHttpsOrigin } from "../core/identity.ts";
import { guardPool, transaction } from "./database.ts";
import type { PgPool, PgClient } from "../db/store.ts";
import { authority, countCommunities, deployments, directory, frozenHealth, scope } from "./authority.ts";
import { catalog } from "./catalog.ts";
import { deploymentId, parseCommunities, parseCommunity, parseHealth, parseSongs,
  type Community, type Snapshot } from "./contract.ts";
import { mediaRoute, MissingMedia, readMedia, Superseded, withMediaLinks, type MediaRoute } from "./media.ts";
import { sendMedia } from "./media-response.ts";
import type { BlobReader } from "./lyrics.ts";
import { Missing, mixedDetail, mixedPage, type Detail } from "./mixed.ts";
import { Capacity, InvalidCursor, resume, windowOf, type Page } from "./windows.ts";

type Route = Page | { endpoint: "deployments" | "health" }
  | { endpoint: "community"; communityId: string }
  | Detail;

function shareRoute(raw: string): Route | undefined {
  const prefix = "/d/" + deploymentId + "/c/";
  if (raw.length > 256 || !raw.startsWith(prefix)) return;
  const parts = raw.slice(prefix.length).split("/");
  const [communityId, kind, postId] = parts;
  if (!HEX_BYTES32_RE.test(communityId)) return;
  if (parts.length === 1) return { endpoint: "community", communityId };
  if (parts.length === 3 && kind === "p" && HEX_BYTES32_RE.test(postId)) {
    return { endpoint: "post", communityId, postId };
  }
}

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
  if ((endpoint === "posts" || endpoint === "live") && id && postId && HEX_BYTES32_RE.test(postId) && !query) {
    return { endpoint: endpoint === "posts" ? "post" : "live", communityId: id, postId };
  }
  if (endpoint === "authors") {
    if (!id || !postId || !HEX_BYTES32_RE.test(postId)) return;
  } else {
    if (postId !== undefined) return;
    if (endpoint === "communities" && id && !query) return { endpoint: "community", communityId: id };
    if (id !== undefined) return;
    if (endpoint === "health" && !query) return { endpoint };
    if (endpoint !== "communities" && endpoint !== "songs" && endpoint !== "feed") return;
  }
  const params = new Map<string,string>();
  for (const part of query?.split("&") ?? []) {
    const [key, value, ...tail] = part.split("=");
    if (!value || tail.length || params.has(key)) return;
    if (key !== "cursor" && key !== "limit" &&
        !((endpoint === "songs" || endpoint === "feed") && key === "community") &&
        !(endpoint === "feed" && key === "kind")) return;
    params.set(key, value);
  }
  const cursor = params.get("cursor"), communityId = params.get("community");
  const rawLimit = params.get("limit") ?? (endpoint === "communities" ? "50" : "30");
  const limit = Number(rawLimit);
  if (cursor && !/^[A-Za-z0-9_-]{16,256}$/.test(cursor)) return;
  if (communityId && !HEX_BYTES32_RE.test(communityId)) return;
  if (!/^[1-9][0-9]{0,2}$/.test(rawLimit) || limit > (endpoint === "communities" ? 100 : 50)) return;
  if (endpoint === "authors") return { endpoint, communityId: id, authorId: postId, limit, cursor };
  if (endpoint === "feed") {
    const kind = params.get("kind") ?? "all";
    if (kind !== "all" && kind !== "song" && kind !== "video" && kind !== "live") return;
    return { endpoint, kind, communityId, limit, cursor };
  }
  return { endpoint, limit, cursor, communityId };
}

export interface ReadService {
  reader: PgPool;
  writer: PgPool;
  blobs: BlobReader;
  clock?: () => number;
  aggregateOrigin?: string;
  webRoot?: string;
}

// Load a single trusted build at startup. Never resolve a request as a file path.
function webFiles(root: string | undefined, origin: string | undefined) {
  const files = new Map<string, { data: Buffer; type: string }>();
  if (root === undefined) return files;
  if (!origin || !root) throw new Error("Web assets require an aggregate origin and build directory");
  const index = readFileSync(join(root, "index.html"));
  if (!index.toString("utf8").includes("connect-src " + origin + ";")) {
    throw new Error("Build and aggregate origins must agree");
  }
  const home = { data: index, type: "text/html" };
  files.set("/", home);
  files.set("/index.html", home);
  files.set("/app.js", { data: readFileSync(join(root, "app.js")), type: "text/javascript" });
  files.set("/styles.css", { data: readFileSync(join(root, "styles.css")), type: "text/css" });
  return files;
}

class Unavailable extends Error {}

type Reply = { body: unknown; snapshot?: Snapshot; deadline?: number; expires?: number };

async function read(client: PgClient, service: ReadService, request: Route,
  nowMs: number, method: string, preview?: string): Promise<Reply | ReturnType<typeof renderShare>> {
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
  if (request.endpoint === "feed" || request.endpoint === "authors") {
    return mixedPage(client, head, request, method, service.writer);
  }
  if (request.endpoint === "post" || request.endpoint === "live") {
    const detail = await mixedDetail(client, head, request, preview ? null : service.blobs);
    if (!preview) return detail;
    if (detail.kind !== "post") throw new Missing();
    return renderShare(preview, detail.body);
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
  const targets = renewed?.members ?? (request.endpoint === "songs" ? undefined : []);
  const { songs, references } = await catalog(client, head, visible, targets, filter);
  const ctx = { deploymentId, nowMs };
  const envelope = { ...scope, snapshot };
  switch (request.endpoint) {
    case "community": {
      const item = communities.get(request.communityId);
      if (!item) throw new Missing();
      const body = parseCommunity({ ...envelope, item }, { ...ctx, communityId: request.communityId });
      return preview ? renderShare(preview, body) : { snapshot, body };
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

function send(res: ServerResponse, method: string, status: number, data: string | Buffer, type = "application/json") {
  if (method === "OPTIONS" && status === 200) {
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(status, { "Content-Type": type + "; charset=utf-8", "Content-Length": Buffer.byteLength(data) });
  res.end(method === "HEAD" ? undefined : data);
}

export function createReadHandler(service: ReadService): RequestListener {
  const origin = service.aggregateOrigin === undefined ? undefined :
    requireCanonicalHttpsOrigin(service.aggregateOrigin, "aggregate origin");
  const files = webFiles(service.webRoot, origin);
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
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const raw = req.url ?? "";
    // Ignore query parameters on human pages only. Never forward them
    // to the reader, the preview, or the browser's initial route.
    const [path] = raw.split("?", 1);
    const share = path.startsWith("/d/");
    const file = files.get(path === "/" || path === "/index.html" ? path : raw);
    if (share || file?.type === "text/html") {
      res.setHeader("Content-Security-Policy", origin ? documentPolicy(origin) : "default-src 'none'; frame-ancestors 'none'");
    }
    const fail = (status: keyof typeof errors) => {
      if (share) return send(res, method, status, renderUnavailable(), "text/html");
      const [error, message, retryable] = errors[status];
      send(res, method, status, JSON.stringify({ error, message, retryable }));
    };
    if (!["GET","HEAD","OPTIONS"].includes(method) || req.headers.authorization !== undefined ||
        req.headers.cookie !== undefined || req.headers["transfer-encoding"] !== undefined ||
        (req.headers["content-length"] ?? "0") !== "0") return fail(400);
    if (file) return send(res, method, 200, file.data, file.type);
    const request = share ? shareRoute(path) : route(raw);
    if (!request) return fail(400);
    if (share && !origin) return fail(503);
    if (request.endpoint === "deployments") return send(res, method, 200, JSON.stringify(deployments));
    try {
      if (request.endpoint === "bytes") {
        const media = await readMedia(service.reader, service.blobs, request, sample);
        return sendMedia(req, res, media, sample);
      }
      const result = await transaction(service.reader, "reader",
        client => read(client, service, request, sample(), method, share ? origin : undefined));
      if ("html" in result) {
        if (sample() >= result.deadline) throw new Unavailable();
        res.setHeader("X-Pirate-Deadline-Ms", result.deadline);
        return send(res, method, 200, result.html, "text/html");
      }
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
