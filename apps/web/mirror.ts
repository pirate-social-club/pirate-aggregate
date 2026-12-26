import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { requireCanonicalHttpsOrigin } from "../../packages/core/identity.ts";
import { buildWeb } from "./build.ts";
import { inventory, mirrorFiles } from "./mirror-inventory.ts";

function validateApi(origin: string) {
  requireCanonicalHttpsOrigin(origin, "mirror API");
  if (new URL(origin).hostname.endsWith(".localhost")) throw new Error("Loopback mirror API");
}

async function directory(path: string, names: readonly string[]) {
  if (!(await lstat(path)).isDirectory()) throw new Error("Expected a real mirror directory");
  const found = await readdir(path);
  if (found.length !== names.length || found.some(name => !names.includes(name))) {
    throw new Error("Unexpected mirror directory contents");
  }
}

async function file(path: string, expected?: Uint8Array) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || !stat.size || (expected && stat.size !== expected.byteLength)) {
    throw new Error("Invalid mirror file");
  }
  const bytes = await readFile(path);
  if (expected && !bytes.equals(expected)) throw new Error("Mirror differs from the trusted build");
  return bytes;
}

// Only the public API origin is configurable. No report target, test mode,
// ambient configuration files or contents from a previous dist directory.
async function compile(web: string, origin: string) {
  await buildWeb({ origin, reportUrl: null, outdir: web });
  await directory(web, mirrorFiles);
  const files = new Map<string, Buffer>();
  for (const path of mirrorFiles) files.set(path, await file(join(web, path)));
  const manifest = await inventory(origin, files);
  const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
  return { files, manifest, bytes };
}

export async function buildMirror(outdir: string, origin: string) {
  validateApi(origin);
  const root = resolve(outdir);
  // Refuse an existing path. Write the inventory last so a partial package
  // cannot pass verification, even after an interrupted build.
  await mkdir(root);
  const { manifest, bytes } = await compile(join(root, "web"), origin);
  await writeFile(join(root, "inventory.json"), bytes, { flag: "wx" });
  await directory(root, ["web", "inventory.json"]);
  return manifest;
}

export async function checkMirror(outdir: string, origin: string) {
  validateApi(origin);
  const root = resolve(outdir);
  const web = join(root, "web");
  await directory(root, ["web", "inventory.json"]);
  await directory(web, mirrorFiles);
  // The package cannot choose its own trusted paths, origin, hashes or CID.
  const clean = await mkdtemp(join(tmpdir(), "aggregate-mirror-"));
  try {
    const { files, manifest, bytes } = await compile(clean, origin);
    for (const [path, expected] of files) await file(join(web, path), expected);
    await file(join(root, "inventory.json"), bytes);
    return manifest;
  } finally {
    await rm(clean, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [action, outdir, ...extra] = process.argv.slice(2);
  if (!outdir || extra.length || (action !== "build" && action !== "check")) {
    throw new Error("Expected build or check and one package directory");
  }
  const run = action === "build" ? buildMirror : checkMirror;
  const result = await run(outdir, process.env.AGGREGATE_API_ORIGIN ?? "");
  console.log("MIRROR", action, result.apiOrigin, result.directoryCid);
}
