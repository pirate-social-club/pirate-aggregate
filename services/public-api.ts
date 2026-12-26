import { createServer } from "node:http";
import { createPool } from "../packages/db/store.ts";
import { createReadHandler } from "../packages/public-api/http.ts";
import { createFileBlobStorage } from "../packages/worker/hydrator.ts";

// Supply separate logins with only their respective group privileges.
// The caller owns the listener and shutdown. No migrations run here.
export function createReadService(config: {
  readerUrl: string; snapshotWriterUrl: string; schema: string; blobRoot: string;
}) {
  if (config.readerUrl === config.snapshotWriterUrl) throw new Error("Separate database roles required");
  const reader = createPool(config.readerUrl, config.schema);
  const writer = createPool(config.snapshotWriterUrl, config.schema);
  const blobs = createFileBlobStorage(config.blobRoot);
  const server = createServer(createReadHandler({ reader, writer, blobs: { get: blobs.get } }));
  return {
    server,
    async close() {
      if (server.listening) await new Promise<void>((resolve, reject) =>
        server.close(error => error ? reject(error) : resolve()));
      await Promise.all([reader.end(), writer.end()]);
    },
  };
}
