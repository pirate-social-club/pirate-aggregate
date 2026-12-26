import type { PgClient, PgPool } from "../db/store.ts";
import { directory, scope, type Authority } from "./authority.ts";
import { catalog } from "./catalog.ts";
import {
  deploymentId, parseAuthor, parseFeed, parseLive, parsePost,
  type Community, type Credit, type FeedItem,
} from "./contract.ts";
import { lyrics, type BlobReader } from "./lyrics.ts";
import { withMediaLinks } from "./media.ts";
import { liveItems, profiles } from "./profiles.ts";
import { videos } from "./videos.ts";
import { batches, Capacity, maxMembers, resume, windowOf, type MixedPage } from "./windows.ts";

export class Missing extends Error {}
export type Detail = { endpoint: "post" | "live"; communityId: string; postId: string };
type Target = { community_id: string; post_id: string | null; item_kind: string };
type Candidate = {
  kind: FeedItem["kind"]; community_id: string; post_id: string;
  author_id: string | null; backing_song_post_id: string | null;
};

// Ordering comes from the first publication, never the current revision.
// Live and chain IDs have separate namespaces. Restrict a renewal to the
// requested ordinal slice before doing any projection or permission work.
function candidates(scoped: boolean) {
  const selected = scoped ? `WITH wanted AS (
    SELECT * FROM unnest($5::text[], $6::text[], $7::text[]) AS x(community_id,post_id,item_kind)
  )` : "";
  return `${selected}
    SELECT community_id,post_id,kind,author_id,backing_song_post_id FROM (
      SELECT p.community_id,p.post_id,p.kind,p.author_id,r.backing_song_post_id,
        p.first_block_ts::numeric * 1000 AS sort_ts_ms,0 AS source_rank,
        p.first_block_number,p.first_tx_index,p.first_log_index
      FROM posts p
      ${scoped ? "JOIN wanted w ON w.community_id=p.community_id AND w.post_id=p.post_id AND w.item_kind IN ('post',p.kind)" : ""}
      LEFT JOIN post_revisions r ON p.kind='video' AND r.deployment_id=p.deployment_id
        AND r.community_id=p.community_id AND r.post_id=p.post_id AND r.revision=1
      WHERE p.deployment_id=$1 AND ($2::text IS NULL OR p.kind=$2)
        AND ($3::text IS NULL OR p.community_id=$3) AND ($4::text IS NULL OR p.author_id=$4)
      UNION ALL
      SELECT l.community_id,l.post_id,'live',l.author_id,NULL,l.started_at_ms,1,NULL,NULL,NULL
      FROM community_live_cards l
      ${scoped ? "JOIN wanted w ON w.community_id=l.community_id AND w.post_id=l.post_id AND w.item_kind='live'" : ""}
      WHERE l.deployment_id=$1 AND ($2::text IS NULL OR $2='live')
        AND ($3::text IS NULL OR l.community_id=$3) AND ($4::text IS NULL OR l.author_id=$4)
    ) feed
    ORDER BY sort_ts_ms DESC,source_rank,first_block_number DESC NULLS LAST,
      first_tx_index DESC NULLS LAST,first_log_index DESC NULLS LAST,
      kind COLLATE "C",community_id COLLATE "C",post_id COLLATE "C"`;
}

function key(item: FeedItem) {
  return item.kind + item.communityId + item.postId;
}

// Resolve dependencies in the same repeatable-read transaction. The song
// catalog also computes all eligible draws for each represented community,
// including offers outside the filter, the page or the author's profile.
async function resolveBatch(client: PgClient, head: Authority, rows: Candidate[]) {
  const groups = await directory(client, head, [...new Set(rows.map(r => r.community_id))]);
  const songsNeeded = rows.filter(r => r.kind !== "live").map(r => ({
    community_id: r.community_id, post_id: r.kind === "song" ? r.post_id : r.backing_song_post_id,
  }));
  const { songs } = await catalog(client, head, groups, songsNeeded);
  const backing = new Map(songs.map(s => [s.communityId + s.postId, s]));
  const people = await profiles(client, head, groups, rows.flatMap(r => r.author_id
    ? [{ community_id: r.community_id, author_id: r.author_id }] : []));
  const credits = new Map<string, Credit>();
  for (const [id, { bio, ...credit }] of people) credits.set(id, credit);
  const clips = await videos(client, head, groups, rows.filter(r => r.kind === "video"), backing, credits);
  const live = await liveItems(client, head, groups, rows.filter(r => r.kind === "live"), credits);
  const available = new Map<string, FeedItem>();
  for (const item of [...songs, ...clips, ...live]) {
    if (item.authorId && !credits.has(item.communityId + item.authorId)) item.authorId = null;
    available.set(key(item), item);
  }
  return { groups, credits, available };
}

