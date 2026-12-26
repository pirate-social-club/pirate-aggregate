import { randomUUID } from "node:crypto";
import { hashJson } from "../core/identity.ts";
import { transaction } from "./database.ts";
import type { PgClient, PgPool } from "../db/store.ts";
import { deploymentId, type Community, type FeedItem, type Snapshot } from "./contract.ts";

export class InvalidCursor extends Error {}
export class Capacity extends Error {}
export const maxMembers = 4096;

// The repeatable-read transaction owns the portals. Keep the rows in flight
// bounded even when many candidates fail validation before a page fills.
export async function* batches(client: PgClient, portal: "directory_scan" | "song_scan" | "mixed_scan",
  sql: string, params: unknown[]) {
  await client.query(`DECLARE ${portal} NO SCROLL CURSOR FOR ${sql}`, params);
  for (;;) {
    const { rows } = await client.query(`FETCH FORWARD 256 FROM ${portal}`);
    if (rows.length) yield rows;
    if (rows.length < 256) break;
  }
  await client.query(`CLOSE ${portal}`);
}

type WindowOptions = { limit: number; cursor?: string };
export type MixedPage = WindowOptions & (
  | { endpoint: "feed"; communityId?: string; kind: "all" | FeedItem["kind"] }
  | { endpoint: "authors"; communityId: string; authorId: string }
);
export type Page = MixedPage | (WindowOptions & { endpoint: "communities" | "songs"; communityId?: string });
export type Head = {
  snapshot: Snapshot;
  reconciliation: string;
  projection: string;
};
type Window = {
  snapshot_id: string;
  deployment_id: string;
  endpoint: string;
  filters_hash: string;
  block_hash: string;
  projection_version: string;
  reconciliation_version: string;
  created_at_ms: string;
  expires_at_ms: string;
  nonce: string;
  member_count: number;
  members_hash: string;
};

function filters(page: Page) {
  return hashJson({ deploymentId, endpoint: page.endpoint,
    ...(page.endpoint === "feed" && { kind: page.kind }),
    ...(page.endpoint === "authors" && { authorId: page.authorId }),
    communityId: page.communityId ?? null, limit: page.limit });
}

// The random nonce stays in PostgreSQL. The public locator and ordinal alone
// cannot issue a token for another window or change any captured binding.
function token(w: Window, ordinal: number) {
  return w.snapshot_id + "_" + ordinal + "_" + hashJson({ ...w, ordinal }).slice(2);
}

async function capture(writer: PgPool | undefined, page: Page, head: Head, items: (Community | FeedItem)[]) {
  if (items.length > maxMembers) throw new Capacity();
  const members = items.map((item, ordinal) => ({
    ordinal, kind: item.kind, community_id: item.communityId,
    ...(item.kind === "live" && {
      post_id: item.postId, live_version: item.liveVersion, sort_ts_ms: item.sortTsMs,
    }),
    ...((item.kind === "song" || item.kind === "video") && {
      post_id: item.postId, displayed_rev: item.displayedRevision,
      manifest_sha256: item.manifestSha256, sort_ts_ms: item.sortTsMs,
    }),
  }));
  const now = head.snapshot.evaluatedAtMs;
  const membership = hashJson(members);
  const binding = [deploymentId, page.endpoint, filters(page), head.snapshot.blockHash,
    head.projection, head.reconciliation, items.length, membership];
  // HEAD serializes the same shape for Content-Length. These fixed-width
  // tokens never leave the process and never acquire a database slot.
  if (!writer) return {
    snapshot_id: randomUUID(), nonce: randomUUID(), created_at_ms: String(now),
    expires_at_ms: String(now + 300000), member_count: items.length, members_hash: membership,
    deployment_id: deploymentId, endpoint: page.endpoint, filters_hash: filters(page),
    block_hash: head.snapshot.blockHash, projection_version: head.projection,
    reconciliation_version: head.reconciliation,
  };
  // Only the unfiltered default lists can use their respective reserves.
  const reserve = page.endpoint === "communities" && page.limit === 50 ? [1,16] :
    page.endpoint === "songs" && !page.communityId && page.limit === 30 ? [17,32] :
    page.endpoint === "feed" && !page.communityId && page.kind === "all" && page.limit === 30 ? [33,48] : [0,0];
  return transaction(writer, "writer", async client => {
    await client.query("SELECT pg_advisory_xact_lock(6343, 4)");
    await client.query(`DELETE FROM feed_snapshots WHERE snapshot_id IN (
      SELECT snapshot_id FROM feed_snapshots WHERE expires_at_ms <= $1
      ORDER BY (slot >= 49 OR slot BETWEEN $2 AND $3) DESC, expires_at_ms LIMIT 8)`, [now, ...reserve]);
    // Only the immutable ordered membership is shared. The caller has already
    // rebuilt and authorized the current response in its read transaction.
    const existing = await client.query<Window>(`
      SELECT * FROM feed_snapshots
      WHERE deployment_id=$1 AND endpoint=$2 AND filters_hash=$3 AND block_hash=$4
        AND projection_version=$5 AND reconciliation_version=$6 AND member_count=$7
        AND members_hash=$8 AND created_at_ms <= $9 AND expires_at_ms >= $10
      ORDER BY expires_at_ms DESC LIMIT 1`, [...binding, now, now + 60000]);
    if (existing.rowCount) return existing.rows[0];
    const id = randomUUID();
    const result = await client.query<Window>(`
      INSERT INTO feed_snapshots (snapshot_id,deployment_id,endpoint,filters_hash,block_hash,
        projection_version,reconciliation_version,member_count,members_hash,created_at_ms,expires_at_ms,slot)
      SELECT $9,$1,$2,$3,$4,$5,$6,$7,$8,$10,$11,n FROM generate_series(1,256) AS slots(n)
      WHERE (n >= 49 OR n BETWEEN $12 AND $13) AND NOT EXISTS (SELECT FROM feed_snapshots WHERE slot=n)
      ORDER BY n LIMIT 1 RETURNING *`, [...binding, id, now, now + 300000, ...reserve]);
    if (!result.rowCount) throw new Capacity();
    await client.query(`INSERT INTO feed_snapshot_items
        (snapshot_id,ordinal,item_kind,community_id,post_id,displayed_rev,manifest_sha256,live_version,sort_ts_ms)
      SELECT $1,ordinal,kind,community_id,post_id,displayed_rev,manifest_sha256,live_version,sort_ts_ms
      FROM jsonb_to_recordset($2) AS m(ordinal int,kind text,community_id text,
        post_id text,displayed_rev numeric,manifest_sha256 text,live_version text,sort_ts_ms bigint)`,
      [id, JSON.stringify(members)]);
    return result.rows[0];
  });
}

