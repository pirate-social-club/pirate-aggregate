import type { PgClient } from "../db/store.ts";
import { liveVersionOf, requireBytes32, requireFiniteInt } from "../core/identity.ts";
import { scope, type Authority } from "./authority.ts";
import {
  deploymentId, parseAuthor, parseLive,
  type AuthorPage, type Community, type Credit, type Live,
} from "./contract.ts";

// The directory already verified the proofs, binding and discovery deadline in
// this same read transaction. Join each requested pair to its active generation.
async function* selected<T extends { community_id: string }>(
  client: PgClient, head: Authority, communities: Map<string, Community>,
  targets: T[], id: (target: T) => string, sql: string,
) {
  const seen = new Set<string>();
  for (let start = 0; start < targets.length; start += 256) {
    const communityIds: string[] = [], ids: string[] = [];
    for (const t of targets.slice(start, start + 256)) {
      const c = communities.get(t.community_id);
      if (!c?.discoveryFresh || !c.httpsVerified || c.communityId !== t.community_id) continue;
      let targetId;
      try { targetId = requireBytes32(id(t)); } catch { continue; }
      const key = t.community_id + targetId;
      if (seen.has(key)) continue;
      seen.add(key);
      communityIds.push(t.community_id);
      ids.push(targetId);
    }
    if (!ids.length) continue;
    const { rows } = await client.query(sql, [deploymentId, head.snapshot.evaluatedAtMs, communityIds, ids]);
    yield* rows;
  }
}

const profileSql = `
  SELECT a.community_id,a.author_id,a.display_name,a.bio,a.expires_at_ms
  FROM unnest($3::text[], $4::text[]) AS wanted(community_id,author_id)
  JOIN community_authors a ON a.deployment_id=$1 AND a.community_id=wanted.community_id
    AND a.author_id=wanted.author_id
  JOIN community_discovery_state s ON s.deployment_id=a.deployment_id AND s.community_id=a.community_id
    AND s.generation=a.bound_generation
  WHERE (a.expires_at_ms IS NULL OR a.expires_at_ms>$2)
    AND floor(extract(epoch FROM a.fetched_at)*1000) BETWEEN 1 AND $2
    AND NOT EXISTS (SELECT FROM community_author_tombstones t WHERE t.deployment_id=a.deployment_id
      AND t.community_id=a.community_id AND t.author_id=a.author_id AND t.bound_generation=s.generation
      AND t.deleted_at_poll_seq>=a.last_poll_seq)
    AND NOT EXISTS (SELECT FROM moderation_overrides m WHERE m.deployment_id=a.deployment_id
      AND m.community_id=a.community_id AND m.cleared_at IS NULL AND m.action='hide'
      AND (m.scope_kind='community' OR (m.scope_kind='author' AND m.target_id=a.author_id)))`;

function time(value: unknown) {
  return requireFiniteInt(Number(value), 1, Number.MAX_SAFE_INTEGER);
}

export async function profiles(client: PgClient, head: Authority, communities: Map<string, Community>,
  targets: { community_id: string; author_id: string }[]): Promise<Map<string, AuthorPage["author"]>> {
  const result = new Map<string, AuthorPage["author"]>();
  const { snapshot } = head;
  const nowMs = snapshot.evaluatedAtMs;
  for await (const r of selected(client, head, communities, targets, t => t.author_id, profileSql)) {
    const community = communities.get(r.community_id);
    if (!community?.canonicalOrigin) continue;
    try {
      const communityId = community.communityId, authorId = requireBytes32(r.author_id);
      const deadlineMs = Math.min(community.deadlineMs, time(r.expires_at_ms ?? community.deadlineMs));
      const credit = { communityId, authorId, displayName: r.display_name, deadlineMs,
        authorUrl: community.canonicalOrigin + "/#profile-" + authorId };
      // Validate even an empty profile with the public reader. Only the author
      // leaves this function. The validation cursor never allocates a window.
      const validate = (bio: unknown) => parseAuthor({
        ...scope, snapshot, community, author: { ...credit, bio }, items: [],
        pageCursor: "profile_validation", snapshotExpiresAtMs: snapshot.deadlineMs,
        nextCursor: null, hasMore: false,
      }, { deploymentId, communityId, authorId, nowMs }).author;
      let profile;
      try { profile = validate(r.bio); } catch { profile = validate(null); }
      result.set(communityId + authorId, profile);
    } catch {
      // An invalid credit affects only this profile.
    }
  }
  return result;
}

