import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { UNREGISTERED_OWNER_POLICY_HASH } from "../../packages/core/manifests.ts";
import { digest, type Evidence } from "../../packages/replay/cold.ts";
import { createFileBlobStorage } from "../../packages/worker/hydrator.ts";
import { originalLinks } from "./access.ts";
import { progressive } from "./frame.ts";
import { ingest } from "./journey-chain.ts";
import { discover } from "./journey-discovery.ts";
import { inputs } from "./journey-inputs.ts";
import { prepareMedia } from "./journey-media.ts";
import { fixtureService } from "./journey-service.ts";
import { start } from "./public-projection.ts";
import { listen, withDatabase } from "./web-site.ts";

type Run = Parameters<typeof withDatabase>[1];
export async function published(pool: Parameters<Run>[0], config: Parameters<Run>[1], root: string,
  clock: () => number, name: string, firstGrantMs = 26_000) {
  const { deployment: pins, create } = await fixtureService(root);
  const blobs = createFileBlobStorage(config.blobRoot);
  const media = await prepareMedia(pins, inputs, inputs.map(() => progressive), clock);
  const { publications, files } = media;
  const histories = await ingest(pool, pins, publications, clock, name === "reorg");
  const pictures = new Map(publications.map(p => [p.origin, Buffer.from(p.artwork)] as const));
  const evidence: Evidence = { pins, histories, watcherAtMs: start, files, pictures,
    policy: UNREGISTERED_OWNER_POLICY_HASH, holds: [], overrides: [], pages: [] };
  const links: Awaited<ReturnType<typeof originalLinks>> = [];
  const log = await archive(name, evidence, links);
  const service = create(config);
  try {
    await media.hydrate(pool, blobs);
    await discover(pool, config.schema, blobs, pins, publications, clock, p => evidence.pages.push(p), firstGrantMs);
    await log.save();
    const api = await listen(service.server);
    links.push(...await originalLinks(api, clock()));
    await log.save();
    return { media, pins, blobs, evidence, service, api, links, ...log };
  } catch (error) {
    await log.save(error);
    await service.close();
    throw error;
  }
}

async function archive(name: string, input: Evidence, links: Awaited<ReturnType<typeof originalLinks>>) {
  const tree = process.env.REPLAY_TREE!;
  assert.match(tree, /^[0-9a-f]{40}$/);
  const { files, pictures, ...raw } = input;
  const inventory: { key: string; sha256: string; length: number }[] = [];
  const root = process.env.REPLAY_OUTPUT!;
  async function retain(objects: readonly [string, Buffer][]) {
    for (const [key, bytes] of objects.toSorted(([a], [b]) => a < b ? -1 : 1)) {
      const sha256 = digest(bytes);
      await writeFile(join(root, sha256), bytes);
      inventory.push({ key, sha256, length: bytes.length });
    }
  }
  await retain([...files, ...pictures]);
  const checkpoints: unknown[] = [];
  const extra: Record<string, unknown> = {};
  const record = { extra, schema: "aggregate." + name + "/1", tree, confirmation: "safe", ...raw, inventory, links, checkpoints };
  async function save(error?: unknown) {
    if (error !== undefined) Object.assign(record, { failure: String(error) });
    const json = JSON.stringify(record, (_, value) => typeof value === "bigint" ? String(value) : value, 2);
    await writeFile(join(root, name + ".json"), json + "\n");
  }
  await save();
  return { checkpoints, save, extra, retain };
}
