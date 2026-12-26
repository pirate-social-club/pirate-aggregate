import assert from "node:assert/strict";
import { cp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { keccak256 } from "viem";
import { buildWeb } from "../apps/web/build.ts";
import { parseDeploymentRegistry } from "../packages/core/deployments.ts";
import { createFileBlobStorage } from "../packages/worker/hydrator.ts";
import { createReadService } from "../services/public-api.ts";
import { exercise } from "./fixtures/journey-browser.ts";
import { directoryCode, ingest, postsCode } from "./fixtures/journey-chain.ts";
import { discover } from "./fixtures/journey-discovery.ts";
import { checkPublished, rejectWrongPins } from "./fixtures/journey-http.ts";
import { inputs } from "./fixtures/journey-inputs.ts";
import { prepareMedia } from "./fixtures/journey-media.ts";
import { print } from "./fixtures/web-catalog.ts";
import { listen, withDatabase } from "./fixtures/web-site.ts";

// The service reads its registry relative to its own module. Only the temporary
// module tree sees the two synthetic contract heights and runtime hashes.
async function fixtureService(root: string) {
  const source = join(import.meta.dirname, "..");
  const file = "config/deployments.v1.json";
  const registry = JSON.parse(await readFile(join(source, file), "utf8"));
  const [active] = registry.deployments;
  Object.assign(active.directory, { deploymentBlock: "98", runtimeHash: keccak256(directoryCode) });
  Object.assign(active.posts, { deploymentBlock: "99", runtimeHash: keccak256(postsCode) });
  const bytes = JSON.stringify(registry);
  const [deployment] = parseDeploymentRegistry(bytes).deployments;
  assert.ok(deployment.enabled && deployment.chainId === 6343 && deployment.isTestnet);

  await mkdir(join(root, "config"));
  await writeFile(join(root, file), bytes);
  for (const path of ["packages", "services", "package.json"]) {
    await cp(join(source, path), join(root, path), { recursive: true });
  }
  await symlink(join(source, "node_modules"), join(root, "node_modules"), "dir");
  const url = pathToFileURL(join(root, "services/public-api.ts"));
  const service: typeof import("../services/public-api.ts") = await import(url.href);
  return { deployment, create: service.createReadService };
}

test("Synthetic journey from dual-source ingestion to Chromium and withdrawal", { timeout: 120_000 }, async () => {
  const browser = await chromium.launch({ args: ["--host-resolver-rules=MAP * ~NOTFOUND"] });
  let time = 0;
  const clock = () => time;
  try {
    await withDatabase(clock, async (pool, config, root) => {
      const { deployment, create } = await fixtureService(root);
      const web = "https://aggregate.invalid", webRoot = join(root, "web");
      await buildWeb({ origin: web, reportUrl: null, outdir: webRoot });
      const artwork: Buffer[] = [];
      const canvas = await browser.newPage({ offline: true });
      try {
        for (const i of inputs.keys()) artwork.push(await print(canvas, i));
      } finally {
        await canvas.close();
      }

      // SQL stamps discovery receipts using the database clock. Start ten seconds
      // ahead so both promotions have real receipts before evaluation, with at
      // least twenty seconds of the thirty-second receipt cap still available.
      const { rows } = await pool.query("SELECT floor(extract(epoch FROM clock_timestamp()) * 1000) AS ms");
      const start = time = Number(rows[0].ms) + 10_000;
      const advance = (offset: number) => {
        assert.ok(start + offset >= time);
        time = start + offset;
      };
      const blobs = createFileBlobStorage(config.blobRoot);
      const { publications, hydrate } = await prepareMedia(deployment, inputs, artwork, clock);
      const began = performance.now();
      await ingest(pool, deployment, publications, clock);
      await hydrate(pool, blobs);
      const withdraw = await discover(pool, blobs, deployment, publications, clock);
      console.log("JOURNEY scanner through discovery ms", Math.round(performance.now() - began));

      const normal = createReadService(config);
      try {
        await rejectWrongPins(await listen(normal.server));
      } finally {
        await normal.close();
      }

      const service = create({ ...config, aggregateOrigin: web, webRoot });
      try {
        const api = await listen(service.server);
        const { checkWithdrawal, checkExpiry } = await checkPublished(api, web, publications, clock);
        await exercise(browser, web, api, publications, start, advance, withdraw, checkWithdrawal);
        await checkExpiry(advance, start);
        console.log("JOURNEY independent item expiry at", clock() - start, "logical ms");
      } finally {
        await service.close();
      }
    });
  } finally {
    await browser.close();
  }
});
