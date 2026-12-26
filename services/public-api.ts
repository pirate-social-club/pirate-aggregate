import { createServer } from "node:http";
import pg from "pg";
import { createReadHandler } from "../packages/public-api/http.ts";
import { createFileBlobStorage } from "../packages/worker/hydrator.ts";

// Supply separate logins with only their respective group privileges.
// The caller owns the listener and shutdown. No migrations run here.
export function createReadService(config: {
  readerUrl: string; snapshotWriterUrl: string; schema: string; blobRoot: string; clock?: () => number;
  aggregateOrigin?: string; webRoot?: string;
}) {
  if (config.readerUrl === config.snapshotWriterUrl) throw new Error("Separate database roles required");
  if (!/^[a-z_][a-z0-9_]{1,62}$/.test(config.schema)) throw new Error("Invalid schema");
  const pool = (connectionString: string) => new pg.Pool({
    connectionString, connectionTimeoutMillis: 2500, query_timeout: 8000,
    options: `-c search_path=${config.schema} -c lock_timeout=2000 -c statement_timeout=5000 ` +
      "-c idle_in_transaction_session_timeout=10000 -c transaction_timeout=15000",
  });
  const reader = pool(config.readerUrl);
  const writer = pool(config.snapshotWriterUrl);
  const blobs = createFileBlobStorage(config.blobRoot);
  const server = createServer(createReadHandler({
    reader, writer, clock: config.clock, blobs: { get: blobs.get },
    aggregateOrigin: config.aggregateOrigin, webRoot: config.webRoot,
  }));
  return {
    server,
    async close() {
      if (server.listening) await new Promise<void>((resolve, reject) =>
        server.close(error => error ? reject(error) : resolve()));
      await Promise.all([reader.end(), writer.end()]);
    },
  };
}
