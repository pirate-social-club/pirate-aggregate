import type { QueryResultRow } from "pg";
import type { PgClient } from "../db/store.ts";
import { buildPracticeUrls, buildSongUrl, evaluateOpenDrawVisibility,
  type PostVisibilityDecision } from "../core/eligibility.ts";
import { requireBytes32, requireNonZeroBytes32 } from "../core/identity.ts";
import { directory, pins, scope, type Authority } from "./authority.ts";
import { batches, Capacity, maxMembers } from "./windows.ts";
import { deploymentId, parsePost, type Community, type Song, type Credit } from "./contract.ts";

// Read the published pointer only. Recheck policy against the publisher in
// each revision's issuing config and the current inclusive revocation set.
// Use scoped pairs, never a cross product of community and post IDs.
// The union also includes current offers outside the requested ordinals.
const selectedPosts = `
  (
    SELECT * FROM unnest($6::text[], $7::text[]) AS selected(community_id, post_id)
    UNION
    SELECT community_id, post_id FROM community_open_draws
    WHERE deployment_id=$1 AND community_id=ANY($5::text[])
      AND opens_at_ms <= $4 AND cutoff_at_ms > $4 AND grant_expires_at_ms > $4
  ) wanted
  JOIN LATERAL (
    SELECT * FROM posts WHERE deployment_id=$1 AND community_id=wanted.community_id
      AND post_id=wanted.post_id LIMIT 1
  ) p ON true`;

function catalogSql(scoped: boolean) {
  return `
  SELECT p.community_id,p.post_id,p.author_id,p.first_block_ts,p.chain_latest_rev,p.displayed_rev,
    p.song_key,p.recovery_state,r.manifest_sha256,r.language,r.original_title,
    o.title_override,o.artist_override,o.catalog_state,o.activities_json,o.item_expires_at_ms,
    o.artwork_sha256,s.generation,a.author_id AS credit,a.expires_at_ms,a.display_name,
    d.song_key AS draw_key,d.bound_generation,d.opens_at_ms,d.cutoff_at_ms,d.grant_expires_at_ms,
    d.mode,d.practice_only,mods.suppressed,
    EXISTS (SELECT FROM blob_refs b JOIN blob_objects v
      ON v.storage_key=b.storage_key AND v.sha256=b.sha256 AND v.byte_length>0
      WHERE b.deployment_id=p.deployment_id AND b.community_id=p.community_id
        AND b.owner_kind='artwork' AND b.owner_id=p.post_id AND b.owner_rev=p.displayed_rev
        AND o.has_artwork AND b.sha256=o.artwork_sha256
        AND v.media_type IN ('image/jpeg','image/png','image/webp')) AS artwork
  FROM ${scoped ? selectedPosts : "posts p"}
  JOIN communities c ON c.deployment_id=p.deployment_id AND c.community_id=p.community_id
  JOIN community_discovery_state s ON s.deployment_id=p.deployment_id AND s.community_id=p.community_id
  JOIN LATERAL (
    SELECT pr.revision,pr.rating,pr.manifest_sha256,pr.language,pr.original_title,pr.hydration_state
    FROM post_revisions pr
    JOIN config_revisions cfg ON cfg.deployment_id=pr.deployment_id AND cfg.community_id=pr.community_id
      AND cfg.config_revision=pr.config_revision AND cfg.validation_state='ok'
    JOIN block_headers h ON h.deployment_id=pr.deployment_id AND h.block_hash=pr.block_hash
      AND h.block_number=pr.block_number AND h.canonical
    WHERE pr.deployment_id=p.deployment_id AND pr.community_id=p.community_id AND pr.post_id=p.post_id
      AND pr.revision<=p.chain_latest_rev AND pr.block_number<=$2 AND NOT pr.quarantined
      AND pr.config_revision<=c.config_revision AND cfg.block_number<=pr.block_number
      AND (pr.hydration_state='ok' OR
        (pr.revision=p.chain_latest_rev AND pr.hydration_state IN ('hidden','pending')))
      AND NOT EXISTS (SELECT FROM publisher_revocations v WHERE v.deployment_id=p.deployment_id
        AND v.community_id=p.community_id AND v.posts_address=$3 AND v.publisher=cfg.publisher
        AND v.authorized_config_rev<=c.config_revision AND v.from_block<=pr.block_number)
    ORDER BY pr.revision DESC LIMIT 1
  ) r ON r.revision=p.displayed_rev AND r.hydration_state='ok' AND r.rating='general'
  JOIN community_post_overlays o ON o.deployment_id=p.deployment_id AND o.community_id=p.community_id
    AND o.post_id=p.post_id AND o.kind=p.kind AND o.bound_generation=s.generation
    AND o.chain_revision=p.displayed_rev AND o.manifest_sha256=r.manifest_sha256
    AND o.visible AND NOT o.withdrawn AND NOT o.lost_files AND o.approved_for_display
    AND o.catalog_state IN ('waiting','published') AND (o.item_expires_at_ms IS NULL OR o.item_expires_at_ms>$4)
  JOIN LATERAL (
    SELECT bool_or(m.action='hide') AS hidden,bool_or(m.action='suppress_media') AS suppressed
    FROM moderation_overrides m WHERE m.deployment_id=p.deployment_id AND m.community_id=p.community_id
      AND m.cleared_at IS NULL AND (m.scope_kind='community' OR (m.scope_kind='post' AND m.target_id=p.post_id)
        OR (m.scope_kind='author' AND m.target_id=p.author_id))
  ) mods ON mods.hidden IS NOT TRUE
  LEFT JOIN community_authors a ON a.deployment_id=p.deployment_id AND a.community_id=p.community_id
    AND a.author_id=p.author_id AND a.bound_generation=s.generation
    AND (a.expires_at_ms IS NULL OR a.expires_at_ms>$4)
    AND floor(extract(epoch FROM a.fetched_at)*1000) <= $4
    AND NOT EXISTS (SELECT FROM community_author_tombstones t WHERE t.deployment_id=a.deployment_id
      AND t.community_id=a.community_id AND t.author_id=a.author_id AND t.bound_generation=s.generation
      AND t.deleted_at_poll_seq>=a.last_poll_seq)
  LEFT JOIN community_open_draws d ON d.deployment_id=p.deployment_id AND d.community_id=p.community_id
    AND d.post_id=p.post_id AND d.activity='karaoke'
  WHERE p.deployment_id=$1 AND p.kind='song'
    AND ($5::text[] IS NULL OR p.community_id=ANY($5))
    AND NOT EXISTS (SELECT FROM adverse_holds h WHERE h.deployment_id=p.deployment_id
      AND h.scope_kind='post' AND h.community_id=p.community_id AND h.target_id=p.post_id AND h.cleared_at IS NULL)
    AND NOT EXISTS (SELECT FROM discovery_post_tombstones t WHERE t.deployment_id=p.deployment_id
      AND t.community_id=p.community_id AND t.post_id=p.post_id AND t.generation=s.generation
      AND (t.restored_at_seq IS NULL OR t.restored_at_seq<=t.removed_at_seq OR t.restored_at_seq>s.active_seq))
  ORDER BY p.first_block_ts DESC,p.first_block_number DESC,p.first_tx_index DESC,p.first_log_index DESC,
    p.community_id COLLATE "C",p.post_id COLLATE "C"`;
}

