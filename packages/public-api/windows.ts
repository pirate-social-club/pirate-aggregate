import { randomUUID } from "node:crypto";
import { hashJson } from "../core/identity.ts";
import { withTransaction, type PgClient, type PgPool } from "../db/store.ts";
import { deploymentId, type Community, type Song, type Snapshot } from "./contract.ts";

export class InvalidCursor extends Error {}
export class Capacity extends Error {}

export type Page = {
  endpoint: "communities" | "songs";
  limit: number;
  communityId?: string;
  cursor?: string;
};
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
};

function filters(page: Page) {
  return hashJson({ deploymentId, endpoint: page.endpoint,
    communityId: page.communityId ?? null, limit: page.limit });
}

// The random nonce stays in PostgreSQL. The public locator and ordinal alone
// cannot issue a token for another window or change any captured binding.
function token(w: Window, ordinal: number) {
  return w.snapshot_id + "_" + ordinal + "_" + hashJson({ ...w, ordinal }).slice(2);
}

async function capture(writer: PgPool, page: Page, head: Head, items: (Community | Song)[]) {
  if (items.length > 4096) throw new Capacity();
  const members = items.map((item, ordinal) => ({
    ordinal, kind: item.kind, community_id: item.communityId,
    ...(item.kind === "song" && {
      post_id: item.postId, displayed_rev: item.displayedRevision,
      manifest_sha256: item.manifestSha256, sort_ts_ms: item.sortTsMs,
    }),
  }));
  const now = head.snapshot.evaluatedAtMs;
  return withTransaction(writer, async client => {
    // Serialize allocations only. The hard slot and ordinal constraints also
    // bound storage if a writer dies, cleanup stalls or clocks move backwards.
    await client.query("SELECT pg_advisory_xact_lock(6343, 4)");
    await client.query(`DELETE FROM feed_snapshots WHERE snapshot_id IN (
      SELECT snapshot_id FROM feed_snapshots WHERE expires_at_ms <= $1
      ORDER BY expires_at_ms LIMIT 8)`, [now]);
    const id = randomUUID();
    const result = await client.query<Window>(`
      INSERT INTO feed_snapshots (snapshot_id,deployment_id,endpoint,filters_hash,block_hash,
        projection_version,reconciliation_version,created_at_ms,expires_at_ms,member_count,slot)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,n FROM generate_series(1,256) AS slots(n)
      WHERE NOT EXISTS (SELECT FROM feed_snapshots WHERE slot=n) LIMIT 1
      RETURNING *`, [id, deploymentId, page.endpoint, filters(page), head.snapshot.blockHash,
        head.projection, head.reconciliation, now, now + 300000, items.length]);
    if (!result.rowCount) throw new Capacity();
    await client.query(`INSERT INTO feed_snapshot_items
        (snapshot_id,ordinal,item_kind,community_id,post_id,displayed_rev,manifest_sha256,sort_ts_ms)
      SELECT $1,ordinal,kind,community_id,post_id,displayed_rev,manifest_sha256,sort_ts_ms
      FROM jsonb_to_recordset($2) AS m(ordinal int,kind text,community_id text,
        post_id text,displayed_rev numeric,manifest_sha256 text,sort_ts_ms bigint)`,
      [id, JSON.stringify(members)]);
    return result.rows[0];
  });
}

async function resume(reader: PgClient, page: Page, head: Head, cursor: string) {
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
  return { w, start };
}

export async function windowOf<T extends Community | Song>(reader: PgClient, writer: PgPool,
  page: Page, head: Head, current: T[]) {
  const { w, start } = page.cursor ? await resume(reader, page, head, page.cursor)
    : { w: await capture(writer, page, head, current), start: 0 };
  const end = Math.min(start + page.limit, w.member_count);
  let items: T[];
  if (!page.cursor) {
    items = current.slice(start, end);
  } else {
    const members = await reader.query(`
      SELECT item_kind,community_id,post_id,displayed_rev,manifest_sha256,sort_ts_ms
      FROM feed_snapshot_items WHERE snapshot_id=$1 AND ordinal >= $2 AND ordinal < $3
      ORDER BY ordinal`, [w.snapshot_id, start, end]);
    if (members.rowCount !== end - start) throw new InvalidCursor();
    const byId = new Map<string,T>();
    for (const item of current) {
      byId.set(item.communityId + (item.kind === "song" ? item.postId : ""), item);
    }
    items = [];
    for (const m of members.rows) {
      const item = byId.get(m.community_id + (m.post_id ?? ""));
      if (!item || item.kind !== m.item_kind) continue;
      if (item.kind === "song" && (item.displayedRevision !== m.displayed_rev ||
          item.manifestSha256 !== m.manifest_sha256 || item.sortTsMs !== Number(m.sort_ts_ms))) continue;
      items.push(item);
    }
  }
  const hasMore = end < w.member_count;
  return { items, pageCursor: token(w, start), snapshotExpiresAtMs: Number(w.expires_at_ms),
    hasMore, nextCursor: hasMore ? token(w, end) : null };
}