async function collect(client: PgClient, head: Authority, request: MixedPage | Detail, targets?: Target[]) {
  const kind = request.endpoint === "feed" && request.kind !== "all" ? request.kind : null;
  const author = request.endpoint === "authors" ? request.authorId : null;
  const params: unknown[] = [deploymentId, kind, request.communityId ?? null, author];
  if (targets) params.push(targets.map(t => t.community_id), targets.map(t => t.post_id), targets.map(t => t.item_kind));
  const items: FeedItem[] = [];
  const communities = new Map<string, Community>();
  const authors = new Map<string, Credit>();
  for await (const batch of batches(client, "mixed_scan", candidates(!!targets), params)) {
    const rows = batch as Candidate[];
    const { groups, credits, available } = await resolveBatch(client, head, rows);
    for (const r of rows) {
      const item = available.get(r.kind + r.community_id + r.post_id);
      if (!item || (author && item.authorId !== author)) continue;
      if (items.length >= maxMembers) throw new Capacity();
      items.push(item);
      // No need to retain off-page profiles or display text.
      if ("limit" in request && items.length > request.limit) continue;
      communities.set(item.communityId, groups.get(item.communityId)!);
      if (item.authorId) {
        const id = item.communityId + item.authorId;
        authors.set(id, credits.get(id)!);
      }
    }
  }

  function references(selected: FeedItem[]) {
    const used = new Set<Community>(), bylines = new Set<Credit>();
    for (const item of selected) {
      used.add(communities.get(item.communityId)!);
      if (item.authorId) bylines.add(authors.get(item.communityId + item.authorId)!);
    }
    return { communities: [...used], authors: [...bylines] };
  }
  return { items, references };
}

export async function mixedDetail(client: PgClient, head: Authority, request: Detail, blobs: BlobReader | null) {
  const { communityId, postId, endpoint } = request;
  const result = await collect(client, head, request,
    [{ community_id: communityId, post_id: postId, item_kind: endpoint }]);
  const [item] = result.items;
  if (!item) throw new Missing();
  const { snapshot } = head;
  const ctx = { deploymentId, communityId, postId, nowMs: snapshot.evaluatedAtMs };
  const envelope = { ...scope, snapshot, ...result.references([item]) };
  if (item.kind === "live") return { kind: "live" as const, snapshot, body: parseLive({ ...envelope, item }, ctx) };
  // A share document has no lyrics. Avoid unrelated file I/O during its grant.
  const post = item.kind === "song"
    ? { ...await withMediaLinks(client, item), lyrics: blobs && await lyrics(client, blobs, item) } : item;
  return { kind: "post" as const, snapshot, body: parsePost({ ...envelope, item: post }, ctx) };
}

export async function mixedPage(client: PgClient, head: Authority, request: MixedPage, method: string, writer: PgPool) {
  const { snapshot } = head;
  const renewed = await resume(client, request, head);
  const ctx = { deploymentId, nowMs: snapshot.evaluatedAtMs, ...request };
  const group = request.communityId;
  let profile;
  if (group && (!renewed || request.endpoint === "authors")) {
    const scoped = await directory(client, head, [group]);
    const community = scoped.get(group);
    if (!community) throw new Missing();
    if (request.endpoint === "authors") {
      await catalog(client, head, scoped, []);
      const people = await profiles(client, head, scoped, [{ community_id: group, author_id: request.authorId }]);
      const author = people.get(group + request.authorId);
      if (!author) throw new Missing();
      profile = { community, author };
    }
  }
  if (method === "OPTIONS" && !renewed) return { snapshot, body: null };
  const result = await collect(client, head, request, renewed?.members);
  const page = await windowOf(method === "GET" ? writer : undefined, request, head, result.items, renewed);
  for (const [i, item] of page.items.entries()) {
    if (item.kind === "song") page.items[i] = await withMediaLinks(client, item);
  }
  const envelope = { ...scope, snapshot, ...page };
  const body = request.endpoint === "authors"
    ? parseAuthor({ ...envelope, ...profile }, { ...ctx, ...request })
    : parseFeed({ ...envelope, ...result.references(page.items) }, { ...ctx, ...request });
  return { snapshot, expires: page.snapshotExpiresAtMs, body };
}