function candidate(r: QueryResultRow, c: Community, head: Authority) {
  if (!c.discoveryFresh || !c.httpsVerified || !c.canonicalOrigin || !c.features) return;
  const { snapshot } = head;
  const nowMs = snapshot.evaluatedAtMs;
  const communityId = c.communityId, postId = requireBytes32(r.post_id);
  const songKey = requireBytes32(r.song_key);
  const deadlineMs = Math.min(c.deadlineMs, Number(r.item_expires_at_ms ?? c.deadlineMs));
  const decision: PostVisibilityDecision = {
    deploymentId, communityId, postId, visible: true, kind: "song", deadlineMs,
    displayedRev: BigInt(r.displayed_rev), manifestSha256: r.manifest_sha256,
    mediaAllowed: !r.suppressed, artworkAllowed: !r.suppressed && r.artwork,
  };
  const ctx = { ...scope, communityId, features: c.features, canonicalOrigin: c.canonicalOrigin,
    postsAddress: pins.posts.address, httpsVerified: true };
  const activities = r.catalog_state === "waiting" ?
    { study: false, karaoke: false, dance: false } : r.activities_json;
  const opensAtMs = Number(r.opens_at_ms), cutoffAtMs = Number(r.cutoff_at_ms);
  const drawDecision = evaluateOpenDrawVisibility({ ...ctx, postId, nowMs,
    songDecision: decision, catalogState: r.catalog_state, karaokeActivity: activities.karaoke,
    activeGeneration: r.generation, drawGeneration: r.bound_generation, drawSongKey: r.draw_key,
    mode: r.mode, practiceOnly: r.practice_only, opensAtMs, cutoffAtMs,
    grantExpiresAtMs: Number(r.grant_expires_at_ms),
  });
  const { rewardPillUrl, ...practice } = buildPracticeUrls(ctx, { postId, songDecision: decision,
    catalogState: r.catalog_state, activities, drawDecision, nowMs });
  const path = `/v1/${deploymentId}/posts/${communityId}/${postId}/r/${r.displayed_rev}/${r.manifest_sha256}`;
  const item = {
    ...practice, kind: "song", communityId, postId, songKey, sortTsMs: Number(r.first_block_ts)*1000,
    deadlineMs, chainRevision: r.chain_latest_rev, displayedRevision: r.displayed_rev,
    recoveryState: r.recovery_state, manifestSha256: r.manifest_sha256, rating: "general",
    originalTitle: r.original_title, language: r.language, titleOverride: r.title_override,
    artistOverride: r.artist_override, catalogState: r.catalog_state, activities,
    songUrl: buildSongUrl(ctx, postId, decision, nowMs),
    mediaUrl: decision.mediaAllowed ? path + "/media" : null,
    artworkUrl: decision.artworkAllowed && requireNonZeroBytes32(r.artwork_sha256) ? path + "/artwork" : null,
    openDraw: rewardPillUrl && Number.isSafeInteger(opensAtMs) && opensAtMs > 0 && Number.isSafeInteger(cutoffAtMs)
      ? { postId, songKey, activity: "karaoke", mode: r.mode, practiceOnly: r.practice_only,
          opensAtMs, cutoffAtMs, deadlineMs: drawDecision.deadlineMs, rewardPillUrl } : null,
  };
  // Validate a single card before it can contribute to any count or reference.
  const provisional = { ...c, openDrawCount: item.openDraw ? 1 : 0,
    countDeadlineMs: item.openDraw?.deadlineMs ?? c.deadlineMs };
  function validate(credit?: Credit) {
    const parsed = parsePost({ ...scope, snapshot, communities: [provisional], authors: credit ? [credit] : [],
      item: { ...item, lyrics: null, authorId: credit?.authorId ?? null } },
      { deploymentId, communityId, postId, nowMs });
    if (parsed.item.kind !== "song") throw new Error("Invalid song");
    const { lyrics, ...song } = parsed.item;
    return { song, credit: parsed.authors[0] };
  }
  if (r.credit) {
    try {
      return validate({ communityId, authorId: r.credit, displayName: r.display_name,
        authorUrl: c.canonicalOrigin + "/#profile-" + r.credit,
        deadlineMs: Math.min(c.deadlineMs, Number(r.expires_at_ms ?? c.deadlineMs)) });
    } catch {
      // A malformed optional credit grants no profile or attribution.
    }
  }
  return validate();
}