type Member = {
  item_kind: "community" | FeedItem["kind"];
  community_id: string;
  post_id: string | null;
  displayed_rev: string | null;
  manifest_sha256: string | null;
  live_version: string | null;
  sort_ts_ms: string | null;
};

export async function resume(reader: PgClient, page: Page, head: Head) {
  const cursor = page.cursor;
  if (!cursor) return;
  const match = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})_([0-9]{1,4})_[0-9a-f]{64}$/.exec(cursor);
  if (!match) throw new InvalidCursor();
  const start = Number(match[2]);
  const result = await reader.query<Window>(`
    SELECT w.* FROM feed_snapshots w JOIN block_headers h
      ON h.deployment_id=w.deployment_id AND h.block_hash=w.block_hash AND h.canonical
    WHERE w.snapshot_id=$1 AND w.deployment_id=$2 AND w.endpoint=$3 AND w.filters_hash=$4
      AND w.reconciliation_version=$5 AND w.created_at_ms <= $6 AND w.expires_at_ms > $6
      AND h.block_number <= $7`, [match[1], deploymentId, page.endpoint, filters(page),
        head.reconciliation, head.snapshot.evaluatedAtMs, head.snapshot.blockNumber]);
  const w = result.rows[0];
  if (!w || token(w, start) !== cursor || start % page.limit || (start && start >= w.member_count)) {
    throw new InvalidCursor();
  }
  const end = Math.min(start + page.limit, w.member_count);
  const members = await reader.query<Member>(`
    SELECT item_kind,community_id,post_id,displayed_rev,manifest_sha256,live_version,sort_ts_ms
    FROM feed_snapshot_items WHERE snapshot_id=$1 AND ordinal >= $2 AND ordinal < $3
    ORDER BY ordinal`, [w.snapshot_id, start, end]);
  if (members.rowCount !== end - start) throw new InvalidCursor();
  return { w, start, members: members.rows };
}

export async function windowOf<T extends Community | FeedItem>(writer: PgPool | undefined,
  page: Page, head: Head, current: T[], renewed: Awaited<ReturnType<typeof resume>>) {
  const { w, start } = renewed ?? { w: await capture(writer, page, head, current), start: 0 };
  const end = Math.min(start + page.limit, w.member_count);
  let items: T[];
  if (!renewed) {
    items = current.slice(start, end);
  } else {
    const byId = new Map<string,T>();
    for (const item of current) {
      byId.set(item.kind + item.communityId + (item.kind === "community" ? "" : item.postId), item);
    }
    items = [];
    for (const m of renewed.members) {
      const item = byId.get(m.item_kind + m.community_id + (m.post_id ?? ""));
      if (!item || item.kind !== m.item_kind) continue;
      if (item.kind !== "community" && item.sortTsMs !== Number(m.sort_ts_ms)) continue;
      if (item.kind === "live" && item.liveVersion !== m.live_version) continue;
      if ((item.kind === "song" || item.kind === "video") &&
          (item.displayedRevision !== m.displayed_rev || item.manifestSha256 !== m.manifest_sha256)) continue;
      items.push(item);
    }
  }
  const hasMore = end < w.member_count;
  return { items, pageCursor: token(w, start), snapshotExpiresAtMs: Number(w.expires_at_ms),
    hasMore, nextCursor: hasMore ? token(w, end) : null };
}
