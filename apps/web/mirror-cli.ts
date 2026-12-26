import { buildMirror, checkMirror } from "./mirror.ts";

const [action, outdir, ...extra] = process.argv.slice(2);
if (!outdir || extra.length || (action !== "build" && action !== "check")) {
  throw new Error("Expected build or check and one package directory");
}
const run = action === "build" ? buildMirror : checkMirror;
const result = await run(outdir, process.env.AGGREGATE_API_ORIGIN ?? "");
console.log("MIRROR", action, result.apiOrigin, result.directoryCid);
