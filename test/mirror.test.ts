import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { importer } from "ipfs-unixfs-importer";
import { buildMirror, checkMirror } from "../apps/web/mirror.ts";

const origin = "https://aggregate.invalid";
const other = "https://other.invalid";
const assets = ["app.js", "index.html", "styles.css"];

async function output(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "mirror-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, "out");
}

// Import only the published web directory, independently of the inventory.
async function directoryCid(out: string) {
  const files = await Promise.all(assets.map(async path => ({
    path, content: await readFile(join(out, "web", path)),
  })));
  let root = "";
  for await (const entry of importer(files, { put: async cid => cid }, {
    cidVersion: 1, rawLeaves: true, wrapWithDirectory: true,
  })) root = entry.cid.toString();
  assert.ok(root);
  return root;
}

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

test("mirror bytes and CID depend on the explicit API origin alone", async t => {
  const a = await output(t);
  const b = await output(t);
  const first = await buildMirror(a, origin);
  for (const key of ["AGGREGATE_API_ORIGIN", "AGGREGATE_REPORT_URL", "UNRELATED_SETTING"]) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = other;
  }
  assert.deepEqual(await buildMirror(b, origin), first);
  assert.deepEqual((await readdir(a)).sort(), ["inventory.json", "web"]);
  assert.deepEqual((await readdir(join(a, "web"))).sort(), assets);
  const inventory = await readFile(join(a, "inventory.json"), "utf8");
  assert.equal(await readFile(join(b, "inventory.json"), "utf8"), inventory);
  assert.deepEqual(JSON.parse(inventory), first);
  assert.equal(first.schema, "pirate.aggregate-static/1");
  assert.equal(first.apiOrigin, origin);
  assert.equal(first.directoryCid, await directoryCid(a));
  assert.deepEqual(first.files.map(file => file.path), assets);
  for (const file of first.files) {
    const path = join("web", file.path);
    const bytes = await readFile(join(a, path));
    assert.deepEqual(await readFile(join(b, path)), bytes);
    assert.equal(file.byteLength, bytes.length);
    assert.equal(file.sha256, digest(bytes));
    assert.ok(!bytes.includes(other));
  }
  assert.ok((await readFile(join(a, "web/app.js"))).includes(origin));
  const html = await readFile(join(a, "web/index.html"), "utf8");
  const policy = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1];
  assert.ok(policy);
  for (const kind of ["connect", "media", "img"]) {
    assert.ok(policy.split("; ").includes(kind + "-src " + origin));
  }
  assert.deepEqual(await checkMirror(a, origin), first);
  await assert.rejects(checkMirror(a, other));
  await assert.rejects(checkMirror(a, origin + "/"));
  assert.notEqual((await buildMirror(await output(t), other)).directoryCid, first.directoryCid);
});

test("the mirror command fails for a missing package and checks a real one", async t => {
  const out = await output(t);
  const command = (action: string) => spawnSync(process.execPath, [
    join(import.meta.dirname, "../apps/web/mirror-cli.ts"), action, out,
  ], { env: { ...process.env, AGGREGATE_API_ORIGIN: origin }, encoding: "utf8" });

  assert.equal(command("check").status, 1);
  const build = command("build");
  assert.equal(build.status, 0, build.stderr);
  const check = command("check");
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /MIRROR check https:\/\/aggregate\.invalid baf/);
  await writeFile(join(out, "web/app.js"), "changed");
  assert.equal(command("check").status, 1);
});

test("mirror requires a canonical public HTTPS origin and a new output directory", async t => {
  for (const bad of ["", "http://aggregate.invalid", "https://localhost", "https://127.0.0.1", "https://api.localhost",
    "https://operator@aggregate.invalid", "https://AGGREGATE.invalid", origin + ":443",
    origin + ":8443", origin + "/", origin + "?x", origin + "#x"]) {
    await assert.rejects(buildMirror(await output(t), bad), "accepted origin " + bad);
  }
  const out = await output(t);
  await mkdir(out);
  await assert.rejects(buildMirror(out, origin));
  assert.deepEqual(await readdir(out), []);
  await writeFile(join(out, "inventory.json"), "keep");
  await assert.rejects(buildMirror(out, origin));
  assert.equal(await readFile(join(out, "inventory.json"), "utf8"), "keep");
});

test("checking rejects bad inventory and changed bytes even with matching hashes and CID", async t => {
  const out = await output(t);
  const mirror = await buildMirror(out, origin);
  const path = join(out, "inventory.json");
  const original = await readFile(path, "utf8");
  for (const bad of ["{", "{}", original.replace(mirror.directoryCid, "invalid")]) {
    await writeFile(path, bad);
    await assert.rejects(checkMirror(out, origin));
  }
  await writeFile(path, original);
  const css = join(out, "web/styles.css");
  const bytes = await readFile(css);
  bytes[0] ^= 1;
  await writeFile(css, bytes);
  await assert.rejects(checkMirror(out, origin));
  const file = mirror.files.find(entry => entry.path.endsWith("styles.css"))!;
  const changedCid = await directoryCid(out);
  assert.notEqual(changedCid, mirror.directoryCid);
  const forged = original.replace(file.sha256, digest(bytes))
    .replace(mirror.directoryCid, changedCid);
  assert.ok(forged.includes(digest(bytes)) && forged.includes(changedCid));
  await writeFile(path, forged);
  await assert.rejects(checkMirror(out, origin));
});

test("checking rejects extra entries and symlinks even when their targets are correct", async t => {
  const out = await output(t);
  const mirror = await buildMirror(out, origin);
  for (const extra of [".extra", "web/extra.js"]) {
    const path = join(out, extra);
    await writeFile(path, "");
    await assert.rejects(checkMirror(out, origin), extra);
    await unlink(path);
  }
  for (const entry of ["inventory.json", "web/app.js", "web", "."]) {
    const path = join(out, entry);
    const target = out + "-saved";
    await rename(path, target);
    await symlink(target, path);
    await assert.rejects(checkMirror(out, origin), entry);
    await unlink(path);
    await rename(target, path);
  }
  assert.deepEqual(await checkMirror(out, origin), mirror);
});
