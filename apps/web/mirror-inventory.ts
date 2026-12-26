import { createHash } from "node:crypto";
import { importer } from "ipfs-unixfs-importer";
import { fixedSize } from "ipfs-unixfs-importer/chunker";
import { balanced } from "ipfs-unixfs-importer/layout";

export const mirrorFiles = ["app.js", "index.html", "styles.css"] as const;

export async function inventory(origin: string, files: ReadonlyMap<string, Uint8Array>) {
  if (files.size !== mirrorFiles.length) throw new Error("Unexpected mirror file count");
  const sources = mirrorFiles.map(path => {
    const bytes = files.get(path);
    if (bytes === undefined) throw new Error(`Missing mirror file ${path}`);
    return { path, content: new Uint8Array(bytes) };
  });

  let directoryCid: string | undefined;
  for await (const entry of importer(
    sources,
    { put: async (cid) => cid },
    {
      cidVersion: 1,
      rawLeaves: true,
      reduceSingleLeafToSelf: true,
      wrapWithDirectory: true,
      chunker: fixedSize({ chunkSize: 262144 }),
      layout: balanced({ maxChildrenPerNode: 174 }),
      blockWriteConcurrency: 1,
    },
  )) {
    if (entry.unixfs?.type === "directory") directoryCid = entry.cid.toString();
  }
  if (!directoryCid) throw new Error("Missing mirror directory CID");

  return {
    schema: "pirate.aggregate-static/1" as const,
    apiOrigin: origin,
    directoryCid,
    files: sources.map(({ path, content }) => ({
      path,
      byteLength: content.byteLength,
      sha256: createHash("sha256").update(content).digest("hex"),
    })),
  };
}
