import assert from "node:assert/strict";
import { deploymentId, parseCommunities, parseCommunity, type Community } from "../../packages/public-api/contract.ts";
import { access, type originalLinks } from "./access.ts";

function row(item: Community) {
  return {
    policyState: item.policyState, web2: item.proofs.web2, hns: item.proofs.hns,
    https: item.httpsVerified, fresh: item.discoveryFresh,
    origin: item.canonicalOrigin, url: item.communityUrl,
    features: item.features !== null, display: item.display !== null, deadlineMs: item.deadlineMs,
  };
}

export async function proofAccess(api: string, nowMs: number, links: Awaited<ReturnType<typeof originalLinks>>) {
  const observed = await access(api, nowMs, links);
  assert.equal(observed.feedStatus, 200);
  assert.equal(observed.directoryStatus, 200);
  const context = { deploymentId, nowMs, minEvaluatedAtMs: nowMs };
  const base = api + "/v1/" + deploymentId + "/communities";
  const response = await fetch(base, { redirect: "manual" });
  assert.equal(response.status, 200);
  const page = parseCommunities(await response.json(), context);
  assert.equal(page.snapshot.blockHash, observed.hash);
  assert.equal(page.hasMore, false);
  for (const item of page.items) assert.ok(links.some(link => link.communityId === item.communityId));

  const directory = [];
  for (const { communityId } of links) {
    const listed = page.items.find(item => item.communityId === communityId);
    const result = await fetch(base + "/" + communityId, { redirect: "manual" });
    let detail = null;
    if (result.status === 200) {
      const parsed = parseCommunity(await result.json(), { ...context, communityId });
      assert.equal(parsed.snapshot.blockHash, observed.hash);
      detail = row(parsed.item);
    } else {
      await result.body?.cancel();
    }
    directory.push({ communityId, status: result.status, listed: listed ? row(listed) : null, detail });
  }
  return { access: observed, directory };
}