type Target = { community_id: string; post_id: string | null };

export async function catalog(client: PgClient, head: Authority, communities: Map<string, Community>,
  targets: Target[] | undefined, filter?: string) {
  const ids = targets
    ? Array.from(communities.values()).filter(c => c.discoveryFresh).map(c => c.communityId)
    : filter ? [filter] : null;
  const pairs = targets?.filter(t => t.post_id !== null && communities.get(t.community_id)?.discoveryFresh);
  const requested = pairs && new Set(pairs.map(t => t.community_id + t.post_id));
  const params: unknown[] = [deploymentId, head.snapshot.blockNumber, pins.posts.address,
    head.snapshot.evaluatedAtMs, ids];
  if (pairs) params.push(pairs.map(t => t.community_id), pairs.map(t => t.post_id));
  const songs: Song[] = [];
  const credits = new Map<string, Credit>();
  const overflow = new Set<string>();
  for await (const rows of batches(client, "song_scan", catalogSql(!!targets), params)) {
    // On first capture, fetch directory data only for this ordered batch.
    // Retain a community across batches only once it has a valid song.
    const missing = new Set<string>();
    if (!targets) {
      for (const row of rows) if (!communities.has(row.community_id)) missing.add(row.community_id);
    }
    const extra = await directory(client, head, [...missing]);
    for (const r of rows) {
      const c = communities.get(r.community_id) ?? extra.get(r.community_id);
      if (!c) continue;
      let validated;
      try { validated = candidate(r, c, head); } catch { continue; }
      if (!validated) continue;
      const { song, credit } = validated;
      if (song.openDraw) {
        c.openDrawCount = (c.openDrawCount ?? 0) + 1;
        c.countDeadlineMs = Math.min(c.countDeadlineMs!, song.openDraw.deadlineMs);
        if (c.openDrawCount > 200) overflow.add(c.communityId);
      }
      if (requested && !requested.has(song.communityId + song.postId)) continue;
      if (songs.length >= maxMembers) throw new Capacity();
      communities.set(c.communityId, c);
      if (credit) credits.set(credit.communityId + credit.authorId, credit);
      songs.push(song);
    }
  }
  // A broken complete-set bound invalidates the whole offer set for that community.
  for (const id of overflow) {
    const c = communities.get(id)!;
    c.openDrawCount = 0;
    c.countDeadlineMs = c.deadlineMs;
  }
  for (const song of songs) if (overflow.has(song.communityId)) song.openDraw = null;

  function references(items: Song[]) {
    const used = new Set<string>(), authors = new Set<Credit>();
    for (const item of items) {
      used.add(item.communityId);
      if (item.authorId) authors.add(credits.get(item.communityId + item.authorId)!);
    }
    return { communities: Array.from(used, id => communities.get(id)!), authors: [...authors] };
  }
  return { songs, references };
}
