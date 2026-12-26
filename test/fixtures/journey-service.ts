import assert from "node:assert/strict";
import { cp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { keccak256 } from "viem";
import { parseDeploymentRegistry } from "../../packages/core/deployments.ts";
import { directoryCode, postsCode } from "./journey-chain.ts";

// The service reads its registry relative to its own module. Only the temporary
// module tree sees the two synthetic contract heights and runtime hashes.
export async function fixtureService(root: string) {
  const source = join(import.meta.dirname, "../..");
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
  const service: typeof import("../../services/public-api.ts") = await import(url.href);
  return { deployment, create: service.createReadService };
}
