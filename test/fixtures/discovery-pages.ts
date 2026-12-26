export function discoveryPages(initial: string) {
  const { schema, binding, features, communityDisplay, issuedAtMs: start, posts: [post] }: {
    schema: string; binding: object; features: object; communityDisplay: object;
    issuedAtMs: number; posts: [{ kind: "song"; postId: string; artworkSha256: string }];
  } = JSON.parse(initial);
  const song = { ...post, expiresAtMs: start + 18_000 };
  const withoutArtwork = { ...song, hasArtwork: false, artworkSha256: null };

  function page(atMs: number, version: number, generation: string, head: number) {
    return {
      schema, binding, features, communityDisplay, generation, responseVersion: String(version),
      headSeq: String(head), compactionFloorSeq: "0", issuedAtMs: atMs, expiresAtMs: start + 26_000,
      livePostsComplete: true, livePosts: [], openDrawsComplete: true, openDraws: [],
    };
  }

  function delta(atMs: number, version: number, generation: string, since: number, head: number,
    actions: ("remove" | "allow" | "no-art")[], expiresAtMs = start + 26_000) {
    const last = since + actions.length;
    if (last > head || (!actions.length && last < head)) throw new RangeError("Invalid delta range");
    const events = actions.map((action, index) => {
      const seq = String(since + index + 1);
      if (action === "remove") {
        return { seq, type: "post_removed", kind: song.kind, postId: song.postId, reasonCode: "withdrawn" };
      }
      return { seq, type: "post_upsert", ...(action === "no-art" ? withoutArtwork : song) };
    });
    return JSON.stringify({
      ...page(atMs, version, generation, head), expiresAtMs, mode: "delta", since: String(since),
      seq: String(last), hasMore: last < head, events,
    });
  }

  function snapshot(atMs: number, version: number, generation: string, base: number) {
    return JSON.stringify({
      ...page(atMs, version, generation, base), mode: "snapshot", snapshotId: `${generation}-${version}`,
      baseSeq: String(base), offset: 0, totalCount: 1, complete: true, nextCursor: null, posts: [song],
    });
  }

  return { delta, snapshot };
}