const liveSql = `
  SELECT l.community_id,l.post_id,l.bound_generation,l.live_version,l.slug,l.title,l.author_id,
    l.state,l.post_path,l.interrupted,l.started_at_ms,l.ended_at_ms,l.replay_until_ms,
    l.replay_lost_at_ms,l.replay_state,l.grant_expires_at_ms
  FROM unnest($3::text[], $4::text[]) WITH ORDINALITY AS wanted(community_id,post_id,ordinal)
  JOIN community_live_cards l ON l.deployment_id=$1 AND l.community_id=wanted.community_id
    AND l.post_id=wanted.post_id
  JOIN community_discovery_state s ON s.deployment_id=l.deployment_id AND s.community_id=l.community_id
    AND s.generation=l.bound_generation
  WHERE l.grant_expires_at_ms>$2
    AND NOT EXISTS (SELECT FROM moderation_overrides m WHERE m.deployment_id=l.deployment_id
      AND m.community_id=l.community_id AND m.cleared_at IS NULL AND m.action='hide'
      AND (m.scope_kind='community' OR (m.scope_kind='live' AND m.target_id=l.post_id)
        OR (m.scope_kind='author' AND m.target_id=l.author_id)))
  ORDER BY wanted.ordinal`;

export async function liveItems(client: PgClient, head: Authority, communities: Map<string, Community>,
  targets: { community_id: string; post_id: string }[], credits: Map<string, Credit>): Promise<Live[]> {
  const result: Live[] = [];
  const { snapshot } = head;
  const nowMs = snapshot.evaluatedAtMs;
  for await (const r of selected(client, head, communities, targets, t => t.post_id, liveSql)) {
    const c = communities.get(r.community_id);
    if (!c?.canonicalOrigin || !c.features?.live) continue;
    try {
      const communityId = c.communityId, postId = requireBytes32(r.post_id);
      const authorId = r.author_id === null ? null : requireBytes32(r.author_id);
      const card = {
        communityId, postId, authorId, slug: r.slug, title: r.title, state: r.state,
        postPath: r.post_path, interrupted: r.interrupted, startedAtMs: time(r.started_at_ms),
        endedAtMs: r.ended_at_ms === null ? null : time(r.ended_at_ms),
        replayUntilMs: r.replay_until_ms === null ? null : time(r.replay_until_ms),
        replayLostAtMs: r.replay_lost_at_ms === null ? null : time(r.replay_lost_at_ms),
        replayState: r.replay_state,
      };
      // Version the stored author even when their public credit has expired.
      const liveVersion = liveVersionOf({ generation: r.bound_generation, ...card });
      if (liveVersion !== r.live_version) continue;
      const credit = authorId && credits.get(communityId + authorId);
      const deadlineMs = Math.min(c.deadlineMs, time(r.grant_expires_at_ms),
        card.replayUntilMs ?? c.deadlineMs, card.replayLostAtMs ?? c.deadlineMs);
      const item = { ...card, kind: "live", authorId: credit ? authorId : null,
        sortTsMs: card.startedAtMs, deadlineMs, liveVersion, liveUrl: c.canonicalOrigin + card.postPath };
      result.push(parseLive({ ...scope, snapshot, communities: [c], authors: credit ? [credit] : [], item },
        { deploymentId, communityId, postId, nowMs }).item);
    } catch {
      // Invalid state, timing or path withholds just this card.
    }
  }
  return result;
}
